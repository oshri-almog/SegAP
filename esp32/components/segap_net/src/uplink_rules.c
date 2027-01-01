#include "uplink_rules.h"
#include <string.h>

// ---------------------------------------------------------------- one uplink

#define RELAPSE_MS 300000
#define PATIENCE_MS 2000
#define DOUBT_MS 3000

void net_link_up(net_link_t *l, bool up) {
    if (l->up == up) return;
    l->up = up;
    l->internet = -1;
    l->good = l->bad = 0;
    l->clean = 0;
}

void net_link_result(net_link_t *l, const net_probe_t *p, bool ok, int64_t now) {
    if (l->need < p->ok_n) l->need = p->ok_n;
    if (!l->up) return;
    if (ok) {
        l->bad = 0;
        if (l->good < 255) l->good++;
        if (!l->clean) l->clean = now;
        if (l->internet == 1) { if (now - l->since > RELAPSE_MS) l->need = p->ok_n; return; }
        if (l->internet < 0 || l->good >= l->need) { l->internet = 1; l->since = now; }
        return;
    }
    l->good = 0;
    l->clean = 0;
    if (l->bad < 255) l->bad++;
    if (l->bad < p->fail_n || l->internet == 0) return;
    if (l->internet == 1 && now - l->since < RELAPSE_MS) l->need = l->need > 8 ? 16 : (uint8_t)(l->need * 2);
    l->internet = 0;
}

net_round_do_t net_round_step(net_round_t *r, bool answered, int64_t now) {
    if (r->stage && answered) { r->stage = 0; return NET_ROUND_GOOD; }
    if (now < net_round_wake(r)) return NET_ROUND_WAIT;
    if (!r->stage) r->start = now;
    r->stage = (uint8_t)((r->stage + 1) % 3);
    return r->stage == 1 ? NET_ROUND_FIRST : r->stage ? NET_ROUND_SECOND : NET_ROUND_BAD;
}

void net_round_next(net_round_t *r, const net_link_t *l, const net_probe_t *p, bool in_use, int64_t now) {
    int64_t every = p->every_s * 1000;
    // quickly while a verdict is open; one that is known to be dead is asked as seldom as a healthy one (HaLow's air time is scarce)
    bool doubt = l->internet < 0 || (l->internet ? l->bad : l->good);
    r->next = r->start + (doubt ? every < DOUBT_MS ? every : DOUBT_MS : in_use ? every : 3 * every);
    if (r->next < now) r->next = now;
}

int64_t net_round_wake(const net_round_t *r) { return r->stage ? r->start + r->stage * PATIENCE_MS : r->next; }

// ---------------------------------------------------------------- the choice

#define APART_MS 10000

enum { NONE, LINK_ONLY, UNCHECKED, INTERNET };
static int class(const net_link_t *l) { return !l->up ? NONE : l->internet == 1 ? INTERNET : l->internet < 0 ? UNCHECKED : LINK_ONLY; }

// ms until `i`, which is to be preferred, may take over from the current one; -1 = not by itself
static int64_t hold(const net_link_t *l, const net_choice_t *c, int i, int64_t now) {
    int mine = class(&l[c->current]), its = class(&l[i]);
    if (c->settle || (mine == LINK_ONLY && its > mine)) return 0;
    int64_t wait = c->changed ? c->changed + APART_MS - now : 0, back = 0;
    if (mine == its && i != c->pinned) {
        if (!c->failback_s) return -1;
        back = (l[i].clean ? l[i].clean - now : 0) + c->failback_s * 1000LL;       // no clean: the last round failed
    }
    if (back > wait) wait = back;
    return wait > 0 ? wait : 0;
}

int net_pick_uplink(const net_link_t *l, int n, const net_choice_t *given, int64_t now) {
    net_choice_t c = *given;
    int best = NONE;
    for (int i = 0; i < n; i++) if (class(&l[i]) > best) best = class(&l[i]);
    if (best == NONE) return -1;
    if (c.current >= n || (c.current >= 0 && !l[c.current].up)) c.current = -1;
    if (c.pinned >= n || (c.pinned >= 0 && class(&l[c.pinned]) < best)) c.pinned = -1;
    if (c.pinned >= 0) return c.pinned == c.current || c.current < 0 || !hold(l, &c, c.pinned, now) ? c.pinned : c.current;
    bool equal = c.current >= 0 && class(&l[c.current]) == best;
    if (equal && best < INTERNET && !c.settle) return c.current;       // none is good: moving about doesn't help
    for (int i = 0; i < (equal ? c.current : n); i++) if (class(&l[i]) == best && (c.current < 0 || !hold(l, &c, i, now))) return i;
    return c.current;
}

int64_t net_back_in(const net_link_t *l, int n, const net_choice_t *c, int i, int64_t now) {
    if (i >= n || c->current < 0 || c->current >= n || i == c->current || c->current == c->pinned || class(&l[i]) != INTERNET) return 0;
    if (i != c->pinned) {
        if (class(&l[c->current]) == INTERNET && i > c->current) return 0;
        if (class(&l[c->current]) < INTERNET) for (int k = 0; k < i; k++) if (class(&l[k]) == INTERNET) return 0;      // that one does
    }
    int64_t t = hold(l, c, i, now);
    return t > 0 ? t : 0;
}

#define MOVE_MS 30000

net_same_do_t net_same_addresses(const net_same_t *s, int64_t now) {
    if (!s->first) return s->used && now - s->since >= MOVE_MS ? NET_SAME_MOVE : NET_SAME_LEAVE;
    // Once refused it stays so while another one works, also when the devices leave: the network would be gone when they come back
    return s->other && (s->devices > 0 || s->refused) ? NET_SAME_REFUSE : NET_SAME_LEAVE;
}

// ---------------------------------------------------------------- pings

void net_way_note(net_way_t *w, int rtt_ms, int64_t now) {
    w->lost = (uint16_t)((w->lost << 1 | (rtt_ms < 0)) & 0x3FF);
    if (w->n < 10) w->n++;
    if (rtt_ms >= 0) w->rtt_ms = (uint16_t)rtt_ms;
    w->at = now;
}

uint8_t net_way_loss(const net_way_t *w) { return w->n ? (uint8_t)(__builtin_popcount(w->lost) * 100 / w->n) : 0; }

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

bool net_ping_read(const uint8_t *p, size_t len, uint32_t *from, uint16_t *id, uint16_t *seq) {
    if (len < 28 || p[0] >> 4 != 4 || p[9] != 1) return false;
    size_t h = (size_t)(p[0] & 15) * 4;
    if (h < 20 || len < h + 8 || p[h] || p[h + 1]) return false;
    *from = (uint32_t)p[12] << 24 | (uint32_t)p[13] << 16 | (uint32_t)p[14] << 8 | p[15];
    *id = get16(p + h + 4);
    *seq = get16(p + h + 6);
    return true;
}

bool net_ping_answer(const uint8_t *p, size_t len, uint32_t from, uint16_t id, uint16_t seq) {
    uint32_t f;
    uint16_t i, s;
    return net_ping_read(p, len, &f, &i, &s) && f == from && i == id && s == seq;
}
