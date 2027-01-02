// Releases by hand (setup page, console) and by themselves (esp32.update.auto "github"): the task sg_release, segap/agent.h. The rules
// stand in upd_rules.c, the releases themselves in release.c. Only while the firmware has a release source (segap_config_t.release_repo).
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "release.h"
#include "segap_int.h"
#include "text.h"
#include "upd_rules.h"
#include "updates.h"

#define LAST     "upd.last"     // secret store: "<epoch ms> <1 = by itself> <from> <to>" of the last install that was started
#define REFUSED  "upd.refused"  // the versions that went back here, upd_refuse()
#define LIST_MS  40000
#define LOAD_MS  60000

enum { F_PLAN = 1 };
typedef enum { JOB_NONE, JOB_CHECK, JOB_INSTALL } job_t;

static SemaphoreHandle_t lock;          // everything up to the next line
static job_t job;
static char job_version[21];
static const char *busy;                // NULL, "checking", "installing"
static EXT_RAM_BSS_ATTR struct { bool any, newer, pre; int64_t at; char newest[21], name[121], url[201], error[160]; } checked;
static EXT_RAM_BSS_ATTR struct { bool any, ok, by_itself; int64_t at; char version[21], message[160]; } last;
static char refused[UPD_REFUSED], pending[21];
static struct { int by; unsigned check_h; int from, to; bool pre; } cfg;
static int64_t next_look;               // uptime ms of the next look by itself, 0 = none planned

static TaskHandle_t task;
static atomic_uint flags;

static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }
static void take(void) { xSemaphoreTake(lock, portMAX_DELAY); }
static void give(void) { xSemaphoreGive(lock); }

// ---------------------------------------------------------------- what happened

static void note_last(const char *version, bool by_itself, bool ok, const char *message) {
    take();
    last.any = true;
    last.at = segap_time_ms();
    last.ok = ok;
    last.by_itself = by_itself;
    strlcpy(last.version, version, sizeof last.version);
    strlcpy(last.message, message, sizeof last.message);
    give();
}

// At the start: what became of the last install, and whether a version went back
static void read_records(void) {
    char t[96], from[21] = "", to[21] = "", message[160];
    long long at = 0;
    int by_itself = 0;
    segap_update_status_t u;
    segap_update_status(&u);
    const char *current = segap_ident()->version;
    if (segap_secret_get(REFUSED, t, sizeof t) == ESP_OK) strlcpy(refused, t, sizeof refused);
    if (u.rolled_back[0] && !upd_refused(refused, u.rolled_back) && release_version_ok(u.rolled_back)) {
        upd_refuse(refused, u.rolled_back);
        segap_secret_set(REFUSED, refused);
        segap_log(ESP_LOG_WARN, SEGAP_LOG_AGENT, "%s %s went back: it is never installed by itself again", release_word(), u.rolled_back);
    }
    if (segap_secret_get(LAST, t, sizeof t) != ESP_OK || sscanf(t, "%lld %d %20s %20s", &at, &by_itself, from, to) != 4) return;
    bool ok = !strcmp(current, to);
    if (ok && u.trial) snprintf(message, sizeof message, "%s %s runs on trial", release_word(), to);
    else if (ok) snprintf(message, sizeof message, "%s %s runs", release_word(), to);
    else if (!strcmp(u.rolled_back, to) || upd_refused(refused, to)) snprintf(message, sizeof message, "%s %s did not prove itself: %s runs again", release_word(), to, current);
    else snprintf(message, sizeof message, "The update to %s did not happen: %s still runs", to, current);
    take();
    last.any = true;
    last.at = at;
    last.ok = ok;
    last.by_itself = by_itself;
    strlcpy(last.version, to, sizeof last.version);
    strlcpy(last.message, message, sizeof last.message);
    give();
}

static void read_plan(void) {
    segap_plan_t *p = segap_plan_get();
    if (!p) return;
    take();
    bool was = cfg.by == SEGAP_AUTO_GITHUB;
    cfg.by = p->update.by;
    cfg.check_h = p->update.check_h;
    cfg.from = p->update.from_min;
    cfg.to = p->update.to_min;
    cfg.pre = p->update.pre;
    if (cfg.by != SEGAP_AUTO_GITHUB) { next_look = 0; pending[0] = 0; }
    else if (!was || !next_look) next_look = upd_next_ms(now_ms(), true, cfg.check_h, esp_random());     // 10 minutes after the start or the change
    give();
    segap_plan_free(p);
}

// ---------------------------------------------------------------- looking, installing

// Looks for the releases. The list (release_list's answer) or NULL; checked says what was found.
static cJSON *look(void) {
    esp_err_t e = ESP_OK;
    segap_why_t why = { "" };
    take();
    busy = "checking";
    bool pre = cfg.pre;
    give();
    cJSON *o = release_list(LIST_MS, &e, &why);
    const cJSON *n = upd_newest(cJSON_GetObjectItemCaseSensitive(o, "releases"), pre);
    const char *current = segap_ident()->version, *v = ag_json_str(n, "version");
    take();
    busy = NULL;
    checked.any = true;
    checked.at = segap_time_ms();
    strlcpy(checked.error, o ? "" : why.text, sizeof checked.error);
    strlcpy(checked.newest, v, sizeof checked.newest);
    strlcpy(checked.name, ag_json_str(n, "name"), sizeof checked.name);
    strlcpy(checked.url, ag_json_str(n, "url"), sizeof checked.url);
    checked.pre = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(n, "prerelease"));
    checked.newer = *v && release_compare(v, current) > 0;
    give();
    if (!o) segap_log(ESP_LOG_WARN, SEGAP_LOG_AGENT, "The releases on GitHub can't be read: %s", why.text);
    else segap_log(ESP_LOG_INFO, SEGAP_LOG_AGENT, "Releases on GitHub: the newest is %s%s", *v ? v : "none", checked.newer ? ", newer than this one" : "");
    return o;
}

static void install(const char *version, bool by_itself) {
    char v[21], t[96], message[160];
    const char *current = segap_ident()->version;
    strlcpy(v, version ? version : "", sizeof v);
    if (!v[0]) {                        // the newest: looked up first
        cJSON *o = look();
        take();
        bool newer = checked.newer;
        strlcpy(v, checked.newest, sizeof v);
        give();
        cJSON_Delete(o);
        if (!o) return;
        if (!newer) {
            snprintf(message, sizeof message, "No release is newer than %s %s", release_word(), current);
            note_last(v, by_itself, false, message);
            return;
        }
    }
    take();
    busy = "installing";
    give();
    snprintf(t, sizeof t, "%lld %d %s %s", (long long)segap_time_ms(), by_itself, current, v);
    segap_secret_set(LAST, t);          // before the start: the restart may come at any time
    snprintf(message, sizeof message, "Loading %s %s from GitHub", release_word(), v);
    note_last(v, by_itself, true, message);
    esp_err_t e = ESP_OK;
    segap_why_t why = { "" };
    cJSON *r = release_upgrade(v, LOAD_MS, &e, &why);
    cJSON_Delete(r);
    take();
    busy = NULL;
    give();
    if (r) {
        segap_log(ESP_LOG_WARN, SEGAP_LOG_AGENT, "Installs %s %s from GitHub%s, instead of %s", release_word(), v, by_itself ? " by itself (esp32.update.auto)" : "", current);
        return;
    }
    segap_secret_set(LAST, NULL);
    note_last(v, by_itself, false, why.text);
    segap_log(ESP_LOG_WARN, SEGAP_LOG_AGENT, "%s %s is not installed: %s", release_word(), v, why.text);
}

// May it install by itself now? Only online, not on trial, not in safe mode, while nothing else is loaded.
static bool may_now(void) {
    segap_update_status_t u;
    segap_uplink_t up;
    segap_update_status(&u);
    return segap_net_current(&up) && !u.trial && segap_safe_mode() == SEGAP_SAFE_NO && u.state != SEGAP_UPDATE_LOADING && u.state != SEGAP_UPDATE_READY;
}

static bool in_window(void) {
    int64_t t = segap_time_ms();
    if (t <= 0) return cfg.from < 0;    // without a clock only "any time" holds
    segap_location_t l;
    bool place = segap_location(&l);
    return upd_in_window(cfg.from, cfg.to, upd_local_minute(t, place, place ? l.lon : 0));
}

static void by_itself(void) {
    take();
    bool on = cfg.by == SEGAP_AUTO_GITHUB, due = on && next_look && now_ms() >= next_look, waiting = on && pending[0];
    bool pre = cfg.pre;
    char v[21];
    strlcpy(v, pending, sizeof v);
    give();
    if (!on || (!due && !waiting) || !may_now()) return;
    if (waiting && !due) {
        if (!in_window()) return;
        take();
        pending[0] = 0;
        give();
        install(v, true);
        return;
    }
    take();
    next_look = upd_next_ms(now_ms(), false, cfg.check_h, esp_random());
    give();
    cJSON *o = look();
    take();
    const cJSON *pick = upd_pick(cJSON_GetObjectItemCaseSensitive(o, "releases"), segap_ident()->version, pre, refused);
    strlcpy(pending, ag_json_str(pick, "version"), sizeof pending);
    strlcpy(v, pending, sizeof v);
    give();
    cJSON_Delete(o);
    if (!v[0] || !in_window()) return;
    take();
    pending[0] = 0;
    give();
    install(v, true);
}

static void release_task(void *arg) {
    read_records();
    read_plan();
    for (;;) {
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(60000));
        if (atomic_exchange(&flags, 0) & F_PLAN) read_plan();
        take();
        job_t j = job;
        char v[21];
        strlcpy(v, job_version, sizeof v);
        job = JOB_NONE;
        give();
        if (j == JOB_CHECK) cJSON_Delete(look());
        else if (j == JOB_INSTALL) install(v, false);
        else by_itself();
    }
}

static void on_event(const segap_event_info_t *e, void *arg) {
    if (e->id == SEGAP_EVENT_CONFIG) { atomic_fetch_or(&flags, F_PLAN); xTaskNotifyGive(task); }
}

esp_err_t updates_start(void) {
    if (!release_possible()) return ESP_OK;         // a firmware without releases: nothing here runs
    lock = xSemaphoreCreateMutex();
    if (!lock) return ESP_ERR_NO_MEM;
    if (xTaskCreateWithCaps(release_task, "sg_release", 12288, NULL, 3, &task, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) != pdPASS) return ESP_ERR_NO_MEM;
    return segap_listen(on_event, NULL);
}

// ---------------------------------------------------------------- segap/agent.h

static esp_err_t order(job_t j, const char *version, segap_why_t *why) {
    if (!release_possible() || !task) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This firmware has no releases on GitHub");
    if (version && *version && !release_version_ok(version)) return segap_fail(why, ESP_ERR_INVALID_ARG, "version must look like 0.2.0-1");
    segap_update_status_t u;
    segap_update_status(&u);
    if (j == JOB_INSTALL && u.trial) return segap_fail(why, ESP_ERR_INVALID_STATE, "The running firmware is new and still on trial, try again in a few minutes");
    esp_err_t e = ESP_OK;
    take();
    if (busy || job != JOB_NONE || u.state == SEGAP_UPDATE_LOADING || u.state == SEGAP_UPDATE_READY) e = segap_fail(why, ESP_ERR_INVALID_STATE, "An update or a look at the releases is under way already");
    else {
        job = j;
        strlcpy(job_version, version ? version : "", sizeof job_version);
        busy = j == JOB_CHECK ? "checking" : "installing";      // until the task takes it
    }
    give();
    if (e == ESP_OK) xTaskNotifyGive(task);
    return e;
}

esp_err_t segap_release_check(segap_why_t *why) { return order(JOB_CHECK, NULL, why); }
esp_err_t segap_release_install(const char *version, segap_why_t *why) { return order(JOB_INSTALL, version, why); }

static const char *const autos[] = { "off", "github", "server" };

static void add_time(cJSON *o, const char *key, int64_t ms) { if (ms > 0) cJSON_AddNumberToObject(o, key, (double)ms); else cJSON_AddNullToObject(o, key); }
static void add_text(cJSON *o, const char *key, const char *t) { if (t && *t) cJSON_AddStringToObject(o, key, t); else cJSON_AddNullToObject(o, key); }

void segap_release_status(cJSON *u) {
    const segap_ident_t *id = segap_ident();
    if (!release_possible()) cJSON_AddNullToObject(u, "source");
    else {
        cJSON *s = cJSON_AddObjectToObject(u, "source");
        cJSON_AddStringToObject(s, "repo", id->release_repo);
        cJSON_AddStringToObject(s, "tag", id->release_tag);
        cJSON_AddStringToObject(s, "asset", id->release_asset);
    }
    if (!lock) {                        // no release source: what the configuration says, and nothing else
        segap_plan_t *p = segap_plan_get();
        cJSON_AddStringToObject(u, "auto", autos[p && p->update.by <= 2 ? p->update.by : 0]);
        segap_plan_free(p);
        cJSON_AddNullToObject(u, "busy");
        cJSON_AddNullToObject(u, "checked");
        cJSON_AddNullToObject(u, "last");
        cJSON_AddNullToObject(u, "nextCheckS");
        cJSON_AddArrayToObject(u, "refused");
        return;
    }
    take();
    cJSON_AddStringToObject(u, "auto", autos[cfg.by >= 0 && cfg.by <= 2 ? cfg.by : 0]);
    cJSON_AddNumberToObject(u, "checkH", cfg.check_h);
    if (cfg.from >= 0) {
        char a[12], b[12];
        snprintf(a, sizeof a, "%02u:%02u", (unsigned)cfg.from / 60 % 24, (unsigned)cfg.from % 60);
        snprintf(b, sizeof b, "%02u:%02u", (unsigned)cfg.to / 60 % 24, (unsigned)cfg.to % 60);
        cJSON *w = cJSON_AddObjectToObject(u, "window");
        cJSON_AddStringToObject(w, "from", a);
        cJSON_AddStringToObject(w, "to", b);
    } else cJSON_AddNullToObject(u, "window");
    cJSON_AddBoolToObject(u, "pre", cfg.pre);
    add_text(u, "busy", busy);
    if (checked.any) {
        cJSON *c = cJSON_AddObjectToObject(u, "checked");
        add_time(c, "atMs", checked.at);
        add_text(c, "newest", checked.newest);
        cJSON_AddBoolToObject(c, "newer", checked.newer);
        add_text(c, "name", checked.name);
        add_text(c, "url", checked.url);
        cJSON_AddBoolToObject(c, "prerelease", checked.pre);
        add_text(c, "error", checked.error);
    } else cJSON_AddNullToObject(u, "checked");
    if (last.any) {
        cJSON *l = cJSON_AddObjectToObject(u, "last");
        add_time(l, "atMs", last.at);
        cJSON_AddStringToObject(l, "version", last.version);
        cJSON_AddBoolToObject(l, "ok", last.ok);
        cJSON_AddBoolToObject(l, "auto", last.by_itself);
        cJSON_AddStringToObject(l, "message", last.message);
    } else cJSON_AddNullToObject(u, "last");
    int64_t left = next_look ? next_look - now_ms() : -1;
    if (cfg.by == SEGAP_AUTO_GITHUB && left >= 0) cJSON_AddNumberToObject(u, "nextCheckS", (double)(left / 1000)); else cJSON_AddNullToObject(u, "nextCheckS");
    add_text(u, "pending", pending);
    cJSON *r = cJSON_AddArrayToObject(u, "refused");
    char list[UPD_REFUSED], *save = NULL;
    strlcpy(list, refused, sizeof list);
    give();
    for (char *w = strtok_r(list, " ", &save); w; w = strtok_r(NULL, " ", &save)) cJSON_AddItemToArray(r, cJSON_CreateString(w));
}
