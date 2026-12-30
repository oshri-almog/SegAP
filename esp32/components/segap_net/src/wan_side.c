// See wan_side.h. Between the hotspot and a HaLow board both sides have address translation on, and then lwIP translates
// nothing: packets keep their addresses, and this file remembers who opened a connection when only one side may do so.
#include "wan_side.h"
#include <string.h>
#include "lwip/ip_addr.h"
#include "lwip/pbuf.h"
#include "lwip/prot/icmp.h"
#include "lwip/prot/ip.h"
#include "lwip/prot/ip4.h"
#include "lwip/sys.h"

static net_side_t sides[NET_SIDES];
static int n_sides;

void net_wan_sides(const net_side_t *list, int n) {
    n_sides = n < NET_SIDES ? n : NET_SIDES;
    if (n_sides > 0) memcpy(sides, list, (size_t)n_sides * sizeof *list);
}

static bool inside(uint32_t a, uint32_t ip, uint32_t mask) { return ((a ^ ip) & mask) == 0; }

static bool leads_to(const net_side_t *s, uint32_t a) {
    if (inside(a, s->ip, s->mask)) return true;
    for (int i = 0; i < s->n_behind; i++) if (inside(a, s->behind[i].ip, s->behind[i].mask)) return true;
    return false;
}

static const net_side_t *side_to(uint32_t a) { for (int i = 0; i < n_sides; i++) if (sides[i].client && leads_to(&sides[i], a)) return &sides[i]; return NULL; }
static const net_side_t *side_at(uint8_t index) { for (int i = 0; i < n_sides; i++) if (sides[i].client && sides[i].index == index) return &sides[i]; return NULL; }

static bool works(const net_side_t *s) { return netif_is_up(s->netif) && netif_is_link_up(s->netif); }

// ---------------------------------------------------------------- connections between the hotspot and a board

typedef struct { uint32_t from, to, seen; uint16_t from_port, to_port; uint8_t proto; } flow_t;    // from opened it; proto 0 = free
static flow_t flows[64];
#define FLOWS (sizeof flows / sizeof *flows)

static uint32_t life(uint8_t proto) { return proto == IP_PROTO_TCP ? 1800000 : proto == IP_PROTO_ICMP ? 10000 : 120000; }
static uint16_t get16(const uint8_t *p) { return (uint16_t)(p[0] << 8 | p[1]); }
static uint32_t get32(const uint8_t *p) { return (uint32_t)get16(p) << 16 | get16(p + 2); }

// Reads the connection a packet belongs to, as its sender sees it. False: it belongs to none that can be told.
static bool flow_of(const uint8_t *h, size_t len, flow_t *f, bool *later_part) {
    size_t hl = (size_t)(h[0] & 15) * 4;
    memset(f, 0, sizeof *f);
    if (len < 20 || hl < 20) return false;
    f->proto = h[9];
    f->from = get32(h + 12);
    f->to = get32(h + 16);
    *later_part = get16(h + 6) & 0x1FFF;        // no ports in it
    if (*later_part) return true;
    if (len < hl + 8) return false;
    const uint8_t *l = h + hl;
    if (f->proto == IP_PROTO_TCP || f->proto == IP_PROTO_UDP) { f->from_port = get16(l); f->to_port = get16(l + 2); return true; }
    if (f->proto != IP_PROTO_ICMP || (l[0] != ICMP_ECHO && l[0] != ICMP_ER)) return false;
    f->from_port = f->to_port = get16(l + 4);
    return true;
}

static flow_t *flow_find(const flow_t *f, bool any_port) {
    uint32_t now = sys_now();
    for (size_t i = 0; i < FLOWS; i++) {
        flow_t *k = &flows[i];
        if (!k->proto || k->proto != f->proto || k->from != f->from || k->to != f->to) continue;
        if (!any_port && (k->from_port != f->from_port || k->to_port != f->to_port)) continue;
        if (now - k->seen > life(k->proto)) { k->proto = 0; continue; }
        return k;
    }
    return NULL;
}

static void flow_note(const flow_t *f) {
    uint32_t now = sys_now();
    flow_t *k = flow_find(f, false);
    for (size_t i = 0; !k && i < FLOWS; i++) if (!flows[i].proto || now - flows[i].seen > life(flows[i].proto)) k = &flows[i];
    if (!k) {
        k = &flows[0];
        for (size_t i = 1; i < FLOWS; i++) if (now - flows[i].seen > now - k->seen) k = &flows[i];
    }
    *k = *f;
    k->seen = now;
}

static flow_t *flow_answered(flow_t f, bool any_port) {
    flow_t back = { .from = f.to, .to = f.from, .from_port = f.to_port, .to_port = f.from_port, .proto = f.proto };
    return flow_find(&back, any_port);
}

// allowed: the sender may open connections; back: the other side may too, so nothing has to be remembered.
static bool pass(const struct pbuf *p, bool allowed, bool back) {
    const uint8_t *h = p->payload;
    flow_t f;
    bool part = false, known = flow_of(h, p->len, &f, &part);
    size_t hl = (size_t)(h[0] & 15) * 4;
    bool reply = known && !part && f.proto == IP_PROTO_ICMP && h[hl] == ICMP_ER;
    if (allowed) {
        if (!back && known && !part && !reply) flow_note(&f);
        return true;
    }
    if (known) {
        if (f.proto == IP_PROTO_ICMP && !part && !reply) return false;      // a ping of its own
        flow_t *k = flow_answered(f, part);
        if (k) k->seen = sys_now();
        return k != NULL;
    }
    // "unreachable", "too big", "time exceeded" quote the packet they are about: it has to be one that was let through
    if (p->len < hl + 8 + 28 || h[9] != IP_PROTO_ICMP || (h[hl] != ICMP_DUR && h[hl] != ICMP_TE)) return false;
    return flow_of(h + hl + 8, p->len - hl - 8, &f, &part) && flow_find(&f, part);
}

// ---------------------------------------------------------------- the rules

int net_wan_input(uint8_t in_if, uint32_t dst, const net_filter_t *hot) {
    if (side_at(in_if)) return 0;
    if (!side_to(dst)) return -1;
    return hot->on && in_if == hot->hotspot_if ? 0 : 1;     // from an uplink or the tailnet: answers come to our own address there
}

static int from_board(const struct pbuf *p, const net_side_t *s, uint32_t dst, const net_filter_t *hot) {
    uint32_t src = lwip_ntohl(((const struct ip_hdr *)p->payload)->src.addr);
    if (!leads_to(s, src) || src == s->ip) return 0;        // a forged sender
    if (hot->mask && inside(dst, hot->ip, hot->mask)) {
        if (!hot->on || dst == (hot->ip | ~hot->mask)) return 0;        // it is off; or a broadcast to all of them
        return pass(p, s->to_hotspot, s->from_hotspot);
    }
    if (inside(dst, NET_TAILNET, NET_TAILNET_MASK)) return 0;
    for (int i = 0; i < n_sides; i++) if (leads_to(&sides[i], dst)) return 0;
    return s->internet;
}

int net_wan_forward(const struct pbuf *p, uint32_t dst, const net_filter_t *hot) {
    const net_side_t *from = side_at(p->if_idx), *to = side_to(dst);
    if (from) return from_board(p, from, dst, hot);
    if (!to) return -1;
    if (!works(to)) return 0;           // else lwIP would send it out at the uplink
    if (!hot->on || p->if_idx != hot->hotspot_if) return 1;     // an answer: net_wan_input dropped everything else
    if (dst == (to->ip | ~to->mask) || !inside(lwip_ntohl(((const struct ip_hdr *)p->payload)->src.addr), hot->ip, hot->mask)) return 0;
    return pass(p, to->from_hotspot, to->to_hotspot);
}

struct netif *net_wan_route(uint32_t dst) {
    const net_side_t *s = side_to(dst);
    return s && works(s) ? s->netif : NULL;
}

#ifdef ESP_PLATFORM
// ---------------------------------------------------------------- segap/net.h
#include "segap_int.h"
#include "esp_netif_net_stack.h"
#include "lwip/lwip_napt.h"

typedef struct { const segap_halow_side_t *list; size_t n; } given_t;

static esp_err_t take_over(void *arg) {
    const given_t *g = arg;
    static net_side_t next[NET_SIDES];      // only in lwIP's task
    int n = 0;
    memset(next, 0, sizeof next);
    for (size_t i = 0; i < g->n && n < NET_SIDES; i++) {
        const segap_halow_side_t *a = &g->list[i];
        struct netif *netif = a->netif ? esp_netif_get_netif_impl(a->netif) : NULL;
        if (!netif) continue;
        net_side_t *s = &next[n++];
        *s = (net_side_t){ .netif = netif, .index = netif_get_index(netif), .client = a->client, .internet = a->internet, .to_hotspot = a->to_hotspot,
            .from_hotspot = a->from_hotspot, .ip = lwip_ntohl(a->ip.addr), .mask = lwip_ntohl(a->mask.addr) };
        for (int k = 0; k < a->n_behind && k < NET_BEHIND; k++, s->n_behind++) {
            s->behind[k].ip = lwip_ntohl(a->behind[k].ip.addr);
            s->behind[k].mask = lwip_ntohl(a->behind[k].mask.addr);
        }
    }
    net_wan_sides(next, n);
    return ESP_OK;
}

void segap_net_halow_sides(const segap_halow_side_t *list, size_t n) { esp_netif_tcpip_exec(take_over, &(given_t){ list, n }); }

// Like the hotspot's: esp_netif_napt_enable() would switch it off on all other interfaces.
static esp_err_t nat_on(void *netif) { return ip_napt_enable_netif(netif, 1) ? ESP_OK : ESP_FAIL; }
static esp_err_t nat_off(void *netif) { return ip_napt_enable_netif(netif, 0) ? ESP_OK : ESP_FAIL; }

esp_err_t segap_net_halow_nat(esp_netif_t *netif, bool on) { return esp_netif_tcpip_exec(on ? nat_on : nat_off, esp_netif_get_netif_impl(netif)); }
#endif
