#include "card.h"
#include <ctype.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "blob.h"
#include "segap_int.h"
#include "telbuf.h"
#include "text.h"

#define PAGE 100
#define PATH 128

void card_tag(const char *id, char tag[CARD_TAG]) {
    int n = 0;
    for (; *id && n < CARD_TAG - 1; id++) if (isalnum((unsigned char)*id)) tag[n++] = *id;
    tag[n] = 0;
}

static bool there(void) {
    segap_store_state_t s;
    segap_store_state(&s);
    return s.state == SEGAP_CARD_READY;
}

bool card_keeps_reports(void) {
    if (!there()) return false;
    segap_plan_t *p = segap_plan_get();
    bool on = p && p->storage.enabled && p->storage.reports;
    segap_plan_free(p);
    return on;
}

// ---------------------------------------------------------------- reports

static void path_of(char path[PATH], int64_t window, const char *tag) { snprintf(path, PATH, "reports/%" PRId64 "-%s.json", window, tag); }

static bool window_of(const char *name, const char *tag, int64_t *window) {
    char want[PATH];
    *window = strtoll(name, NULL, 10);
    path_of(want, *window, tag);
    return *window > 0 && !strcmp(name, want + strlen("reports/"));
}

static bool removed(const char *dir, const char *name) {
    char path[PATH];
    return snprintf(path, sizeof path, "%s/%s", dir, name) < (int)sizeof path && segap_store_delete(path, NULL) == ESP_OK;
}

void card_write(const char *tag, int64_t window, const char *report) {
    char path[PATH];
    segap_why_t why = { 0 };
    static bool told;
    if (!card_keeps_reports()) return;
    path_of(path, window, tag);
    esp_err_t e = segap_store_put(path, report, strlen(report), &why);
    if (e != ESP_OK && !told) segap_log(ESP_LOG_WARN, SEGAP_LOG_AGENT, "Reports can't be kept on the SD card: %s", why.text);
    told = e != ESP_OK;
    path_of(path, window - CARD_DAYS * 86400000LL / TELBUF_WINDOW_MS, tag);     // one goes for each that comes
    if (e == ESP_OK) segap_store_delete(path, NULL);
}

// The file's text, NULL: not readable (*gone false) or no report (*gone true). Somebody may have written to the card: what is no report
// would make the server refuse the whole message.
static char *read_report(const char *name, size_t size, bool *no_report) {
    char path[PATH], *t = size > 1 && size <= TELBUF_BATCH ? ag_big_alloc(size + 1) : NULL;
    size_t at = 0, n = 1;
    *no_report = size <= 1 || size > TELBUF_BATCH;
    snprintf(path, sizeof path, "reports/%s", name);
    while (t && n && at < size) {
        n = size - at;
        if (segap_store_read(path, at, t + at, &n, NULL) != ESP_OK) { free(t); return NULL; }
        at += n;
    }
    if (!t) return NULL;
    t[at] = 0;
    cJSON *o = ag_utf8_ok(t, at) && ag_json_depth_ok(t, at, 32) ? cJSON_ParseWithLengthOpts(t, at + 1, NULL, true) : NULL;   // and nothing behind it
    if (strcmp(ag_json_str(o, "t"), "tel") || !cJSON_IsNumber(cJSON_GetObjectItemCaseSensitive(o, "time"))) {
        *no_report = true;
        free(t);
        t = NULL;
    }
    cJSON_Delete(o);
    return t;
}

char *card_batch(const char *tag, int64_t windows[CARD_WINDOWS], int *n) {
    static const char head[] = "{\"t\":\"tel.batch\",\"items\":[";
    size_t at = sizeof head - 1;
    char *out = NULL;
    *n = 0;
    if (!there()) return NULL;
    for (bool again = true; again && !*n; ) {       // a whole page may be somebody else's
        cJSON *files = segap_store_list("reports", 0, PAGE, NULL);
        const cJSON *f;
        again = false;
        cJSON_ArrayForEach(f, files) {
            const char *name = ag_json_str(f, "name");
            const cJSON *size = cJSON_GetObjectItemCaseSensitive(f, "size");
            bool no_report = true;
            int64_t w;
            char *t = NULL;
            size_t len = cJSON_IsNumber(size) && size->valuedouble > 0 ? (size_t)size->valuedouble : 0;
            if (*n == CARD_WINDOWS || (*n && at + len + 3 > TELBUF_BATCH)) break;
            if (window_of(name, tag, &w)) t = read_report(name, len, &no_report);
            if (!t) {
                if (no_report && removed("reports", name)) again = true;
                continue;
            }
            len = strlen(t);
            char *more = out ? ag_big_realloc(out, at + len + 4) : ag_big_alloc(at + len + 4);
            if (!more) { free(t); break; }
            if (!out) memcpy(more, head, sizeof head);
            out = more;
            if (*n) out[at++] = ',';
            memcpy(out + at, t, len);
            at += len;
            free(t);
            windows[(*n)++] = w;
        }
        cJSON_Delete(files);
    }
    if (out) memcpy(out + at, "]}", 3);
    return out;
}

bool card_sent(const char *tag, const int64_t *windows, int n) {
    bool ok = true;
    char path[PATH];
    if (!there()) return true;
    for (int i = 0; i < n; i++) {
        path_of(path, windows[i], tag);
        esp_err_t e = segap_store_delete(path, NULL);
        if (e != ESP_OK && e != ESP_ERR_NOT_FOUND) ok = false;      // not there: it was never written
    }
    return ok;
}

void card_forget(void) {
    for (bool again = there(); again; ) {
        cJSON *files = segap_store_list("reports", 0, PAGE, NULL);
        const cJSON *f;
        again = false;
        cJSON_ArrayForEach(f, files) if (removed("reports", ag_json_str(f, "name"))) again = true;
        cJSON_Delete(files);
    }
}

// ---------------------------------------------------------------- images

// Removes the oldest until there is room for one more.
static void make_room(void) {
    for (bool full = true; full; ) {
        char oldest[PATH] = "";
        double first = 0;
        int count = 0;
        for (int n = 1; n; count += n) {
            cJSON *files = segap_store_list("images", count, PAGE, NULL);
            const cJSON *f;
            n = cJSON_GetArraySize(files);
            cJSON_ArrayForEach(f, files) {
                const cJSON *t = cJSON_GetObjectItemCaseSensitive(f, "time");
                double at = cJSON_IsNumber(t) ? t->valuedouble : 0;
                if (oldest[0] && at >= first) continue;
                snprintf(oldest, sizeof oldest, "%s", ag_json_str(f, "name"));
                first = at;
            }
            cJSON_Delete(files);
        }
        full = count >= CARD_IMAGES && removed("images", oldest);
    }
}

void card_images(void) {
    blob_t *b;
    while (there() && (b = blob_next_used())) {
        size_t size, n = 1;
        const char *sha256;
        char path[PATH], c;
        segap_why_t why = { 0 };
        const uint8_t *data = blob_data(b, &size, &sha256);
        snprintf(path, sizeof path, "images/%s.bin", sha256);
        if (segap_store_read(path, size - 1, &c, &n, NULL) != ESP_OK || n != 1) {
            make_room();
            if (segap_store_put(path, data, size, &why) != ESP_OK) segap_log(ESP_LOG_WARN, SEGAP_LOG_AGENT, "An image can't be kept on the SD card: %s", why.text);
        }
        blob_release(b);
    }
}
