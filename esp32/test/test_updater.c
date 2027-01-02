// Where updates come from: components/segap_agent/src/updater_rules.c (when and what), release.c (the releases' files) and updater.c, which is
// included here, with a false clock, false releases and a false management server. Restarts are played through: what is in the secret store stays.
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include "updater.c"
#include "get.h"

#define HAS(text, part) do { if (!strstr(text, part)) { printf("line %d: '%s' is not in\n%s\n", __LINE__, part, text); assert(0); } } while (0)
#define SUM_A "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
#define SUM_B "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
#define SUM_C "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
#define H 3600000LL
#define M 60000LL
#define NOON (20822 * 24 * H + 12 * H)  // in January 2027, UTC

// ---------------------------------------------------------------- the device

static int64_t mono = 5000, wall_off;   // wall_off: wall clock minus mono, 0 = not set
static segap_ident_t ident = { .version = "0.4.0-1" };
static const char *release_page;        // what GitHub's list holds besides, as JSON
static segap_board_t board = { .id = "osptek-p4c5", .radio = true };
static segap_radio_fw_t radio;
static segap_update_status_t upd;
static segap_plan_t plan;
static segap_agent_status_t agent;
static segap_uplink_t uplink;
static segap_safe_t safe;
static segap_location_t place;
static bool has_place, remote_on, online;
static uint32_t trial_left, steps_open;
static char secrets[8][2][513];
static char got_url[300], got_sum[65], got_version[21];
static uint32_t got_build;
static int fetches, images, asks;
static esp_err_t fetch_error;
extern const char *ag_pc_project;

static void set_clock(int64_t t) { wall_off = t ? t - mono : 0; }
int64_t segap_time_ms(void) { return wall_off ? mono + wall_off : 0; }
int64_t esp_timer_get_time(void) { return mono * 1000; }
uint32_t esp_random(void) { return (uint32_t)rand() * 2u + 1; }
const segap_ident_t *segap_ident(void) { return &ident; }
const segap_board_t *segap_board(void) { return &board; }
void segap_radio_fw(segap_radio_fw_t *o) { *o = radio; }
void segap_update_status(segap_update_status_t *o) { *o = upd; }
segap_plan_t *segap_plan_get(void) { segap_plan_t *p = malloc(sizeof *p); *p = plan; return p; }
void segap_plan_free(segap_plan_t *p) { free(p); }
void segap_agent_status(segap_agent_status_t *o) { *o = agent; }
bool segap_net_current(segap_uplink_t *o) { *o = uplink; o->internet = online; return online; }
segap_safe_t segap_safe_mode(void) { return safe; }
bool segap_location(segap_location_t *o) { *o = place; return has_place; }
bool segap_remote_allowed(void) { return remote_on; }
uint32_t segap_cfg_trial_left(void) { return trial_left; }
uint32_t segap_cfg_steps(void) { return steps_open; }
esp_err_t segap_listen(segap_event_fn fn, void *arg) { assert(fn == heard); return ESP_OK; }
BaseType_t xTaskCreate(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *out) { assert(fn == run && !strcmp(name, "sg_updates")); return pdPASS; }
void xTaskNotifyGive(TaskHandle_t t) { (void)t; }
uint32_t ulTaskNotifyTake(int clear, uint32_t ms) { return 0; }
void segap_log(esp_log_level_t l, const char *tag, const char *f, ...) {
    if (!getenv("LOUD")) return;
    va_list a;
    va_start(a, f);
    vprintf(f, a);
    va_end(a);
    puts("");
}
esp_err_t segap_fail(segap_why_t *why, esp_err_t e, const char *f, ...) {
    va_list a;
    va_start(a, f);
    if (why) vsnprintf(why->text, sizeof why->text, f, a);
    va_end(a);
    return e;
}
static void unlocked(void) { assert(!pthread_mutex_trylock(&lock) && !pthread_mutex_unlock(&lock)); }      // what waits is never called with the lock held
esp_err_t segap_secret_set(const char *name, const char *value) {
    unlocked();
    assert(strlen(name) <= 15 && (!value || strlen(value) <= 512));
    int at = -1;
    for (int i = 7; i >= 0; i--) if (!secrets[i][0][0]) at = i;
    for (int i = 0; i < 8; i++) if (!strcmp(secrets[i][0], name)) at = i;
    assert(at >= 0);
    strcpy(secrets[at][0], value && *value ? name : "");
    strcpy(secrets[at][1], value ? value : "");
    return ESP_OK;
}
static const char *secret(const char *name) { for (int i = 0; i < 8; i++) if (!strcmp(secrets[i][0], name)) return secrets[i][1]; return ""; }
esp_err_t segap_secret_get(const char *name, char *buf, size_t n) {
    assert(strlen(secret(name)) < n);
    strcpy(buf, secret(name));
    return *buf ? ESP_OK : ESP_ERR_NOT_FOUND;
}

static esp_err_t starts(segap_fw_t what, const char *version, uint32_t build, const char *sum, segap_update_state_t state, segap_why_t *why) {
    unlocked();
    if (fetch_error) return segap_fail(why, fetch_error, "Another update is under way");
    bool ready = state == SEGAP_UPDATE_READY;
    upd = (segap_update_status_t){ .state = state, .what = what, .build = ready ? build : 0, .size = 1000, .done = ready ? 1000 : 10 };
    strcpy(upd.version, version);
    strcpy(got_version, version);
    strcpy(got_sum, sum);
    got_build = build;
    return ESP_OK;
}
esp_err_t segap_update_fetch(const char *url, const char *version, const char *sum, segap_why_t *why) {
    strcpy(got_url, url);
    fetches++;
    return starts(SEGAP_FW_DEVICE, version, 0, sum, SEGAP_UPDATE_LOADING, why);
}
esp_err_t segap_update_fetch_radio(const char *url, uint32_t build, const char *sum, segap_why_t *why) {
    strcpy(got_url, url);
    fetches++;
    return starts(SEGAP_FW_RADIO, "", build, sum, SEGAP_UPDATE_LOADING, why);
}
esp_err_t segap_update_image(const void *p, size_t n, const char *sum, uint32_t hold, segap_why_t *why) {
    assert(p && n && !hold);
    images++;
    return starts(SEGAP_FW_DEVICE, (const char *)p + 48, 0, sum, SEGAP_UPDATE_READY, why);
}
esp_err_t segap_update_radio(const void *p, size_t n, const char *sum, segap_why_t *why) {
    assert(p && n);
    images++;
    return starts(SEGAP_FW_RADIO, "2.13.1", ((const uint8_t *)p)[68], sum, SEGAP_UPDATE_READY, why);
}
esp_err_t segap_update_back(segap_why_t *why) { (void)why; return ESP_OK; }

// ---------------------------------------------------------------- the releases on GitHub

static struct { const char *version, *sums; bool test; } rel[8], own[8];      // SegAP's; those of a project's own repository
static bool github_down;
static int github_code, own_asks;
#define OWN_API "https://api.github.com/repos/ada/my_sensor.p4/releases?"
#define OWN_FILES "https://github.com/ada/my_sensor.p4/releases/download/"
#define RELEASE(at, v, sums_, test_) rel[at] = (typeof(rel[0])){ v, sums_, test_ }
#define DEVICE_LINE(v, sum) sum "  segap_" v "_osptek-p4c5-rev1.bin\n"

static char *list_of_releases(const typeof(rel[0]) *rel, const char *begins, const char *more) {
    cJSON *a = more ? cJSON_Parse(more) : cJSON_CreateArray();
    assert(a);
    for (int i = 0; i < 8; i++) if (rel[i].version) {
        char tag[40];
        cJSON *o = cJSON_CreateObject();
        snprintf(tag, sizeof tag, "%s%s", begins, rel[i].version);
        cJSON_AddStringToObject(o, "tag_name", tag);
        cJSON_AddStringToObject(o, "name", "SegAP");
        cJSON_AddBoolToObject(o, "prerelease", rel[i].test);
        cJSON_AddStringToObject(o, "published_at", "2027-01-10T10:00:00Z");
        cJSON_AddStringToObject(o, "html_url", "https://github.com/x");
        cJSON_AddItemToArray(a, o);
    }
    char *t = cJSON_PrintUnformatted(a);
    cJSON_Delete(a);
    return t;
}

char *ag_get(const char *url, const char *accept, size_t max, uint32_t ms, int *status, size_t *n, segap_why_t *why) {
    char *t = NULL, want_url[200];
    assert(ms <= GITHUB_MS);
    unlocked();
    asks++;
    *status = 0;
    if (github_down) { segap_fail(why, ESP_ERR_TIMEOUT, "github.com: no answer"); return NULL; }
    *status = github_code ? github_code : 404;
    if (github_code) return NULL;
    if (!strncmp(url, OWN_API, sizeof OWN_API - 1)) { own_asks++; t = list_of_releases(own, "v", release_page); }
    else if (!strncmp(url, "https://api.github.com/repos/oshri-almog/SegAP/releases?", 56)) t = list_of_releases(rel, "esp32-v", NULL);
    else if (!strncmp(url, OWN_FILES, sizeof OWN_FILES - 1)) {
        own_asks++;
        for (int i = 0; i < 8; i++) if (own[i].version) {
            snprintf(want_url, sizeof want_url, OWN_FILES "v%s/SHA256SUMS", own[i].version);
            if (!strcmp(url, want_url)) t = strdup(own[i].sums);
        }
    } else for (int i = 0; i < 8; i++) if (rel[i].version) {
        snprintf(want_url, sizeof want_url, "https://github.com/oshri-almog/SegAP/releases/download/esp32-v%s/SHA256SUMS", rel[i].version);
        if (!strcmp(url, want_url)) t = strdup(rel[i].sums);
    }
    if (!t) return NULL;
    *status = 200;
    *n = strlen(t);
    assert(*n < max);
    return t;
}

// ---------------------------------------------------------------- helpers

static segap_why_t why;
static char *all_text, *short_text;
static const char *all(void) { cJSON *o = segap_updates_json(true); free(all_text); all_text = cJSON_PrintUnformatted(o); cJSON_Delete(o); return all_text; }
static const char *brief(void) { cJSON *o = segap_updates_json(false); free(short_text); short_text = cJSON_PrintUnformatted(o); cJSON_Delete(o); return short_text; }
static void turns(int n) { while (n--) { mono += 1000; turn(); } }

// A restart into `version`. What only RAM knows is gone.
static const char *crashed = "";
static void boot(const char *version, bool trial, const char *rolled_back) {
    cJSON_Delete(releases);
    releases = NULL;
    memset(&job, 0, sizeof job);
    memset(&last, 0, sizeof last);
    memset(&cfg, 0, sizeof cfg);
    memset(never, 0, sizeof never);
    memset(&srv, 0, sizeof srv);
    memset(&offer, 0, sizeof offer);
    memset(seen, 0, sizeof seen);
    memset(&dirty, 0, sizeof dirty);
    memset(&known, 0, sizeof known);
    offset = RULES_NO_OFFSET;
    looked = -1;
    allowed = ours = unsettled = false;
    follow_at = 0;
    int64_t t = segap_time_ms();
    mono = 5000;
    if (wall_off) set_clock(t);
    upd = (segap_update_status_t){ .trial = trial };
    strcpy(upd.rolled_back, rolled_back);
    strcpy(upd.crashed, crashed);
    strcpy(ident.version, version);
    release_begin();
    assert(segap_updates_start() == ESP_OK);
}
static void names(const char *repo, const char *tag, const char *asset) {
    strcpy(ident.release_repo, repo);
    strcpy(ident.release_tag, tag);
    strcpy(ident.release_asset, asset);
}
// A new device at noon, and three releases, all of them test versions
static void fresh(void) {
    memset(secrets, 0, sizeof secrets);
    memset(rel, 0, sizeof rel);
    memset(own, 0, sizeof own);
    release_page = NULL;
    names("oshri-almog/SegAP", "esp32-v", "segap");
    RELEASE(0, "0.4.1-1", DEVICE_LINE("0.4.1-1", SUM_A) SUM_C "  segap-radio_1_esp32c5.bin\n" SUM_B "  segap-radio_1_esp32c6.bin\n", true);
    RELEASE(1, "0.4.0-1", DEVICE_LINE("0.4.0-1", SUM_B) SUM_B "  segap-radio_1_esp32c5.bin\n", true);
    RELEASE(2, "0.3.0-1", DEVICE_LINE("0.3.0-1", SUM_C), true);
    memset(&plan, 0, sizeof plan);
    plan.update.hour = 4;
    radio = (segap_radio_fw_t){ .possible = true, .chip = "esp32c5", .version = "2.13.1", .running = 1, .stored = 1, .wanted = 1 };
    agent = (segap_agent_status_t){ 0 };
    safe = SEGAP_SAFE_NO;
    has_place = remote_on = github_down = false;
    online = true;
    trial_left = steps_open = 0;
    github_code = 0;
    fetch_error = 0;
    fetches = images = asks = own_asks = 0;
    ag_pc_project = "segap";
    set_clock(NOON);
    boot("0.4.0-1", false, "");
}
static void configure(int mode, bool test) {
    plan.update.mode = mode;
    plan.update.test = test;
    heard(&(segap_event_info_t){ .id = SEGAP_EVENT_CONFIG }, NULL);
    turns(1);
}
static void radio_needed(uint32_t running, uint32_t wanted) { radio.running = radio.stored = running; radio.wanted = wanted; radio.needed = running < wanted; }
static esp_err_t install(segap_from_t from, segap_fw_t what, const char *version, bool by_server) {
    segap_updates_pick_t p = { .from = from, .what = what, .by_server = by_server };
    strcpy(p.version, version);
    return segap_updates_install(&p, &why);
}
static void until(int64_t wall) { while (segap_time_ms() < wall) { if (wall - segap_time_ms() > 20000) mono += 9000; turns(1); } }      // in larger steps
static int64_t next_midnight(void) { return (segap_time_ms() / (24 * H) + 1) * 24 * H; }
static void auto_day(void) { until(next_midnight() + 5 * H + M); }      // past the next 4 o'clock and its hour

// ---------------------------------------------------------------- the rules

static void test_zone_and_time(void) {
    const char *name;
    assert(rules_zone(180, true, 0, &name) == 180 && !strcmp(name, "server"));
    assert(rules_zone(-210, false, 0, &name) == -210 && rules_zone(0, true, 100, &name) == 0 && !strcmp(name, "server"));
    assert(rules_zone(RULES_NO_OFFSET, true, 34.8, &name) == 120 && !strcmp(name, "position"));
    assert(rules_zone(900, true, -74, &name) == -300 && rules_zone(-721, true, -179.9, &name) == -720 && rules_zone(-721, true, 180, &name) == 720);
    assert(rules_zone(RULES_NO_OFFSET, true, 999, &name) == 0 && !strcmp(name, "utc") && rules_zone(RULES_NO_OFFSET, false, 90, &name) == 0);

    int64_t day = NOON - 12 * H, lowest = H, highest = 0;
    for (int s = 1; s < 4000; s++) {
        int32_t off = (s % 27 - 12) * 60;
        int hour = s % 24;
        int64_t start = day + hour * H - off * M, next = rules_next(start - 1, off, hour, s, -1);
        assert(next >= start && next <= start + 30 * M);
        if (next - start < lowest) lowest = next - start;
        if (next - start > highest) highest = next - start;
        int32_t d = rules_day(start, off);
        assert(!rules_due(next - 1, off, hour, s, -1) && rules_due(next, off, hour, s, -1) && rules_due(start + H - 1, off, hour, s, -1));
        assert(!rules_due(start + H, off, hour, s, -1));        // missed: not made up
        assert(!rules_due(next, off, hour, s, d) && rules_due(next, off, hour, s, d - 1));     // once a day
        int64_t tomorrow = rules_next(next, off, hour, s, d);
        assert(tomorrow >= start + 24 * H && tomorrow <= start + 24 * H + 30 * M && rules_next(start + H, off, hour, s, -1) == tomorrow);
    }
    assert(lowest < M && highest > 29 * M);
    assert(rules_next(day, 0, 4, 77, -1) + 24 * H != rules_next(day + 24 * H, 0, 4, 77, -1));      // another minute each day
    assert(!rules_due(0, 0, 0, 1, -1) && !rules_next(0, 0, 0, 1, -1));         // the clock isn't set
}

static void test_blocked(void) {
    rules_state_t g = { .clock = true, .internet = true }, s = { .server = true, .allowed = true, .enrolled = true, .connected = true, .clock = true }, x;
    assert(!rules_blocked(&g) && !rules_blocked(&s));
#define NOT(from, change, part) do { x = from; change; const char *t = rules_blocked(&x); assert(t); HAS(t, part); } while (0)
    NOT(g, x.safe = true, "safe mode");
    NOT(g, x.trial = true, "on trial");
    NOT(g, x.loading = true, "under way");
    NOT(g, x.change = true, "settings");
    NOT(g, x.clock = false, "clock");
    NOT(g, x.internet = false, "no internet");
    NOT(s, x.allowed = false, "not allowed");
    NOT(s, x.enrolled = false, "no management server");
    NOT(s, x.cant = true, "update it first");
    NOT(s, x.connected = false, "no connection");
    NOT(s, x.trial = true, "on trial");
}

static void test_versions(void) {
    char n[RULES_NEVER] = "";
    rules_never_add(n, "0.4.1-1");
    rules_never_add(n, "0.4.11-1");
    assert(rules_never_has(n, "0.4.1-1") && rules_never_has(n, "0.4.11-1") && !rules_never_has(n, "0.4.1-11") && !rules_never_has(n, "0.4.1") && !rules_never_has(n, ""));
    rules_never_add(n, "0.4.1-1");              // again: it is the last one now
    assert(!strcmp(n, "0.4.11-1 0.4.1-1"));
    rules_never_add(n, "unknown");
    rules_never_add(n, "");
    rules_never_add(n, "1.2.3-4 5.6.7-8");
    assert(!strcmp(n, "0.4.11-1 0.4.1-1"));
    for (int i = 0; i < 9; i++) {
        char v[21];
        snprintf(v, sizeof v, "999.999.99%d-999", i);
        rules_never_add(n, v);
    }
    assert(!strcmp(n, "999.999.995-999 999.999.996-999 999.999.997-999 999.999.998-999"));
    rules_never_remove(n, "999.999.998-999");
    rules_never_remove(n, "999.999.995-999");
    rules_never_remove(n, "1.1.1-1");
    assert(!strcmp(n, "999.999.996-999 999.999.997-999"));
    rules_never_remove(n, "999.999.996-999");
    rules_never_remove(n, "999.999.997-999");
    assert(!*n);

    assert(rules_takes("0.4.1-1", false, "0.4.0-1", false, "") && rules_takes("0.4.0-2", true, "0.4.0-1", true, "") && !rules_takes("0.4.1-1", true, "0.4.0-1", false, ""));
    assert(!rules_takes("0.4.0-1", false, "0.4.0-1", true, "") && !rules_takes("0.3.9-9", false, "0.4.0-1", true, "") && !rules_takes("0.4.1-1", false, "0.4.0-1", true, "0.4.1-1"));
    assert(!rules_takes("", false, "0.4.0-1", true, "") && !rules_takes("0.4.1-1", false, "dev", true, "") && !rules_takes("0.4.1", false, "0.4.0-1", true, ""));
    static const rules_version_t v[] = { { "0.4.1-1", false }, { "0.10.0-1", true }, { "0.5.0-1", false }, { "junk", false }, { "0.3.0-1", false } };
    assert(rules_pick(v, 5, "0.4.0-1", true, "", NULL) == 1 && rules_pick(v, 5, "0.4.0-1", false, "", NULL) == 2 && rules_pick(v, 5, "0.4.0-1", true, "0.10.0-1", NULL) == 2);
    assert(rules_pick(v, 5, "0.4.0-1", false, "", "0.5.0-1") == 0 && rules_pick(v, 5, "0.4.0-1", false, "", "0.4.1-1") == -1);
    assert(rules_pick(v, 5, "0.10.0-1", true, "", NULL) == -1 && rules_pick(v, 0, "0.4.0-1", true, "", NULL) == -1);

    assert(!rules_radio(2, 1, 2, 1, false) && !rules_radio(2, 0, 1, 0, true) && !rules_radio(3, 1, 2, 2, true));
    assert(rules_radio(1, 0, 2, 0, false) && rules_radio(2, 2, 2, 2, false) && rules_radio(2, 1, 2, 2, true));
}

static void test_sums(void) {
    static const char sums[] = SUM_C "  segap_0.4.1-1_osptek-p4c5-rev3.bin\n" SUM_C "  segap_0.4.1-1_osptek-p4c5-rev10.bin\n" SUM_C "  segap_0.4.1-1_osptek-p4c5x-rev1.bin\n"
        SUM_C "  x/segap_0.4.1-1_osptek-p4c5-rev1.bin\n" SUM_A " *segap_0.4.1-1_osptek-p4c5-rev1.bin\r\n"
        SUM_A "  segap-radio_9_esp32c5.bin\n" SUM_B "  segap-radio_10_esp32c5.bin\n" SUM_C "  segap-radio_11_esp32c6.bin\n" SUM_C "  segap-radio_12_esp32c5.bin.sig\n"
        SUM_C "  segap-radio_0013_esp32c5.bin\n" SUM_C "  segap-radio_70000_esp32c5.bin\n" SUM_C "  segap-radio_-3_esp32c5.bin\n"
        SUM_C "  segap-radio_99999999999999999999_esp32c5.bin\n" SUM_C "  segap-radio__esp32c5.bin";
    // damaged: a sum that is too short, too long, or has another letter in it is none
    static const char *const bad[] = { "aaaa  segap_0.4.1-1_osptek-p4c5-rev1.bin\n", "a" SUM_A "  segap_0.4.1-1_osptek-p4c5-rev1.bin\n", "", "\n\n\n", SUM_A, SUM_A " ", "  ",
        "<html>404</html>", "gaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  segap_0.4.1-1_osptek-p4c5-rev1.bin\n" };
    char file[RELEASE_FILE], f[48], hex[65], t[sizeof sums], u[sizeof sums];
    names("oshri-almog/SegAP", "esp32-v", "segap");
    release_board(file);
    assert(!strcmp(file, "osptek-p4c5-rev1"));
    release_file(file, "0.4.1-1", "osptek-p4c5", 103);
    assert(release_sum(strcpy(t, sums), file, hex) && !strcmp(hex, SUM_A));
    assert(release_radio_sum(strcpy(t, sums), "esp32c5", f, hex) == 10 && !strcmp(f, "segap-radio_10_esp32c5.bin") && !strcmp(hex, SUM_B));
    assert(release_radio_sum(strcpy(t, sums), "esp32c6", f, hex) == 11);
    assert(!release_radio_sum(strcpy(t, sums), "esp32c61", f, hex) && !release_radio_sum(strcpy(t, sums), "", f, hex));
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) assert(!release_sum(strcpy(t, bad[i]), file, hex) && !release_radio_sum(strcpy(t, bad[i]), "esp32c5", f, hex));
    for (int i = 0; i < 20000; i++) {           // cut and changed anywhere
        strcpy(t, sums);
        t[rand() % sizeof sums] = (char)(rand() % 256);
        t[rand() % sizeof sums] = 0;
        strcpy(u, t);
        if (release_sum(t, file, hex)) assert(strlen(hex) == 64 && strspn(hex, "0123456789abcdef") == 64);
        uint32_t b = release_radio_sum(u, "esp32c5", f, hex);
        assert(b <= 65535 && (!b || strlen(hex) == 64));
    }
}

// ---------------------------------------------------------------- GitHub

static void test_look(void) {
    fresh();
    HAS(all(), "{\"running\":{\"version\":\"0.4.0-1\",\"board\":\"osptek-p4c5-rev1\",\"trial\":false},\"radio\":{\"chip\":\"esp32c5\",\"version\":\"2.13.1\",\"running\":1,\"stored\":1,\"wanted\":1,\"needed\":false,\"problem\":null},"
        "\"now\":{\"state\":\"NONE\",\"what\":\"device\",\"source\":\"file\",\"automatic\":false,\"version\":\"\",\"build\":0,\"done\":0,\"size\":0,\"message\":\"\"},"
        "\"auto\":{\"mode\":\"off\",\"hour\":4,\"test\":false,\"zone\":\"utc\",\"utcOffsetMin\":0,\"nextAt\":null,\"blocked\":null},"
        "\"github\":{\"possible\":true,\"checkedAt\":null,\"error\":null,\"newer\":null,\"versions\":[]},"
        "\"server\":{\"possible\":false,\"allowed\":false,\"checkedAt\":null,\"error\":null,\"device\":null,\"radio\":null},\"last\":null,\"givenUp\":[]}");
    assert(!strcmp(brief(), "{\"auto\":\"off\",\"newer\":null,\"from\":null,\"radioNeeded\":false,\"blocked\":null,\"last\":null}"));
    assert(segap_updates_check(SEGAP_FROM_FILE, &why) == ESP_ERR_INVALID_ARG && segap_updates_check(SEGAP_FROM_GITHUB, &why) == ESP_OK);
    HAS(all(), "\"now\":{\"state\":\"CHECKING\",\"what\":\"device\",\"source\":\"github\"");
    assert(segap_updates_check(SEGAP_FROM_GITHUB, &why) == ESP_ERR_INVALID_STATE);
    turns(1);
    HAS(all(), "\"now\":{\"state\":\"NONE\"");
    HAS(all_text, "\"newer\":null,\"versions\":[{\"version\":\"0.4.1-1\",\"name\":\"SegAP\",\"test\":true,\"published\":\"2027-01-10T10:00:00Z\",\"url\":\"https://github.com/x\",\"newer\":true,\"givenUp\":false},{\"version\":\"0.4.0-1\"");
    assert(segap_updates_check(SEGAP_FROM_GITHUB, &why) == ESP_ERR_INVALID_STATE && asks == 1);        // ten seconds
    configure(SEGAP_UPDATE_BY_HAND, true);
    HAS(brief(), "\"newer\":\"0.4.1-1\",\"from\":\"github\"");
    turns(10);
    github_down = true;
    assert(segap_updates_check(SEGAP_FROM_GITHUB, &why) == ESP_OK);
    turns(1);
    HAS(all(), "\"error\":\"Can't reach the releases: github.com: no answer\",\"newer\":\"0.4.1-1\"");
}

static void test_github_by_hand(void) {
    // what is refused at once
    fresh();
    assert(install(SEGAP_FROM_FILE, SEGAP_FW_DEVICE, "", false) == ESP_ERR_INVALID_ARG && install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "../x", false) == ESP_ERR_INVALID_ARG);
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "0.4.0-1", false) == ESP_ERR_INVALID_ARG);
    upd.trial = true;
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "0.4.1-1", false) == ESP_ERR_INVALID_STATE);
    upd.trial = false;
    upd.state = SEGAP_UPDATE_LOADING;
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "0.4.1-1", false) == ESP_ERR_INVALID_STATE);
    upd.state = SEGAP_UPDATE_NONE;
    turns(1);

    // a version that doesn't exist; the download breaks off; then it works
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "0.9.0-1", false) == ESP_OK);
    turns(1);
    HAS(all(), "\"now\":{\"state\":\"FAILED\",\"what\":\"device\",\"source\":\"github\",\"automatic\":false,\"version\":\"0.9.0-1\"");
    HAS(all_text, "\"message\":\"There is no release esp32-v0.9.0-1\"},\"auto\"");
    HAS(all_text, "\"last\":{\"at\":17990");
    HAS(all_text, "\"ok\":false,\"automatic\":false,\"what\":\"device\",\"source\":\"github\",\"from\":\"0.4.0-1\",\"to\":\"0.9.0-1\",\"message\":\"There is no release esp32-v0.9.0-1\"}");
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "0.4.1-1", false) == ESP_OK);
    turns(1);
    assert(fetches == 1 && !strcmp(got_url, "https://github.com/oshri-almog/SegAP/releases/download/esp32-v0.4.1-1/segap_0.4.1-1_osptek-p4c5-rev1.bin") && !strcmp(got_sum, SUM_A));
    HAS(all(), "\"now\":{\"state\":\"LOADING\",\"what\":\"device\",\"source\":\"github\",\"automatic\":false,\"version\":\"0.4.1-1\",\"build\":0,\"done\":10,\"size\":1000,");
    HAS(all_text, "\"last\":null");
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "", false) == ESP_ERR_INVALID_STATE);
    upd.state = SEGAP_UPDATE_FAILED;
    strcpy(upd.message, "The download broke off");
    turns(3);
    HAS(all(), "\"now\":{\"state\":\"FAILED\",\"what\":\"device\",\"source\":\"github\"");
    HAS(all_text, "\"source\":\"github\",\"from\":\"0.4.0-1\",\"to\":\"0.4.1-1\",\"message\":\"The download broke off\"}");
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "", false) == ESP_OK);          // the newest, but no test version
    turns(1);
    assert(fetches == 1);
    HAS(all(), "\"message\":\"There is no newer version\"}");
    configure(SEGAP_UPDATE_BY_HAND, true);
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "", false) == ESP_OK);
    turns(1);
    assert(fetches == 2 && !strcmp(got_version, "0.4.1-1"));
    upd.state = SEGAP_UPDATE_READY;
    turns(1);
    HAS(all(), "\"now\":{\"state\":\"READY\"");
    boot("0.4.1-1", true, "");
    turns(3);
    HAS(all(), "\"trial\":true");
    HAS(all_text, "\"last\":null");
    upd.trial = false;
    turns(1);
    HAS(brief(), "\"ok\":true,\"automatic\":false,\"what\":\"device\",\"source\":\"github\",\"from\":\"0.4.0-1\",\"to\":\"0.4.1-1\",\"message\":\"\"}");
    boot("0.4.1-1", false, "");
    HAS(brief(), "\"ok\":true");

    // the power goes while it is loaded: interrupted, and not given up
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "0.3.0-1", false) == ESP_OK);       // an older one by hand
    turns(1);
    assert(fetches == 3 && !strcmp(got_sum, SUM_C));
    boot("0.4.1-1", false, "");
    turns(1);
    HAS(all(), "\"message\":\"It was interrupted by a restart\"},\"givenUp\":[]}");

    // a firmware of its own: only the radio's file
    fresh();
    ag_pc_project = "my-sensor";
    names("", "", "");
    strcpy(ident.version, "7.0.0-1");
    HAS(all(), "\"github\":{\"possible\":false");
    assert(segap_updates_check(SEGAP_FROM_GITHUB, &why) == ESP_ERR_NOT_SUPPORTED && !strcmp(why.text, RELEASE_NONE));
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "0.4.1-1", false) == ESP_ERR_NOT_SUPPORTED);
    radio_needed(0, 1);
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_RADIO, "", false) == ESP_OK);
    turns(1);
    assert(fetches == 1 && strstr(got_url, "esp32-v0.4.1-1/segap-radio_1_esp32c5.bin"));
    HAS(all(), "\"checkedAt\":null,\"error\":null,\"newer\":null,\"versions\":[]}");       // SegAP's releases aren't shown as its own
    // by itself: nothing is asked while the radio needs nothing
    upd = (segap_update_status_t){ 0 };
    fresh();
    ag_pc_project = "my-sensor";
    names("", "", "");
    configure(SEGAP_UPDATE_FROM_GITHUB, true);
    auto_day();
    assert(!asks && !fetches);
    radio_needed(0, 1);
    auto_day();
    assert(fetches == 1 && got_build == 1 && strstr(got_url, "/oshri-almog/SegAP/releases/download/esp32-v0.4.1-1/segap-radio_1_esp32c5.bin"));
}

// A project's own firmware with releases in its own repository.
#define OWN_LINE(v, sum) sum "  sensor_" v "_osptek-p4c5-rev1.bin\n"
static void fresh_own(void) {
    fresh();
    ag_pc_project = "my-sensor";
    names("ada/my_sensor.p4", "v", "sensor");
    own[0] = (typeof(own[0])){ "2.0.0-1", OWN_LINE("2.0.0-1", SUM_A), false };
    boot("2.0.0-1", false, "");
}
static void test_own_releases(void) {
    // the newest of its own, never SegAP's
    fresh_own();
    own[1] = (typeof(own[0])){ "2.0.1-1", DEVICE_LINE("2.0.1-1", SUM_C) OWN_LINE("2.0.1-1", SUM_B), false };
    RELEASE(3, "9.0.0-1", DEVICE_LINE("9.0.0-1", SUM_C), false);
    HAS(all(), "\"github\":{\"possible\":true");
    configure(SEGAP_UPDATE_FROM_GITHUB, false);
    auto_day();
    assert(asks == 2 && own_asks == 2 && fetches == 1 && !strcmp(got_sum, SUM_B) && !strcmp(got_url, OWN_FILES "v2.0.1-1/sensor_2.0.1-1_osptek-p4c5-rev1.bin"));
    HAS(brief(), "\"newer\":\"2.0.1-1\",\"from\":\"github\"");
    upd = (segap_update_status_t){ .state = SEGAP_UPDATE_FAILED };
    turns(1);
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "9.0.0-1", false) == ESP_OK);
    turns(1);
    HAS(all(), "\"message\":\"There is no release v9.0.0-1\"");
    // the longest names fit
    char url[RELEASE_URL], sum[65], file[RELEASE_FILE];
    names("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/bbbbbbb", "ttttttttttttttt", "sssssssssssssssssssssss");
    release_file(file, "999.999.999-999", "waveshare-p4-wifi6-xxxxx", 301);
    assert(strlen(file) == 23 + 1 + 15 + 1 + 24 + 9);
    assert(release_image("999.999.999-999", 1000, url, sum, &why) == ESP_ERR_NOT_FOUND);
    HAS(why.text, "There is no release ttttttttttttttt999.999.999-999");

    // releases of another firmware in the same repository: passed over, by hand and by itself, also when there is nothing else
    for (int alone = 0; alone < 2; alone++) {
        fresh_own();
        release_page = "[{\"tag_name\":\"v3.0.0\",\"assets\":[{\"name\":\"rtl433-p4_3.0.0_esp32p4_es.bin\"},{\"name\":\"SHA256SUMS\"}]},{\"tag_name\":\"v1.0.0\"}]";
        if (alone) own[0].version = NULL;
        configure(SEGAP_UPDATE_FROM_GITHUB, true);
        auto_day();
        auto_day();
        assert(asks == 2 && !fetches);          // no more than the list, each day
        HAS(brief(), "\"newer\":null,\"from\":null,\"radioNeeded\":false,\"blocked\":null,\"last\":null");
        HAS(all(), "\"now\":{\"state\":\"NONE\"");
        HAS(all_text, "\"error\":null,\"newer\":null,\"versions\":[");
        HAS(all_text, "\"givenUp\":[]}");
        assert(!strstr(all_text, "3.0.0") && !strstr(all_text, "1.0.0") && (!alone || strstr(all_text, "\"versions\":[]")));
        assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "3.0.0", false) == ESP_ERR_INVALID_ARG);
        assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "", false) == ESP_OK);
        turns(1);
        HAS(all(), "There is no newer version");
    }

    // a release without an image for this board: GitHub's list tells it, else its SHA256SUMS. Never called newer by the first, no failure by either
    fresh_own();
    release_page = "[{\"tag_name\":\"v2.1.0-1\",\"assets\":[{\"name\":\"sensor_2.1.0-1_firebeetle2-p4-rev1.bin\"},{\"name\":\"SHA256SUMS\"}]}]";
    configure(SEGAP_UPDATE_FROM_GITHUB, true);
    auto_day();
    auto_day();
    assert(asks == 2 && !fetches);
    HAS(brief(), "\"newer\":null,\"from\":null,\"radioNeeded\":false,\"blocked\":null,\"last\":null");
    HAS(all(), "\"versions\":[{\"version\":\"2.1.0-1\"");
    HAS(all_text, "\"givenUp\":[]}");
    release_page = NULL;
    own[1] = (typeof(own[0])){ "2.1.0-1", SUM_A "  sensor_2.1.0-1_firebeetle2-p4-rev1.bin\n", false };
    own[2] = (typeof(own[0])){ "2.0.5-1", OWN_LINE("2.0.5-1", SUM_C), false };
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "2.1.0-1", false) == ESP_OK);
    turns(1);
    HAS(all(), "The release has no sensor_2.1.0-1_osptek-p4c5-rev1.bin in its SHA256SUMS");
    auto_day();
    assert(fetches == 1 && !strcmp(got_version, "2.0.5-1"));

    // the radio's file: from the running version's own release
    fresh_own();
    own[0].sums = OWN_LINE("2.0.0-1", SUM_A) SUM_C "  segap-radio_1_esp32c5.bin\n";
    radio_needed(0, 1);
    configure(SEGAP_UPDATE_FROM_GITHUB, false);
    auto_day();
    assert(fetches == 1 && got_build == 1 && !strcmp(got_sum, SUM_C) && !strcmp(got_url, OWN_FILES "v2.0.0-1/segap-radio_1_esp32c5.bin") && asks == own_asks);
    // it has none, one for another chip, one that is too old, or the release is gone: from SegAP's
    static const char *const without[] = { OWN_LINE("2.0.0-1", SUM_A), SUM_C "  segap-radio_2_esp32c6.bin\n", SUM_C "  segap-radio_1_esp32c5.bin\n", NULL };
    for (int i = 0; i < 4; i++) {
        fresh_own();
        RELEASE(0, "0.4.1-1", SUM_B "  segap-radio_2_esp32c5.bin\n", i != 3);
        own[0].sums = without[i];
        if (!without[i]) own[0].version = NULL;
        radio_needed(0, 2);
        if (i == 3) {                           // by itself
            configure(SEGAP_UPDATE_FROM_GITHUB, false);
            auto_day();
        } else {
            assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_RADIO, "", false) == ESP_OK);
            turns(1);
        }
        assert(fetches == 1 && got_build == 2 && !strcmp(got_sum, SUM_B) && strstr(got_url, "/oshri-almog/SegAP/releases/download/esp32-v0.4.1-1/segap-radio_2_esp32c5.bin"));
        assert(!strstr(all(), "0.4.1-1"));      // SegAP's versions aren't shown as its own
    }
    // nowhere, and GitHub is away
    fresh_own();
    memset(rel, 0, sizeof rel);
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_RADIO, "", false) == ESP_OK);
    turns(1);
    HAS(all(), "No release has firmware for this radio");
    github_down = true;
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_RADIO, "", false) == ESP_OK);
    turns(1);
    HAS(all(), "Can't reach the release: github.com: no answer");
    assert(!fetches);
}

static void test_automatic(void) {
    fresh();
    auto_day();
    assert(!asks);                              // off
    configure(SEGAP_UPDATE_FROM_GITHUB, false);
    HAS(all(), "\"mode\":\"github\"");
    assert(!strstr(all_text, "\"nextAt\":null"));
    auto_day();
    assert(asks == 1 && !fetches);              // all of them are test versions
    HAS(brief(), "\"newer\":null");
    configure(SEGAP_UPDATE_FROM_GITHUB, true);
    until(next_midnight() + 3 * H + 59 * M);
    assert(asks == 1);
    until(segap_time_ms() + 32 * M);
    assert(asks == 3 && fetches == 1 && !strcmp(got_version, "0.4.1-1"));
    HAS(all(), "\"state\":\"LOADING\",\"what\":\"device\",\"source\":\"github\",\"automatic\":true");

    // it comes back: remembered, and never again by itself
    upd.state = SEGAP_UPDATE_READY;
    turns(1);
    boot("0.4.1-1", true, "");
    turns(5);
    boot("0.4.0-1", false, "0.4.1-1");
    turns(2);
    HAS(all(), "\"message\":\"SegAP 0.4.1-1 did not prove itself: 0.4.0-1 runs again\"},\"givenUp\":[\"0.4.1-1\"]}");
    assert(!strcmp(secret(NEVER), "0.4.1-1"));
    boot("0.4.0-1", false, "");
    asks = 0;
    auto_day();
    auto_day();
    assert(asks == 2 && fetches == 1);
    HAS(all(), "\"newer\":true,\"givenUp\":true");
    RELEASE(3, "0.4.2-1", DEVICE_LINE("0.4.2-1", SUM_B), true);         // the next one is taken
    auto_day();
    assert(fetches == 2 && !strcmp(got_version, "0.4.2-1"));
    upd.state = SEGAP_UPDATE_FAILED;
    turns(1);
    // by hand it gets another try, from the moment it is written
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "0.4.1-1", false) == ESP_OK);
    turns(1);
    assert(fetches == 3 && !strcmp(secret(NEVER), "0.4.1-1"));
    upd.state = SEGAP_UPDATE_READY;
    turns(1);
    assert(!*secret(NEVER));
    boot("0.4.0-1", false, "unknown");          // its description can't be read any more: the record knows which one it was
    assert(!strcmp(secret(NEVER), "0.4.1-1"));

    // somebody goes back by hand, after the trial: it doesn't return tomorrow
    fresh();
    configure(SEGAP_UPDATE_FROM_GITHUB, true);
    auto_day();
    upd.state = SEGAP_UPDATE_READY;
    turns(1);
    boot("0.4.1-1", false, "");
    turns(1);
    HAS(brief(), "\"ok\":true,\"automatic\":true");
    boot("0.4.0-1", false, "");
    assert(!strcmp(secret(NEVER), "0.4.1-1"));

    // the newest has nothing for this board: the one before it
    fresh();
    RELEASE(3, "0.5.0-1", SUM_A "  segap_0.5.0-1_osptek-p4c5-rev3.bin\n" SUM_A "  segap_0.5.0-1_firebeetle2-p4-rev1.bin\n", true);
    configure(SEGAP_UPDATE_FROM_GITHUB, true);
    auto_day();
    assert(fetches == 1 && !strcmp(got_version, "0.4.1-1"));
    fresh();                                    // GitHub answers something else: said, and that was it for today
    configure(SEGAP_UPDATE_FROM_GITHUB, true);
    github_code = 403;
    auto_day();
    assert(asks == 1 && !fetches);
    HAS(all(), "\"error\":\"The releases' server answered HTTP 403\"");
}

// Everything that stands in the way; a day that was missed isn't made up.
static void test_in_the_way(void) {
    for (int i = 0; i < 8; i++) {
        fresh();
        configure(SEGAP_UPDATE_FROM_GITHUB, true);
        if (i == 0) upd.trial = true;
        if (i == 1) upd.state = SEGAP_UPDATE_LOADING;
        if (i == 2) trial_left = 60;
        if (i == 3) steps_open = SEGAP_STEP_RADIO;
        if (i == 4) safe = SEGAP_SAFE_1;
        if (i == 5) online = false;
        if (i == 6) upd.state = SEGAP_UPDATE_READY;
        if (i == 7) set_clock(0);
        if (i != 7) auto_day();
        else turns(30 * 3600);
        assert(!asks && !fetches);
        assert(!strstr(brief(), "\"blocked\":null"));
        if (i == 7) HAS(all(), "\"nextAt\":null,\"blocked\":\"The clock isn't set\"");
        if (i == 7) set_clock(NOON);
        upd = (segap_update_status_t){ 0 };
        trial_left = steps_open = 0;
        safe = SEGAP_SAFE_NO;
        online = true;
        turns(3600);
        assert(!asks);
        auto_day();
        assert(fetches == 1);
    }
    // the internet is back within the hour: it looks
    fresh();
    configure(SEGAP_UPDATE_FROM_GITHUB, true);
    online = false;
    until(next_midnight() + 4 * H + 40 * M);
    assert(!asks);
    online = true;
    turns(2);
    assert(fetches == 1);
    // once a day, also over restarts
    upd = (segap_update_status_t){ .state = SEGAP_UPDATE_FAILED };
    turns(1);
    boot("0.4.0-1", false, "");
    asks = 0;
    turns(900);
    assert(!asks);

    // the hour is the zone's: the server's, kept over a restart; else the position's
    fresh();
    esp_err_t e = ESP_OK;
    cJSON *o = cJSON_Parse("{\"device\":null,\"radio\":null,\"utcOffsetMin\":330}");
    cJSON_Delete(updater_offer(o, &e, &why));
    cJSON_Delete(o);
    configure(SEGAP_UPDATE_FROM_GITHUB, true);
    boot("0.4.0-1", false, "");
    HAS(all(), "\"zone\":\"server\",\"utcOffsetMin\":330");
    until(NOON + 10 * H + 29 * M);              // 03:59 there
    assert(!asks);
    turns(1900);
    assert(asks && fetches == 1);
    fresh();
    has_place = true;
    place.lon = 139.7;
    HAS(all(), "\"zone\":\"position\",\"utcOffsetMin\":540");
}

static void test_radio(void) {
    // needed, nothing newer: the running version's own file, by itself
    fresh();
    rel[0].version = NULL;
    radio_needed(0, 1);
    HAS(brief(), "\"radioNeeded\":true");
    configure(SEGAP_UPDATE_FROM_GITHUB, false);
    auto_day();
    assert(fetches == 1 && got_build == 1 && strstr(got_url, "esp32-v0.4.0-1/segap-radio_1_esp32c5.bin") && !strcmp(got_sum, SUM_B));
    HAS(all(), "\"what\":\"radio\",\"source\":\"github\",\"automatic\":true,\"version\":\"\",\"build\":1");
    upd.state = SEGAP_UPDATE_READY;
    upd.build = 1;
    turns(1);
    boot("0.4.0-1", false, "");
    radio.version[0] = 0;                       // it still starts
    turns(5);
    strcpy(radio.version, "2.13.1");            // as before; it is given the new one now
    radio.stored = 1;
    turns(5);
    HAS(brief(), "\"last\":null");
    boot("0.4.0-1", false, "");
    radio_needed(1, 1);
    turns(1);
    HAS(brief(), "\"ok\":true,\"automatic\":true,\"what\":\"radio\",\"source\":\"github\",\"from\":\"0\",\"to\":\"1\"");

    // it didn't take it: said, and never the same build again
    fresh();
    radio_needed(0, 1);
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_RADIO, "", false) == ESP_OK);
    turns(1);
    assert(fetches == 1);
    upd.state = SEGAP_UPDATE_READY;
    turns(1);
    boot("0.4.0-1", false, "");
    radio.stored = 1;
    strcpy(radio.problem, "given up after 3 tries");
    turns(1);
    HAS(all(), "\"what\":\"radio\",\"source\":\"github\",\"from\":\"0\",\"to\":\"1\",\"message\":\"given up after 3 tries\"}");
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_RADIO, "", false) == ESP_OK);
    turns(1);
    assert(fetches == 1);
    HAS(all(), "\"state\":\"FAILED\",\"what\":\"radio\"");
    HAS(all_text, "The radio didn't take this firmware before");
    RELEASE(3, "0.3.5-1", SUM_A "  segap-radio_2_esp32c5.bin\n", false);    // another build, in an older release
    configure(SEGAP_UPDATE_FROM_GITHUB, false);
    auto_day();
    assert(fetches == 2 && got_build == 2);

    // by hand any release will do, also a test version; a build that is too old never
    fresh();
    radio_needed(1, 2);
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_RADIO, "", false) == ESP_OK);
    turns(1);
    assert(!fetches);
    HAS(all(), "older than what this device needs");
    RELEASE(3, "0.4.3-1", SUM_A "  segap-radio_3_esp32c5.bin\n", true);
    configure(SEGAP_UPDATE_FROM_GITHUB, false);
    auto_day();
    assert(!fetches);
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_RADIO, "", false) == ESP_OK);
    turns(1);
    assert(fetches == 1 && got_build == 3);
    radio.possible = false;
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_RADIO, "", false) == ESP_ERR_NOT_SUPPORTED);

    // after a firmware that came by itself: ten minutes after it is confirmed. By hand: the page only offers it
    for (int by_hand = 0; by_hand < 2; by_hand++) {
        fresh();
        configure(SEGAP_UPDATE_FROM_GITHUB, true);
        if (by_hand) {
            assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "0.4.1-1", false) == ESP_OK);
            turns(1);
        } else auto_day();
        assert(fetches == 1);
        upd.state = SEGAP_UPDATE_READY;
        turns(1);
        radio_needed(0, 1);
        boot("0.4.1-1", true, "");
        turns(1200);
        assert(fetches == 1);
        upd.trial = false;
        turns(595);
        assert(fetches == 1);
        turns(20);
        assert(fetches == (by_hand ? 1 : 2));
        if (!by_hand) assert(got_build == 1 && strstr(got_url, "esp32-v0.4.1-1/"));
    }
}

// ---------------------------------------------------------------- the management server

static cJSON *event(const char *wanted) {
    char kind[32];
    cJSON *d = NULL;
    if (!updater_event(kind, &d)) { assert(!wanted); return NULL; }
    if (!wanted || strcmp(kind, wanted)) { printf("event %s instead of %s\n", kind, wanted ? wanted : "none"); assert(0); }
    return d;
}
static bool event_is(const char *wanted, const char *text) {
    cJSON *d = event(wanted);
    char *t = cJSON_PrintUnformatted(d);
    bool same = !strcmp(t, text);
    if (!same) printf("%s\n", t);
    free(t);
    cJSON_Delete(d);
    return same;
}
static void asked(void) { cJSON_Delete(event("updates.look")); }
static esp_err_t ask(cJSON *(*fn)(const cJSON *, esp_err_t *, segap_why_t *), const char *args) {
    esp_err_t e = ESP_OK;
    cJSON *a = cJSON_Parse(args), *o;
    assert(a);
    why.text[0] = 0;
    o = fn(a, &e, &why);
    assert((o != NULL) == (e == ESP_OK) && (o || why.text[0]));
    cJSON_Delete(o);
    cJSON_Delete(a);
    return e;
}
static char held_sum[65];
// An image as node.blob.put brings it
static void hold(const char *id, const char *version, uint8_t build) {
    uint8_t p[600] = { 0 };
    char b64[900], args[1200];
    strcpy((char *)p + 48, version);
    if (build) p[68] = build;
    ag_sha256_t s;
    ag_sha256_begin(&s);
    ag_sha256_add(&s, p, sizeof p);
    ag_sha256_end(&s, held_sum);
    ag_b64_encode(p, sizeof p, b64);
    snprintf(args, sizeof args, "{\"blobId\":\"%s\",\"size\":600,\"sha256\":\"%s\",\"offset\":0,\"data\":\"%s\"}", id, held_sum, b64);
    esp_err_t e = ESP_OK;
    cJSON *a = cJSON_Parse(args), *details = NULL, *o = blob_put(a, mono, &e, &why, &details);
    assert(o);
    cJSON_Delete(o);
    cJSON_Delete(a);
}
static esp_err_t offers(const char *version, bool test, int build) {
    char t[900], d[300] = "null", r[300] = "null";
    if (version) snprintf(d, sizeof d, "{\"version\":\"%s\",\"sha256\":\"%s\",\"size\":600,\"test\":%s,\"notes\":\"New\\nthings\"}", version, held_sum, test ? "true" : "false");
    if (build) snprintf(r, sizeof r, "{\"build\":%d,\"version\":\"2.13.1\",\"sha256\":\"%s\",\"size\":600}", build, held_sum);
    snprintf(t, sizeof t, "{\"device\":%s,\"radio\":%s,\"reason\":\"Nothing for this board\",\"utcOffsetMin\":0}", d, r);
    return ask(updater_offer, t);
}
static esp_err_t image(const char *what, const char *id, const char *sum) {
    char t[400];
    snprintf(t, sizeof t, "{\"what\":\"%s\",\"blobId\":\"%s\",\"size\":600,\"sha256\":\"%s\"}", what, id, sum);
    return ask(updater_image, t);
}
static bool wanted_is(const char *what, bool automatic_) {
    char t[200];
    snprintf(t, sizeof t, "{\"what\":\"%s\",\"sha256\":\"%s\",\"automatic\":%s}", what, held_sum, automatic_ ? "true" : "false");
    return event_is("updates.wanted", t);
}
static void with_server(void) {
    fresh();
    blob_forget();
    agent.enrolled = true;
    updater_session(true, true);
    turns(1);
    asked();
}
static void until_it_looks(void) {
    until(next_midnight() + 4 * H);
    for (int i = 0; i < 1900 && !srv.look; i++) turns(1);
    asked();
}

static void test_server_offers(void) {
    // no server, one that is away, one that can't
    fresh();
    assert(segap_updates_check(SEGAP_FROM_SERVER, &why) == ESP_ERR_NOT_SUPPORTED);
    agent.enrolled = true;
    assert(segap_updates_check(SEGAP_FROM_SERVER, &why) == ESP_ERR_INVALID_STATE);
    HAS(all(), "\"server\":{\"possible\":true");
    updater_session(true, false);
    turns(1);
    event(NULL);
    assert(segap_updates_check(SEGAP_FROM_SERVER, &why) == ESP_ERR_NOT_SUPPORTED);
    HAS(why.text, "This management server can't hand out firmware: update it first");
    HAS(all(), "\"server\":{\"possible\":false");
    configure(SEGAP_UPDATE_FROM_SERVER, true);
    remote_on = true;
    HAS(brief(), "update it first");

    // the question after a welcome
    fresh();
    agent.enrolled = true;
    updater_session(true, true);
    assert(event_is("updates.look", "{\"board\":\"osptek-p4c5-rev1\",\"project\":\"segap\",\"version\":\"0.4.0-1\",\"test\":false,\"radio\":{\"chip\":\"esp32c5\",\"build\":1,\"wanted\":1}}"));
    event(NULL);
    updater_session(false, false);
    event(NULL);
    radio.chip[0] = 0;                          // the radio isn't known yet: asked again once it is
    updater_session(true, true);
    assert(event_is("updates.look", "{\"board\":\"osptek-p4c5-rev1\",\"project\":\"segap\",\"version\":\"0.4.0-1\",\"test\":false,\"radio\":null}"));
    turns(3);
    event(NULL);
    strcpy(radio.chip, "esp32c5");
    turns(1);
    asked();
    configure(SEGAP_UPDATE_BY_HAND, true);      // what it offers depends on that
    asked();

    // offers that are wrong
    static const char *const bad[] = { "{\"device\":{\"version\":\"1\"}}", "{\"device\":{\"version\":\"0.4.1-1\",\"sha256\":\"x\",\"size\":5}}",
        "{\"device\":{\"version\":\"0.4.1-1\",\"sha256\":\"" SUM_A "\"}}", "{\"device\":{\"version\":\"0.4.1-1\",\"sha256\":\"" SUM_A "\",\"size\":99999999}}",
        "{\"radio\":{\"version\":\"2.13.1\",\"sha256\":\"" SUM_A "\",\"size\":5}}", "{\"radio\":{\"version\":\"2.13.1\",\"sha256\":\"" SUM_A "\",\"size\":5,\"build\":70000}}",
        "{\"radio\":{\"version\":\"a b\",\"sha256\":\"" SUM_A "\",\"size\":5,\"build\":1}}" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) assert(ask(updater_offer, bad[i]) == ESP_ERR_INVALID_ARG);
    HAS(all(), "\"checkedAt\":null,\"error\":null,\"device\":null,\"radio\":null}");

    // a look by hand, without and with an answer
    with_server();
    assert(segap_updates_check(SEGAP_FROM_SERVER, &why) == ESP_OK);
    turns(1);
    HAS(all(), "\"state\":\"CHECKING\",\"what\":\"device\",\"source\":\"server\"");
    asked();
    turns(31);
    HAS(all(), "\"error\":\"The management server didn't answer\"");
    HAS(all_text, "\"state\":\"NONE\"");
    assert(segap_updates_check(SEGAP_FROM_SERVER, &why) == ESP_OK);
    turns(1);
    assert(offers(NULL, false, 0) == ESP_OK);
    turns(1);
    HAS(all(), "\"state\":\"NONE\"");
    HAS(all_text, "\"error\":\"Nothing for this board\",\"device\":null,\"radio\":null}");
}

static void test_server_by_hand(void) {
    // at the device: the switch doesn't matter
    with_server();
    hold("b1", "0.4.1-1", 0);
    assert(offers("0.4.1-1", true, 0) == ESP_OK);
    HAS(all(), "\"allowed\":false");
    HAS(all_text, "\"device\":{\"version\":\"0.4.1-1\",\"test\":true,\"size\":600,\"notes\":\"New things\",\"newer\":true}");
    assert(image("device", "b1", held_sum) == ESP_ERR_NOT_ALLOWED);             // nobody has asked for it
    assert(install(SEGAP_FROM_SERVER, SEGAP_FW_DEVICE, "", true) == ESP_ERR_NOT_ALLOWED);
    assert(install(SEGAP_FROM_SERVER, SEGAP_FW_DEVICE, "", false) == ESP_OK);
    turns(1);
    assert(wanted_is("device", false));
    event(NULL);
    updater_session(false, false);              // the connection is lost meanwhile: asked again
    updater_session(true, true);
    asked();
    event(NULL);                                // not before the server has made its offer on this connection: it would refuse
    assert(offers("0.4.1-1", true, 0) == ESP_OK);
    assert(wanted_is("device", false));
    HAS(all(), "\"now\":{\"state\":\"LOADING\",\"what\":\"device\",\"source\":\"server\",\"automatic\":false,\"version\":\"0.4.1-1\",\"build\":0,\"done\":0,\"size\":600,");
    assert(image("radio", "b1", held_sum) == ESP_ERR_NOT_ALLOWED && image("device", "b1", SUM_A) == ESP_ERR_NOT_ALLOWED && !images);
    assert(image("device", "b1", held_sum) == ESP_OK && images == 1 && !strcmp(got_sum, held_sum) && !strcmp(got_version, "0.4.1-1"));
    HAS(all(), "\"now\":{\"state\":\"READY\",\"what\":\"device\",\"source\":\"server\"");
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "0.3.0-1", false) == ESP_ERR_INVALID_STATE);
    turns(3);
    boot("0.4.1-1", false, "");
    turns(1);
    HAS(brief(), "\"ok\":true,\"automatic\":false,\"what\":\"device\",\"source\":\"server\",\"from\":\"0.4.0-1\",\"to\":\"0.4.1-1\"");

    // an image that holds another version, one that can't be had, one that never comes
    with_server();
    hold("b2", "0.4.9-1", 0);
    assert(offers("0.4.1-1", true, 0) == ESP_OK && install(SEGAP_FROM_SERVER, SEGAP_FW_DEVICE, "0.4.1-1", false) == ESP_OK);
    turns(1);
    assert(image("device", "b2", held_sum) == ESP_ERR_INVALID_ARG && !images);
    HAS(why.text, "0.4.9-1");
    turns(2);
    HAS(all(), "\"now\":{\"state\":\"FAILED\",\"what\":\"device\",\"source\":\"server\"");
    HAS(all_text, "\"ok\":false,\"automatic\":false,\"what\":\"device\",\"source\":\"server\"");
    assert(install(SEGAP_FROM_SERVER, SEGAP_FW_DEVICE, "", false) == ESP_OK);
    turns(1);
    assert(ask(updater_image, "{\"what\":\"device\",\"error\":\"The file is\\u0007 \\\"gone\\\"\"}") == ESP_OK);
    HAS(all(), "\"message\":\"The file is  \\\"gone\\\"\"}");
    assert(install(SEGAP_FROM_SERVER, SEGAP_FW_DEVICE, "", false) == ESP_OK);
    turns(890);
    HAS(all(), "\"state\":\"LOADING\"");
    turns(20);
    HAS(all(), "\"message\":\"The management server didn't send the firmware\"}");
    assert(image("device", "b2", held_sum) == ESP_ERR_NOT_ALLOWED);
    assert(install(SEGAP_FROM_SERVER, SEGAP_FW_DEVICE, "0.4.2-1", false) == ESP_OK);
    turns(1);
    HAS(all(), "The management server offers 0.4.1-1 now");

    // writing it fails: told once, by its own text
    with_server();
    hold("b3", "0.4.1-1", 0);
    assert(offers("0.4.1-1", true, 0) == ESP_OK && install(SEGAP_FROM_SERVER, SEGAP_FW_DEVICE, "", false) == ESP_OK);
    turns(1);
    fetch_error = ESP_FAIL;
    assert(image("device", "b3", held_sum) == ESP_FAIL);
    upd = (segap_update_status_t){ .state = SEGAP_UPDATE_FAILED, .message = "The flash can't be written" };
    turns(2);
    HAS(all(), "\"source\":\"server\",\"from\":\"0.4.0-1\",\"to\":\"0.4.1-1\",\"message\":\"Another update is under way\"}");

    // the radio's file, and one with another build than offered
    for (int build = 1; build < 3; build++) {
        with_server();
        radio_needed(0, 1);
        hold("r1", "2.13.1", (uint8_t)build);
        assert(offers(NULL, false, 1) == ESP_OK && install(SEGAP_FROM_SERVER, SEGAP_FW_RADIO, "", false) == ESP_OK);
        turns(1);
        assert(wanted_is("radio", false) && image("radio", "r1", held_sum) == (build == 1 ? ESP_OK : ESP_ERR_INVALID_ARG) && images == (build == 1));
    }
}

static void test_server_automatic(void) {
    // only with the switch: the server can write esp32.update itself
    with_server();
    hold("b4", "0.4.1-1", 0);
    offers("0.4.1-1", false, 0);
    configure(SEGAP_UPDATE_FROM_SERVER, false);
    HAS(brief(), "\"newer\":\"0.4.1-1\",\"from\":\"server\"");
    HAS(short_text, "\"blocked\":\"Firmware from the management server is not allowed on this device's own page\"");
    auto_day();
    event(NULL);
    assert(segap_updates_allow_server(true) == ESP_OK && segap_updates_server_allowed() && !strcmp(secret(SWITCH), "1"));
    HAS(brief(), "\"blocked\":null");
    until_it_looks();
    offers("0.4.1-1", false, 0);
    turns(1);
    assert(wanted_is("device", true));
    trial_left = 50;                            // somebody is changing settings now
    assert(image("device", "b4", held_sum) == ESP_ERR_INVALID_STATE && !images);
    trial_left = 0;
    until_it_looks();
    offers("0.4.1-1", false, 0);
    turns(1);
    assert(wanted_is("device", true));
    segap_updates_allow_server(false);          // or has changed his mind
    assert(image("device", "b4", held_sum) == ESP_ERR_NOT_ALLOWED && !images);
    segap_updates_allow_server(true);
    until_it_looks();
    hold("b5", "0.4.1-1", 0);
    offers("0.4.1-1", false, 0);
    turns(1);
    assert(wanted_is("device", true) && image("device", "b5", held_sum) == ESP_OK && images == 1);

    // never a test version, an older one, the same one, one that came back
    with_server();
    segap_secret_set(NEVER, "0.4.7-1");
    segap_secret_set(SWITCH, "1");
    boot("0.4.0-1", false, "");
    updater_session(true, true);
    asked();
    configure(SEGAP_UPDATE_FROM_SERVER, false);
    static const struct { const char *version; bool test; } no[] = { { "0.4.1-1", true }, { "0.3.0-1", false }, { "0.4.0-1", false }, { "0.4.7-1", false }, { NULL, false } };
    for (int i = 0; i < 5; i++) {
        until_it_looks();
        offers(no[i].version, no[i].test, 0);
        turns(2);
        event(NULL);
        HAS(all(), "\"state\":\"NONE\"");
    }
    radio_needed(0, 1);                         // nothing newer, but the radio needs some
    until_it_looks();
    offers("0.3.0-1", false, 1);
    turns(1);
    assert(wanted_is("radio", true));

    // another server, or none: its offer is gone and the switch is off, also after a restart
    with_server();
    segap_updates_allow_server(true);
    hold("b6", "0.4.1-1", 0);
    offers("0.4.1-1", false, 1);
    assert(install(SEGAP_FROM_SERVER, SEGAP_FW_DEVICE, "", false) == ESP_OK);
    turns(1);
    updater_forget();
    assert(!segap_updates_server_allowed());
    turns(1);
    assert(!*secret(SWITCH) && image("device", "b6", held_sum) == ESP_ERR_NOT_ALLOWED);
    HAS(all(), "\"state\":\"NONE\"");
    HAS(all_text, "\"allowed\":false,\"checkedAt\":null,\"error\":null,\"device\":null,\"radio\":null}");
    remote_on = true;
    assert(segap_updates_server_allowed());     // the older switch counts as well
    remote_on = false;
    segap_updates_allow_server(true);
    boot("0.4.0-1", false, "");
    assert(segap_updates_server_allowed());
}

static void test_odd_requests(void) {
    static const char *const keys[] = { "device", "radio", "version", "sha256", "size", "test", "notes", "reason", "utcOffsetMin", "what", "blobId", "error", "build" };
    with_server();
    for (int i = 0; i < 20000; i++) {
        cJSON *a = cJSON_CreateObject(), *at = a;
        for (int k = rand() % 8; k > 0; k--) {
            const char *key = keys[rand() % 13];
            switch (rand() % 7) {
            case 0: at = cJSON_AddObjectToObject(a, key); break;
            case 1: cJSON_AddNumberToObject(at, key, rand() % 3 ? rand() % 100 : 1e300); break;
            case 2: cJSON_AddStringToObject(at, key, SUM_A); break;
            case 3: cJSON_AddStringToObject(at, key, "0.4.1-1"); break;
            case 4: cJSON_AddNullToObject(at, key); break;
            case 5: cJSON_AddStringToObject(at, key, rand() % 2 ? "device" : "\x01\xFF"); break;
            default: cJSON_AddItemToObject(at, key, cJSON_CreateArray());
            }
        }
        esp_err_t e = ESP_OK;
        cJSON_Delete(rand() % 2 ? updater_offer(a, &e, &why) : updater_image(a, &e, &why));
        cJSON_Delete(a);
        if (i % 50) continue;
        if (job.phase == IDLE && offers("0.4.1-1", true, 1) == ESP_OK) install(SEGAP_FROM_SERVER, rand() % 2, "", false);
        turns(1);
        all();
    }
}

static void test_others(void) {
    // a file on the page, and the server's older requests
    fresh();
    upd = (segap_update_status_t){ .state = SEGAP_UPDATE_LOADING, .version = "0.4.1-1", .size = 500, .done = 5 };
    turns(1);
    HAS(all(), "\"now\":{\"state\":\"LOADING\",\"what\":\"device\",\"source\":\"file\",\"automatic\":false,\"version\":\"0.4.1-1\",\"build\":0,\"done\":5,\"size\":500,");
    assert(install(SEGAP_FROM_GITHUB, SEGAP_FW_DEVICE, "", false) == ESP_ERR_INVALID_STATE);
    upd.state = SEGAP_UPDATE_FAILED;
    strcpy(upd.message, "The file is damaged");
    turns(3);
    HAS(all(), "\"what\":\"device\",\"source\":\"file\",\"from\":\"0.4.0-1\",\"to\":\"0.4.1-1\",\"message\":\"The file is damaged\"}");
    upd = (segap_update_status_t){ .state = SEGAP_UPDATE_READY, .what = SEGAP_FW_RADIO, .version = "2.13.1", .build = 2 };
    turns(1);
    boot("0.4.0-1", false, "");
    radio.running = radio.stored = 2;
    turns(1);
    HAS(brief(), "\"ok\":true,\"automatic\":false,\"what\":\"radio\",\"source\":\"file\",\"from\":\"1\",\"to\":\"2\"");
    esp_err_t e = ESP_OK;
    cJSON *o = release_upgrade("0.4.1-1", 20000, &e, &why);
    assert(o && e == ESP_OK);
    cJSON_Delete(o);
    upd.state = SEGAP_UPDATE_READY;
    turns(1);
    boot("0.4.0-1", false, "0.4.1-1");
    turns(1);
    HAS(all(), "\"ok\":false,\"automatic\":false,\"what\":\"device\",\"source\":\"github\"");
    HAS(all_text, "\"givenUp\":[\"0.4.1-1\"]");

    // telemetry
    cJSON *t = updater_tel();
    char *s = cJSON_PrintUnformatted(t);
    HAS(s, "{\"board\":\"osptek-p4c5-rev1\",\"radio\":{\"chip\":\"esp32c5\",\"build\":2,\"wanted\":1,\"needed\":false,\"problem\":null},\"auto\":\"off\",\"serverAllowed\":false,\"blocked\":null,\"newer\":null,\"last\":{\"at\":");
    free(s);
    cJSON_Delete(t);
    board.radio = false;
    HAS(all(), "\"trial\":false},\"radio\":null,\"now\"");
    board.radio = true;

    // a firmware that was confirmed and crashed again and again later, when the last news was the radio's file already: not tomorrow again
    fresh();
    configure(SEGAP_UPDATE_FROM_GITHUB, true);
    segap_secret_set(LAST, "{\"what\":\"radio\",\"source\":\"github\",\"from\":\"0\",\"to\":\"1\",\"ok\":true}");
    crashed = "0.4.1-1";
    boot("0.4.0-1", false, "");
    crashed = "";
    auto_day();
    auto_day();
    assert(asks && !fetches);
    HAS(all(), "\"givenUp\":[\"0.4.1-1\"]");

    // what is in the store may be damaged, or from another version
    static const char *const odd[] = { "", "{", "[]", "{}", "{\"at\":\"x\",\"what\":5,\"open\":true}", "{\"open\":true,\"what\":\"radio\",\"to\":\"xx\"}",
        "{\"open\":true,\"written\":true,\"to\":\"a b c d e f g h i j k l m n\"}" };
    for (size_t i = 0; i < sizeof odd / sizeof *odd; i++) {
        fresh();
        segap_secret_set(LAST, odd[i]);
        segap_secret_set(ZONE, "99999");
        segap_secret_set(DAY, "x");
        segap_secret_set(NEVER, "  junk  ");
        boot("0.4.0-1", false, i % 2 ? "unknown" : "");
        turns(700);
        HAS(all(), "\"zone\":\"utc\"");
    }
}

int main(void) {
    setbuf(stdout, NULL);
    test_zone_and_time();
    test_blocked();
    test_versions();
    test_sums();
    test_look();
    test_github_by_hand();
    test_own_releases();
    test_automatic();
    test_in_the_way();
    test_radio();
    test_server_offers();
    test_server_by_hand();
    test_server_automatic();
    test_odd_requests();
    test_others();
    cJSON_Delete(releases);
    blob_forget();
    free(all_text);
    free(short_text);
    puts("updater: all good");
}
