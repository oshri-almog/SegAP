#include "updater_rules.h"
#include <math.h>
#include <stdio.h>
#include <string.h>
#include "release.h"

#define MINUTE  60000LL
#define HOUR    (60 * MINUTE)
#define DAY     (24 * HOUR)
#define SPREAD  (30 * MINUTE)

bool rules_offset_ok(int32_t min) { return min >= -720 && min <= 840; }

int32_t rules_zone(int32_t server, bool has_position, double lon, const char **name) {
    bool place = has_position && lon >= -180 && lon <= 180;
    *name = rules_offset_ok(server) ? "server" : place ? "position" : "utc";
    return rules_offset_ok(server) ? server : place ? (int32_t)lround(lon / 15) * 60 : 0;
}

int32_t rules_day(int64_t now, int32_t offset) { return (int32_t)((now + offset * MINUTE) / DAY); }

static int64_t hour_at(int32_t day, int32_t offset, int hour) { return day * DAY + hour * HOUR - offset * MINUTE; }

static int64_t look_at(int32_t day, int32_t offset, int hour, uint32_t seed) {
    uint32_t x = seed ^ (uint32_t)day * 2654435761u;        // the same number all day long
    x = (x ^ x >> 16) * 0x45D9F3Bu;
    x = (x ^ x >> 16) * 0x45D9F3Bu;
    return hour_at(day, offset, hour) + (x ^ x >> 16) % (SPREAD + 1);
}

bool rules_due(int64_t now, int32_t offset, int hour, uint32_t seed, int32_t looked) {
    int32_t day = rules_day(now, offset);
    return now > 0 && day != looked && now >= look_at(day, offset, hour, seed) && now < hour_at(day, offset, hour) + HOUR;
}

int64_t rules_next(int64_t now, int32_t offset, int hour, uint32_t seed, int32_t looked) {
    int32_t day = rules_day(now, offset);
    if (now <= 0) return 0;
    bool over = day == looked || now >= hour_at(day, offset, hour) + HOUR;
    return look_at(day + over, offset, hour, seed);
}

const char *rules_blocked(const rules_state_t *s) {
    if (s->server && !s->allowed) return "Firmware from the management server is not allowed on this device's own page";
    if (s->server && !s->enrolled) return "This device has no management server";
    if (s->server && s->connected && s->cant) return "This management server can't hand out firmware: update it first";
    if (s->safe) return "The device runs in safe mode";
    if (s->trial) return "The running firmware is new and still on trial";
    if (s->loading) return "An update is under way";
    if (s->change) return "A change of the settings is still on trial";
    if (!s->clock) return "The clock isn't set";
    if (s->server ? !s->connected : !s->internet) return s->server ? "There is no connection to the management server" : "There is no internet";
    return NULL;
}

// The place of a version in the list, NULL = it isn't there.
static const char *find(const char *never, const char *version) {
    size_t n = strlen(version);
    for (const char *p = never; n && *p; p += strspn(p, " ")) {
        size_t k = strcspn(p, " ");
        if (k == n && !memcmp(p, version, n)) return p;
        p += k;
    }
    return NULL;
}

bool rules_never_has(const char *never, const char *version) { return find(never, version) != NULL; }

void rules_never_remove(char never[RULES_NEVER], const char *version) {
    char *p = (char *)find(never, version);
    if (!p) return;
    char *rest = p + strlen(version);
    rest += strspn(rest, " ");
    memmove(p, rest, strlen(rest) + 1);
    size_t n = strlen(never);
    if (n && never[n - 1] == ' ') never[n - 1] = 0;
}

void rules_never_add(char never[RULES_NEVER], const char *version) {
    if (!release_version_ok(version)) return;
    rules_never_remove(never, version);
    int words = 0;
    for (const char *p = never; *p; words++) { p += strcspn(p, " "); p += strspn(p, " "); }
    while (words-- >= 4) {
        char *rest = never + strcspn(never, " ");
        rest += strspn(rest, " ");
        memmove(never, rest, strlen(rest) + 1);
    }
    size_t n = strlen(never);
    snprintf(never + n, RULES_NEVER - n, "%s%s", n ? " " : "", version);
}

bool rules_takes(const char *version, bool is_test, const char *running, bool test, const char *never) {
    return release_version_ok(version) && release_version_ok(running) && release_compare(version, running) > 0 && (test || !is_test) && !rules_never_has(never, version);
}

int rules_pick(const rules_version_t *v, int n, const char *running, bool test, const char *never, const char *below) {
    int best = -1;
    for (int i = 0; i < n; i++) {
        if (!rules_takes(v[i].version, v[i].test, running, test, never) || (below && release_compare(v[i].version, below) >= 0)) continue;
        if (best < 0 || release_compare(v[i].version, v[best].version) > 0) best = i;
    }
    return best;
}

const char *rules_radio(uint32_t build, uint32_t running, uint32_t wanted, uint32_t stored, bool refused) {
    if (build < wanted) return "This firmware for the radio is older than what this device needs";
    if (build == running) return "The radio has this firmware already";
    return refused && build == stored ? "The radio didn't take this firmware before" : NULL;
}
