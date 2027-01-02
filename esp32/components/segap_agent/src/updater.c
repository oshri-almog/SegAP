// Finds updates and installs them, by hand or by itself: see segap/update.h and updater.h. When and what: updater_rules.c. Where the releases'
// files are: release.c. Writing, the trial and the way back: segap/update.h.
// One thing at a time, the job. The task sg_updates carries it out and writes everything that is kept in flash; an image from the server is
// written in the agent's task that brings it. Everybody else only asks. Tested on a PC (test/test_updater.c).
#include "updater.h"
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "blob.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/task.h"
#include "proto.h"
#include "release.h"
#include "segap_int.h"
#include "text.h"
#include "updater_rules.h"

// Secret store
#define LAST    "upd.last"          // the last installation, JSON
#define NEVER   "upd.never"         // versions that came back
#define SWITCH  "upd.server"        // "1": firmware from the management server is allowed
#define ZONE    "upd.zone"          // the server's utcOffsetMin
#define DAY     "upd.day"           // the day of the last automatic look

#define TURN_MS         1000
#define GITHUB_MS       30000       // for one answer
#define SERVER_MS       30000       // for its offer
#define IMAGE_MS        (15 * 60000)
#define FOLLOW_MS       (10 * 60000)    // the radio's file after a firmware that came by itself
#define RADIO_MS        (10 * 60000)    // after the start: by then the radio has said what it runs
#define AGAIN_MS        10000       // between two looks at one source
#define BUILD_AT        68          // radio_image_t.build
#define SHOWN           12          // releases

static const char *const source_words[] = { "file", "github", "server" }, *const what_words[] = { "device", "radio" };
#define SOURCE(x) source_words[x]
#define WHAT(x) what_words[x]

typedef enum {
    IDLE,
    ASKED,          // the task hasn't begun yet
    LOOKING,        // the offer of the server is awaited, or GitHub is asked
    WANTED,         // the server's image is awaited
    WRITING,        // and written, in the task that brought it
    LOADING,        // from GitHub, by segap_update_fetch
} phase_t;

static struct {
    phase_t phase;
    bool install, automatic, by_server, told;   // install: else only a look; told: "updates.wanted" is sent
    segap_from_t from;
    segap_fw_t what;
    char version[21];
    uint32_t build, size;
    char sha256[65], fail[161];                 // fail: of the job that is over
    int64_t until;
} job;

typedef struct {                    // the last installation, whoever started it
    bool there, open;               // open: how it ended shows only after the restart, or after the trial
    bool written;                   // the restart was next
    bool ok, automatic;
    int64_t at;                     // ms since 1970, 0 = the clock wasn't set
    segap_fw_t what;
    segap_from_t from;
    char a[21], b[21];              // versions; of the radio's files the builds
    char message[161];
} last_t;

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;    // for everything here; never held while calling another component
static last_t last;
static struct { uint8_t mode, hour; bool test; } cfg = { .hour = 4 };       // the plan's `update`
static char never[RULES_NEVER];
static int32_t offset = RULES_NO_OFFSET, looked = -1;       // the server's zone; the day of the last automatic look
static uint32_t seed;
static struct { bool connected, features, seen, look, answered, chip_told; } srv;       // seen: it has been connected since the start; look: ask for the offer
static struct {
    struct { char version[21], sha256[65], notes[401]; uint32_t size; bool test; } device;      // version "" = none
    struct { char version[20], sha256[65]; uint32_t size, build; } radio;                       // build 0 = none
    char reason[161];
} offer;
static cJSON *releases;             // of GitHub, NULL = not looked yet
static struct { int64_t at, asked; bool done; char error[161]; } seen[3];   // the last look at each source
static struct { bool zone, allowed, plan; } dirty;
static atomic_bool allowed;
static bool ours;                   // the last change of segap_update_status() was the job's, and is noted already
static atomic_bool unsettled;       // `last` is from before the start, and open

// The task's own
static TaskHandle_t task;
static int64_t follow_at;           // the radio's file is due, 0 = no
static segap_update_status_t known; // as it was at the last look

static void take(void) { pthread_mutex_lock(&lock); }
static void give(void) { pthread_mutex_unlock(&lock); }
static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }
static void wake(void) { if (task) xTaskNotifyGive(task); }
static bool chip_ok(const segap_radio_fw_t *fw) { return segap_board()->radio && fw->chip[0]; }

// ---------------------------------------------------------------- what is kept

// A text from elsewhere, for page and server: no control characters, at most max bytes.
static void clean(char *to, const char *text, size_t max) {
    ag_clip(to, text, max);
    for (char *p = to; *p; p++) if ((unsigned char)*p < ' ' || *p == 127) *p = ' ';
}

static void add_time(cJSON *o, const char *key, int64_t ms) { ag_add_int(o, key, (double)ms, ms > 0); }

static cJSON *last_json(const last_t *l) {
    cJSON *o = cJSON_CreateObject();
    add_time(o, "at", l->at);
    cJSON_AddBoolToObject(o, "ok", l->ok);
    cJSON_AddBoolToObject(o, "automatic", l->automatic);
    cJSON_AddStringToObject(o, "what", WHAT(l->what));
    cJSON_AddStringToObject(o, "source", SOURCE(l->from));
    cJSON_AddStringToObject(o, "from", l->a);
    cJSON_AddStringToObject(o, "to", l->b);
    cJSON_AddStringToObject(o, "message", l->message);
    return o;
}

static void keep_last(const last_t *l) {
    cJSON *o = last_json(l);
    cJSON_AddBoolToObject(o, "open", l->open);
    cJSON_AddBoolToObject(o, "written", l->written);
    char *t = cJSON_PrintUnformatted(o);
    if (t && strlen(t) > 512) {                 // quotes take twice the room
        free(t);
        cJSON_ReplaceItemInObjectCaseSensitive(o, "message", cJSON_CreateString("It failed"));
        t = cJSON_PrintUnformatted(o);
    }
    if (t) segap_secret_set(LAST, t);
    free(t);
    cJSON_Delete(o);
}

static void read_last(void) {
    char t[513];
    cJSON *o = segap_secret_get(LAST, t, sizeof t) == ESP_OK ? cJSON_Parse(t) : NULL;
    const cJSON *at = cJSON_GetObjectItemCaseSensitive(o, "at");
    if (!cJSON_IsObject(o)) { cJSON_Delete(o); return; }
#define YES(key) cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(o, key))
    last = (last_t){ .there = true, .open = YES("open"), .written = YES("written"), .ok = YES("ok"), .automatic = YES("automatic"),
                     .at = cJSON_IsNumber(at) ? (int64_t)at->valuedouble : 0 };
    const char *from = ag_json_str(o, "source");
    last.what = *ag_json_str(o, "what") == 'r' ? SEGAP_FW_RADIO : SEGAP_FW_DEVICE;
    last.from = *from == 'g' ? SEGAP_FROM_GITHUB : *from == 's' ? SEGAP_FROM_SERVER : SEGAP_FROM_FILE;
    ag_clip(last.a, ag_json_str(o, "from"), 20);
    ag_clip(last.b, ag_json_str(o, "to"), 20);
    ag_clip(last.message, ag_json_str(o, "message"), 160);
    cJSON_Delete(o);
}

static void set_last(const last_t *l) {
    take();
    last = *l;
    give();
    keep_last(l);
}

static void end_last(bool ok, const char *message) {
    take();
    last_t l = last;
    give();
    l.open = false;
    l.ok = ok;
    clean(l.message, message, 160);
    set_last(&l);
    segap_log(ok ? ESP_LOG_INFO : ESP_LOG_WARN, SEGAP_LOG_AGENT, "Update of the %s from %s to %s: %s", WHAT(l.what), l.a, l.b, ok ? "done" : l.message);
}

static void give_up(const char *version, bool up) {
    take();
    bool was = rules_never_has(never, version);
    if (up) rules_never_add(never, version);
    else rules_never_remove(never, version);
    char t[RULES_NEVER];
    strcpy(t, never);
    bool is = rules_never_has(never, version);
    give();
    if (is != was) segap_secret_set(NEVER, t);
}

static last_t new_last(segap_from_t from, segap_fw_t what, const char *version, uint32_t build, bool automatic) {
    last_t l = { .there = true, .open = true, .automatic = automatic, .at = segap_time_ms(), .what = what, .from = from };
    if (what == SEGAP_FW_RADIO) {
        segap_radio_fw_t fw;
        segap_radio_fw(&fw);
        snprintf(l.a, sizeof l.a, "%u", (unsigned)fw.running);
        if (build) snprintf(l.b, sizeof l.b, "%u", (unsigned)build);
    } else {
        snprintf(l.a, sizeof l.a, "%s", segap_ident()->version);
        snprintf(l.b, sizeof l.b, "%.20s", version);
    }
    return l;
}

// An installation begins: noted before the restart can come.
static void begin_last(segap_from_t from, segap_fw_t what, const char *version, uint32_t build, bool automatic) {
    last_t l = new_last(from, what, version, build, automatic);
    atomic_store(&unsettled, false);
    set_last(&l);
}

static void note_written(void) {
    take();
    last_t l = last;
    give();
    if (!l.open || l.written) return;
    l.written = true;
    set_last(&l);
    if (l.what == SEGAP_FW_DEVICE && !l.automatic) give_up(l.b, false);      // somebody wants it: it gets another try
}

// ---------------------------------------------------------------- the job

static void end_job(const char *fail) {
    take();
    ours |= job.phase == WRITING || job.phase == LOADING;
    clean(job.fail, fail ? fail : "", 160);
    job.phase = IDLE;
    give();
    if (fail) segap_log(ESP_LOG_WARN, SEGAP_LOG_AGENT, "Update from %s: %s", SOURCE(job.from), fail);
}

// An installation failed before anything was written.
static void fail_install(const char *why) {
    last_t l = new_last(job.from, job.what, job.version, job.build, job.automatic);
    l.open = false;
    clean(l.message, why, 160);
    atomic_store(&unsettled, false);
    set_last(&l);
    end_job(why);
}

static void saw(segap_from_t from, const char *error) {
    int64_t at = segap_time_ms();
    take();
    seen[from].done = true;
    seen[from].at = at;
    clean(seen[from].error, error ? error : "", 160);
    give();
}

// What the automatic update has to ask before it starts anything.
static const char *blocked(void) {
    segap_update_status_t u;
    segap_uplink_t up;
    segap_agent_status_t a;
    segap_update_status(&u);
    segap_agent_status(&a);
    rules_state_t s = { .allowed = segap_updates_server_allowed(), .enrolled = a.enrolled, .safe = segap_safe_mode() != SEGAP_SAFE_NO, .trial = u.trial,
        .loading = u.state == SEGAP_UPDATE_LOADING || u.state == SEGAP_UPDATE_READY, .change = segap_cfg_trial_left() || segap_cfg_steps(),
        .clock = segap_time_ms() > 0, .internet = segap_net_current(&up) && up.internet == 1 };
    take();
    s.server = cfg.mode == SEGAP_UPDATE_FROM_SERVER;
    s.connected = srv.connected;
    s.cant = !srv.features;
    bool off = cfg.mode == SEGAP_UPDATE_BY_HAND;
    give();
    return off ? NULL : rules_blocked(&s);
}

// ---------------------------------------------------------------- GitHub

static bool look_github(segap_why_t *why) {
    esp_err_t e = ESP_OK;
    cJSON *list = release_all(RELEASE_OWN, GITHUB_MS, &e, why);
    if (list) while (cJSON_GetArraySize(list) > SHOWN) cJSON_DeleteItemFromArray(list, SHOWN);
    if (list) {
        take();
        cJSON *old = releases;
        releases = list;
        give();
        cJSON_Delete(old);
    }
    saw(SEGAP_FROM_GITHUB, list ? NULL : why->text);
    return list != NULL;
}

// A release that has nothing for this board. It is shown, but never called newer.
static bool no_image(const cJSON *r) { return cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(r, "image")); }

// The newest release of the list that is older than `below` and may be taken. any: for the radio, every version, also an older one. False: no more.
static bool next_release(const cJSON *list, const char *below, bool any, bool tests, char version[21]) {
    rules_version_t v[SHOWN];
    int n = 0, at = -1;
    const cJSON *r;
    take();
    cJSON_ArrayForEach(r, list) if (n < SHOWN && (any || !no_image(r))) v[n++] = (rules_version_t){ ag_json_str(r, "version"), cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(r, "prerelease")) };
    if (!any) at = rules_pick(v, n, segap_ident()->version, tests, never, *below ? below : NULL);
    else for (int i = 0; i < n && at < 0; i++) if ((tests || !v[i].test) && (!*below || release_compare(v[i].version, below) < 0)) at = i;    // newest first
    if (at >= 0) strcpy(version, v[at].version);
    give();
    return at >= 0;
}

typedef struct { char url[RELEASE_URL], sum[65]; } file_t;

// The newest version that has an image for this board. ESP_ERR_NOT_FOUND: nothing newer.
static esp_err_t find_device(file_t *f, segap_why_t *why) {
    char version[21] = "";
    while (next_release(releases, version, false, cfg.test, version)) {
        esp_err_t e = release_image(version, GITHUB_MS, f->url, f->sum, why);
        if (e == ESP_ERR_NOT_FOUND) continue;       // that one isn't for this board
        take();
        strcpy(job.version, version);
        give();
        return e;
    }
    return segap_fail(why, ESP_ERR_NOT_FOUND, "There is no newer version");
}

// *no: why the first file that was found isn't for the radio.
static esp_err_t try_radio(release_where_t where, const char *version, const segap_radio_fw_t *fw, file_t *f, const char **no, segap_why_t *why) {
    uint32_t build;
    esp_err_t e = release_radio(where, version, fw->chip, GITHUB_MS, &build, f->url, f->sum, why);
    if (e != ESP_OK) return e;
    const char *unfit = rules_radio(build, fw->running, fw->wanted, fw->stored, fw->problem[0]);
    if (unfit && !*no) *no = unfit;
    if (unfit) return ESP_ERR_NOT_FOUND;
    take();
    job.build = build;
    give();
    return ESP_OK;
}

// The release of the running version first: both files were made for each other. Then SegAP's, whatever firmware this is: a file for the radio
// fits every project.
static esp_err_t find_radio(file_t *f, segap_why_t *why) {
    const char *mine = segap_ident()->version, *no = NULL;
    char version[21] = "";
    segap_radio_fw_t fw;
    segap_radio_fw(&fw);
    bool own = release_possible() && release_version_ok(mine), segap = release_is_segap();
    esp_err_t e = own ? try_radio(RELEASE_OWN, mine, &fw, f, &no, why) : ESP_ERR_NOT_FOUND;
    if (e != ESP_ERR_NOT_FOUND) return e;
    cJSON *others = segap ? NULL : release_all(RELEASE_SEGAP, GITHUB_MS, &e, why);      // not shown: they aren't this firmware's
    if (segap ? !releases && !look_github(why) : !others) return ESP_FAIL;              // only this task changes `releases`
    e = ESP_ERR_NOT_FOUND;
    while (e == ESP_ERR_NOT_FOUND && next_release(segap ? releases : others, version, true, !job.automatic || cfg.test, version)) {
        if (!segap || !own || strcmp(version, mine)) e = try_radio(RELEASE_SEGAP, version, &fw, f, &no, why);
    }
    cJSON_Delete(others);
    return e != ESP_ERR_NOT_FOUND ? e : segap_fail(why, ESP_ERR_NOT_FOUND, "%s", no ? no : "No release has firmware for this radio");
}

static void load_github(const file_t *f) {
    segap_why_t why = { "" };
    const char *no = job.automatic ? blocked() : NULL;      // looking took its time
    if (no) { end_job(no); return; }
    begin_last(job.from, job.what, job.version, job.build, job.automatic);
    esp_err_t e = job.what == SEGAP_FW_RADIO ? segap_update_fetch_radio(f->url, job.build, f->sum, &why) : segap_update_fetch(f->url, job.version, f->sum, &why);
    if (e != ESP_OK) {
        end_last(false, why.text);
        end_job(why.text);
        return;
    }
    take();
    job.phase = LOADING;
    give();
}

static void set_what(segap_fw_t what) {
    take();
    job.what = what;
    give();
}

static void run_github(void) {
    segap_why_t why = { "" };
    file_t f;
    esp_err_t e = ESP_OK;
    bool radio = job.what == SEGAP_FW_RADIO, named = job.version[0];
    take();
    job.phase = LOOKING;
    give();
    if (!job.install || (!radio && !named && release_possible())) {
        if (!look_github(&why)) {
            if (job.install) fail_install(why.text);
            else end_job(NULL);                     // the source's own error says it
            return;
        }
        if (!job.install) { end_job(NULL); return; }
    }
    if (!radio) {
        e = named ? release_image(job.version, GITHUB_MS, f.url, f.sum, &why) : release_possible() ? find_device(&f, &why) : ESP_ERR_NOT_FOUND;
        if (job.automatic && e == ESP_ERR_NOT_FOUND) {          // no newer firmware: perhaps the radio needs some
            segap_radio_fw_t fw;
            segap_radio_fw(&fw);
            if (!fw.possible || !fw.needed) { end_job(NULL); return; }
            radio = true;
            set_what(SEGAP_FW_RADIO);
        }
    }
    if (radio) e = find_radio(&f, &why);
    if (e == ESP_OK) load_github(&f);
    else if (job.automatic && e == ESP_ERR_NOT_FOUND) end_job(NULL);
    else fail_install(why.text);
}

// ---------------------------------------------------------------- the management server

static void want(const char *sha256, uint32_t size) {
    take();
    strcpy(job.sha256, sha256);
    job.size = size;
    job.until = now_ms() + IMAGE_MS;
    job.told = false;
    job.phase = WANTED;
    give();
}

static void choose_server(void) {
    segap_radio_fw_t fw;
    segap_radio_fw(&fw);
    char why[161] = "";
    take();
    typeof(offer) o = offer;
    bool takes = rules_takes(o.device.version, o.device.test, segap_ident()->version, cfg.test, never);
    give();
    bool radio = job.what == SEGAP_FW_RADIO;
    if (job.automatic && !radio && !takes) {
        if (!fw.possible || !fw.needed) { end_job(NULL); return; }
        radio = true;
        set_what(SEGAP_FW_RADIO);
    }
    if (radio) {
        const char *no = o.radio.build ? rules_radio(o.radio.build, fw.running, fw.wanted, fw.stored, fw.problem[0]) : "The management server has no firmware for this radio";
        if (no && job.automatic) end_job(NULL);
        else if (no) fail_install(no);
        else {
            take();
            job.build = o.radio.build;
            give();
            want(o.radio.sha256, o.radio.size);
        }
        return;
    }
    if (!o.device.version[0]) strcpy(why, o.reason[0] ? o.reason : "The management server has no firmware for this device");
    else if (job.version[0] && strcmp(job.version, o.device.version)) snprintf(why, sizeof why, "The management server offers %s now", o.device.version);
    else if (!strcmp(o.device.version, segap_ident()->version)) snprintf(why, sizeof why, "SegAP %s is installed already", o.device.version);
    if (why[0]) { fail_install(why); return; }
    take();
    strcpy(job.version, o.device.version);
    give();
    want(o.device.sha256, o.device.size);
}

static void run_server(int64_t now) {
    take();
    bool first = job.phase == ASKED, there = offer.device.version[0] || offer.radio.build, answered = srv.answered;
    bool ask = first && (!job.install || job.automatic || !there);
    if (ask) {
        job.phase = LOOKING;
        job.until = now + SERVER_MS;
        srv.look = true;
        srv.answered = false;
    }
    give();
    if (ask) return;
    if (!first && !answered) {
        if (now < job.until) return;
        static const char silent[] = "The management server didn't answer";
        saw(SEGAP_FROM_SERVER, silent);
        if (job.install) fail_install(silent);
        else end_job(NULL);
    } else if (job.install) choose_server();
    else end_job(NULL);
}

// The server's requests

void updater_session(bool connected, bool features) {
    take();
    srv.connected = connected;
    srv.features = connected ? features : srv.features;
    srv.seen |= connected;
    srv.look = connected && features;
    srv.answered = false;               // a new connection: the server knows what it offers only after the next look
    job.told = false;                   // what was under way may be lost
    give();
    wake();
}

static cJSON *look_data(void) {
    char board[40];
    segap_radio_fw_t fw;
    release_board(board);
    segap_radio_fw(&fw);
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "board", board);
    cJSON_AddStringToObject(o, "project", release_project());
    cJSON_AddStringToObject(o, "version", segap_ident()->version);
    cJSON_AddBoolToObject(o, "test", cfg.test);
    if (chip_ok(&fw)) {
        cJSON *r = cJSON_AddObjectToObject(o, "radio");
        cJSON_AddStringToObject(r, "chip", fw.chip);
        cJSON_AddNumberToObject(r, "build", fw.running);
        cJSON_AddNumberToObject(r, "wanted", fw.wanted);
    } else cJSON_AddNullToObject(o, "radio");
    take();
    srv.chip_told = chip_ok(&fw);
    give();
    return o;
}

bool updater_event(char kind[32], cJSON **data) {
    take();
    bool can = srv.connected && srv.features, look = can && srv.look;
    bool image = can && !look && srv.answered && job.phase == WANTED && !job.told;
    if (look) srv.look = false;
    if (image) {
        job.told = true;
        strcpy(kind, "updates.wanted");
        *data = cJSON_CreateObject();
        cJSON_AddStringToObject(*data, "what", WHAT(job.what));
        cJSON_AddStringToObject(*data, "sha256", job.sha256);
        cJSON_AddBoolToObject(*data, "automatic", job.automatic);
    }
    give();
    if (look) {
        strcpy(kind, "updates.look");
        *data = look_data();
    }
    return look || image;
}

static bool sum_and_size(const cJSON *o, char sha256[65], uint32_t *size, segap_why_t *why) {
    int n;
    const char *s = ag_json_str(o, "sha256");
    if (!ag_hex_ok(s, 64)) return segap_fail(why, ESP_ERR_INVALID_ARG, "sha256 must be 64 lowercase hex digits") == ESP_OK;
    if (!ag_arg_int(o, "size", 1, BLOB_SIZE_MAX, 0, &n, why)) return false;
    strcpy(sha256, s);
    *size = (uint32_t)n;
    return true;
}

static bool read_offer(const cJSON *args, typeof(offer) *o, segap_why_t *why) {
    const cJSON *d = cJSON_GetObjectItemCaseSensitive(args, "device"), *r = cJSON_GetObjectItemCaseSensitive(args, "radio");
    int build;
    clean(o->reason, ag_json_str(args, "reason"), 160);
    if (cJSON_IsObject(d)) {
        const char *v = ag_json_str(d, "version");
        if (!release_version_ok(v)) return segap_fail(why, ESP_ERR_INVALID_ARG, "version must look like 0.4.1-1") == ESP_OK;
        if (!sum_and_size(d, o->device.sha256, &o->device.size, why)) return false;
        strcpy(o->device.version, v);
        o->device.test = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(d, "test"));
        clean(o->device.notes, ag_json_str(d, "notes"), 400);
    }
    if (cJSON_IsObject(r)) {
        const char *v = ag_json_str(r, "version");
        if (!ag_id_ok(v, 19, ".-")) return segap_fail(why, ESP_ERR_INVALID_ARG, "the radio's version must look like 2.13.1") == ESP_OK;
        if (!ag_arg_int(r, "build", 1, 65535, 0, &build, why) || !sum_and_size(r, o->radio.sha256, &o->radio.size, why)) return false;
        strcpy(o->radio.version, v);
        o->radio.build = (uint32_t)build;
    }
    return true;
}

cJSON *updater_offer(const cJSON *args, esp_err_t *e, segap_why_t *why) {
    typeof(offer) *o = calloc(1, sizeof *o);
    const cJSON *zone = cJSON_GetObjectItemCaseSensitive(args, "utcOffsetMin");
    if (!o || !read_offer(args, o, why)) {
        *e = o ? ESP_ERR_INVALID_ARG : segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
        free(o);
        return NULL;
    }
    saw(SEGAP_FROM_SERVER, NULL);
    take();
    offer = *o;
    srv.answered = true;
    if (cJSON_IsNumber(zone) && zone->valuedouble >= -720 && zone->valuedouble <= 840 && offset != (int32_t)zone->valuedouble) {
        offset = (int32_t)zone->valuedouble;
        dirty.zone = true;
    }
    give();
    free(o);
    wake();
    return cJSON_CreateObject();
}

// Writes the image; then the device restarts.
static esp_err_t write_image(const char *id, int size, segap_why_t *why) {
    blob_t *b = blob_take(id, why);
    if (!b) return ESP_ERR_INVALID_ARG;
    size_t n;
    const char *sum;
    const uint8_t *p = blob_data(b, &n, &sum);
    bool radio = job.what == SEGAP_FW_RADIO;
    esp_err_t e = ESP_ERR_INVALID_ARG;
    if (n != (size_t)size || strcmp(sum, job.sha256)) segap_fail(why, e, "The image is held with another size or SHA-256");
    else if (radio && (n < BUILD_AT + 4 || (p[BUILD_AT] | p[BUILD_AT + 1] << 8 | (uint32_t)p[BUILD_AT + 2] << 16 | (uint32_t)p[BUILD_AT + 3] << 24) != job.build))
        segap_fail(why, e, "The file holds another firmware than the one offered");
    else if (radio || release_holds(p, n, job.version, why)) {
        segap_log(ESP_LOG_WARN, SEGAP_LOG_AGENT, "Firmware for the %s from the management server, SHA-256 %.16s...", WHAT(job.what), sum);
        e = radio ? segap_update_radio(p, n, sum, why) : segap_update_image(p, n, sum, 0, why);
    }
    blob_release(b);
    return e;
}

cJSON *updater_image(const cJSON *args, esp_err_t *e, segap_why_t *why) {
    const char *what = ag_json_str(args, "what"), *error = ag_json_str(args, "error"), *sha256 = ag_json_str(args, "sha256"), *id;
    int size;
    take();
    bool mine = job.phase == WANTED && !strcmp(what, WHAT(job.what)) && (*error || !strcmp(sha256, job.sha256)) && now_ms() < job.until;
    if (mine) job.phase = WRITING;
    give();
    if (!mine) {
        *e = segap_fail(why, ESP_ERR_NOT_ALLOWED, "This device hasn't asked for that firmware");
        return NULL;
    }
    if (*error) {
        fail_install(error);
        return cJSON_CreateObject();
    }
    const char *no = job.automatic ? blocked() : NULL;
    bool alone = job.automatic || job.by_server;            // nobody at the device wants it
    *e = ESP_ERR_INVALID_ARG;
    if (alone && !segap_updates_server_allowed()) *e = segap_fail(why, ESP_ERR_NOT_ALLOWED, "Firmware from the management server is not allowed on this device's own page");
    else if (no) *e = segap_fail(why, ESP_ERR_INVALID_STATE, "%s", no);
    else if (ag_arg_text(args, "blobId", 64, &id, why) && ag_arg_int(args, "size", 1, BLOB_SIZE_MAX, 0, &size, why)) {
        begin_last(job.from, job.what, job.version, job.build, job.automatic);      // before the start: the restart may come at any time
        *e = write_image(id, size, why);
        if (*e != ESP_OK) end_last(false, why->text);
    } else no = why->text;
    if (*e != ESP_OK) {
        end_job(why->text);
        return NULL;
    }
    note_written();
    esp_err_t gone = ESP_OK;
    cJSON_Delete(blob_drop(args, &gone, why));      // 2 MB less until the restart
    return cJSON_CreateObject();                    // the phase stays: nothing else begins before the restart
}

void updater_forget(void) {
    take();
    memset(&srv, 0, sizeof srv);
    memset(&offer, 0, sizeof offer);
    memset(&seen[SEGAP_FROM_SERVER], 0, sizeof seen[0]);
    atomic_store(&allowed, false);
    dirty.allowed = true;
    if (job.from == SEGAP_FROM_SERVER && (job.phase == ASKED || job.phase == LOOKING || job.phase == WANTED)) {
        job.phase = IDLE;
        job.fail[0] = 0;
    }
    give();
    wake();
}

// ---------------------------------------------------------------- the task

static void read_plan(void) {
    segap_plan_t *p = segap_plan_get();
    take();
    if (p) {
        srv.look |= srv.connected && srv.features && cfg.test != p->update.test;      // it offers by that
        cfg.mode = p->update.mode;
        cfg.hour = p->update.hour;
        cfg.test = p->update.test;
    }
    dirty.plan = !p;
    give();
    segap_plan_free(p);
}

static void keep(void) {
    char t[12];
    take();
    typeof(dirty) d = dirty;
    dirty.zone = dirty.allowed = false;
    snprintf(t, sizeof t, "%d", (int)offset);
    bool on = atomic_load(&allowed);
    give();
    if (d.zone) segap_secret_set(ZONE, t);
    if (d.allowed) segap_secret_set(SWITCH, on ? "1" : NULL);
    if (d.plan) read_plan();
}

// How the installation before the last restart ended.
static void settle(int64_t now) {
    segap_update_status_t u;
    segap_radio_fw_t fw;
    char t[160];
    const char *mine = segap_ident()->version;
    if (!unsettled) return;
    take();
    last_t l = last;
    give();
    if (l.what == SEGAP_FW_RADIO) {
        segap_radio_fw(&fw);
        uint32_t build = strtoul(l.b, NULL, 10);
        bool says = fw.version[0];
        if (says && fw.running == build) end_last(true, "");
        else if (fw.problem[0]) end_last(false, fw.problem);
        else if (says && fw.stored != build) end_last(false, "It was interrupted by a restart");
        else if (now < RADIO_MS) return;
        else end_last(false, "The radio did not take it");
    } else {
        segap_update_status(&u);
        bool runs = !strcmp(mine, l.b), back = u.rolled_back[0] && (!runs || !strcmp(l.a, l.b)), ok = runs && !back;
        if (back) snprintf(t, sizeof t, "SegAP %s did not prove itself: %s runs again", l.b, mine);
        else if (ok && u.trial) return;
        else snprintf(t, sizeof t, l.written ? "%s runs again" : "It was interrupted by a restart", mine);
        if (!runs && l.written) give_up(l.b, true);
        end_last(ok, ok ? "" : t);
        if (ok && l.automatic) follow_at = now + FOLLOW_MS;
    }
    unsettled = false;
}

// Updates that somebody else has started: a file on the page, the server's older requests. They count as `last` too.
static void watch(void) {
    segap_update_status_t u;
    segap_update_status(&u);
    bool same = u.state == known.state && u.what == known.what && u.build == known.build && !strcmp(u.version, known.version) && !strcmp(u.message, known.message);
    known = u;
    take();
    phase_t phase = job.phase;
    bool told = phase == IDLE && ours;
    if (told) ours = false;
    else if (phase == IDLE && !same) job.fail[0] = 0;       // there is newer news
    give();
    if (told) return;
    if (phase == LOADING) {
        if (u.state == SEGAP_UPDATE_READY) note_written();
        if (u.state != SEGAP_UPDATE_FAILED) return;
        end_last(false, u.message);
        end_job(u.message);
        take();
        ours = false;
        give();
    } else if (phase != WRITING && !same && (u.state == SEGAP_UPDATE_READY || u.state == SEGAP_UPDATE_FAILED)) {
        begin_last(release_from(u.version), u.what, u.version, u.build, false);
        if (u.state == SEGAP_UPDATE_READY) note_written();
        else end_last(false, u.message);
    }
}

static void start_auto(segap_fw_t what) {
    take();
    if (job.phase == IDLE) {
        memset(&job, 0, sizeof job);
        job.phase = ASKED;
        job.install = job.automatic = true;
        job.from = cfg.mode == SEGAP_UPDATE_FROM_SERVER ? SEGAP_FROM_SERVER : SEGAP_FROM_GITHUB;
        job.what = what;
    }
    give();
}

static int32_t zone(const char **name) {
    segap_location_t l;
    bool there = segap_location(&l);
    take();
    int32_t server = offset;
    give();
    return rules_zone(server, there, there ? l.lon : 0, name);
}

static void automatic(int64_t now) {
    const char *name;
    int64_t time = segap_time_ms();
    int32_t min = zone(&name);
    take();
    bool off = cfg.mode == SEGAP_UPDATE_BY_HAND, free_now = job.phase == IDLE;
    bool due = rules_due(time, min, cfg.hour, seed, looked);
    bool follow = follow_at && now >= follow_at;
    bool same = last.from == (cfg.mode == SEGAP_UPDATE_FROM_SERVER ? SEGAP_FROM_SERVER : SEGAP_FROM_GITHUB);
    give();
    if (off) follow_at = 0;
    if (off || !free_now || !(due || follow) || blocked()) return;
    if (due) {
        int32_t day = rules_day(time, min);
        char t[12];
        take();
        looked = day;
        give();
        snprintf(t, sizeof t, "%d", (int)day);
        segap_secret_set(DAY, t);
        start_auto(SEGAP_FW_DEVICE);
        return;
    }
    segap_radio_fw_t fw;
    segap_radio_fw(&fw);
    follow_at = 0;
    if (same && fw.possible && fw.needed) start_auto(SEGAP_FW_RADIO);
}

static void turn(void) {
    int64_t now = now_ms();
    segap_radio_fw_t fw;
    segap_radio_fw(&fw);
    take();
    srv.look |= srv.connected && srv.features && !srv.chip_told && chip_ok(&fw);      // the radio has started meanwhile
    give();
    keep();
    settle(now);
    watch();
    automatic(now);
    take();
    phase_t phase = job.phase;
    segap_from_t from = job.from;
    bool late = phase == WANTED && now >= job.until;
    if (late) job.phase = LOOKING;      // from here on the image is refused
    give();
    if (late) fail_install("The management server didn't send the firmware");
    else if (from == SEGAP_FROM_SERVER && (phase == ASKED || phase == LOOKING)) run_server(now);
    else if (from == SEGAP_FROM_GITHUB && phase == ASKED) run_github();
}

static void run(void *arg) {
    (void)arg;
    for (;;) {
        turn();
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(TURN_MS));
    }
}

static void heard(const segap_event_info_t *e, void *arg) {
    (void)arg;
    if (e->id != SEGAP_EVENT_CONFIG && e->id != SEGAP_EVENT_UPDATE) return;
    if (e->id == SEGAP_EVENT_CONFIG) {
        take();
        dirty.plan = true;
        give();
    }
    wake();
}

static void load(void) {
    char t[RULES_NEVER];
    segap_update_status_t u;
    segap_update_status(&u);
    read_last();
    unsettled = last.open;
    if (segap_secret_get(NEVER, t, sizeof t) == ESP_OK) strcpy(never, t);
    if (segap_secret_get(SWITCH, t, sizeof t) == ESP_OK) atomic_store(&allowed, !strcmp(t, "1"));
    if (segap_secret_get(ZONE, t, sizeof t) == ESP_OK && rules_offset_ok(atoi(t))) offset = atoi(t);
    if (segap_secret_get(DAY, t, sizeof t) == ESP_OK) looked = atoi(t);
    if (u.rolled_back[0]) give_up(release_version_ok(u.rolled_back) ? u.rolled_back : last.there && last.what == SEGAP_FW_DEVICE ? last.b : "", true);
    if (u.crashed[0]) give_up(u.crashed, true);     // `last` may be about the radio's file by now
    // Somebody has gone back from it by hand: it must not return by itself tomorrow
    const char *mine = segap_ident()->version;
    if (last.there && !last.open && last.ok && last.what == SEGAP_FW_DEVICE && !strcmp(mine, last.a) && strcmp(mine, last.b)) give_up(last.b, true);
    seed = esp_random();
    known = u;
}

esp_err_t segap_updates_start(void) {
    load();
    read_plan();
    esp_err_t e = segap_listen(heard, NULL);
    if (e != ESP_OK) return e;
    return xTaskCreateWithCaps(run, "sg_updates", 12288, NULL, 3, &task, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}

// ---------------------------------------------------------------- asked by page, console and server

static esp_err_t server_can(segap_why_t *why) {
    segap_agent_status_t a;
    segap_agent_status(&a);
    take();
    bool connected = srv.connected, features = srv.features;
    give();
    if (connected) return features ? ESP_OK : segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This management server can't hand out firmware: update it first");
    return a.enrolled ? segap_fail(why, ESP_ERR_INVALID_STATE, "There is no connection to the management server") : segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This device has no management server");
}

static esp_err_t start_job(const segap_updates_pick_t *p, bool install, segap_why_t *why) {
    take();
    bool busy = job.phase != IDLE, soon = !install && seen[p->from].asked && now_ms() - seen[p->from].asked < AGAIN_MS;
    if (!busy && !soon) {
        memset(&job, 0, sizeof job);
        job.phase = ASKED;
        job.install = install;
        job.by_server = p->by_server;
        job.from = p->from;
        job.what = p->what;
        strcpy(job.version, p->what == SEGAP_FW_DEVICE ? p->version : "");
        if (!install) seen[p->from].asked = now_ms();
    }
    give();
    if (busy) return segap_fail(why, ESP_ERR_INVALID_STATE, "Something is under way already");
    if (soon) return segap_fail(why, ESP_ERR_INVALID_STATE, "It was looked a moment ago: wait ten seconds");
    wake();
    return ESP_OK;
}

esp_err_t segap_updates_check(segap_from_t from, segap_why_t *why) {
    if (from != SEGAP_FROM_GITHUB && from != SEGAP_FROM_SERVER) return segap_fail(why, ESP_ERR_INVALID_ARG, "source must be github or server");
    if (from == SEGAP_FROM_GITHUB && !release_possible()) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, RELEASE_NONE);
    esp_err_t e = from == SEGAP_FROM_SERVER ? server_can(why) : ESP_OK;
    return e == ESP_OK ? start_job(&(segap_updates_pick_t){ .from = from }, false, why) : e;
}

esp_err_t segap_updates_install(const segap_updates_pick_t *p, segap_why_t *why) {
    segap_update_status_t u;
    segap_radio_fw_t fw;
    if (p->from != SEGAP_FROM_GITHUB && p->from != SEGAP_FROM_SERVER) return segap_fail(why, ESP_ERR_INVALID_ARG, "source must be github or server");
    if (p->what == SEGAP_FW_RADIO) {
        segap_radio_fw(&fw);
        if (!fw.possible) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This device's radio can't be updated");
    } else {
        if (p->version[0] && !release_version_ok(p->version)) return segap_fail(why, ESP_ERR_INVALID_ARG, "version must look like 0.4.1-1");
        if (!strcmp(p->version, segap_ident()->version)) return segap_fail(why, ESP_ERR_INVALID_ARG, "SegAP %s is installed already", p->version);
        if (p->from == SEGAP_FROM_GITHUB && !release_possible()) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, RELEASE_NONE);
    }
    if (p->from == SEGAP_FROM_SERVER) {
        if (p->by_server && !segap_updates_server_allowed()) return segap_fail(why, ESP_ERR_NOT_ALLOWED, "Firmware from the management server is not allowed on this device's own page");
        esp_err_t e = server_can(why);
        if (e != ESP_OK) return e;
    }
    segap_update_status(&u);
    if (u.trial) return segap_fail(why, ESP_ERR_INVALID_STATE, "The running firmware is new and still on trial, try again in a few minutes");
    if (u.state == SEGAP_UPDATE_LOADING || u.state == SEGAP_UPDATE_READY) return segap_fail(why, ESP_ERR_INVALID_STATE, "An update is under way already");
    return start_job(p, true, why);
}

bool segap_updates_server_allowed(void) { return atomic_load(&allowed) || segap_remote_allowed(); }

esp_err_t segap_updates_allow_server(bool on) {
    esp_err_t e = segap_secret_set(SWITCH, on ? "1" : NULL);
    if (e != ESP_OK) return e;
    atomic_store(&allowed, on);
    segap_log(ESP_LOG_WARN, SEGAP_LOG_AGENT, "Firmware from the management server is %s", on ? "allowed" : "not allowed");
    return ESP_OK;
}

// ---------------------------------------------------------------- what is known

// The newest that the automatic update would take, by source. lock held.
static const char *newer(segap_from_t from) {
    const char *mine = segap_ident()->version, *best = "";
    const cJSON *r;
    if (from == SEGAP_FROM_SERVER) return rules_takes(offer.device.version, offer.device.test, mine, cfg.test, never) ? offer.device.version : "";
    cJSON_ArrayForEach(r, releases) {
        const char *v = ag_json_str(r, "version");
        if (!no_image(r) && rules_takes(v, cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(r, "prerelease")), mine, cfg.test, never) && (!*best || release_compare(v, best) > 0)) best = v;
    }
    return best;
}

// Both sources together; with the same version in both the one that automatic updates come from. lock held.
static void add_newer(cJSON *o, bool with_from) {
    const char *g = newer(SEGAP_FROM_GITHUB), *s = newer(SEGAP_FROM_SERVER);
    int c = !*s ? 1 : !*g ? -1 : release_compare(g, s);
    bool server = c < 0 || (!c && cfg.mode == SEGAP_UPDATE_FROM_SERVER);
    const char *v = server ? s : g;
    ag_add_text(o, "newer", v, 20);
    if (with_from) ag_add_text(o, "from", *v ? SOURCE(server ? SEGAP_FROM_SERVER : SEGAP_FROM_GITHUB) : "", 10);
}

static const char *mode_word(void) { return cfg.mode == SEGAP_UPDATE_FROM_GITHUB ? "github" : cfg.mode == SEGAP_UPDATE_FROM_SERVER ? "server" : "off"; }

static cJSON *radio_json(const segap_radio_fw_t *fw, bool all) {
    if (!segap_board()->radio) return cJSON_CreateNull();
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "chip", fw->chip);
    if (all) {
        cJSON_AddStringToObject(o, "version", fw->version);
        cJSON_AddNumberToObject(o, "running", fw->running);
        cJSON_AddNumberToObject(o, "stored", fw->stored);
    } else cJSON_AddNumberToObject(o, "build", fw->running);
    cJSON_AddNumberToObject(o, "wanted", fw->wanted);
    cJSON_AddBoolToObject(o, "needed", fw->needed);
    ag_add_text(o, "problem", fw->problem, 119);
    return o;
}

// lock held
static void add_last(cJSON *o) { cJSON_AddItemToObject(o, "last", last.there && !last.open ? last_json(&last) : cJSON_CreateNull()); }

// lock held
static cJSON *now_json(const segap_update_status_t *u) {
    static const char *const words[] = { "NONE", "LOADING", "READY", "FAILED" };
    bool mine = job.phase != IDLE, writes = job.phase == WRITING || job.phase == LOADING;
    bool failed = !mine && job.fail[0];                 // and nothing has happened since
    cJSON *o = cJSON_CreateObject();
    bool own = mine || failed, shown = writes || !own;      // shown: by the update itself
    segap_from_t from = own ? job.from : u->state == SEGAP_UPDATE_NONE ? SEGAP_FROM_FILE : release_from(u->version);
    cJSON_AddStringToObject(o, "state", failed ? "FAILED" : shown && u->state != SEGAP_UPDATE_NONE ? words[u->state] : !mine ? "NONE" : job.phase == WANTED || writes ? "LOADING" : "CHECKING");
    cJSON_AddStringToObject(o, "what", WHAT(own ? job.what : u->what));
    cJSON_AddStringToObject(o, "source", SOURCE(from));
    cJSON_AddBoolToObject(o, "automatic", own && job.automatic);
    cJSON_AddStringToObject(o, "version", shown && u->version[0] ? u->version : own ? job.version : "");
    cJSON_AddNumberToObject(o, "build", own && job.build ? job.build : shown ? u->build : 0);
    cJSON_AddNumberToObject(o, "done", shown ? u->done : 0);
    cJSON_AddNumberToObject(o, "size", shown && u->size ? u->size : own ? job.size : 0);
    cJSON_AddStringToObject(o, "message", failed ? job.fail : shown ? u->message : "");
    return o;
}

// lock held
static cJSON *github_json(void) {
    cJSON *o = cJSON_CreateObject(), *list;
    const cJSON *r;
    const char *mine = segap_ident()->version;
    cJSON_AddBoolToObject(o, "possible", release_possible());
    add_time(o, "checkedAt", seen[SEGAP_FROM_GITHUB].at);
    ag_add_text(o, "error", seen[SEGAP_FROM_GITHUB].error, 160);
    ag_add_text(o, "newer", newer(SEGAP_FROM_GITHUB), 20);
    list = cJSON_AddArrayToObject(o, "versions");
    cJSON_ArrayForEach(r, releases) {
        const char *v = ag_json_str(r, "version");
        cJSON *x = cJSON_CreateObject();
        cJSON_AddStringToObject(x, "version", v);
        cJSON_AddStringToObject(x, "name", ag_json_str(r, "name"));
        cJSON_AddBoolToObject(x, "test", cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(r, "prerelease")));
        ag_add_text(x, "published", ag_json_str(r, "published"), 40);
        ag_add_text(x, "url", ag_json_str(r, "url"), 200);
        cJSON_AddBoolToObject(x, "newer", release_compare(v, mine) > 0);
        cJSON_AddBoolToObject(x, "givenUp", rules_never_has(never, v));
        cJSON_AddItemToArray(list, x);
    }
    return o;
}

// lock held
static cJSON *server_json(bool enrolled, bool may) {
    cJSON *o = cJSON_CreateObject(), *x;
    cJSON_AddBoolToObject(o, "possible", enrolled && (!srv.seen || srv.features));
    cJSON_AddBoolToObject(o, "allowed", may);
    add_time(o, "checkedAt", seen[SEGAP_FROM_SERVER].at);
    ag_add_text(o, "error", seen[SEGAP_FROM_SERVER].error[0] ? seen[SEGAP_FROM_SERVER].error : offer.device.version[0] ? "" : offer.reason, 160);
    if (offer.device.version[0]) {
        x = cJSON_AddObjectToObject(o, "device");
        cJSON_AddStringToObject(x, "version", offer.device.version);
        cJSON_AddBoolToObject(x, "test", offer.device.test);
        cJSON_AddNumberToObject(x, "size", offer.device.size);
        cJSON_AddStringToObject(x, "notes", offer.device.notes);
        cJSON_AddBoolToObject(x, "newer", release_version_ok(segap_ident()->version) && release_compare(offer.device.version, segap_ident()->version) > 0);
    } else cJSON_AddNullToObject(o, "device");
    if (offer.radio.build) {
        x = cJSON_AddObjectToObject(o, "radio");
        cJSON_AddNumberToObject(x, "build", offer.radio.build);
        cJSON_AddStringToObject(x, "version", offer.radio.version);
        cJSON_AddNumberToObject(x, "size", offer.radio.size);
    } else cJSON_AddNullToObject(o, "radio");
    return o;
}

static cJSON *whole(const segap_radio_fw_t *fw, const char *no) {
    segap_update_status_t u;
    segap_agent_status_t a;
    char board[40];
    const char *name;
    int64_t time = segap_time_ms();
    int32_t min = zone(&name);
    bool may = segap_updates_server_allowed();
    segap_update_status(&u);
    segap_agent_status(&a);
    release_board(board);
    cJSON *o = cJSON_CreateObject(), *x = cJSON_AddObjectToObject(o, "running");
    cJSON_AddStringToObject(x, "version", segap_ident()->version);
    cJSON_AddStringToObject(x, "board", board);
    cJSON_AddBoolToObject(x, "trial", u.trial);
    cJSON_AddItemToObject(o, "radio", radio_json(fw, true));
    take();
    cJSON_AddItemToObject(o, "now", now_json(&u));
    x = cJSON_AddObjectToObject(o, "auto");
    cJSON_AddStringToObject(x, "mode", mode_word());
    cJSON_AddNumberToObject(x, "hour", cfg.hour);
    cJSON_AddBoolToObject(x, "test", cfg.test);
    cJSON_AddStringToObject(x, "zone", name);
    cJSON_AddNumberToObject(x, "utcOffsetMin", min);
    add_time(x, "nextAt", cfg.mode == SEGAP_UPDATE_BY_HAND ? 0 : rules_next(time, min, cfg.hour, seed, looked));
    ag_add_text(x, "blocked", no, 160);
    cJSON_AddItemToObject(o, "github", github_json());
    cJSON_AddItemToObject(o, "server", server_json(a.enrolled, may));
    add_last(o);
    cJSON *list = cJSON_AddArrayToObject(o, "givenUp");
    char words[RULES_NEVER], *next = NULL;
    strcpy(words, never);
    give();
    for (char *w = strtok_r(words, " ", &next); w; w = strtok_r(NULL, " ", &next)) cJSON_AddItemToArray(list, cJSON_CreateString(w));
    return o;
}

cJSON *segap_updates_json(bool all) {
    segap_radio_fw_t fw;
    segap_radio_fw(&fw);
    const char *no = blocked();
    if (all) return whole(&fw, no);
    cJSON *o = cJSON_CreateObject();
    take();
    cJSON_AddStringToObject(o, "auto", mode_word());
    add_newer(o, true);
    cJSON_AddBoolToObject(o, "radioNeeded", fw.needed);
    ag_add_text(o, "blocked", no, 160);
    add_last(o);
    give();
    return o;
}

cJSON *updater_tel(void) {
    segap_radio_fw_t fw;
    char board[40];
    segap_radio_fw(&fw);
    release_board(board);
    const char *no = blocked();
    bool may = segap_updates_server_allowed();
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "board", board);
    cJSON_AddItemToObject(o, "radio", radio_json(&fw, false));
    take();
    cJSON_AddStringToObject(o, "auto", mode_word());
    cJSON_AddBoolToObject(o, "serverAllowed", may);
    ag_add_text(o, "blocked", no, 160);
    add_newer(o, false);
    add_last(o);
    give();
    return o;
}
