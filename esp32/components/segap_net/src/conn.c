// See conn.h. Every entry hangs in five hash chains and in one of four lists by lifetime, the longest silent one first: so what is over is
// always at a list's head, and nothing is ever searched through.
#include "conn.h"
#include <string.h>

enum { ICMP = 1, TCP = 6, UDP = 17 };
enum { FIN = 1, SYN = 2, RST = 4, ACK = 16 };
enum { PORT_FIRST = 20000, PORT_LAST = 48999, PER_DEVICE = 512, BUCKETS = 1024, LOOK_AT = 16, PARTS = 32, PART_MS = 5000, NONE = 0xFFFF };
// By the whole connection as the device and as the other side sees it; by the device's port; by ours; by the device, the last used first
enum { BY_INSIDE, BY_OUTSIDE, BY_SOCKET, BY_PORT, BY_DEVICE, CHAINS };
enum { L_ICMP, L_UDP, L_SHORT, L_TCP, LISTS };
static const uint32_t life_ms[LISTS] = { 10000, 120000, 60000, 1800000 };      // SHORT: TCP without an answer yet, or after FIN or RST
enum { ANSWERED = 1, CLOSING = 2 };

typedef struct {
    uint32_t dev, remote, ours;         // ours 0: not translated
    uint32_t seen, dev_next, remote_next;
    uint16_t dport, rport, oport;       // ICMP: rport 0
    uint8_t proto, ifx, list, state;    // proto 0 = free
    uint16_t next[CHAINS], prev[CHAINS], older, newer;
} entry_t;

static entry_t *all;
static uint16_t *heads;                 // [CHAINS][BUCKETS]
static uint16_t *held, *last;           // per device, by its hash: how many entries, and the chain's end
static size_t n_all;
static uint16_t free_list;
static uint16_t oldest[LISTS], newest[LISTS];
static int used;
static struct { uint32_t src, dst, when; uint16_t id, entry; uint8_t proto; } parts[PARTS];
static unsigned next_part;

static uint16_t be16(const uint8_t *p) { return (uint16_t)(p[0] << 8 | p[1]); }
static uint32_t be32(const uint8_t *p) { return (uint32_t)be16(p) << 16 | be16(p + 2); }
static uint16_t raw16(const uint8_t *p) { uint16_t v; memcpy(&v, p, 2); return v; }
static uint32_t raw32(const uint8_t *p) { uint32_t v; memcpy(&v, p, 4); return v; }
static uint16_t swap16(uint16_t v) { return be16((const uint8_t *)&v); }

// ---------------------------------------------------------------- packets

// quoted: 8 bytes behind the IP header are enough
static bool read_key(const uint8_t *ip, size_t n, bool quoted, conn_key_t *k) {
    memset(k, 0, sizeof *k);
    size_t hl = n ? (size_t)(ip[0] & 15) * 4 : 0;
    if (hl < 20 || n < hl) return false;
    uint16_t at = be16(ip + 6);
    k->proto = ip[9];
    k->src = raw32(ip + 12);
    k->dst = raw32(ip + 16);
    k->ip_id = raw16(ip + 4);
    k->later_part = at & 0x1FFF;
    k->first_part = !k->later_part && at & 0x2000;
    if (k->proto != TCP && k->proto != UDP && k->proto != ICMP) return false;
    if (k->later_part) return !quoted;
    const uint8_t *l = ip + hl;
    if (n < hl + 8) return false;
    if (k->proto == ICMP) {
        k->echo = l[0] == 8;
        k->sport = k->dport = raw16(l + 4);
        return l[0] == 8 || l[0] == 0;
    }
    k->sport = raw16(l);
    k->dport = raw16(l + 2);
    if (k->proto == UDP || quoted) return true;
    if (n < hl + 20) return false;
    size_t head = hl + (size_t)(l[12] >> 4) * 4, total = be16(ip + 2);
    k->seq = be32(l + 4);
    k->ack = be32(l + 8);
    k->tcp_flags = l[13];
    k->len = total > head ? (uint32_t)(total - head) : 0;
    return true;
}

bool conn_key(const uint8_t *ip, size_t n, conn_key_t *k) { return read_key(ip, n, false, k); }

// The checksum at c after old has become new (n bytes, even; RFC 1624)
static void adjust(uint8_t *c, const void *old, const void *new, size_t n) {
    uint32_t sum = (uint16_t)~be16(c);
    for (size_t i = 0; i < n; i += 2) sum += (uint16_t)~be16((const uint8_t *)old + i) + (uint32_t)be16((const uint8_t *)new + i);
    sum = (sum & 0xFFFF) + (sum >> 16);
    sum = ~((sum & 0xFFFF) + (sum >> 16));
    c[0] = (uint8_t)(sum >> 8);
    c[1] = (uint8_t)sum;
}

void conn_rewrite(uint8_t *ip, size_t n, bool sender, uint32_t addr, uint16_t port) {
    size_t hl = (size_t)(ip[0] & 15) * 4;
    uint8_t *a = ip + (sender ? 12 : 16), *l = ip + hl, *sum = NULL, *p = NULL;
    if (!(be16(ip + 6) & 0x1FFF) && n >= hl + 8) {
        if (ip[9] == ICMP) { sum = l + 2; p = l + 4; }
        else {
            p = l + (sender ? 0 : 2);
            if (ip[9] == UDP && raw16(l + 6)) sum = l + 6;
            if (ip[9] == TCP && n >= hl + 18) sum = l + 16;
        }
    }
    if (sum && ip[9] != ICMP) adjust(sum, a, &addr, 4);
    if (sum) adjust(sum, p, &port, 2);
    if (sum && ip[9] == UDP && !raw16(sum)) sum[0] = sum[1] = 0xFF;     // 0 would mean "none"
    if (p) memcpy(p, &port, 2);
    adjust(ip + 10, a, &addr, 4);
    memcpy(a, &addr, 4);
}

// ---------------------------------------------------------------- the table

static uint32_t mix(uint32_t h, uint32_t v) { h = (h ^ v) * 0x9E3779B1u; return h ^ h >> 16; }
static uint32_t to_bucket(uint32_t h) { h *= 0x85EBCA6Bu; return (h ^ h >> 15) % BUCKETS; }     // neighbours differ in one byte only

static uint32_t bucket(int chain, const entry_t *e) {
    if (chain == BY_DEVICE) return BY_DEVICE * BUCKETS + to_bucket(mix(1, e->dev));
    uint32_t h = mix(e->proto, chain == BY_INSIDE || chain == BY_SOCKET ? e->dport : e->oport);
    if (chain == BY_INSIDE || chain == BY_SOCKET) h = mix(h, e->dev);
    if (chain == BY_INSIDE || chain == BY_OUTSIDE) h = mix(mix(h, e->remote), e->rport);
    return (uint32_t)chain * BUCKETS + to_bucket(h);
}

static bool same(int chain, const entry_t *a, const entry_t *b) {
    if (a->proto != b->proto) return false;
    switch (chain) {
    case BY_INSIDE: return a->dev == b->dev && a->remote == b->remote && a->dport == b->dport && a->rport == b->rport;
    case BY_OUTSIDE: return a->oport == b->oport && a->remote == b->remote && a->rport == b->rport && a->ours == b->ours && a->ifx == b->ifx;
    case BY_SOCKET: return a->dport == b->dport && a->dev == b->dev && a->ours == b->ours && a->ifx == b->ifx;
    default: return a->oport == b->oport && a->ours == b->ours;
    }
}

static void hang_in(int c, entry_t *e) {
    uint32_t b = bucket(c, e);
    uint16_t at = (uint16_t)(e - all);
    e->prev[c] = NONE;
    e->next[c] = heads[b];
    if (e->next[c] != NONE) all[e->next[c]].prev[c] = at;
    else if (c == BY_DEVICE) last[b - BY_DEVICE * BUCKETS] = at;
    heads[b] = at;
}

static void take_out(int c, entry_t *e) {
    uint32_t b = bucket(c, e);
    *(e->prev[c] == NONE ? &heads[b] : &all[e->prev[c]].next[c]) = e->next[c];
    if (e->next[c] != NONE) all[e->next[c]].prev[c] = e->prev[c];
    else if (c == BY_DEVICE) last[b - BY_DEVICE * BUCKETS] = e->prev[c];
}

static void list_take(entry_t *e) {
    *(e->older == NONE ? &oldest[e->list] : &all[e->older].newer) = e->newer;
    *(e->newer == NONE ? &newest[e->list] : &all[e->newer].older) = e->older;
}

static void list_put(entry_t *e, int list, uint32_t now) {
    uint16_t at = (uint16_t)(e - all);
    e->list = (uint8_t)list;
    e->seen = now;
    e->newer = NONE;
    e->older = newest[list];
    *(e->older == NONE ? &oldest[list] : &all[e->older].newer) = at;
    newest[list] = at;
}

static void drop(entry_t *e) {
    for (int c = 0; c < CHAINS; c++) take_out(c, e);
    list_take(e);
    held[bucket(BY_DEVICE, e) - BY_DEVICE * BUCKETS]--;
    e->proto = 0;
    e->next[0] = free_list;
    free_list = (uint16_t)(e - all);
    used--;
}

static bool over(const entry_t *e, uint32_t now) { return now - e->seen > life_ms[e->list]; }

static entry_t *find(int chain, const entry_t *want, uint32_t now) {
    if (!n_all) return NULL;
    for (uint16_t i = heads[bucket(chain, want)]; i != NONE; i = all[i].next[chain])
        if (same(chain, &all[i], want)) {
            if (!over(&all[i], now)) return &all[i];
            if (chain == BY_INSIDE) { drop(&all[i]); return NULL; }     // the others may have a younger one behind it
        }
    return NULL;
}

static entry_t *from_device(const conn_key_t *k, uint32_t now) {
    return find(BY_INSIDE, &(entry_t){ .proto = k->proto, .dev = k->src, .dport = k->sport, .remote = k->dst, .rport = k->proto == ICMP ? 0 : k->dport }, now);
}

static entry_t *to_device(const conn_key_t *k, uint32_t now) {
    return find(BY_INSIDE, &(entry_t){ .proto = k->proto, .dev = k->dst, .dport = k->dport, .remote = k->src, .rport = k->proto == ICMP ? 0 : k->sport }, now);
}

static void note_part(const conn_key_t *k, const entry_t *e, uint32_t now) {
    if (!k->first_part) return;
    unsigned i = next_part++ % PARTS;
    parts[i].src = k->src; parts[i].dst = k->dst; parts[i].when = now; parts[i].id = k->ip_id; parts[i].entry = (uint16_t)(e - all); parts[i].proto = k->proto;
}

// The entry of the first part, by its addresses as they stood in the packet
static entry_t *find_part(const conn_key_t *k, uint32_t now) {
    for (unsigned i = 0; i < PARTS && n_all; i++) {
        if (parts[i].proto != k->proto || parts[i].id != k->ip_id || parts[i].src != k->src || parts[i].dst != k->dst || now - parts[i].when > PART_MS) continue;
        entry_t *e = &all[parts[i].entry];
        if (e->proto == k->proto && ((e->dev == k->src && e->remote == k->dst) || (e->remote == k->src && (e->dev == k->dst || e->ours == k->dst)))) return e;
    }
    return NULL;
}

static bool opens(const conn_key_t *k) { return k->proto == TCP && (k->tcp_flags & (SYN | ACK | RST)) == SYN; }

// A packet of this connection: what TCP expects next on both sides, and when the entry ends
static void follow(entry_t *e, const conn_key_t *k, bool from_dev, uint32_t now) {
    int list = e->proto == ICMP ? L_ICMP : L_UDP;
    if (e->proto == TCP) {
        uint32_t end = k->seq + k->len + !!(k->tcp_flags & SYN) + !!(k->tcp_flags & FIN);
        if (from_dev) {
            if (opens(k)) e->state = 0;         // the same ports once more
            if (opens(k) || (int32_t)(end - e->dev_next) > 0) e->dev_next = end;
        } else {
            if (!(e->state & ANSWERED) || (int32_t)(end - e->remote_next) > 0) e->remote_next = end;
            e->state |= ANSWERED;
        }
        if (k->tcp_flags & (FIN | RST)) e->state |= CLOSING;
        list = e->state == ANSWERED ? L_TCP : L_SHORT;
    }
    if (list == e->list && now - e->seen < 1000) return;       // once a second is enough, and spares PSRAM
    list_take(e);
    list_put(e, list, now);
    take_out(BY_DEVICE, e);
    hang_in(BY_DEVICE, e);
}

// ---------------------------------------------------------------- new ones

static uint64_t used_up(const entry_t *e, uint32_t now) { return ((uint64_t)(now - e->seen) << 20) / life_ms[e->list]; }

// One that has used up most of its lifetime has to go: mostly UDP, and TCP that is idle for long, but never all of one kind for the sake
// of another. A device that holds its share gives one of its own.
static bool make_room(uint32_t dev, uint32_t now) {
    for (int l = 0; l < LISTS; l++) while (oldest[l] != NONE && over(&all[oldest[l]], now)) drop(&all[oldest[l]]);
    uint32_t b = bucket(BY_DEVICE, &(entry_t){ .dev = dev }) - BY_DEVICE * BUCKETS;
    entry_t *worst = NULL;
    if (held[b] >= PER_DEVICE) {
        uint16_t i = last[b];
        for (int k = 0; k < LOOK_AT && i != NONE; k++, i = all[i].prev[BY_DEVICE]) if (!worst || used_up(&all[i], now) > used_up(worst, now)) worst = &all[i];
    } else if (free_list == NONE) {
        for (int l = 0; l < LISTS; l++) if (oldest[l] != NONE && (!worst || used_up(&all[oldest[l]], now) > used_up(worst, now))) worst = &all[oldest[l]];
    }
    if (worst) drop(worst);
    return free_list != NONE;
}

// One port for all that the device sends from one port of its own: then several peers can answer there
static bool choose_port(entry_t *e, uint32_t random, uint32_t now) {
    const entry_t *other = find(BY_SOCKET, e, now);
    if (other) { e->oport = other->oport; return true; }
    unsigned p = swap16(e->dport);              // its own number, when it is free
    for (int i = 0; i < 100; i++) {
        if (p >= PORT_FIRST && p <= PORT_LAST) {
            e->oport = swap16((uint16_t)p);
            if (!find(BY_PORT, e, now)) return true;
        }
        p = PORT_FIRST + (random + (unsigned)i * 7919u) % (PORT_LAST - PORT_FIRST + 1);
    }
    return false;
}

static entry_t *add(const conn_key_t *k, uint8_t ifx, uint32_t translate, uint32_t now, uint32_t random) {
    if (!n_all || !make_room(k->src, now)) return NULL;
    entry_t e = { .proto = k->proto, .ifx = ifx, .dev = k->src, .remote = k->dst, .ours = translate, .dport = k->sport, .oport = k->sport,
        .rport = k->proto == ICMP ? 0 : k->dport, .dev_next = k->seq };
    if (translate && !choose_port(&e, random, now)) return NULL;
    uint16_t at = free_list;
    free_list = all[at].next[0];
    all[at] = e;
    for (int c = 0; c < CHAINS; c++) hang_in(c, &all[at]);
    list_put(&all[at], k->proto == ICMP ? L_ICMP : k->proto == UDP ? L_UDP : L_SHORT, now);
    held[bucket(BY_DEVICE, &e) - BY_DEVICE * BUCKETS]++;
    used++;
    return &all[at];
}

// ---------------------------------------------------------------- conn.h

bool conn_init(size_t entries, void *(*alloc)(size_t)) {
    size_t tables = (CHAINS + 2) * BUCKETS * sizeof *heads;
    n_all = 0;
    all = entries < NONE ? alloc(entries * sizeof *all + tables) : NULL;
    if (!all) return false;
    heads = (uint16_t *)(all + entries);
    held = heads + CHAINS * BUCKETS;
    last = held + BUCKETS;
    memset(all, 0, entries * sizeof *all);
    memset(heads, 0xFF, CHAINS * BUCKETS * sizeof *heads);
    memset(held, 0, BUCKETS * sizeof *held);
    memset(oldest, 0xFF, sizeof oldest);
    memset(newest, 0xFF, sizeof newest);
    memset(parts, 0, sizeof parts);
    for (size_t i = 0; i < entries; i++) all[i].next[0] = i + 1 < entries ? (uint16_t)(i + 1) : NONE;
    free_list = entries ? 0 : NONE;
    used = 0;
    n_all = entries;
    return true;
}

bool conn_out(const conn_key_t *k, uint8_t ifx, uint32_t translate, uint32_t now, uint32_t random, uint16_t *port) {
    *port = k->sport;
    if (k->later_part) {
        const entry_t *e = find_part(k, now);
        return e && e->ifx == ifx && e->ours == translate;
    }
    if (k->proto == ICMP && !k->echo) return !translate;       // an answer opens nothing
    entry_t *e = from_device(k, now);
    if (e && (e->ifx != ifx || e->ours != translate)) { drop(e); e = NULL; }    // that way is gone
    if (!e) {
        if (k->proto == TCP && translate && !opens(k)) return false;
        e = add(k, ifx, translate, now, random);
        if (!e) return false;
    }
    follow(e, k, true, now);
    note_part(k, e, now);
    *port = e->oport;
    return true;
}

int conn_uplink(const conn_key_t *k, uint32_t now) {
    const entry_t *e = k->later_part ? find_part(k, now) : k->proto == ICMP && !k->echo ? NULL : from_device(k, now);
    return e && e->ours ? e->ifx : -1;
}

bool conn_in(const conn_key_t *k, uint8_t ifx, uint32_t now, uint32_t *ip, uint16_t *port) {
    if (k->echo || opens(k)) return false;
    entry_t *e = k->later_part ? find_part(k, now) : find(BY_OUTSIDE, &(entry_t){ .proto = k->proto, .oport = k->dport, .remote = k->src,
        .rport = k->proto == ICMP ? 0 : k->sport, .ours = k->dst, .ifx = ifx }, now);
    if (!e || !e->ours || e->ifx != ifx) return false;
    *ip = e->dev;
    *port = e->dport;
    if (k->later_part) return true;
    follow(e, k, false, now);
    note_part(k, e, now);
    return true;
}

bool conn_answer(const conn_key_t *k, uint32_t now) {
    if (k->echo || opens(k)) return false;
    entry_t *e = k->later_part ? find_part(k, now) : to_device(k, now);
    if (!e || e->ours) return false;
    if (k->later_part) return e->dev == k->dst;
    follow(e, k, false, now);
    note_part(k, e, now);
    return true;
}

bool conn_error(uint8_t *quoted, size_t n, uint8_t ifx, uint32_t now, uint32_t *ip) {
    conn_key_t k;
    if (!read_key(quoted, n, true, &k)) return false;
    const entry_t *e = find(BY_OUTSIDE, &(entry_t){ .proto = k.proto, .oport = k.sport, .ours = k.src, .remote = k.dst, .rport = k.proto == ICMP ? 0 : k.dport, .ifx = ifx }, now);
    if (!e || !e->ours) return false;
    *ip = e->dev;
    conn_rewrite(quoted, n, true, e->dev, e->dport);
    return true;
}

bool conn_error_out(uint8_t *quoted, size_t n, uint32_t now, uint8_t *ifx, uint32_t *ours) {
    conn_key_t k;
    *ours = 0;
    if (!read_key(quoted, n, true, &k)) return false;
    const entry_t *e = to_device(&k, now);
    if (!e) {                                   // between LANs: also about what the one who opened it sent
        e = from_device(&k, now);
        return e && !e->ours;
    }
    if (!e->ours) return true;
    *ours = e->ours;
    *ifx = e->ifx;
    conn_rewrite(quoted, n, false, e->ours, e->oport);
    return true;
}

void conn_end(uint8_t ifx, uint32_t but, conn_rst_fn rst) {
    for (size_t i = 0; i < n_all; i++) {
        entry_t *e = &all[i];
        if (!e->proto || e->ifx != ifx || !e->ours || e->ours == but) continue;
        conn_key_t k = { .proto = e->proto, .src = e->dev, .dst = e->remote, .sport = e->dport, .dport = e->rport };
        uint32_t seq = e->state & ANSWERED ? e->remote_next : 0, ack = e->dev_next;
        bool tell = rst && e->proto == TCP && !(e->state & CLOSING);
        drop(e);
        if (tell) rst(&k, seq, ack);
    }
}

int conn_count(void) { return used; }
