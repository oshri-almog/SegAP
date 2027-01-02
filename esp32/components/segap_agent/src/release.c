#include "release.h"
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "blob.h"
#include "get.h"
#include "proto.h"
#include "segap_int.h"
#include "text.h"

#ifdef ESP_PLATFORM
#include "esp_chip_info.h"
static int chip_revision(void) { esp_chip_info_t c; esp_chip_info(&c); return c.revision; }
#else
static int chip_revision(void) { return 103; }
#endif

// Where the releases are: segap_config_t's release_repo, release_tag, release_asset (apps/segap: oshri-almog/SegAP, esp32-v, segap). An image of
// another project is refused by segap/update.h in any case.
#define REPO        (segap_ident()->release_repo)
#define TAG         (segap_ident()->release_tag)
#define ASSET       (segap_ident()->release_asset)
#define EDITION     "esp32"
#define RECORD      "agent.upgrade" // secret store: "<from> <to>", and " back" once the board has gone back
#define PER_PAGE    30              // the repository has other releases too
#define PAGES       4
#define ENOUGH      6               // what the server's page shows
#define LIST_MAX    (1024 * 1024)
#define SUMS_MAX    (64 * 1024)

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static char from[21], to[21];       // the last upgrade the server asked for, "" = none
static bool went_back, loading;     // loading: since the last start

// ---------------------------------------------------------------- versions, names, lists

bool release_version_ok(const char *v) {
    static const char after[] = "..-";
    for (int i = 0; ; i++) {
        size_t n = strspn(v, "0123456789");
        if (n < 1 || n > 3 || v[n] != after[i]) return false;
        if (i == 3) return true;        // after[3] is the end
        v += n + 1;
    }
}

int release_compare(const char *a, const char *b) {
    for (int i = 0; i < 4; i++) {
        char *x, *y;
        long d = strtol(a, &x, 10) - strtol(b, &y, 10);
        if (d) return d > 0 ? 1 : -1;
        a = *x ? x + 1 : x;
        b = *y ? y + 1 : y;
    }
    return 0;
}

void release_file(char out[96], const char *asset, const char *version, const char *board, int revision) {
    snprintf(out, 96, "%.23s_%.20s_%.24s-rev%d.bin", asset, version, board, revision < 300 ? 1 : 3);
}

// How the firmware is called in texts: "SegAP 0.3.0-1 runs", "rtl433-p4 0.1.0-2 runs"
const char *release_word(void) { return !strcmp(ASSET, "segap") ? "SegAP" : segap_ident()->product; }

bool release_sum(char *sums, const char *file, char hex[65]) {
    char *next = NULL;
    for (char *l = strtok_r(sums, "\r\n", &next); l; l = strtok_r(NULL, "\r\n", &next)) {
        size_t n = strcspn(l, " ");
        char *name = l + n + strspn(l + n, " ");
        if (*name == '*') name++;
        if (n != 64 || strcmp(name, file)) continue;
        for (int i = 0; i < 64; i++) hex[i] = l[i] >= 'A' && l[i] <= 'F' ? l[i] + 32 : l[i];
        hex[64] = 0;
        return ag_hex_ok(hex, 64);
    }
    return false;
}

static bool listed(const cJSON *list, const char *version) {
    const cJSON *r;
    cJSON_ArrayForEach(r, list) if (!strcmp(ag_json_str(r, "version"), version)) return true;
    return false;
}

int release_read(const char *json, size_t n, const char *prefix, cJSON *list) {
    cJSON *all = ag_json_depth_ok(json, n, 32) ? cJSON_ParseWithLength(json, n) : NULL;
    const cJSON *r;
    size_t k = strlen(prefix);
    int entries = cJSON_IsArray(all) ? 0 : -1;
    if (!entries) cJSON_ArrayForEach(r, all) {
        const char *tag = ag_json_str(r, "tag_name"), *v = strlen(tag) >= k ? tag + k : "";
        entries++;
        if (!k || strncmp(tag, prefix, k) || !release_version_ok(v) || cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(r, "draft")) || listed(list, v)) continue;
        cJSON *o = cJSON_CreateObject();
        cJSON_AddStringToObject(o, "version", v);
        ag_add_text(o, "name", ag_json_str(r, "name"), 120);
        cJSON_AddBoolToObject(o, "prerelease", cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(r, "prerelease")));
        ag_add_text(o, "published", ag_json_str(r, "published_at"), 40);
        ag_add_text(o, "url", ag_json_str(r, "html_url"), 200);
        int at = 0;                             // the newest first
        const cJSON *x;
        cJSON_ArrayForEach(x, list) {
            if (release_compare(v, ag_json_str(x, "version")) > 0) break;
            at++;
        }
        if (at < cJSON_GetArraySize(list)) cJSON_InsertItemInArray(list, at, o);
        else cJSON_AddItemToArray(list, o);
    }
    cJSON_Delete(all);
    return entries;
}

bool release_possible(void) { return REPO[0] && TAG[0] && ASSET[0]; }

static bool refuse_other(esp_err_t *e, segap_why_t *why) {
    if (release_possible()) return false;
    *e = segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This board runs a firmware of its own without releases: SegAP's releases aren't for it");
    return true;
}

cJSON *release_list(uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    if (refuse_other(e, why)) return NULL;
    cJSON *list = cJSON_CreateArray();
    for (int page = 1, entries = PER_PAGE; page <= PAGES && entries >= PER_PAGE && cJSON_GetArraySize(list) < ENOUGH; page++) {
        char url[160];
        int status;
        size_t n;
        segap_why_t w = { "" };
        snprintf(url, sizeof url, "https://api.github.com/repos/%s/releases?per_page=%d&page=%d", REPO, PER_PAGE, page);
        char *text = ag_get(url, "application/vnd.github+json", LIST_MAX, left_ms / (page == 1 ? 2 : 2 * (PAGES - 1)), &status, &n, &w);
        entries = text ? release_read(text, n, TAG, list) : -1;
        free(text);
        if (entries >= 0 || page > 1) continue;     // later pages are only more of the same
        cJSON_Delete(list);
        if (!status) *e = segap_fail(why, ESP_ERR_NOT_FOUND, "Can't reach the releases: %.150s", w.text);
        else if (status != 200) *e = segap_fail(why, ESP_ERR_NOT_FOUND, "The releases' server answered HTTP %d", status);
        else *e = segap_fail(why, ESP_ERR_NOT_FOUND, "The releases' server sent no list");
        return NULL;
    }
    const char *current = segap_ident()->version, *newest = ag_json_str(cJSON_GetArrayItem(list, 0), "version");
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "current", current);
    cJSON_AddStringToObject(o, "edition", EDITION);
    if (*newest && release_compare(newest, current) > 0) cJSON_AddStringToObject(o, "newer", newest);
    cJSON_AddItemToObject(o, "releases", list);
    return o;
}

// ---------------------------------------------------------------- an upgrade

static void record(const char *a, const char *b, bool back) {
    char t[64];
    snprintf(t, sizeof t, "%s %s%s", a, b, back ? " back" : "");
    segap_secret_set(RECORD, *a ? t : NULL);
    pthread_mutex_lock(&lock);
    snprintf(from, sizeof from, "%s", a);
    snprintf(to, sizeof to, "%s", b);
    went_back = back;
    pthread_mutex_unlock(&lock);
}

void release_begin(void) {
    char t[64], a[21], b[21], c[8] = "";
    segap_update_status_t u;
    if (segap_secret_get(RECORD, t, sizeof t) != ESP_OK || sscanf(t, "%20s %20s %7s", a, b, c) < 2) return;
    segap_update_status(&u);
    bool back = c[0] || !strcmp(u.rolled_back, b);
    if (back && !c[0]) record(a, b, true);      // told only at the first start after it
    else {
        pthread_mutex_lock(&lock);
        strcpy(from, a);
        strcpy(to, b);
        went_back = back;
        pthread_mutex_unlock(&lock);
    }
}

// What the server's page reads while an upgrade runs.
static cJSON *fetch(const char *phase, const char *a, const char *b, const char *message) {
    char file[96];
    cJSON *o = cJSON_CreateObject(), *f = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "phase", phase);
    cJSON_AddStringToObject(o, "version", b);
    cJSON_AddStringToObject(o, "from", a);
    cJSON_AddStringToObject(o, "edition", EDITION);
    release_file(file, ASSET, b, segap_board()->id, chip_revision());
    cJSON_AddStringToObject(f, "name", file);
    cJSON_AddStringToObject(f, "role", "main");
    cJSON_AddItemToArray(cJSON_AddArrayToObject(o, "files"), f);
    cJSON_AddNumberToObject(o, "done", !strcmp(phase, "started"));
    if (*message) cJSON_AddStringToObject(o, "message", message);
    return o;
}

static cJSON *upgrade(const char *version, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    const char *current = segap_ident()->version;
    char base[160], url[280], file[96], sum[65];
    int status;
    size_t n;
    segap_update_status_t u;
    segap_why_t w = { "" };
    if (refuse_other(e, why)) return NULL;
    if (!release_version_ok(version)) *e = segap_fail(why, ESP_ERR_INVALID_ARG, "version must look like 0.2.0-1");
    else if (!strcmp(version, current)) *e = segap_fail(why, ESP_ERR_INVALID_ARG, "%s %s is installed already", release_word(), version);
    if (*e != ESP_OK) return NULL;
    segap_update_status(&u);
    if (u.trial) *e = segap_fail(why, ESP_ERR_INVALID_STATE, "The running firmware is new and still on trial, try again in a few minutes");
    else if (u.state == SEGAP_UPDATE_LOADING || u.state == SEGAP_UPDATE_READY) *e = segap_fail(why, ESP_ERR_INVALID_STATE, "An update is under way already");
    if (*e != ESP_OK) return NULL;
    snprintf(base, sizeof base, "https://github.com/%s/releases/download/%s%s", REPO, TAG, version);
    snprintf(url, sizeof url, "%s/SHA256SUMS", base);
    char *sums = ag_get(url, "*/*", SUMS_MAX, left_ms, &status, &n, &w);
    if (!sums) {
        if (status == 404) *e = segap_fail(why, ESP_ERR_NOT_FOUND, "There is no release %s%s", TAG, version);
        else if (status) *e = segap_fail(why, ESP_ERR_NOT_FOUND, "The release's server answered HTTP %d", status);
        else *e = segap_fail(why, ESP_ERR_NOT_FOUND, "Can't reach the release: %.150s", w.text);
        return NULL;
    }
    release_file(file, ASSET, version, segap_board()->id, chip_revision());
    bool there = release_sum(sums, file, sum);
    free(sums);
    if (!there) {
        *e = segap_fail(why, ESP_ERR_NOT_FOUND, "The release has no %s in its SHA256SUMS", file);
        return NULL;
    }
    snprintf(url, sizeof url, "%s/%s", base, file);
    record(current, version, false);        // before the start: the restart may come at any time
    *e = segap_update_fetch(url, version, sum, why);
    if (*e != ESP_OK) {
        record("", "", false);
        return NULL;
    }
    loading = true;
    segap_log(ESP_LOG_INFO, SEGAP_LOG_AGENT, "The server asked for the upgrade from %s to %s", current, version);
    return fetch("fetching", current, version, "");
}

#define VERSION_AT 48           // in an image: after its headers and the magic number, 32 bytes

static esp_err_t install(const blob_t *b, int size, const char *sha256, const char *version, int hold_min, segap_why_t *why) {
    const char *current = segap_ident()->version, *held_sha;
    char inside[33] = "";
    size_t n;
    const uint8_t *image = blob_data(b, &n, &held_sha);
    if (n != (size_t)size || strcmp(held_sha, sha256)) return segap_fail(why, ESP_ERR_INVALID_ARG, "The image is held with another size or SHA-256");
    if (n > VERSION_AT + 32) memcpy(inside, image + VERSION_AT, 32);
    if (strcmp(inside, version)) return segap_fail(why, ESP_ERR_INVALID_ARG, "The image holds version '%.20s', not %s", release_version_ok(inside) ? inside : "unknown", version);
    record(current, version, false);        // before the start: the restart may come at any time
    loading = true;
    segap_log(ESP_LOG_WARN, SEGAP_LOG_AGENT, "The server installs the firmware %s, SHA-256 %.16s..., instead of %s", version, sha256, current);
    esp_err_t e = segap_update_image(image, n, sha256, (uint32_t)hold_min * 60, why);
    if (e != ESP_OK) record("", "", false);
    return e;
}

static pthread_mutex_t one = PTHREAD_MUTEX_INITIALIZER;

cJSON *release_install(const cJSON *args, esp_err_t *e, segap_why_t *why) {
    const char *id, *version = ag_json_str(args, "version"), *sha256 = ag_json_str(args, "sha256");
    int size, hold;
    segap_update_status_t u;
    segap_update_status(&u);
    *e = ESP_ERR_INVALID_ARG;
    if (!ag_arg_text(args, "blobId", 64, &id, why) || !ag_arg_int(args, "size", 1, BLOB_SIZE_MAX, 0, &size, why) || !ag_arg_int(args, "holdMin", 0, 60, 0, &hold, why)) return NULL;
    if (!ag_hex_ok(sha256, 64)) { segap_fail(why, *e, "sha256 must be 64 lowercase hex digits"); return NULL; }
    if (!release_version_ok(version)) { segap_fail(why, *e, "version must look like 0.2.1-1"); return NULL; }
    if (!strcmp(version, segap_ident()->version)) { segap_fail(why, *e, "%s %s is installed already", release_word(), version); return NULL; }
    bool busy = u.state == SEGAP_UPDATE_LOADING || u.state == SEGAP_UPDATE_READY;       // its record stays
    if (u.trial || busy || pthread_mutex_trylock(&one)) {
        *e = segap_fail(why, ESP_ERR_INVALID_STATE, u.trial ? "The running firmware is new and still on trial: confirm it first" : "An update is under way already");
        return NULL;
    }
    blob_t *b = blob_take(id, why);
    if (b) *e = install(b, size, sha256, version, hold, why);
    blob_release(b);
    pthread_mutex_unlock(&one);
    if (*e != ESP_OK) return NULL;
    cJSON_Delete(blob_drop(args, e, why));  // 2 MB less until the restart
    *e = ESP_OK;
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "version", version);
    return o;
}

esp_err_t release_back(segap_why_t *why) {
    char a[21], b[21];
    esp_err_t e = segap_update_back(why);
    pthread_mutex_lock(&lock);
    strcpy(a, from);
    strcpy(b, to);
    pthread_mutex_unlock(&lock);
    if (e == ESP_OK && !strcmp(b, segap_ident()->version)) record(a, b, true);      // else the one before isn't known
    return e;
}

cJSON *release_upgrade(const char *version, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    if (pthread_mutex_trylock(&one)) {
        *e = segap_fail(why, ESP_ERR_INVALID_STATE, "An update is under way already");
        return NULL;
    }
    cJSON *o = upgrade(version, left_ms, e, why);
    pthread_mutex_unlock(&one);
    return o;
}

static void result(cJSON *o, bool ok, const char *a, const char *b, bool back, const char *format) {
    char t[160];
    snprintf(t, sizeof t, format, release_word(), b, a);
    cJSON *r = cJSON_AddObjectToObject(o, "result");
    cJSON_AddBoolToObject(r, "ok", ok);
    cJSON_AddStringToObject(r, "from", a);
    cJSON_AddStringToObject(r, "to", b);
    cJSON_AddBoolToObject(r, "rolledBack", back);
    cJSON_AddStringToObject(r, "message", t);
}

cJSON *release_status(void) {
    const char *current = segap_ident()->version;
    char a[21], b[21], line[120] = "";
    segap_update_status_t u;
    segap_update_status(&u);
    pthread_mutex_lock(&lock);
    strcpy(a, from);
    strcpy(b, to);
    bool back = went_back, mine = loading && !strcmp(u.version, b);     // else an update from the setup page
    pthread_mutex_unlock(&lock);
    cJSON *o = cJSON_CreateObject();
    bool running = u.state == SEGAP_UPDATE_LOADING || u.state == SEGAP_UPDATE_READY || u.trial;
    cJSON_AddBoolToObject(o, "running", running);
    cJSON_AddStringToObject(o, "current", current);
    cJSON_AddStringToObject(o, "edition", EDITION);
    if (u.state == SEGAP_UPDATE_LOADING) {
        if (mine) cJSON_AddItemToObject(o, "fetch", fetch("fetching", a, b, ""));
        if (u.size) snprintf(line, sizeof line, "%u of %u KB loaded", (unsigned)(u.done / 1024), (unsigned)(u.size / 1024));
        else snprintf(line, sizeof line, "%u KB loaded", (unsigned)(u.done / 1024));
    } else if (u.state == SEGAP_UPDATE_READY) {
        if (mine) cJSON_AddItemToObject(o, "fetch", fetch("started", a, b, ""));
        strcpy(line, "The new firmware is written and checked: it starts with the next restart");
    } else if (u.state == SEGAP_UPDATE_FAILED && mine) cJSON_AddItemToObject(o, "fetch", fetch("failed", a, b, u.message));
    else if (u.trial) {
        if (!strcmp(current, b)) cJSON_AddItemToObject(o, "fetch", fetch("started", a, b, ""));
        if (u.hold_s) snprintf(line, sizeof line, "%s %s runs on trial: it goes back %u minutes after its start unless somebody keeps it", release_word(), current, (unsigned)(u.hold_s / 60));
        else snprintf(line, sizeof line, "%s %s runs on trial: it stays once it has proven itself", release_word(), current);
    } else if (*b && !strcmp(current, b)) result(o, true, a, b, false, "%s %s runs");
    else if (*b && !strcmp(current, a) && back) result(o, false, a, b, true, "%s %s did not prove itself: %s runs again");
    else if (*b && !strcmp(current, a)) result(o, false, a, b, false, "%.0sThe upgrade to %s did not happen: %s still runs");
    if (line[0]) cJSON_AddItemToArray(cJSON_AddArrayToObject(o, "log"), cJSON_CreateString(line));
    return o;
}
