#include "uplink_rules.h"
#include <string.h>

// ---------------------------------------------------------------- which uplink

#define RELAPSE_MS 300000

void net_link_up(net_link_t *l, bool up) {
    if (!l->need) l->need = 2;
    if (l->up == up) return;
    l->up = up;
    l->internet = -1;
    l->good = l->bad = 0;
}

void net_link_result(net_link_t *l, bool ok, int64_t now) {
    if (!l->need) l->need = 2;
    if (!l->up) return;
    if (ok) {
        l->bad = 0;
        if (l->good < 255) l->good++;
        if (l->internet == 1) { if (now - l->since > RELAPSE_MS) l->need = 2; return; }
        if (l->internet < 0 || l->good >= l->need) { l->internet = 1; l->since = now; }
        return;
    }
    l->good = 0;
    if (l->bad < 255) l->bad++;
    if (l->bad < 2 || l->internet == 0) return;
    if (l->internet == 1 && now - l->since < RELAPSE_MS && l->need < 16) l->need *= 2;
    l->internet = 0;
}

int64_t net_check_delay(const net_link_t *l) { return l->bad == 1 || l->internet < 0 ? 3000 : 10000; }

int net_pick_uplink(const net_link_t *l, int n, int cur) {
    if (cur >= n || (cur >= 0 && !l[cur].up)) cur = -1;
    int best = -1;
    for (int i = 0; i < n && best < 0; i++) if (l[i].up && l[i].internet == 1) best = i;
    if (best >= 0) {
        // back to a better one only after two answers in a row; away from a dead one at once
        if (cur >= 0 && l[cur].internet == 1 && best < cur && l[best].good < 2) return cur;
        return best;
    }
    if (cur >= 0) return cur;
    for (int i = 0; i < n; i++) if (l[i].up && l[i].internet < 0) return i;
    for (int i = 0; i < n; i++) if (l[i].up) return i;
    return -1;
}

// ---------------------------------------------------------------- pings

static uint16_t checksum(const uint8_t *p, size_t n) {
    uint32_t s = 0;
    for (size_t i = 0; i + 1 < n; i += 2) s += (uint32_t)p[i] << 8 | p[i + 1];
    if (n & 1) s += (uint32_t)p[n - 1] << 8;
    while (s >> 16) s = (s & 0xFFFF) + (s >> 16);
    return (uint16_t)~s;
}

static void put16(uint8_t *p, uint16_t v) { p[0] = (uint8_t)(v >> 8); p[1] = (uint8_t)v; }
static uint16_t get16(const uint8_t *p) { return (uint16_t)(p[0] << 8 | p[1]); }

size_t net_ping_build(uint8_t *p, uint16_t id, uint16_t seq) {
    memset(p, 0, 8);
    p[0] = 8;
    put16(p + 4, id);
    put16(p + 6, seq);
    for (int i = 8; i < NET_PING_SIZE; i++) p[i] = (uint8_t)('a' + i % 23);
    put16(p + 2, checksum(p, NET_PING_SIZE));
    return NET_PING_SIZE;
}

bool net_ping_answer(const uint8_t *p, size_t len, uint32_t from, uint16_t id, uint16_t seq) {
    if (len < 28 || p[0] >> 4 != 4 || p[9] != 1) return false;
    size_t h = (size_t)(p[0] & 15) * 4;
    if (h < 20 || len < h + 8) return false;
    uint32_t src = (uint32_t)p[12] << 24 | (uint32_t)p[13] << 16 | (uint32_t)p[14] << 8 | p[15];
    return src == from && p[h] == 0 && p[h + 1] == 0 && get16(p + h + 4) == id && get16(p + h + 6) == seq;
}
