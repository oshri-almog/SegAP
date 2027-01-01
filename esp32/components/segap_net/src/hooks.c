// Where lwIP asks fwd.c and conn.c, and what the other parts tell them. One packet goes through here in this order, without a break, in
// lwIP's task: segap_lwip_input, ip_napt_recv, segap_lwip_can_forward, segap_lwip_route, ip_napt_forward; `now` carries what was decided.
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include "esp_heap_caps.h"
#include "esp_netif.h"
#include "esp_netif_net_stack.h"
#include "freertos/FreeRTOS.h"
#include "lwip/api.h"
#include "lwip/icmp.h"
#include "lwip/inet_chksum.h"
#include "lwip/ip.h"
#include "lwip/lwip_napt.h"
#include "lwip/netif.h"
#include "lwip/pbuf.h"
#include "lwip/prot/icmp.h"
#include "lwip/prot/ip4.h"
#include "lwip/prot/tcp.h"
#include "lwip/sys.h"
#include "lwip_default_hooks.h"
#include "conn.h"
#include "dns_rules.h"
#include "fwd.h"
#include "net_int.h"
#include "segap_lwip_hooks.h"

#define CONNECTIONS 2048
#define CLIENTS 64
#define HOSTS 4
#define BLOCKED_IPS 32

// ---------------------------------------------------------------- what the others said

typedef struct { char on[SEGAP_NAME], net_id[17]; esp_netif_t *netif; } lan_t;
typedef struct { segap_side_t as_told; int link; uint32_t segs; } board_t;      // link, segs: of the plan in force
typedef struct { char on[SEGAP_NAME]; bool up; uint8_t channel, clients; char problem[120]; } note_t;
typedef struct { uint8_t mac[6]; bool blocked; uint8_t ifx; uint32_t ip, seen; uint64_t rx, tx; } client_t;     // ip: network byte order
typedef struct {
    client_t client[CLIENTS];
    struct { uint8_t mac[6]; char name[33]; } names[CLIENTS];
    note_t notes[2 * SEGAP_LINKS];
    struct { char name[129]; uint32_t ip; } hosts[HOSTS];
    uint8_t blocked[64][6];
} shared_t;

static portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;     // for shared_t: copies of a few bytes only
static shared_t *s;                         // PSRAM
static unsigned next_name;
static int n_blocked;
static _Atomic uint32_t running;

// Only in lwIP's task; the first two are changed there under net_lock(), for those who show them
static segap_plan_t *plan;                  // without the passwords
static board_t boards[SEGAP_LINKS];
static lan_t lans[SEGAP_NETS + 3];
static uint32_t boards_number;
static net_fwd_up_t ups[FWD_UPS];
static int n_ups, current_up = -1;
static uint32_t blocked_ip[BLOCKED_IPS];
static int n_blocked_ip;
static fwd_table_t table;

// ---------------------------------------------------------------- interfaces: numbers of our own

// lwIP's change whenever an interface stops and starts. An esp_netif stays where it is; MicroLink's comes and goes, so it is looked for.
enum { TAILNET, FIRST, IFS = 32, NOBODY = 255 };
static struct netif *ifs[IFS];

static bool is_tailnet(const struct netif *n) { return n->name[0] == 'w' && n->name[1] == 'g'; }

static uint8_t number_of(const struct netif *n) {
    if (is_tailnet(n)) return TAILNET;
    for (uint8_t i = FIRST; i < IFS && ifs[i]; i++) if (ifs[i] == n) return i;
    return NOBODY;
}

static uint8_t number_for(esp_netif_t *e) {
    struct netif *n = e ? esp_netif_get_netif_impl(e) : NULL;
    if (!n) return NOBODY;
    for (uint8_t i = FIRST; i < IFS; i++) {
        if (!ifs[i]) ifs[i] = n;
        if (ifs[i] == n) return i;
    }
    return NOBODY;
}

static struct netif *netif_of(uint8_t ifx) {
    if (ifx != TAILNET) return ifx < IFS ? ifs[ifx] : NULL;
    struct netif *n;
    NETIF_FOREACH(n) if (is_tailnet(n)) return n;
    return NULL;
}

static struct netif *usable(uint8_t ifx) {
    struct netif *n = netif_of(ifx);
    return n && netif_is_up(n) && netif_is_link_up(n) && !ip4_addr_isany_val(*netif_ip4_addr(n)) ? n : NULL;
}

// ---------------------------------------------------------------- the table

static void route(fwd_route_t r) {
    if (r.ip && r.mask && r.ifx != NOBODY && table.n_route < FWD_ROUTES) table.route[table.n_route++] = r;
}

static uint32_t host(esp_ip4_addr_t a) { return lwip_ntohl(a.addr); }

static int seg_of(const char *on, const char *net_id) {
    for (int i = 0; plan && i < plan->n_seg; i++)
        if (!strcmp(plan->seg[i].name, on) && !strcmp(plan->net[plan->seg[i].net].id, net_id)) return i;
    return -1;
}

static int8_t up_by_name(const char *name) {
    if (!name[0] || !strcmp(name, "auto")) return -1;
    int8_t found = -2;
    for (int8_t i = 0; i < n_ups; i++) {
        if (!strcmp(ups[i].name, name)) return i;
        // "usb": any board that gives internet, the first that has it
        if (!strcmp(name, "usb") && !strncmp(ups[i].name, "usb:", 4) && (found < 0 || (!ups[found].internet && ups[i].internet))) found = i;
    }
    return found;
}

static void board_routes(const board_t *b) {
    const segap_side_t *a = &b->as_told;
    const segap_plan_link_t *l = b->link >= 0 ? &plan->link[b->link] : NULL;
    fwd_route_t r = { .ip = host(a->ip), .mask = host(a->mask), .board = host(a->peer), .ifx = number_for(a->netif), .zone = l ? (uint8_t)(8 + b->link) : NOBODY,
        .kind = a->client ? FWD_IS_LINK : FWD_IS_ROUTER_LINK, .share_board = l && l->share };
    if (a->client) r.via = r.board;
    route(r);
    for (size_t i = 0; i < sizeof a->own / sizeof *a->own; i++) if (a->own[i].addr && r.ifx != NOBODY && table.n_own < FWD_OWN) {
        table.own[table.n_own].ip = host(a->own[i]);
        table.own[table.n_own].ifx = r.ifx;
        table.own[table.n_own++].zone = r.zone;
    }
    if (!a->client || !l) return;
    r.kind = FWD_IS_BEHIND;
    for (int i = 0; i < l->n_behind && i < 8; i++) {
        if (a->not_behind >> i & 1) continue;
        r.ip = host(l->behind[i].ip); r.mask = host(l->behind[i].mask); r.board = 0;
        route(r);
    }
    for (int i = 0; i < plan->n_seg; i++) {
        if (!(b->segs >> i & 1) || plan->seg[i].link != b->link) continue;
        r.ip = r.board = host(plan->seg[i].ip); r.mask = host(plan->seg[i].mask); r.zone = plan->seg[i].net;
        route(r);
    }
}

static void build(void) {
    uint32_t segs = 0;
    memset(&table, 0, sizeof table);
    const struct netif *t = netif_of(TAILNET);
    route((fwd_route_t){ .ip = t ? lwip_ntohl(netif_ip4_addr(t)->addr) : NET_TAILNET, .mask = NET_TAILNET_MASK, .ifx = TAILNET, .zone = NOBODY, .kind = FWD_IS_TAILNET });
    for (size_t i = 0; i < sizeof lans / sizeof *lans; i++) {
        if (!lans[i].netif) continue;
        int k = seg_of(lans[i].on, lans[i].net_id);
        if (k >= 0) segs |= 1u << k;
        uint8_t ifx = number_for(lans[i].netif);
        struct netif *n = netif_of(ifx);
        route((fwd_route_t){ .ip = n ? lwip_ntohl(netif_ip4_addr(n)->addr) : 0, .mask = n ? lwip_ntohl(netif_ip4_netmask(n)->addr) : 0, .ifx = ifx,
            .zone = k >= 0 ? plan->seg[k].net : NOBODY, .kind = FWD_IS_OWN_LAN });
    }
    for (int i = 0; i < SEGAP_LINKS; i++) if (boards[i].as_told.netif) { board_routes(&boards[i]); segs |= boards[i].segs; }
    for (int i = 0; i < n_ups; i++) {
        uint8_t ifx = number_for(ups[i].netif);
        struct netif *n = netif_of(ifx);
        table.up[i].ifx = ifx;
        table.up[i].internet = ups[i].internet;
        bool board = false;
        for (int k = 0; k < SEGAP_LINKS; k++) board |= boards[k].as_told.netif && boards[k].as_told.netif == ups[i].netif;
        if (n && !board) route((fwd_route_t){ .ip = lwip_ntohl(netif_ip4_addr(n)->addr), .mask = lwip_ntohl(netif_ip4_netmask(n)->addr), .ifx = ifx, .zone = NOBODY, .kind = FWD_IS_UPLINK });
    }
    table.n_up = n_ups;
    table.current = current_up;
    for (int i = 0; plan && i < plan->n_net; i++) {
        const segap_plan_net_t *n = &plan->net[i];
        table.zone[i] = (fwd_zone_t){ .on = true, .internet = n->internet, .tailscale = n->tailscale, .share = n->share, .isolate = n->isolate, .strict = n->strict,
            .reach = (uint16_t)((n->reach_nets & 0xFF) | (n->reach_links & 0xF) << 8), .uplink = up_by_name(n->uplink) };
    }
    for (int i = 0; plan && i < plan->n_link; i++) {
        const segap_plan_link_t *l = &plan->link[i];
        table.zone[8 + i] = (fwd_zone_t){ .on = l->enabled, .internet = l->internet, .tailscale = l->tailscale, .reach = (uint16_t)(l->reach_nets & 0xFF), .uplink = -1 };
    }
    atomic_store(&running, segs);
}

static void reset_device(const conn_key_t *k, uint32_t seq, uint32_t ack);

// An address came or went: also when somebody else set it (DHCP, MicroLink)
static void netif_changed(struct netif *n, netif_nsc_reason_t why, const netif_ext_callback_args_t *args) {
    (void)args;
    if (!(why & (LWIP_NSC_IPV4_ADDRESS_CHANGED | LWIP_NSC_IPV4_NETMASK_CHANGED | LWIP_NSC_IPV4_SETTINGS_CHANGED | LWIP_NSC_STATUS_CHANGED | LWIP_NSC_NETIF_REMOVED))) return;
    uint8_t ifx = number_of(n);
    if (ifx == NOBODY) return;
    // With another address the other side doesn't know these connections any more. The same one again after a short loss: they go on
    if (!ip4_addr_isany_val(*netif_ip4_addr(n))) conn_end(ifx, netif_ip4_addr(n)->addr, reset_device);
    build();
}

// ---------------------------------------------------------------- devices of our own LANs: bytes, and who is blocked

static bool is_blocked(const uint8_t mac[6]) {      // with mux
    for (int i = 0; i < n_blocked; i++) if (!memcmp(s->blocked[i], mac, 6)) return true;
    return false;
}

// From a device. False: blocked
static bool client_in(uint8_t ifx, uint32_t ip, const uint8_t *mac, uint32_t bytes) {
    uint32_t t = sys_now();
    client_t *c = NULL, *old = &s->client[0];
    taskENTER_CRITICAL(&mux);
    for (int i = 0; i < CLIENTS; i++) {
        client_t *k = &s->client[i];
        if (k->seen && k->ip == ip && k->ifx == ifx && !memcmp(k->mac, mac, 6)) { c = k; break; }
        if (!k->seen ? old->seen != 0 : old->seen && t - k->seen > t - old->seen) old = k;
    }
    for (int i = 0; i < CLIENTS && !c; i++) if (s->client[i].seen && !memcmp(s->client[i].mac, mac, 6)) c = &s->client[i];     // another address or radio
    if (!c) {
        c = old;
        *c = (client_t){ .blocked = is_blocked(mac) };
        memcpy(c->mac, mac, 6);
    }
    if (c->ip != ip || c->ifx != ifx)       // who had this address before has it no longer: bytes to it count for this one
        for (int i = 0; i < CLIENTS; i++) if (s->client[i].ip == ip && s->client[i].ifx == ifx) s->client[i].ip = 0;
    c->ip = ip;
    c->ifx = ifx;
    c->seen = t ? t : 1;
    c->rx += bytes;
    bool ok = !c->blocked;
    taskEXIT_CRITICAL(&mux);
    return ok;
}

static void client_out(uint8_t ifx, uint32_t ip, uint32_t bytes) {
    taskENTER_CRITICAL(&mux);
    for (int i = 0; i < CLIENTS; i++) if (s->client[i].ip == ip && s->client[i].ifx == ifx) { s->client[i].tx += bytes; break; }
    taskEXIT_CRITICAL(&mux);
}

int net_fwd_counts(net_count_t *out, int max) {
    int n = 0;
    if (!s) return 0;
    taskENTER_CRITICAL(&mux);
    for (int i = 0; i < CLIENTS && n < max; i++) {
        const client_t *c = &s->client[i];
        if (!c->seen) continue;
        out[n] = (net_count_t){ .ip = c->ip, .rx = c->rx, .tx = c->tx };
        memcpy(out[n++].mac, c->mac, 6);
    }
    taskEXIT_CRITICAL(&mux);
    return n;
}

// ---------------------------------------------------------------- one packet

#define QUOTE 80                // as much of a quoted packet as its addresses, ports and checksums can take
typedef enum { DO_PASS, DO_NOTE, DO_TRANSLATE, DO_ERROR } do_t;
static struct {
    const struct pbuf *p;
    uint8_t in;
    bool mended;                // it came to our address and has the device's now
    uint32_t to; uint16_t port; // what stood there
    conn_key_t key;
    bool known;                 // key is valid
    do_t what;
    struct netif *out;          // set: the route hook's answer
    uint8_t out_ifx;
    uint32_t ours;              // DO_ERROR: our address, and what the message quotes, rewritten
    uint8_t quote[QUOTE];
} now;

static bool is_error(const uint8_t *h, size_t n) {
    size_t hl = (size_t)(h[0] & 15) * 4;
    return h[9] == IP_PROTO_ICMP && n >= hl + 8 && !(h[6] & 0x1F) && !h[7] && (h[hl] == ICMP_DUR || h[hl] == ICMP_TE || h[hl] == ICMP_PP);
}

// The checksum of an ICMP message in which n bytes have changed (even; RFC 1624)
static void mend_sum(uint8_t *c, const uint8_t *was, const uint8_t *is, size_t n) {
    uint16_t v;
    memcpy(&v, c, 2);
    uint32_t sum = (uint16_t)~v + (uint32_t)inet_chksum(was, (u16_t)n) + (uint16_t)~inet_chksum(is, (u16_t)n);
    sum = (sum & 0xFFFF) + (sum >> 16);
    v = (uint16_t)~((sum & 0xFFFF) + (sum >> 16));
    memcpy(c, &v, 2);
}

// "Unreachable", "too big", "time exceeded" to the sender, about its packet as it sent it
static void tell(struct pbuf *p, struct netif *in, uint8_t type, uint8_t code, uint16_t mtu) {
    const struct ip_hdr *h = p->payload;
    const size_t hl = IPH_HL_BYTES(h), n = LWIP_MIN(p->len, hl + 8);
    if (is_error(p->payload, p->len) || (IPH_OFFSET(h) & PP_HTONS(IP_OFFMASK)) || !h->src.addr) return;
    struct pbuf *q = pbuf_alloc(PBUF_IP, (u16_t)(8 + n), PBUF_RAM);
    if (!q) return;
    uint8_t *m = q->payload;
    memset(m, 0, 8);
    m[0] = type;
    m[1] = code;
    m[6] = (uint8_t)(mtu >> 8);
    m[7] = (uint8_t)mtu;
    memcpy(m + 8, h, n);
    if (now.p == p && now.mended) conn_rewrite(m + 8, n, false, now.to, now.port);
    uint16_t sum = inet_chksum(m, q->len);
    memcpy(m + 2, &sum, 2);
    const ip4_addr_t to = { h->src.addr };
    ip4_output_if(q, NULL, &to, ICMP_TTL, 0, IP_PROTO_ICMP, in);
    pbuf_free(q);
}

static void send_reset(struct netif *out, uint32_t src, uint32_t dst, uint16_t sport, uint16_t dport, uint32_t seq, uint32_t ack, bool with_ack) {
    struct pbuf *q = pbuf_alloc(PBUF_IP, TCP_HLEN, PBUF_RAM);
    if (!q) return;
    struct tcp_hdr *t = q->payload;
    memset(t, 0, sizeof *t);
    t->src = sport;
    t->dest = dport;
    t->seqno = lwip_htonl(seq);
    t->ackno = with_ack ? lwip_htonl(ack) : 0;
    TCPH_HDRLEN_FLAGS_SET(t, TCP_HLEN / 4, TCP_RST | (with_ack ? TCP_ACK : 0));
    const ip4_addr_t from = { src }, to = { dst };
    t->chksum = inet_chksum_pseudo(q, IP_PROTO_TCP, q->tot_len, &from, &to);
    ip4_output_if_src(q, &from, &to, IP_DEFAULT_TTL, 0, IP_PROTO_TCP, out);
    pbuf_free(q);
}

// For conn_end: in the name of the other side
static void reset_device(const conn_key_t *k, uint32_t seq, uint32_t ack) {
    struct netif *out = usable(fwd_route_own(&table, lwip_ntohl(k->src)));
    if (out) send_reset(out, k->dst, k->src, k->dport, k->sport, seq, ack, true);
}

// TCP in the middle of a connection nobody knows (this device has restarted, its uplink has failed): the device shall begin anew at once
static void refuse(const conn_key_t *k, struct netif *in) {
    if (k->proto != IP_PROTO_TCP || k->later_part || k->tcp_flags & TCP_RST) return;
    bool has_ack = k->tcp_flags & TCP_ACK;
    send_reset(in, k->dst, k->src, k->dport, k->sport, has_ack ? k->ack : 0, k->seq + k->len + !!(k->tcp_flags & TCP_SYN) + !!(k->tcp_flags & TCP_FIN), !has_ack);
}

static bool from_blocked(uint32_t src) { for (int i = 0; i < n_blocked_ip; i++) if (blocked_ip[i] == src) return true; return false; }

static bool is_lan(uint8_t ifx) {
    for (int i = 0; i < table.n_route; i++) if (table.route[i].ifx == ifx && table.route[i].kind == FWD_IS_OWN_LAN) return true;
    return false;
}

// The answer of an uplink's DHCP server comes to an address that we don't have yet. When it lies in one of our networks it has to get
// through all the same: who looks for clashes wants to see it. Nobody else hears it.
static bool for_dhcp_client(const struct pbuf *p) {
    const uint8_t *b = p->payload;
    size_t hl = (size_t)(b[0] & 15) * 4;
    return b[9] == IP_PROTO_UDP && p->len >= hl + 4 && !b[hl + 2] && b[hl + 3] == 68 && !(b[6] & 0x1F) && !b[7];
}

int segap_lwip_input(struct pbuf *p, struct netif *inp) {
    if (p->len < IP_HLEN) return 0;
    const struct ip_hdr *h = p->payload;
    now.p = p;
    now.in = number_of(inp);
    now.mended = false;
    now.out = NULL;
    bool drop = h->dest.addr != netif_ip4_addr(inp)->addr && fwd_drop_in(&table, now.in, lwip_ntohl(h->dest.addr)) && !for_dhcp_client(p);
    if (!drop && s && inp->flags & NETIF_FLAG_ETHARP && is_lan(now.in) && ip4_addr_net_eq(&h->src, netif_ip4_addr(inp), netif_ip4_netmask(inp)))
        drop = !client_in(now.in, h->src.addr, (const uint8_t *)p->payload - 8, p->tot_len);        // the frame's sender stands before its type
    if (!drop && n_blocked_ip) drop = from_blocked(h->src.addr);
    if (drop) pbuf_free(p);
    return drop;
}

// May who opened this connection still do that? So a network whose internet is switched off loses what it has too.
static bool still_allowed(uint8_t ifx, uint32_t dev, uint32_t remote, fwd_what_t what) {
    return fwd_decide(&table, ifx, lwip_ntohl(dev), lwip_ntohl(remote)).what == what;
}

// A packet to our own address on the interface it came in at. --wrap in ../CMakeLists.txt; lwIP calls it as long as no interface has
// the flag `napt`, and __wrap_ip_napt_enable_netif sees to that.
void __wrap_ip_napt_recv(struct pbuf *p, struct ip_hdr *h);
void __wrap_ip_napt_recv(struct pbuf *p, struct ip_hdr *h) {
    uint8_t *b = (uint8_t *)h;
    conn_key_t k;
    uint32_t ip;
    uint16_t port = 0;
    if (now.p != p || now.in == NOBODY) return;
    now.to = h->dest.addr;
    now.port = 0;
    if (is_error(b, p->len)) {
        size_t at = IPH_HL_BYTES(h) + 8, n = LWIP_MIN(p->len - at, QUOTE) & ~1u;
        uint8_t was[QUOTE];
        memcpy(was, b + at, n);
        if (!conn_error(b + at, n, now.in, sys_now(), &ip)) return;
        mend_sum(b + at - 6, was, b + at, n);
        conn_rewrite(b, at - 8, false, ip, 0);
    } else {
        if (!conn_key(b, p->len, &k) || !conn_in(&k, now.in, sys_now(), &ip, &port)) return;
        now.port = k.dport;
        uint8_t from = fwd_route_own(&table, lwip_ntohl(ip));
        if (!still_allowed(from, ip, h->src.addr, FWD_TRANSLATE)) return;       // stays ours, and lwIP refuses it
        conn_rewrite(b, p->len, false, ip, port);
    }
    now.mended = true;
}

int segap_lwip_can_forward(struct pbuf *p, u32_t dest) {
    const struct ip_hdr *h = p->payload;
    const uint32_t src = lwip_ntohl(h->src.addr), t = sys_now();
    if (now.p != p || p->flags & (PBUF_FLAG_LLBCAST | PBUF_FLAG_LLMCAST) || ip4_addr_ismulticast(&h->dest)) return 0;
    struct netif *in = now.in == NOBODY ? NULL : netif_of(now.in);
    if (!in) return 0;
    uint8_t out = NOBODY;
    bool unreachable = true;
    now.what = DO_PASS;
    now.known = false;
    if (now.mended) out = fwd_route_own(&table, dest);
    else if (is_error(p->payload, p->len)) {        // from a device, about a packet that came to it
        fwd_result_t r = fwd_decide(&table, now.in, src, dest);
        size_t at = IPH_HL_BYTES(h) + 8, n = LWIP_MIN(p->len - at, QUOTE);
        memcpy(now.quote, (const uint8_t *)p->payload + at, n);
        out = r.out_ifx;
        now.ours = 0;
        uint32_t q_src, q_dst;
        if (n < IP_HLEN) return 0;
        memcpy(&q_src, now.quote + 12, 4);
        memcpy(&q_dst, now.quote + 16, 4);
        if (!fwd_may_report(&table, now.in, src, dest, lwip_ntohl(q_src), lwip_ntohl(q_dst))) return 0;
        if (r.what == FWD_DROP || r.what == FWD_LOCAL || (r.what != FWD_PASS && !conn_error_out(now.quote, n, t, &out, &now.ours))) return 0;
        if (now.ours) now.what = DO_ERROR;
    } else {
        fwd_result_t r = fwd_decide(&table, now.in, src, dest);
        unreachable = r.unreachable;
        now.known = conn_key(p->payload, p->len, &now.key);
        if (r.what == FWD_PASS) {
            out = r.out_ifx;        // remembered when only one side may begin
            if (now.known && fwd_decide(&table, out, dest, src).what != FWD_PASS) now.what = DO_NOTE;
        } else if (r.what == FWD_ANSWER) {
            if (!now.known || !still_allowed(r.out_ifx, h->dest.addr, h->src.addr, FWD_PASS) || !conn_answer(&now.key, t)) return 0;
            out = r.out_ifx;
        } else if (r.what == FWD_TRANSLATE) {
            if (!now.known) return 0;
            out = r.out_ifx;
            // A board's own connection into a network keeps its addresses, and so do the answers
            bool answer = !r.may_stay && still_allowed(out, h->dest.addr, h->src.addr, FWD_PASS) && conn_answer(&now.key, t);
            now.what = answer ? DO_PASS : DO_TRANSLATE;
            int was = r.may_stay ? conn_uplink(&now.key, t) : -1;
            for (int i = 0; was >= 0 && i < table.n_up; i++) if (table.up[i].ifx == was && usable((uint8_t)was)) out = (uint8_t)was;
        } else if (!unreachable) return 0;
    }
    struct netif *n = usable(out);
    if (!n) { tell(p, in, ICMP_DUR, ICMP_DUR_NET, 0); return 0; }
    if (n == in) return 0;
    if (IPH_TTL(h) <= 1) { tell(p, in, ICMP_TE, ICMP_TE_TTL, 0); return 0; }       // lwIP itself leaves pings out, and with them Windows' tracert
    now.out = n;
    now.out_ifx = out;
    return -1;      // lwIP's own checks still apply
}

struct netif *segap_lwip_route(const ip4_addr_t *src, const ip4_addr_t *dest) {
    if (src == ip4_current_src_addr() && now.out) {     // only ip4_forward passes this pointer
        struct netif *out = now.out;
        now.out = NULL;
        return out;
    }
    // One of our own: by its destination first. An answer of the page from a network's address has to go back where the question came
    // from, not out at the interface that has the address.
    struct netif *n = usable(fwd_route_own(&table, lwip_ntohl(dest->addr)));
    return n || !src ? n : ip4_route_src_hook(src, dest);       // ESP-IDF's: by our address
}

// Before lwIP sends it on. An error: it is dropped.
err_t __wrap_ip_napt_forward(struct pbuf *p, struct ip_hdr *h, struct netif *in, struct netif *out);
err_t __wrap_ip_napt_forward(struct pbuf *p, struct ip_hdr *h, struct netif *in, struct netif *out) {
    uint16_t port;
    if (now.p != p) return ERR_VAL;
    if (out->mtu && p->tot_len > out->mtu && IPH_OFFSET(h) & PP_HTONS(IP_DF)) {     // before translation, so that the device knows its packet again
        IPH_TTL_SET(h, IPH_TTL(h) + 1);         // as it came: lwIP has counted it down already
        tell(p, in, ICMP_DUR, ICMP_DUR_FRAG, out->mtu);
        return ERR_VAL;
    }
    if (now.what == DO_NOTE) conn_out(&now.key, now.out_ifx, 0, sys_now(), 0, &port);       // without room it goes all the same
    if (now.what == DO_TRANSLATE) {
        uint32_t ours = netif_ip4_addr(out)->addr;
        if (!conn_out(&now.key, now.out_ifx, ours, sys_now(), LWIP_RAND(), &port)) { refuse(&now.key, in); return ERR_VAL; }
        conn_rewrite((uint8_t *)h, p->len, true, ours, port);
    }
    if (now.what == DO_ERROR) {
        uint8_t *m = (uint8_t *)h + IPH_HL_BYTES(h), was[QUOTE];
        size_t n = LWIP_MIN(p->len - IPH_HL_BYTES(h) - 8, QUOTE) & ~1u;
        memcpy(was, m + 8, n);
        memcpy(m + 8, now.quote, n);
        mend_sum(m + 2, was, m + 8, n);
        conn_rewrite((uint8_t *)h, IPH_HL_BYTES(h), true, now.ours, 0);
    }
    if (s && is_lan(now.out_ifx)) client_out(now.out_ifx, h->dest.addr, p->tot_len);
    return ERR_OK;
}

// Everybody who wants lwIP's own translation (MicroLink as a subnet router): ours is there already, for all interfaces
int __wrap_ip_napt_enable_netif(struct netif *netif, int enable);
int __wrap_ip_napt_enable_netif(struct netif *netif, int enable) { (void)netif; (void)enable; return 1; }

// ---------------------------------------------------------------- net_int.h

static void *psram(size_t n) { return heap_caps_calloc(1, n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); }

static esp_err_t start(void *arg) {
    (void)arg;
    static netif_ext_callback_t callback;
    netif_add_ext_callback(&callback, netif_changed);
    build();
    return ESP_OK;
}

void segap_lwip_hooks_start(void) {
    s = psram(sizeof *s);
    if (!s || !conn_init(CONNECTIONS, psram)) segap_log(ESP_LOG_ERROR, SEGAP_LOG_NET, "no memory for the table of connections: nobody gets internet through this device");
    esp_netif_tcpip_exec(start, NULL);
}

static int link_by_id(const segap_plan_t *p, const char *id) {
    for (int i = 0; i < p->n_link; i++) if (!strcmp(p->link[i].id, id)) return i;
    return -1;
}

static void take_boards(void) {     // as told, when that was for the plan in force
    for (int i = 0; i < SEGAP_LINKS && plan && boards_number == plan->number; i++) {
        const segap_side_t *a = &boards[i].as_told;
        boards[i].link = a->netif && a->link >= 0 && a->link < plan->n_link ? a->link : -1;
        boards[i].segs = boards[i].link >= 0 && a->client ? a->segs : 0;
    }
}

static esp_err_t new_plan(void *arg) {
    segap_plan_t *next = arg, *old = plan;
    net_lock();
    // Until segap_usb has followed: its boards keep what is the same in both plans
    for (int i = 0; i < SEGAP_LINKS && old; i++) {
        board_t *b = &boards[i];
        uint32_t segs = 0;
        for (int k = 0; k < old->n_seg; k++) {
            if (!(b->segs >> k & 1)) continue;
            const segap_plan_seg_t *a = &old->seg[k];
            for (int j = 0; j < next->n_seg; j++) {
                const segap_plan_seg_t *c = &next->seg[j];
                if (!strcmp(a->name, c->name) && !strcmp(old->net[a->net].id, next->net[c->net].id) && a->ip.addr == c->ip.addr && a->mask.addr == c->mask.addr) segs |= 1u << j;
            }
        }
        b->segs = segs;
        if (b->link >= 0) b->link = link_by_id(next, old->link[b->link].id);
    }
    plan = next;
    take_boards();
    net_unlock();
    heap_caps_free(old);
    taskENTER_CRITICAL(&mux);
    n_blocked = plan->n_blocked < 64 ? plan->n_blocked : 64;
    memcpy(s->blocked, plan->blocked, (size_t)n_blocked * 6);
    for (int i = 0; i < CLIENTS; i++) s->client[i].blocked = is_blocked(s->client[i].mac);
    taskEXIT_CRITICAL(&mux);
    build();
    return ESP_OK;
}

void net_fwd_plan(const segap_plan_t *p) {
    segap_plan_t *c = p && s ? heap_caps_malloc(sizeof *c, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) : NULL;
    if (!c) return;
    *c = *p;
    for (int i = 0; i < SEGAP_NETS; i++) memset(c->net[i].password, 0, sizeof c->net[i].password);
    for (int i = 0; i < SEGAP_LINKS; i++) memset(c->link[i].halow.password, 0, sizeof c->link[i].halow.password);
    memset(c->wifi, 0, sizeof c->wifi);
    if (esp_netif_tcpip_exec(new_plan, c) != ESP_OK && plan != c) heap_caps_free(c);
}

static esp_err_t new_lan(void *arg) {
    const lan_t *n = arg;
    lan_t *at = NULL;
    for (size_t i = 0; i < sizeof lans / sizeof *lans; i++) {
        lan_t *l = &lans[i];
        if (l->netif && (!strcmp(l->on, n->on) && (!n->net_id[0] || !strcmp(l->net_id, n->net_id)))) l->netif = NULL;
        if (l->netif == n->netif) l->netif = NULL;      // now another network
        if (!l->netif && !at) at = l;
    }
    if (n->netif && at) *at = *n;
    build();
    return ESP_OK;
}

void net_fwd_lan(const char *on, const char *net_id, esp_netif_t *netif) {
    lan_t n = { .netif = netif };
    strlcpy(n.on, on, sizeof n.on);
    strlcpy(n.net_id, net_id ? net_id : "", sizeof n.net_id);
    esp_netif_tcpip_exec(new_lan, &n);
}

typedef struct { const void *list; int n, current; uint32_t number; } given_t;

static esp_err_t new_uplinks(void *arg) {
    const given_t *g = arg;
    n_ups = g->n < FWD_UPS ? g->n : FWD_UPS;
    if (n_ups > 0) memcpy(ups, g->list, (size_t)n_ups * sizeof *ups);
    current_up = g->current < n_ups ? g->current : -1;
    build();
    return ESP_OK;
}

void net_fwd_uplinks(const net_fwd_up_t *list, int n, int current) { esp_netif_tcpip_exec(new_uplinks, &(given_t){ .list = list, .n = n, .current = current }); }

static esp_err_t lost(void *netif) {
    uint8_t ifx = number_for(netif);
    if (ifx != NOBODY) conn_end(ifx, 0, reset_device);
    return ESP_OK;
}

void net_fwd_lost(esp_netif_t *netif) { esp_netif_tcpip_exec(lost, netif); }

static esp_err_t ask_for(void *arg) {
    return fwd_asks_for(&table, lwip_ntohl(*(const uint32_t *)arg)) ? ESP_OK : ESP_FAIL;
}
bool net_fwd_asks_for(uint32_t device) { return esp_netif_tcpip_exec(ask_for, &device) == ESP_OK; }

uint32_t net_fwd_segs(void) { return atomic_load(&running); }

// ---------------------------------------------------------------- names

s16_t segap_lwip_dhcps(const void *msg, u16_t len, s16_t state) {
    uint8_t mac[6];
    char name[33];
    const uint8_t *m = msg;
    if (len < 34 || !s) return state;
    bool named = net_dhcp_name(m, len, mac, name);
    taskENTER_CRITICAL(&mux);
    bool refuse = is_blocked(m + 28);
    if (named && !refuse) {
        unsigned at = CLIENTS;
        for (unsigned i = 0; i < CLIENTS; i++) if (!memcmp(s->names[i].mac, mac, 6)) at = i;
        if (at == CLIENTS) at = next_name++ % CLIENTS;
        memcpy(s->names[at].mac, mac, 6);
        memcpy(s->names[at].name, name, sizeof name);
    }
    taskEXIT_CRITICAL(&mux);
    return refuse ? 0 : state;
}

void net_client_name(const uint8_t mac[6], char name[33]) {
    name[0] = 0;
    if (!s) return;
    taskENTER_CRITICAL(&mux);
    for (unsigned i = 0; i < CLIENTS; i++) if (s->names[i].name[0] && !memcmp(s->names[i].mac, mac, 6)) memcpy(name, s->names[i].name, 33);
    taskEXIT_CRITICAL(&mux);
}

esp_err_t segap_net_host_set(const char *name, esp_ip4_addr_t ip) {
    size_t len = name ? strlen(name) : 0;
    if (!len || len >= sizeof s->hosts[0].name) return ESP_ERR_INVALID_ARG;
    esp_err_t e = ip.addr ? ESP_ERR_NO_MEM : ESP_OK;
    if (!s) return e;
    taskENTER_CRITICAL(&mux);
    int at = -1;
    for (int i = 0; i < HOSTS; i++) if (s->hosts[i].ip && !strcasecmp(s->hosts[i].name, name)) at = i;
    for (int i = 0; i < HOSTS && at < 0 && ip.addr; i++) if (!s->hosts[i].ip) at = i;
    if (at >= 0) {
        memcpy(s->hosts[at].name, name, len + 1);
        s->hosts[at].ip = ip.addr;
        e = ESP_OK;
    }
    taskEXIT_CRITICAL(&mux);
    return e;
}

bool net_host_get(const char *name, uint32_t *ip) {
    bool found = false;
    if (!s) return false;
    taskENTER_CRITICAL(&mux);
    for (int i = 0; i < HOSTS && !found; i++) if (s->hosts[i].ip && !strcasecmp(s->hosts[i].name, name)) { *ip = s->hosts[i].ip; found = true; }
    taskEXIT_CRITICAL(&mux);
    return found;
}

// Runs in the task that looks the name up.
int lwip_hook_netconn_external_resolve(const char *name, ip_addr_t *addr, u8_t type, err_t *err) {
    uint32_t ip;
    if (!net_host_get(name, &ip)) return 0;
    if (type == NETCONN_DNS_IPV6) { *err = ERR_VAL; return 1; }     // there is none; the public one would be the wrong server
    ip_addr_set_ip4_u32(addr, ip);
    *err = ERR_OK;
    return 1;
}

// ---------------------------------------------------------------- segap/net.h

static esp_err_t new_sides(void *arg) {
    const given_t *g = arg;
    const segap_side_t *list = g->list;
    board_t next[SEGAP_LINKS];
    memset(next, 0, sizeof next);
    for (int i = 0; i < SEGAP_LINKS; i++) next[i].link = -1;
    for (int i = 0; i < g->n && i < SEGAP_LINKS; i++) {
        next[i].as_told = list[i];
        for (int k = 0; k < SEGAP_LINKS; k++)       // made from another plan: which link it is, we know from before
            if (list[i].netif && boards[k].as_told.netif == list[i].netif) next[i].link = boards[k].link;
    }
    net_lock();
    memcpy(boards, next, sizeof boards);
    boards_number = g->number;
    take_boards();
    net_unlock();
    build();
    return ESP_OK;
}

void segap_net_sides(const segap_side_t *list, size_t n, uint32_t number) {
    esp_netif_tcpip_exec(new_sides, &(given_t){ .list = list, .n = (int)n, .number = number });
}

static esp_err_t new_blocked_ips(void *arg) {
    const given_t *g = arg;
    n_blocked_ip = g->n < BLOCKED_IPS ? g->n : BLOCKED_IPS;
    if (n_blocked_ip > 0) memcpy(blocked_ip, g->list, (size_t)n_blocked_ip * sizeof *blocked_ip);
    return ESP_OK;
}

void segap_net_blocked(const esp_ip4_addr_t *list, size_t n) { esp_netif_tcpip_exec(new_blocked_ips, &(given_t){ .list = list, .n = (int)n }); }

// By the plan, not by what runs at this moment: nobody asks again when a hotspot has started, and each other list restarts Tailscale.
size_t segap_net_shared(segap_cidr_t *out, size_t max) {
    size_t n = 0;
    esp_ip4_addr_t board[SEGAP_LINKS] = { 0 };
    if (!plan) return 0;
    net_lock();
    const segap_plan_t *p = plan;
    bool any = false, all_in = p->block.addr && p->block_mask.addr;
    for (int i = 0; i < p->n_seg; i++) {
        if (!p->net[p->seg[i].net].share) continue;
        any = true;
        if ((p->seg[i].ip.addr ^ p->block.addr) & p->block_mask.addr) all_in = false;
    }
    if (any && all_in && n < max) out[n++] = (segap_cidr_t){ { p->block.addr & p->block_mask.addr }, p->block_mask };
    for (int i = 0; i < p->n_seg && any && !all_in; i++)
        if (p->net[p->seg[i].net].share && n < max) out[n++] = (segap_cidr_t){ { p->seg[i].ip.addr & p->seg[i].mask.addr }, p->seg[i].mask };
    for (int i = 0; i < p->n_link; i++) {
        if (!p->link[i].enabled || !p->link[i].share) continue;
        board[i] = p->link[i].peer;
        // the board is the router: its address is known while it is there
        for (int k = 0; p->link[i].router && k < SEGAP_LINKS; k++) if (boards[k].as_told.netif && boards[k].link == i) board[i] = boards[k].as_told.peer;
        if (board[i].addr && n < max) out[n++] = (segap_cidr_t){ board[i], { 0xFFFFFFFFu } };
    }
    net_unlock();
    return n;
}

void segap_net_segment_note(const char *on, bool up, uint8_t channel, uint8_t clients, const char *problem) {
    if (!s || !on || !on[0]) return;
    note_t n = { .up = up, .channel = channel, .clients = clients };
    strlcpy(n.on, on, sizeof n.on);
    strlcpy(n.problem, problem ? problem : "", sizeof n.problem);
    net_lock();
    note_t *at = NULL;
    for (size_t i = 0; i < sizeof s->notes / sizeof *s->notes; i++) if (!strcmp(s->notes[i].on, on)) at = &s->notes[i];
    for (size_t i = 0; i < sizeof s->notes / sizeof *s->notes && !at; i++) if (!s->notes[i].on[0] || !plan || segap_plan_seg_by_name(plan, s->notes[i].on) < 0) at = &s->notes[i];
    if (at) *at = n;
    net_unlock();
}

size_t segap_net_segments(segap_segment_t *out, size_t max) {
    size_t n = 0;
    segap_hotspot_t h;
    segap_port_t port[3];
    if (!plan) return 0;
    segap_net_hotspot(&h);
    size_t n_port = segap_net_ports(port, 3);
    uint32_t run = net_fwd_segs();
    net_lock();
    for (int i = 0; i < plan->n_seg && n < max; i++) {
        const segap_plan_seg_t *a = &plan->seg[i];
        segap_segment_t *o = &out[n++];
        *o = (segap_segment_t){ .up = run >> i & 1, .band5 = a->band5, .ip = a->ip, .mask = a->mask };
        strlcpy(o->on, a->name, sizeof o->on);
        strlcpy(o->net_id, plan->net[a->net].id, sizeof o->net_id);
        strlcpy(o->ssid, a->ssid, sizeof o->ssid);
        if (a->on == SEGAP_ON_RADIO0) {
            o->up = o->up && h.state == SEGAP_AP_RUNNING;
            if (o->up) { o->channel = h.channel; o->shared = h.shared; }
            if (o->up && !strcmp(h.group_id, o->net_id)) o->clients = h.clients;
            strlcpy(o->problem, o->up ? "" : h.reason, sizeof o->problem);
        } else if (a->link < 0) {
            for (size_t k = 0; k < n_port; k++) {
                if (strcmp(port[k].name, a->name)) continue;
                o->up = o->up && port[k].up;
                o->clients = port[k].clients;
                strlcpy(o->problem, port[k].problem, sizeof o->problem);
            }
        } else {
            const note_t *t = NULL;
            bool here = false;
            for (size_t k = 0; k < sizeof s->notes / sizeof *s->notes; k++) if (!strcmp(s->notes[k].on, a->name)) t = &s->notes[k];
            for (int k = 0; k < SEGAP_LINKS; k++) here |= boards[k].as_told.netif && boards[k].link == a->link;
            o->up = o->up && t && t->up;
            if (t && here) { o->channel = o->up ? t->channel : 0; o->clients = o->up ? t->clients : 0; strlcpy(o->problem, t->problem, sizeof o->problem); }
            if (!here) snprintf(o->problem, sizeof o->problem, "%s isn't connected", plan->link[a->link].name);
        }
    }
    net_unlock();
    return n;
}
