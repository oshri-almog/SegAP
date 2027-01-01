// The configuration store on the board: files, locks, events and the time of a trial. The rules are in config_rules.c, what
// is written when in config_store.c.
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "config_store.h"
#include "core_int.h"
#include "esp_random.h"
#include "freertos/semphr.h"
#include "mbedtls/sha256.h"
#include "text.h"

_Static_assert(CFG_HOTSPOT == SEGAP_CFG_HOTSPOT && CFG_UPLINKS == SEGAP_CFG_UPLINKS && CFG_USB == SEGAP_CFG_USB && CFG_OTHER == SEGAP_CFG_OTHER, "same bits");

static cfg_store_t store;
static SemaphoreHandle_t lock;          // short: store.doc, pw, rev, trial, and the two below
static SemaphoreHandle_t editing;       // one change at a time, held over the flash write
static int64_t trial_end;               // ms, while store.trial
static bool confirmed;                  // not written yet
static bool write_ok = true;

// ---------------------------------------------------------------- files

static const char *const paths[2] = { "/sg/config.a", "/sg/config.b" };
#define TEMPORARY "/sg/config.new"
typedef struct { int slot; const uint8_t *data; size_t len; } write_t;

static bool load_file(int slot, uint8_t **data, size_t *len) {
    struct stat st;
    if (stat(paths[slot], &st) != 0 || st.st_size <= 0 || st.st_size > CFG_MAX_TEXT * 2) return false;
    int f = open(paths[slot], O_RDONLY);
    if (f < 0) return false;
    *data = malloc(st.st_size);
    ssize_t n = *data ? read(f, *data, st.st_size) : -1;
    close(f);
    if (n != st.st_size) {
        free(*data);
        *data = NULL;
        return false;
    }
    *len = n;
    return true;
}

// Under another name first: the component syncs a file right after opening it, so one opened with O_TRUNC is empty until the
// new content is there. The rename is one step for LittleFS: a power cut leaves the old file or the new one.
static esp_err_t write_file(void *arg) {
    const write_t *w = arg;
    int f = open(TEMPORARY, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (f < 0) return ESP_FAIL;
    bool ok = write(f, w->data, w->len) == (ssize_t)w->len && fsync(f) == 0;
    ok = close(f) == 0 && ok && rename(TEMPORARY, paths[w->slot]) == 0;
    return ok ? ESP_OK : ESP_FAIL;
}

static bool save_file(int slot, const uint8_t *data, size_t len) {
    write_t w = { slot, data, len };
    write_ok = segap_flash_run(write_file, &w) == ESP_OK;
    if (!write_ok) segap_log(ESP_LOG_ERROR, SEGAP_LOG_CORE, "the configuration can't be written to flash");
    return write_ok;
}

static void guard(bool on) {
    if (on) xSemaphoreTake(lock, portMAX_DELAY); else xSemaphoreGive(lock);
}

static void sha256_hex(const void *data, size_t len, char out[65]) {
    uint8_t h[32];
    mbedtls_sha256(data, len, h, 0);
    for (int i = 0; i < 32; i++) sprintf(out + 2 * i, "%02x", h[i]);
}

static const cfg_io_t io = { load_file, save_file, guard, sha256_hex };

bool core_cfg_write_ok(void) { return write_ok; }
void core_cfg_remove(void) {
    unlink(paths[0]);
    unlink(paths[1]);
    unlink(TEMPORARY);
}

// ---------------------------------------------------------------- start

static void random_password(char out[13]) {
    static const char set[] = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";     // nothing that looks alike
    for (int i = 0; i < 12; ) {
        uint32_t r = esp_random() >> 24;
        if (r < 256 / (sizeof set - 1) * (sizeof set - 1)) out[i++] = set[r % (sizeof set - 1)];
    }
    out[12] = 0;
}

static esp_err_t new_config(const char *hotspot_name) {
    char ssid[33], password[13];
    const char *suffix = segap_ident()->suffix;
    snprintf(ssid, sizeof ssid, "SegAP-%s", suffix);
    for (char *p = ssid + 6; *p && !hotspot_name; p++) if (*p >= 'a' && *p <= 'f') *p -= 32;
    if (hotspot_name) strlcpy(ssid, hotspot_name, sizeof ssid);
    random_password(password);
    cJSON *doc = cfg_rules_default(ssid, password);
    sg_wipe(password, sizeof password);
    cfg_result_t r = cfg_store_first(&store, doc);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_CORE, "new configuration, hotspot \"%s\"", ssid);
    return r == CFG_OK ? ESP_OK : r == CFG_NO_MEM ? ESP_ERR_NO_MEM : ESP_FAIL;
}

static void tell_later(void) {
    const cJSON *p, *later = store.next.doc ? store.next.later : store.later;
    cJSON_ArrayForEach(p, later) segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "needs a newer firmware and has no effect: %s", p->valuestring);
}

static void check_loaded(void) {        // written by another firmware version, perhaps with other limits
    cJSON *problems = cJSON_CreateArray(), *later = cJSON_CreateArray();
    cfg_rules_check(store.doc, store.pw, problems, later);
    const cJSON *p;
    cJSON_ArrayForEach(p, problems) segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "stored configuration: %s", p->valuestring);
    cJSON_Delete(problems);
    cJSON_Delete(later);
    tell_later();
}

// The configuration is lost, but the board belongs to a server: back to the Wi-Fi network over which that was reached.
static void join_last_wifi(void) {
    char ssid[33], password[65], token[256];
    bool enrolled = segap_secret_get(SEGAP_SECRET_SERVER, token, sizeof token) != ESP_ERR_NOT_FOUND;
    sg_wipe(token, sizeof token);
    if (!enrolled || !segap_cfg_last_wifi(ssid, password)) return;
    segap_cfg_result_t r;
    esp_err_t e = segap_cfg_set_wifi(ssid, password, SEGAP_BY_BOARD, &r);
    sg_wipe(password, sizeof password);
    cJSON_Delete(r.problems);
    segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "the configuration is lost: %s the Wi-Fi network over which the server was last reached, \"%s\"", e == ESP_OK ? "joining" : "can't join", ssid);
}

esp_err_t segap_cfg_start(const char *hotspot_name) {
    lock = xSemaphoreCreateMutex();
    editing = xSemaphoreCreateMutex();
    if (!lock || !editing) return ESP_ERR_NO_MEM;
    struct stat st;
    bool had = stat(paths[0], &st) == 0 || stat(paths[1], &st) == 0;
    switch (cfg_store_load(&store, &io)) {
    case CFG_WENT_BACK:
        segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "restarted before the server confirmed its last change: the configuration before it is back");
        break;
    case CFG_LOADED: break;
    case CFG_EMPTY:
        if (had) segap_log(ESP_LOG_ERROR, SEGAP_LOG_CORE, "both copies of the configuration are damaged: starting as a new board");
        esp_err_t e = new_config(hotspot_name);
        join_last_wifi();
        return e;
    }
    check_loaded();
    return ESP_OK;
}

// ---------------------------------------------------------------- reading

static const char *stored_rev(void) { return store.next.doc ? store.next.rev : store.rev; }

static cJSON *read_doc(bool stored, char *rev) {
    if (rev) rev[0] = 0;
    if (!lock) return NULL;
    guard(true);
    stored &= store.next.doc != NULL;
    cJSON *d = cJSON_Duplicate(stored ? store.next.doc : store.doc, true);
    if (rev) strlcpy(rev, stored ? store.next.rev : store.rev, SEGAP_REV_SIZE);
    guard(false);
    return d;
}

cJSON *segap_cfg_get(char rev[SEGAP_REV_SIZE]) { return read_doc(false, rev); }
cJSON *segap_cfg_stored(char rev[SEGAP_REV_SIZE]) { return read_doc(true, rev); }

void segap_cfg_rev(char rev[SEGAP_REV_SIZE]) {
    rev[0] = 0;
    if (!lock) return;
    guard(true);
    strlcpy(rev, stored_rev(), SEGAP_REV_SIZE);
    guard(false);
}

esp_err_t segap_cfg_wifi_password(const char *ssid, char password[65]) {
    password[0] = 0;
    if (!lock || !ssid) return ESP_ERR_NOT_FOUND;
    esp_err_t e = ESP_ERR_NOT_FOUND;
    guard(true);
    const cJSON *esp = cJSON_GetObjectItemCaseSensitive(store.doc, "esp32"), *w, *p = cJSON_GetObjectItemCaseSensitive(store.pw, ssid);
    cJSON_ArrayForEach(w, cJSON_GetObjectItemCaseSensitive(esp, "wifi")) {
        const cJSON *s = cJSON_GetObjectItemCaseSensitive(w, "ssid"), *shown = cJSON_GetObjectItemCaseSensitive(w, "password");
        if (!cJSON_IsString(s) || strcmp(s->valuestring, ssid)) continue;
        bool open = cJSON_IsString(shown) && !shown->valuestring[0];    // never take a lost password for an open network
        if (open || cJSON_IsString(p)) e = ESP_OK;
        if (!open && e == ESP_OK) strlcpy(password, p->valuestring, 65);
    }
    guard(false);
    return e;
}

void segap_cfg_mask(cJSON *doc) { cfg_rules_mask(doc); }

bool segap_cfg_newer(void) {
    if (!lock) return false;
    guard(true);
    bool yes = cJSON_GetArraySize(store.later) > 0;
    guard(false);
    return yes;
}

esp_err_t segap_cfg_previous(void) { return lock && cfg_store_previous(&store) ? ESP_OK : ESP_ERR_NOT_FOUND; }

// ---------------------------------------------------------------- the last good Wi-Fi network

#define LAST_WIFI "wifi.last"           // secret store: "<name>\n<password>"; a name has no control characters

bool segap_cfg_last_wifi(char ssid[33], char password[65]) {
    char t[100];
    ssid[0] = password[0] = 0;
    char *end = segap_secret_get(LAST_WIFI, t, sizeof t) == ESP_OK ? strchr(t, '\n') : NULL;
    if (end) {
        *end = 0;
        strlcpy(ssid, t, 33);
        strlcpy(password, end + 1, 65);
    }
    sg_wipe(t, sizeof t);
    return ssid[0] != 0;
}

void segap_cfg_note_wifi(const char *ssid) {
    char had[33], had_password[65], password[65], t[100];
    if (!ssid || !*ssid || segap_cfg_wifi_password(ssid, password) != ESP_OK) return;
    if (!segap_cfg_last_wifi(had, had_password) || strcmp(had, ssid) || strcmp(had_password, password)) {
        snprintf(t, sizeof t, "%.32s\n%s", ssid, password);
        esp_err_t e = segap_secret_set(LAST_WIFI, t);
        if (e != ESP_OK) segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "the last good Wi-Fi network can't be noted down: %s", esp_err_to_name(e));
        sg_wipe(t, sizeof t);
    }
    sg_wipe(password, sizeof password);
    sg_wipe(had_password, sizeof had_password);
}

// ---------------------------------------------------------------- changing

static const char *who(segap_by_t by) {
    static const char *const names[] = { "the server", "the setup page", "the console", "the board", "the end of the trial" };
    return names[by];
}

static void report(uint32_t bits, segap_by_t by) {      // with `editing` held: the revision doesn't change here
    segap_log(ESP_LOG_INFO, SEGAP_LOG_CORE, "configuration changed by %s:%s%s%s%s, revision %.8s%s", who(by), bits & CFG_HOTSPOT ? " hotspot" : "",
              bits & CFG_UPLINKS ? " uplinks" : "", bits & CFG_USB ? " USB" : "", bits & CFG_OTHER ? " other" : "", stored_rev(),
              store.next.doc ? ", counts after safe mode" : store.trial ? ", on trial" : "");
    segap_emit(SEGAP_EVENT_CONFIG, stored_rev(), bits, by != SEGAP_BY_SERVER);
}

// Writes a confirmation that segap_cfg_confirm() left behind. With `editing` held.
static bool write_confirmation(void) {
    if (!confirmed) return true;
    if (cfg_store_confirm(&store) == CFG_NOT_WRITTEN) return false;
    guard(true);
    confirmed = false;
    guard(false);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_CORE, "configuration confirmed by the server");
    return true;
}

static cJSON *one_problem(const char *text) {
    cJSON *a = cJSON_CreateArray();
    cJSON_AddItemToArray(a, cJSON_CreateString(text));
    return a;
}

// With `editing` held.
static esp_err_t store_doc(const cJSON *doc, segap_by_t by, segap_cfg_result_t *res) {
    bool server = by == SEGAP_BY_SERVER;
    if (!write_confirmation()) return ESP_FAIL;
    // Nobody decided this one: it must not end the trial and so keep a change that cut the board off
    if (by == SEGAP_BY_BOARD && (store.trial || store.next.doc)) return ESP_ERR_INVALID_STATE;
    cJSON *problems = cJSON_CreateArray();
    uint32_t bits;
    cfg_result_t r = problems ? cfg_store_put(&store, doc, server, problems, &bits) : CFG_NO_MEM;
    if (r == CFG_REFUSED) { res->problems = problems; return ESP_ERR_INVALID_ARG; }
    cJSON_Delete(problems);
    if (r == CFG_SAME) return ESP_OK;
    if (r != CFG_OK) return r == CFG_NO_MEM ? ESP_ERR_NO_MEM : ESP_FAIL;
    res->changed = true;
    res->later = store.next.doc != NULL;
    guard(true);
    trial_end = core_ms() + SEGAP_CFG_TRIAL_S * 1000;
    guard(false);
    report(bits, by);
    tell_later();
    return ESP_OK;
}

static bool begin_change(segap_cfg_result_t *res) {
    memset(res, 0, sizeof *res);
    if (!editing) return false;
    xSemaphoreTake(editing, portMAX_DELAY);
    return true;
}
static esp_err_t end_change(esp_err_t e, segap_cfg_result_t *res) {
    segap_cfg_rev(res->rev);
    xSemaphoreGive(editing);
    return e;
}

esp_err_t segap_cfg_put(const cJSON *doc, const char *base_rev, segap_by_t by, segap_cfg_result_t *res) {
    if (!begin_change(res)) return ESP_ERR_INVALID_STATE;
    if (base_rev && strcmp(base_rev, stored_rev())) return end_change(ESP_ERR_INVALID_VERSION, res);
    return end_change(store_doc(doc, by, res), res);
}

esp_err_t segap_cfg_edit(segap_cfg_edit_fn fn, void *arg, segap_by_t by, segap_cfg_result_t *res) {
    if (!begin_change(res)) return ESP_ERR_INVALID_STATE;
    cJSON *doc = segap_cfg_stored(NULL);
    if (!doc) return end_change(ESP_ERR_NO_MEM, res);
    segap_why_t why = { 0 };
    esp_err_t e = fn(doc, arg, &why);
    if (e != ESP_OK) {
        res->problems = one_problem(why.text[0] ? why.text : "The change was not possible");
        e = ESP_ERR_INVALID_ARG;
    } else e = store_doc(doc, by, res);
    cfg_rules_wipe(doc);
    return end_change(e, res);
}

typedef struct { const char *id, *password; bool on, alone; } edit_t;
static esp_err_t done(const char *problem, segap_why_t *why) { return problem ? segap_fail(why, ESP_ERR_INVALID_ARG, "%s", problem) : ESP_OK; }

static esp_err_t edit_profile(cJSON *doc, void *arg, segap_why_t *why) { return done(cfg_rules_select_profile(doc, ((edit_t *)arg)->id), why); }
static esp_err_t edit_network(cJSON *doc, void *arg, segap_why_t *why) {
    const edit_t *e = arg;
    return done(cfg_rules_enable_network(doc, e->id, e->on, e->alone), why);
}
static esp_err_t edit_wifi(cJSON *doc, void *arg, segap_why_t *why) {
    const edit_t *e = arg;
    return done(cfg_rules_set_wifi(doc, e->id, e->password), why);
}

esp_err_t segap_cfg_select_profile(const char *id, segap_by_t by, segap_cfg_result_t *res) {
    return segap_cfg_edit(edit_profile, &(edit_t){ .id = id }, by, res);
}
esp_err_t segap_cfg_enable_network(const char *group_id, bool on, segap_by_t by, segap_cfg_result_t *res) {
    // the server pushes the others' state itself; two sides switching each other's networks would never end. A newer version's
    // document keeps its networks on: several of them are right there
    if (!lock) { memset(res, 0, sizeof *res); return ESP_ERR_INVALID_STATE; }
    guard(true);
    bool newer = cJSON_GetArraySize(store.next.doc ? store.next.later : store.later) > 0;
    guard(false);
    return segap_cfg_edit(edit_network, &(edit_t){ .id = group_id, .on = on, .alone = by != SEGAP_BY_SERVER && !newer }, by, res);
}
esp_err_t segap_cfg_set_wifi(const char *ssid, const char *password, segap_by_t by, segap_cfg_result_t *res) {
    return segap_cfg_edit(edit_wifi, &(edit_t){ .id = ssid, .password = password }, by, res);
}

// ---------------------------------------------------------------- trial

void segap_cfg_confirm(void) {
    if (!lock) return;
    guard(true);
    if (store.trial) confirmed = true;      // written by segap_cfg_tick: the caller may be anybody
    guard(false);
}

uint32_t segap_cfg_trial_left(void) {
    if (!lock) return 0;
    guard(true);
    int64_t left = store.trial && !confirmed ? trial_end - core_ms() : 0;
    guard(false);
    return left > 0 ? (left + 999) / 1000 : 0;
}

void segap_cfg_tick(void) {
    if (!lock) return;
    guard(true);
    bool write = confirmed, over = store.trial && !confirmed && core_ms() >= trial_end;
    guard(false);
    if (!write && !over) return;
    xSemaphoreTake(editing, portMAX_DELAY);
    guard(true);        // it may have been confirmed or changed while we waited
    over = store.trial && !confirmed && core_ms() >= trial_end;
    guard(false);
    uint32_t bits = 0;
    if (!over) write_confirmation();
    else {
        segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "no contact with the server for %d s after its change: the configuration before it comes back", SEGAP_CFG_TRIAL_S);
        cfg_store_undo(&store, &bits);
        report(bits, SEGAP_BY_ROLLBACK);
    }
    xSemaphoreGive(editing);
}
