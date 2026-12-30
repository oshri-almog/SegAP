#include "ts_rules.h"
#include <string.h>

ts_do_t ts_next(const ts_facts_t *f) {
    if (!f->login) return f->lib == TS_LIB_OFF ? TS_DO_NOTHING : TS_DO_STOP;
    if (f->lib == TS_LIB_OFF) return f->online && f->clock && f->now_ms >= f->not_before_ms ? TS_DO_START : TS_DO_NOTHING;
    if (f->lib == TS_LIB_REFUSED) return TS_DO_REFUSED;
    if (f->ip && f->used_ip && f->ip != f->used_ip) return TS_DO_RESTART;
    if (f->online && f->moved_ms && f->now_ms - f->moved_ms >= TS_SETTLE_MS) return TS_DO_REBIND;
    if (f->lib == TS_LIB_UP && f->wanted_ms && f->now_ms - f->wanted_ms >= TS_NO_SESSION_MS && f->relay && f->server_relay &&
        f->relay != f->server_relay && (!f->relay_ms || f->now_ms - f->relay_ms >= TS_RELAY_GAP_MS)) return TS_DO_MOVE_RELAY;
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
