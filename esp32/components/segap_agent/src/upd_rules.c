#include "upd_rules.h"
#include <math.h>
#include <stdio.h>
#include <string.h>
#include "release.h"
#include "text.h"

int64_t upd_next_ms(int64_t now_ms, bool first, unsigned check_h, uint32_t random) {
    int64_t base = first ? UPD_FIRST_MS : (int64_t)(check_h < 1 ? 1 : check_h > 168 ? 168 : check_h) * 3600000;
    int64_t spread = base / 10;         // +-10 %
    return now_ms + base - spread + (int64_t)(random % (uint32_t)(2 * spread + 1));
}

bool upd_in_window(int from, int to, int minute) {
    if (from < 0 || to < 0 || from == to) return true;
    return from < to ? minute >= from && minute < to : minute >= from || minute < to;
}

int upd_local_minute(int64_t epoch_ms, bool has_place, double lon) {
    int64_t minutes = epoch_ms / 60000;
    if (has_place && lon >= -180 && lon <= 180) minutes += (int64_t)lround(lon / 15) * 60;
    int m = (int)(minutes % 1440);
    return m < 0 ? m + 1440 : m;
}

static const cJSON *first_of(const cJSON *releases, const char *newer_than, bool pre, const char *refused) {
    const cJSON *r;
    cJSON_ArrayForEach(r, releases) {
        const char *v = ag_json_str(r, "version");
        if (!release_version_ok(v) || (!pre && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(r, "prerelease")))) continue;
        if (newer_than && release_compare(v, newer_than) <= 0) return NULL;        // newest first: none further down is newer
        if (refused && upd_refused(refused, v)) continue;
        return r;
    }
    return NULL;
}

const cJSON *upd_pick(const cJSON *releases, const char *current, bool pre, const char *refused) { return first_of(releases, current, pre, refused); }
const cJSON *upd_newest(const cJSON *releases, bool pre) { return first_of(releases, NULL, pre, NULL); }

bool upd_refused(const char *list, const char *v) {
    size_t n = strlen(v);
    for (const char *p = list; n && (p = strstr(p, v)); p += n)
        if ((p == list || p[-1] == ' ') && (p[n] == 0 || p[n] == ' ')) return true;
    return false;
}

void upd_refuse(char list[UPD_REFUSED], const char *v) {
    if (!release_version_ok(v) || upd_refused(list, v)) return;
    int words = 0;
    for (const char *p = list; *p; p++) words += *p == ' ';
    if (*list) words++;
    if (words >= 4) {                   // the oldest goes
        char *space = strchr(list, ' ');
        memmove(list, space + 1, strlen(space + 1) + 1);
    }
    size_t n = strlen(list);
    snprintf(list + n, UPD_REFUSED - n, "%s%s", n ? " " : "", v);
}
