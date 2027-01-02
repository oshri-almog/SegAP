#include "segap_now_rules.h"
#include <string.h>

bool now_want_parse(const uint8_t *body, size_t n, now_want_t *out) {
    lane_now_state_t s;
    if (n < sizeof s) return false;
    memcpy(&s, body, sizeof s);
    if (s.count > LANE_NOW_MACS || n < sizeof s + s.count * 6u) return false;
    memset(out, 0, sizeof *out);
    out->number = s.number;
    out->flags = s.flags;
    out->count = s.count;
    memcpy(out->mac, body + sizeof s, s.count * 6u);
    return true;
}

now_verdict_t now_may_pass(const now_want_t *w, now_limit_t *l, const uint8_t mac[6], uint32_t ms) {
    bool listed = false;
    for (int i = 0; i < w->count && !listed; i++) listed = !memcmp(w->mac[i], mac, 6);
    if (!(w->flags & LANE_NOW_ON) || (!listed && !(w->flags & LANE_NOW_ALL))) return NOW_UNWANTED;
    if (ms - l->since >= 1000) *l = (now_limit_t){ .since = ms };
    if (l->total >= LANE_NOW_PER_SECOND || (!listed && l->strangers >= NOW_STRANGERS)) return NOW_LIMITED;
    int i = 0;
    while (i < l->n && memcmp(l->of[i].mac, mac, 6)) i++;
    if (i < l->n && l->of[i].count >= LANE_NOW_PER_SENDER) return NOW_LIMITED;
    if (i == l->n && i < NOW_COUNTED) {
        memcpy(l->of[i].mac, mac, 6);
        l->of[i].count = 0;
        l->n++;
    }
    if (i < NOW_COUNTED) l->of[i].count++;
    l->total++;
    if (!listed) l->strangers++;
    return NOW_PASS;
}

// ---------------------------------------------------------------- the ring

static void copy_in(now_ring_t *r, uint32_t at, const void *p, size_t n) {
    size_t place = at % NOW_RING, first = n < NOW_RING - place ? n : NOW_RING - place;
    memcpy(r->b + place, p, first);
    memcpy(r->b, (const uint8_t *)p + first, n - first);
}

static void copy_out(const now_ring_t *r, uint32_t at, void *p, size_t n) {
    size_t place = at % NOW_RING, first = n < NOW_RING - place ? n : NOW_RING - place;
    memcpy(p, r->b + place, first);
    memcpy((uint8_t *)p + first, r->b, n - first);
}

bool now_ring_put(now_ring_t *r, const now_entry_t *e, const uint8_t *data) {
    uint32_t head = atomic_load_explicit(&r->head, memory_order_relaxed), tail = atomic_load_explicit(&r->tail, memory_order_acquire);
    if (e->length > LANE_NOW_DATA_MAX || NOW_RING - (head - tail) < sizeof *e + e->length) return false;
    copy_in(r, head, e, sizeof *e);
    copy_in(r, head + sizeof *e, data, e->length);
    atomic_store_explicit(&r->head, head + sizeof *e + e->length, memory_order_release);
    return true;
}

uint32_t now_ring_due(const now_ring_t *r, uint32_t ms) {
    uint32_t tail = atomic_load_explicit(&r->tail, memory_order_relaxed), used = atomic_load_explicit(&r->head, memory_order_acquire) - tail;
    if (!used) return UINT32_MAX;
    now_entry_t e;
    copy_out(r, tail, &e, sizeof e);
    uint32_t age = ms - e.at;
    return used >= LANE_NOW_BATCH || age >= LANE_NOW_BATCH_MS ? 0 : LANE_NOW_BATCH_MS - age;
}

size_t now_ring_pack(now_ring_t *r, uint32_t ms, uint8_t channel, uint8_t *out) {
    uint32_t tail = atomic_load_explicit(&r->tail, memory_order_relaxed), head = atomic_load_explicit(&r->head, memory_order_acquire);
    lane_now_frames_t h = { .channel = channel };
    size_t n = sizeof h;
    while (tail != head && h.count < UINT8_MAX) {
        now_entry_t e;
        copy_out(r, tail, &e, sizeof e);
        if (h.count && n + sizeof(lane_now_frame_t) + e.length > LANE_NOW_BATCH) break;     // a long one goes alone
        uint32_t age = ms - e.at;
        lane_now_frame_t f = { .length = e.length, .flags = e.flags, .rssi = e.rssi, .age_ms = age < UINT16_MAX ? age : UINT16_MAX };
        memcpy(f.mac, e.mac, 6);
        memcpy(out + n, &f, sizeof f);
        copy_out(r, tail + sizeof e, out + n + sizeof f, e.length);
        n += sizeof f + e.length;
        tail += sizeof e + e.length;
        h.count++;
    }
    atomic_store_explicit(&r->tail, tail, memory_order_release);
    memcpy(out, &h, sizeof h);
    return h.count ? n : 0;
}

// ---------------------------------------------------------------- peers

static int find(const now_peers_t *p, const uint8_t mac[6]) {
    for (int i = 0; i < p->n; i++) if (!memcmp(p->mac[i], mac, 6)) return i;
    return -1;
}

bool now_peer_known(now_peers_t *p, const uint8_t mac[6]) {
    int i = find(p, mac);
    if (i >= 0) p->used[i] = ++p->clock;
    return i >= 0;
}

bool now_peer_add(now_peers_t *p, const uint8_t mac[6], uint8_t out[6]) {
    int i = p->n;
    bool full = i == NOW_PEERS;
    if (full) {
        i = 0;
        for (int k = 1; k < NOW_PEERS; k++) if (p->used[k] < p->used[i]) i = k;
        memcpy(out, p->mac[i], 6);
    } else p->n++;
    memcpy(p->mac[i], mac, 6);
    p->far[i] = false;
    p->used[i] = ++p->clock;
    return full;
}

void now_peer_drop(now_peers_t *p, const uint8_t mac[6]) {
    int i = find(p, mac);
    if (i < 0) return;
    p->n--;
    memmove(p->mac[i], p->mac[p->n], i == p->n ? 0 : 6);
    p->used[i] = p->used[p->n];
    p->far[i] = p->far[p->n];
}

bool *now_peer_far(now_peers_t *p, const uint8_t mac[6]) {
    int i = find(p, mac);
    return i < 0 ? NULL : &p->far[i];
}
