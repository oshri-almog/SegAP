#include "ts_rules.h"
#include <stdio.h>
#include <string.h>
#include <strings.h>

ts_do_t ts_next(const ts_facts_t *f) {
    if (!f->login) return f->lib == TS_LIB_OFF ? TS_DO_NOTHING : TS_DO_STOP;
    if (f->lib == TS_LIB_OFF) return f->online && f->clock && f->now_ms >= f->not_before_ms ? TS_DO_START : TS_DO_NOTHING;
    if (f->lib == TS_LIB_REFUSED) return TS_DO_REFUSED;
    if (f->ip && f->used_ip && f->ip != f->used_ip) return TS_DO_RESTART;
    if (f->routes_new && (!f->routes_ms || f->now_ms - f->routes_ms >= TS_ROUTES_GAP_MS)) return TS_DO_ROUTES;
    if (f->online && f->moved_ms && f->now_ms - f->moved_ms >= TS_SETTLE_MS) return TS_DO_REBIND;
    // The library reaches nobody whose relay is in another region. That shows only when the direct way ends, and then the server is away
    // for minutes: so the move comes as soon as the regions are known to differ, at most every ten minutes, and it is remembered.
    if (f->lib == TS_LIB_UP && f->relay && f->server_relay && f->relay != f->server_relay &&
        (!f->relay_ms || f->now_ms - f->relay_ms >= TS_RELAY_GAP_MS)) return TS_DO_MOVE_RELAY;
    return TS_DO_NOTHING;
}

bool ts_key_ok(const char *key) {
    size_t n = key ? strlen(key) : 0;
    if (n < 12 || n > 200 || strncmp(key, "tskey-", 6)) return false;
    return strspn(key, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_") == n;
}

bool ts_label_ok(const char *s) {
    size_t n = s ? strlen(s) : 0;
    return n >= 1 && n <= 63 && strspn(s, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-") == n && s[0] != '-' && s[n - 1] != '-';
}

// ---------------------------------------------------------------- routes

static bool in(ts_net_t small, ts_net_t big) { return (small.mask & big.mask) == big.mask && (small.ip & big.mask) == (big.ip & big.mask); }

static bool known(const ts_routes_t *r, ts_net_t net) {
    for (int i = 0; i < r->n; i++) if (in(net, r->net[i])) return true;
    return false;
}

int ts_routes_make(const ts_net_t *shared, int n, ts_net_t block, ts_routes_t *out, ts_net_t *left) {
    memset(out, 0, sizeof *out);
    bool whole = false;
    for (int i = 0; i < n; i++) {
        if (!shared[i].mask || shared[i].mask == UINT32_MAX) continue;
        whole = block.mask && in(shared[i], block);
        if (!whole) break;
    }
    if (whole) out->net[out->n++] = (ts_net_t){ block.ip & block.mask, block.mask };
    int over = 0;
    for (int boards = 0; boards < 2; boards++) {
        for (int i = 0; i < n; i++) {
            ts_net_t s = { shared[i].ip & shared[i].mask, shared[i].mask };
            // no address yet; and never "everything": that would make this device an exit node
            if (!s.ip || !s.mask || (s.mask == UINT32_MAX) != boards || known(out, s)) continue;
            if (out->n < TS_ROUTES) out->net[out->n++] = s;
            else if (!over++) *left = s;
        }
    }
    return over;
}

bool ts_routes_cover(const ts_routes_t *a, const ts_routes_t *b) {
    for (int i = 0; i < b->n; i++) if (!known(a, b->net[i])) return false;
    return true;
}

bool ts_routes_same(const ts_routes_t *a, const ts_routes_t *b) { return a->n == b->n && ts_routes_cover(a, b) && ts_routes_cover(b, a); }

void ts_net_text(ts_net_t net, char out[19]) {
    snprintf(out, 19, "%u.%u.%u.%u/%d", (unsigned)(net.ip >> 24), (unsigned)(net.ip >> 16 & 255), (unsigned)(net.ip >> 8 & 255), (unsigned)(net.ip & 255), __builtin_popcount(net.mask));
}

void ts_routes_text(const ts_routes_t *r, char *out, size_t size) {
    snprintf(out, size, "%s", r->n ? "" : "nothing");
    for (int i = 0; i < r->n; i++) {
        char one[19];
        ts_net_text(r->net[i], one);
        size_t at = strlen(out);
        snprintf(out + at, size - at, "%s%s", i ? ", " : "", one);
    }
}

bool ts_is_person(const char *user, const char *host, const char *own) {
    const char *at = strchr(user, '@'), *theirs = strchr(host, '.'), *ours = strchr(own, '.');
    if (!at || at == user || !at[1] || !theirs || !ours || !theirs[1]) return false;
    size_t n = strlen(theirs), m = strlen(ours);
    if (n && theirs[n - 1] == '.') n--;
    if (m && ours[m - 1] == '.') m--;
    return n == m && n > 1 && !strncasecmp(theirs, ours, n);
}
