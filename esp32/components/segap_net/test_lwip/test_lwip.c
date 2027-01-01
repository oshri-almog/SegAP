// IDF's own lwIP with our hooks, forwarding and address translation, on a PC: packets go in at one interface, and we look at what comes
// out. Every packet that comes out has its checksums tested. Run: components/segap_net/test_lwip/run.sh in WSL.
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include "lwip/etharp.h"
#include "lwip/icmp.h"
#include "lwip/inet_chksum.h"
#include "lwip/init.h"
#include "lwip/ip.h"
#include "lwip/lwip_napt.h"
#include "lwip/netif.h"
#include "lwip/prot/tcp.h"
#include "lwip/prot/udp.h"
#include "lwip/raw.h"
#include "lwip/tcp.h"
#include "lwip/timeouts.h"
#include "lwip/udp.h"
#include "netif/ethernet.h"
#include "conn.h"
#include "lwip_default_hooks.h"
#include "net_int.h"
#include "segap_lwip_hooks.h"

// ---------------------------------------------------------------- what the firmware has around it

static u32_t clock_ms = 1000;
u32_t sys_now(void) { return clock_ms; }
unsigned int lwip_port_rand(void) { return (unsigned)rand(); }
void net_lock(void) { }
void net_unlock(void) { }
void segap_log(esp_log_level_t level, const char *tag, const char *format, ...) { puts(format); abort(); }
int segap_plan_seg_by_name(const segap_plan_t *p, const char *on) { for (int i = 0; i < p->n_seg; i++) if (!strcmp(p->seg[i].name, on)) return i; return -1; }
void segap_net_hotspot(segap_hotspot_t *h) { *h = (segap_hotspot_t){ .state = SEGAP_AP_RUNNING, .channel = 6, .clients = 2, .group_id = "g1" }; }
size_t segap_net_ports(segap_port_t *out, size_t max) { out[0] = (segap_port_t){ .name = "eth", .up = true, .clients = 3 }; return 1; }

struct netif *ip4_route_src_hook(const ip4_addr_t *src, const ip4_addr_t *dest) {
    struct netif *n = NULL;
    if (src && !ip4_addr_isany(src)) NETIF_FOREACH(n) if (netif_is_up(n) && netif_is_link_up(n) && !ip4_addr_isany_val(*netif_ip4_addr(n)) && ip4_addr_eq(src, netif_ip4_addr(n))) return n;
    return NULL;
}

typedef struct { esp_netif_t e; struct netif n; } if_t;
static if_t ap, eth, wifi, usb1, rc2, rc3;
static struct netif *tail;              // MicroLink's comes and goes
void *esp_netif_get_netif_impl(esp_netif_t *e) { return &((if_t *)e)->n; }

// ---------------------------------------------------------------- packets

#define IP(a, b, c, d) ((u32_t)(a) << 24 | (b) << 16 | (c) << 8 | (d))
enum { UDP = IP_PROTO_UDP, TCP = IP_PROTO_TCP, ICMP = IP_PROTO_ICMP };
enum { FIN = 1, SYN = 2, RST = 4, ACK = 16, PING = 8, PONG = 0 };      // flags: for ICMP the type
typedef struct {
    u8_t proto, flags, ttl;
    u32_t src, dst;
    u16_t sport, dport, size, id;       // size: of the whole IP packet, 0 = 60; ICMP: sport is the echo id
    bool df;
    u16_t part;                         // as in the header: offset / 8 and "more" (0x2000)
    u32_t seq, ack;
} pkt_t;
typedef struct { struct netif *out; pkt_t p; u8_t raw[1600]; u16_t n; } sent_t;
static sent_t sent[700], *got = sent;   // got: the first of the last send()
static int n_sent;
static bool whole;                      // the packet isn't a part of one: its checksum can be tested

static u16_t rd16(const u8_t *p) { return (u16_t)(p[0] << 8 | p[1]); }
static u32_t rd32(const u8_t *p) { return (u32_t)rd16(p) << 16 | rd16(p + 2); }
static void wr16(u8_t *p, u32_t v) { p[0] = (u8_t)(v >> 8); p[1] = (u8_t)v; }
static void wr32(u8_t *p, u32_t v) { wr16(p, v >> 16); wr16(p + 2, v); }

static u16_t l4_sum(const u8_t *b, u16_t n) {       // 0 = right
    if (b[9] == ICMP) return inet_chksum(b + 20, (u16_t)(n - 20));
    struct pbuf *p = pbuf_alloc(PBUF_RAW, (u16_t)(n - 20), PBUF_RAM);
    pbuf_take(p, b + 20, (u16_t)(n - 20));
    ip4_addr_t s, d;
    memcpy(&s, b + 12, 4); memcpy(&d, b + 16, 4);
    u16_t r = inet_chksum_pseudo(p, b[9], p->tot_len, &s, &d);
    pbuf_free(p);
    return r;
}

static err_t output(struct netif *n, struct pbuf *p, const ip4_addr_t *to) {
    assert(n_sent < 700);
    sent_t *g = &sent[n_sent++];
    memset(g, 0, sizeof *g);
    g->out = n;
    g->n = p->tot_len;
    assert(p->tot_len <= n->mtu && p->tot_len <= sizeof g->raw);
    pbuf_copy_partial(p, g->raw, g->n, 0);
    const u8_t *b = g->raw, *l = b + 20;
    assert(b[0] == 0x45 && !inet_chksum(b, 20) && rd16(b + 2) == g->n);
    g->p = (pkt_t){ .proto = b[9], .ttl = b[8], .src = rd32(b + 12), .dst = rd32(b + 16), .size = g->n, .id = rd16(b + 4), .part = rd16(b + 6) & 0x3FFF };
    if (g->p.part & 0x1FFF) return ERR_OK;
    if (!g->p.part && whole) assert((b[9] == UDP && !rd16(l + 6)) || !l4_sum(b, g->n));
    if (b[9] == ICMP) { g->p.flags = l[0]; g->p.sport = rd16(l + 4); return ERR_OK; }
    g->p.sport = rd16(l);
    g->p.dport = rd16(l + 2);
    if (b[9] == TCP) { g->p.flags = l[13]; g->p.seq = rd32(l + 4); g->p.ack = rd32(l + 8); }
    return ERR_OK;
}

static u16_t make(u8_t *b, pkt_t p) {
    u16_t n = p.size ? p.size : 60;
    memset(b, 0, n);
    b[0] = 0x45; wr16(b + 2, n); wr16(b + 4, p.id); wr16(b + 6, p.part | (p.df ? 0x4000 : 0)); b[8] = p.ttl ? p.ttl : 64; b[9] = p.proto;
    wr32(b + 12, p.src); wr32(b + 16, p.dst);
    u8_t *l = b + 20;
    for (u16_t i = 20; i < n; i++) b[i] = (u8_t)(i * 7 + p.part);
    if (!(p.part & 0x1FFF)) {
        u8_t *sum = l + 2;
        if (p.proto == ICMP) { l[0] = p.flags; l[1] = 0; wr16(l + 4, p.sport); }
        else { wr16(l, p.sport); wr16(l + 2, p.dport); sum = l + 6; }
        if (p.proto == UDP) wr16(l + 4, (u32_t)(n - 20));
        if (p.proto == TCP) { wr32(l + 4, p.seq); wr32(l + 8, p.ack); l[12] = 5 << 4; l[13] = p.flags; wr16(l + 14, 4000); wr16(l + 18, 0); sum = l + 16; }
        memset(sum, 0, 2);
        u16_t c = l4_sum(b, n);
        if (p.proto == UDP && !c) c = 0xFFFF;
        memcpy(sum, &c, 2);
    }
    u16_t c = inet_chksum(b, 20);
    memcpy(b + 10, &c, 2);
    return n;
}

static bool put(struct netif *in, const u8_t *b, u16_t n) {
    struct pbuf *p = pbuf_alloc(PBUF_LINK, n, PBUF_RAM);
    pbuf_take(p, b, n);
    n_sent = 0;
    memset(&sent[0], 0, sizeof sent[0]);
    assert(in->input(p, in) == ERR_OK);
    return n_sent > 0;
}

// Returns whether something came out
static bool send(struct netif *in, pkt_t p) {
    u8_t b[1600];
    whole = !p.part;
    return put(in, b, make(b, p));
}

// An ICMP error of `from` to `to` about the packet `about`
static bool send_error(struct netif *in, u32_t from, u32_t to, u8_t type, u8_t code, u16_t mtu, pkt_t about) {
    u8_t b[1600] = { 0x45 }, q[1600];
    make(q, about);
    wr16(b + 2, 56); b[8] = 64; b[9] = ICMP;
    wr32(b + 12, from); wr32(b + 16, to);
    b[20] = type; b[21] = code; wr16(b + 26, mtu);
    memcpy(b + 28, q, 28);
    u16_t c = inet_chksum(b + 20, 36);
    memcpy(b + 22, &c, 2);
    c = inet_chksum(b, 20);
    memcpy(b + 10, &c, 2);
    whole = true;
    return put(in, b, 56);
}

// What the ICMP error that came out quotes
static pkt_t quote(void) {
    const u8_t *q = got->raw + 28;
    assert(got->p.proto == ICMP && got->n >= 56);
    return (pkt_t){ .proto = q[9], .src = rd32(q + 12), .dst = rd32(q + 16), .sport = rd16(q + (q[9] == ICMP ? 24 : 20)), .dport = q[9] == ICMP ? 0 : rd16(q + 22), .id = rd16(q + 4) };
}
static bool is(pkt_t a, u32_t src, u16_t sport, u32_t dst, u16_t dport) { return a.src == src && a.sport == sport && a.dst == dst && a.dport == dport; }

// ---------------------------------------------------------------- the device: two networks on four carriers, two uplinks, three boards, the tailnet

#define PHONE   IP(192, 168, 4, 100)
#define PHONE2  IP(192, 168, 4, 101)
#define CAM     IP(192, 168, 5, 100)
#define FAR     IP(10, 49, 1, 20)           // network 1, on the Wi-Fi of board 2
#define FARCAM  IP(10, 49, 1, 80)           // network 2, on its HaLow
#define BOARD2  IP(10, 48, 1, 2)
#define BEHIND  IP(192, 168, 9, 23)
#define BOARD3  IP(10, 48, 2, 2)
#define ROUTER  IP(192, 168, 7, 1)          // board 1 gives internet
#define PEER    IP(100, 64, 0, 1)
#define ME_TAIL IP(100, 64, 0, 9)
#define ME_WIFI IP(10, 0, 0, 5)
#define ME_USB  IP(192, 168, 7, 2)
#define NEAR    IP(10, 0, 0, 77)            // beside us at the Wi-Fi uplink
#define WEB     IP(93, 184, 216, 34)
#define M24 0xFFFFFF00u
#define M26 0xFFFFFFC0u

static esp_ip4_addr_t ip4(u32_t a) { return (esp_ip4_addr_t){ lwip_htonl(a) }; }

static err_t init(struct netif *n) {
    if (!n->name[0]) { n->name[0] = 't'; n->name[1] = 'n'; }
    n->output = output;
    n->mtu = 1500;
    n->flags = NETIF_FLAG_BROADCAST | NETIF_FLAG_LINK_UP;
    return ERR_OK;
}

static void add(struct netif *n, u32_t ip, u32_t mask, u32_t gw) {
    ip4_addr_t i = { lwip_htonl(ip) }, m = { lwip_htonl(mask) }, g = { lwip_htonl(gw) };
    assert(netif_add(n, &i, &m, &g, NULL, init, ip_input));
    netif_set_up(n);
}

static void tail_up(u32_t ip) {             // as MicroLink does it, past netif_add
    tail = calloc(1, sizeof *tail);
    tail->name[0] = 'w'; tail->name[1] = 'g';
    init(tail);
    tail->flags = 0;
    tail->mtu = 1280;
    tail->input = ip_input;
    tail->ip_addr.addr = lwip_htonl(ip);
    tail->netmask.addr = lwip_htonl(0xFFC00000u);
    tail->next = netif_list;
    netif_list = tail;
    netif_set_up(tail);
    netif_set_link_up(tail);
    assert(ip_napt_enable_netif(tail, 1) && !tail->napt);       // it wants lwIP's translation; ours goes on
}
static void tail_down(void) { netif_set_link_down(tail); netif_set_down(tail); netif_remove(tail); free(tail); tail = NULL; }

static segap_plan_t plan;
enum { SEG_AP, SEG_FAR, SEG_ETH, SEG_FARCAM };

static void seg(int i, segap_on_t on, const char *name, int net, int link, u32_t ip, u32_t mask) {
    plan.seg[i] = (segap_plan_seg_t){ .on = on, .net = (uint8_t)net, .link = (int8_t)link, .ip = ip4(ip), .mask = ip4(mask) };
    strcpy(plan.seg[i].name, name);
}

static void first_plan(void) {
    memset(&plan, 0, sizeof plan);
    plan.number = 1;
    plan.n_net = 2; plan.n_seg = 4; plan.n_link = 3;
    plan.net[0] = (segap_plan_net_t){ .id = "g1", .name = "Home", .password = "secret123", .internet = true };
    plan.net[1] = (segap_plan_net_t){ .id = "g2", .name = "Cameras", .internet = true };
    seg(SEG_AP, SEGAP_ON_RADIO0, "radio0", 0, -1, IP(192, 168, 4, 1), M24);
    seg(SEG_FAR, SEGAP_ON_BOARD_WIFI, "wifi:u2", 0, 1, IP(10, 49, 1, 1), M26);
    seg(SEG_ETH, SEGAP_ON_ETH, "eth", 1, -1, IP(192, 168, 5, 1), M24);
    seg(SEG_FARCAM, SEGAP_ON_BOARD_HALOW, "halow:u2", 1, 1, IP(10, 49, 1, 65), M26);
    plan.link[0] = (segap_plan_link_t){ .id = "u1", .name = "RC32 1", .enabled = true, .router = true, .source = true };
    plan.link[1] = (segap_plan_link_t){ .id = "u2", .name = "RC32 2", .enabled = true, .ip = ip4(IP(10, 48, 1, 1)), .mask = ip4(M24), .peer = ip4(BOARD2), .internet = true,
        .n_behind = 1, .behind = { { ip4(IP(192, 168, 9, 0)), ip4(M24) } } };
    plan.link[2] = (segap_plan_link_t){ .id = "u3", .name = "RC32 3", .enabled = true, .ip = ip4(IP(10, 48, 2, 1)), .mask = ip4(M24), .peer = ip4(BOARD3), .internet = true };
}
static void apply(void) { net_fwd_plan(&plan); }

static void sides(uint32_t segs, uint32_t number) {
    segap_side_t s[3] = { { .netif = &usb1.e, .link = 0, .ip = ip4(ME_USB), .mask = ip4(M24), .peer = ip4(ROUTER) },
        { .netif = &rc2.e, .link = 1, .client = true, .ip = ip4(IP(10, 48, 1, 1)), .mask = ip4(M24), .peer = ip4(BOARD2), .segs = segs },
        { .netif = &rc3.e, .link = 2, .client = true, .ip = ip4(IP(10, 48, 2, 1)), .mask = ip4(M24), .peer = ip4(BOARD3) } };
    segap_net_sides(s, 3, number);
}

static void ups(bool wifi_ok, bool usb_ok, int current) {
    net_fwd_up_t u[2] = { { "wifi", &wifi.e, wifi_ok }, { "usb:u1", &usb1.e, usb_ok } };
    net_fwd_uplinks(u, 2, current);
}

static void back_to_start(void) {
    first_plan();
    apply();
    sides(1u << SEG_FAR | 1u << SEG_FARCAM, 1);
    ups(true, true, 0);
    clock_ms += 2000000;                // what was remembered is over
}

// ---------------------------------------------------------------- who may go where: the whole table of the design, every rule on and off

typedef enum { DEVICE, BOARD, REMOTE, ROUTES, TAIL, SIDE, PUBLIC } what_t;     // REMOTE: a network behind a board; SIDE: beside us at an uplink
typedef struct { const char *name; what_t what; if_t *at; u32_t ip; int zone; } who_t;       // zone: network, or 8 + link
static const who_t who[] = {
    { "phone", DEVICE, &ap, PHONE, 0 }, { "far phone", DEVICE, &rc2, FAR, 0 }, { "camera", DEVICE, &eth, CAM, 1 }, { "far camera", DEVICE, &rc2, FARCAM, 1 },
    { "board 2", BOARD, &rc2, BOARD2, 9 }, { "behind it", REMOTE, &rc2, BEHIND, 9 }, { "board 3", BOARD, &rc3, BOARD3, 10 }, { "board 1", ROUTES, &usb1, ROUTER, 8 },
    { "peer", TAIL, NULL, PEER, -1 }, { "near", SIDE, &wifi, NEAR, -1 }, { "web", PUBLIC, &wifi, WEB, -1 } };
#define WHO (sizeof who / sizeof *who)
enum { NO, AS_IS, OURS };       // dropped; goes on as it is; with our address

static struct netif *at(const who_t *w) { return w->at ? &w->at->n : tail; }
static bool net_reaches(int net, int zone) { return zone < 8 ? plan.net[net].reach_nets >> zone & 1 : plan.net[net].reach_links >> (zone - 8) & 1; }

static int expected(const who_t *a, const who_t *b) {
    if (a->what == SIDE || a->what == PUBLIC || a->what == ROUTES || at(a) == at(b)) return NO;
    if (a->what == TAIL) {
        if (b->what == DEVICE) return plan.net[b->zone].share ? OURS : NO;
        return (b->what == BOARD || b->what == ROUTES) && plan.link[b->zone - 8].share ? OURS : NO;
    }
    if (a->what == DEVICE) {
        const segap_plan_net_t *n = &plan.net[a->zone];
        switch (b->what) {
        case DEVICE: return a->zone == b->zone ? (n->isolate ? NO : AS_IS) : net_reaches(a->zone, b->zone) ? AS_IS : NO;
        case REMOTE: return net_reaches(a->zone, b->zone) ? AS_IS : NO;
        case BOARD: case ROUTES: return net_reaches(a->zone, b->zone) ? OURS : NO;
        case TAIL: return n->tailscale ? OURS : NO;
        default: return n->internet ? OURS : NO;
        }
    }
    const segap_plan_link_t *l = &plan.link[a->zone - 8];
    if (b->what == DEVICE) return l->reach_nets >> b->zone & 1 ? AS_IS : NO;
    if (b->what == TAIL) return l->tailscale ? OURS : NO;
    return (b->what == SIDE || b->what == PUBLIC) && l->internet ? OURS : NO;
}

static void test_matrix(void) {
    int pairs = 0, through = 0;
    u16_t port = 2000;
    back_to_start();
    for (int round = 0; round < 400; round++) {
        for (int i = 0; i < 2; i++) {
            segap_plan_net_t *n = &plan.net[i];
            n->internet = rand() & 1; n->tailscale = rand() & 1; n->share = rand() & 1; n->isolate = !(rand() % 4);
            n->reach_nets = (uint32_t)rand() & 3; n->reach_links = (uint32_t)rand() & 7;
        }
        for (int i = 0; i < 3; i++) { segap_plan_link_t *l = &plan.link[i]; l->internet = rand() & 1; l->tailscale = rand() & 1; l->share = rand() & 1; l->reach_nets = (uint32_t)rand() & 3; }
        apply();
        for (size_t x = 0; x < WHO * WHO; x++) {
            const who_t *a = &who[x / WHO], *b = &who[x % WHO];
            if (a == b) continue;
            int want = expected(a, b), back = expected(b, a);
            for (int k = 0; k < 3; k++) {
                u8_t proto = (u8_t[]){ UDP, TCP, ICMP }[k];
                u16_t sp = ++port < 19000 ? port : (port = 2000), dp = proto == ICMP ? 0 : (u16_t)(sp + 1);
                pkt_t open = { .proto = proto, .src = a->ip, .sport = sp, .dst = b->ip, .dport = dp, .flags = proto == ICMP ? PING : SYN, .seq = 1000 };
                pkt_t answer = { .proto = proto, .src = b->ip, .sport = proto == ICMP ? sp : dp, .dst = a->ip, .dport = sp, .flags = proto == ICMP ? PONG : SYN | ACK, .seq = 5000, .ack = 1001 };
                pairs++;
                clock_ms += 3;
                if (back == NO) assert(!send(at(b), answer) || got->out == at(b));        // an answer to nothing (or our own refusal)
                bool out = send(at(a), open) && got->out != at(a);
                if (out != (want != NO)) { printf("%s -> %s: %s\n", a->name, b->name, out ? "got through" : "stopped"); abort(); }
                if (!out) continue;
                through++;
                assert(n_sent == 1 && got->out == at(b) && got->p.dst == b->ip && got->p.dport == dp && got->p.ttl == 63);
                u32_t ours = lwip_ntohl(netif_ip4_addr(at(b))->addr);
                assert(got->p.src == (want == OURS ? ours : a->ip) && (want == OURS ? got->p.sport >= 20000 && got->p.sport < 49000 : got->p.sport == sp));
                answer.dst = got->p.src;
                if (proto == ICMP) answer.sport = got->p.sport; else answer.dport = got->p.sport;
                // somebody else at that port, another port, a new connection instead of an answer: not for the device
                pkt_t wrong = answer;
                if (proto != ICMP) { wrong.sport++; assert(!send(at(b), wrong) || back != NO || got->out != at(a)); }
                wrong = answer;
                wrong.flags = proto == ICMP ? PING : SYN;
                if (proto != UDP && back == NO) assert(!send(at(b), wrong) || got->out != at(a));
                if (!send(at(b), answer) || got->out != at(a) || got->p.src != b->ip || got->p.dst != a->ip || (proto == ICMP ? got->p.sport != sp : got->p.sport != dp || got->p.dport != sp)) {
                    printf("%s -> %s, proto %d, round %d: no answer (%d %d)\n", a->name, b->name, proto, round, want, back);
                    abort();
                }
            }
        }
    }
    printf("who may go where: %d cases, %d of them let through, both ways\n", pairs, through);
}

// What a rule allowed and doesn't any more ends at once, not with the connection
static void test_rule_taken_back(void) {
    back_to_start();
    assert(send(&ap.n, (pkt_t){ UDP, .src = PHONE, .sport = 5000, .dst = WEB, .dport = 443 }));
    u16_t m = got->p.sport;
    pkt_t in = { UDP, .src = WEB, .sport = 443, .dst = ME_WIFI, .dport = m };
    assert(send(&wifi.n, in) && got->out == &ap.n);
    plan.net[0].internet = false; apply();
    assert(!send(&wifi.n, in) || got->out == &wifi.n);
    plan.net[0].internet = true; plan.net[0].reach_nets = 2; apply();
    assert(send(&wifi.n, in) && got->out == &ap.n);
    assert(send(&ap.n, (pkt_t){ UDP, .src = PHONE, .sport = 1, .dst = CAM, .dport = 2 }) && send(&eth.n, (pkt_t){ UDP, .src = CAM, .sport = 2, .dst = PHONE, .dport = 1 }));
    plan.net[0].reach_nets = 0; apply();
    assert(!send(&eth.n, (pkt_t){ UDP, .src = CAM, .sport = 2, .dst = PHONE, .dport = 1 }));
}

static void test_forged(void) {
    back_to_start();
    plan.net[0].reach_nets = 2; plan.net[0].tailscale = plan.net[0].share = plan.net[1].share = true;
    apply();
    struct { struct netif *in; u32_t src; } f[] = { { &ap.n, CAM }, { &ap.n, FAR }, { &ap.n, WEB }, { &ap.n, IP(192, 168, 4, 1) }, { &ap.n, PEER }, { &ap.n, BOARD2 }, { &eth.n, PHONE },
        { &rc2.n, PHONE }, { &rc2.n, BOARD3 }, { &rc2.n, IP(10, 48, 1, 1) }, { &rc3.n, FAR }, { &rc3.n, BOARD2 }, { &wifi.n, PHONE }, { &usb1.n, PHONE }, { tail, PHONE }, { tail, WEB } };
    for (size_t i = 0; i < sizeof f / sizeof *f; i++)
        for (size_t k = 0; k < WHO; k++) if (at(&who[k]) != f[i].in) assert(!send(f[i].in, (pkt_t){ UDP, .src = f[i].src, .sport = 1234, .dst = who[k].ip, .dport = 80 }) || got->out == f[i].in);
    // broadcasts into another network
    plan.link[1].reach_nets = 3; plan.net[0].reach_links = 7; apply();
    for (u32_t a = 0; a < 5; a++) assert(!send(&ap.n, (pkt_t){ UDP, .src = PHONE, .dst = (u32_t[]){ IP(192, 168, 5, 255), IP(10, 48, 1, 255), IP(10, 49, 1, 63), IP(255, 255, 255, 255), IP(224, 0, 0, 251) }[a], .dport = 80 }));
    // a side without a link; then none at all
    segap_side_t none = { .netif = &rc3.e, .link = -1, .client = true, .ip = ip4(IP(10, 48, 2, 1)), .mask = ip4(M24), .peer = ip4(BOARD3) };
    segap_net_sides(&none, 1, 1);
    assert(!send(&rc3.n, (pkt_t){ UDP, .src = BOARD3, .sport = 1, .dst = WEB, .dport = 2 }) && !send(&ap.n, (pkt_t){ UDP, .src = PHONE, .dst = BOARD3, .dport = 2 }));
    assert(!send(&rc2.n, (pkt_t){ UDP, .src = BOARD2, .sport = 1, .dst = WEB, .dport = 2 }));
}

// ---------------------------------------------------------------- our own page from everywhere

static int opened, closed;
static err_t page_recv(void *arg, struct tcp_pcb *pcb, struct pbuf *p, err_t e) {
    if (p) { tcp_recved(pcb, p->tot_len); pbuf_free(p); opened++; tcp_write(pcb, "page", 4, TCP_WRITE_FLAG_COPY); tcp_output(pcb); }
    return ERR_OK;
}
static void page_err(void *arg, err_t e) { closed++; }
static err_t page_accept(void *arg, struct tcp_pcb *pcb, err_t e) { tcp_recv(pcb, page_recv); tcp_err(pcb, page_err); return ERR_OK; }

// A whole conversation: all answers have to leave where the questions came in
static bool page(const who_t *w, u32_t me, u16_t sport) {
    pkt_t p = { TCP, .src = w->ip, .sport = sport, .dst = me, .dport = 80, .flags = SYN, .seq = 100 };
    if (!send(at(w), p)) return false;
    assert(got->out == at(w) && got->p.src == me && got->p.dst == w->ip && got->p.flags == (SYN | ACK));
    u32_t its = got->p.seq;
    p.flags = ACK; p.seq = 101; p.ack = its + 1; p.size = 60;
    int before = opened;
    assert(send(at(w), p) && opened == before + 1 && got->out == at(w) && got->p.src == me && got->p.dst == w->ip && got->n == 44);
    p.size = 40; p.seq = 121; p.ack = its + 5; p.flags = RST | ACK;
    before = closed;
    assert(!send(at(w), p) && closed == before + 1);
    return true;
}

static int offers;
static void offer_recv(void *arg, struct udp_pcb *pcb, struct pbuf *p, const ip_addr_t *from, u16_t port) { offers++; pbuf_free(p); }

static void test_page(void) {
    back_to_start();
    struct tcp_pcb *l = tcp_new();
    assert(tcp_bind(l, IP_ADDR_ANY, 80) == ERR_OK);
    l = tcp_listen(l);
    tcp_accept(l, page_accept);
    static const u32_t me[] = { IP(192, 168, 4, 1), IP(192, 168, 5, 1), IP(10, 48, 1, 1), IP(10, 48, 2, 1), ME_TAIL };
    u16_t port = 3000;
    for (size_t k = 0; k < 7; k++) for (int i = 0; i < 5; i++) assert(page(&who[k], me[i], port++));       // devices and boards, also far ones: all
    // the tailnet: our own address there always, the others with what is shared
    const who_t *peer = &who[8];
    for (int share = 0; share < 2; share++) {
        plan.net[1].share = plan.link[2].share = share; apply();
        assert(page(peer, ME_TAIL, port++) && page(peer, me[1], port++) == share && page(peer, me[3], port++) == share && !page(peer, me[0], port++) && !page(peer, me[2], port++));
    }
    // uplinks: at our address there only
    assert(page(&who[9], ME_WIFI, port++) && !page(&who[9], me[0], port++) && !page(&who[9], ME_TAIL, port++) && !page(&who[9], me[2], port++));
    tcp_close(l);
    // an uplink's DHCP server offers an address of our own LAN: lwIP gets to see it, the device that has it doesn't
    struct udp_pcb *dhcp = udp_new();
    assert(udp_bind(dhcp, IP_ADDR_ANY, 68) == ERR_OK);
    udp_recv(dhcp, offer_recv, NULL);
    assert(!send(&wifi.n, (pkt_t){ UDP, .src = NEAR, .sport = 67, .dst = PHONE, .dport = 68 }) && offers == 1);
    udp_remove(dhcp);
    // our own connections: by where it goes; by our address where that says nothing; the uplink in use
    ip4_addr_t to, own = { lwip_htonl(ME_USB) };
    struct { u32_t to; struct netif *out; } r[] = { { PHONE, &ap.n }, { CAM, &eth.n }, { FAR, &rc2.n }, { FARCAM, &rc2.n }, { BEHIND, &rc2.n }, { BOARD3, &rc3.n }, { PEER, tail }, { ROUTER, &usb1.n } };
    for (size_t i = 0; i < 8; i++) { to.addr = lwip_htonl(r[i].to); assert(ip4_route(&to) == r[i].out && ip4_route_src(&own, &to) == r[i].out); }
    to.addr = lwip_htonl(WEB);
    assert(ip4_route(&to) == &wifi.n && ip4_route_src(&own, &to) == &usb1.n);
    to.addr = lwip_htonl(NEAR);
    assert(ip4_route(&to) == &wifi.n);
}

// A board lets only the one on its cable into its page: so it has to see our address on the cable
static void test_board_page(void) {
    back_to_start();
    plan.net[0].reach_links = 1 << 1 | 1 << 0; apply();
    assert(send(&ap.n, (pkt_t){ TCP, .src = PHONE, .sport = 4000, .dst = BOARD2, .dport = 80, .flags = SYN }) && got->out == &rc2.n && got->p.src == IP(10, 48, 1, 1));
    assert(send(&ap.n, (pkt_t){ TCP, .src = PHONE, .sport = 4000, .dst = ROUTER, .dport = 80, .flags = SYN }) && got->out == &usb1.n && got->p.src == ME_USB);
    assert(send(&rc2.n, (pkt_t){ TCP, .src = FAR, .sport = 4000, .dst = ROUTER, .dport = 80, .flags = SYN }) && got->out == &usb1.n && got->p.src == ME_USB);
    for (int share = 0; share < 2; share++) {
        plan.link[0].share = plan.link[1].share = share; plan.net[0].share = true; apply();
        assert(send(tail, (pkt_t){ TCP, .src = PEER, .sport = 4001, .dst = BOARD2, .dport = 80, .flags = SYN }) == share && (!share || (got->out == &rc2.n && got->p.src == IP(10, 48, 1, 1))));
        assert(send(tail, (pkt_t){ TCP, .src = PEER, .sport = 4001, .dst = ROUTER, .dport = 80, .flags = SYN }) == share && (!share || (got->out == &usb1.n && got->p.src == ME_USB)));
        assert(send(tail, (pkt_t){ TCP, .src = PEER, .sport = 4001, .dst = IP(10, 49, 1, 1), .dport = 80, .flags = SYN }) == share);      // the same page, by its address on the shared network
        assert(send(tail, (pkt_t){ TCP, .src = PEER, .sport = 4001, .dst = FAR, .dport = 80, .flags = SYN }));
        assert(!send(tail, (pkt_t){ TCP, .src = PEER, .sport = 4001, .dst = BEHIND, .dport = 80, .flags = SYN }));
    }
}

// ---------------------------------------------------------------- errors

static void test_errors(void) {
    back_to_start();
    plan.net[0].tailscale = plan.net[0].share = true; plan.net[0].reach_nets = 2; apply();
    // larger than the way: told to the device about its own packet, with the size that fits; nothing is remembered
    clock_ms += 2000000;
    int before = conn_count();
    pkt_t big = { UDP, .src = PHONE, .sport = 6000, .dst = PEER, .dport = 7000, .size = 1400, .df = true };
    assert(send(&ap.n, big) && n_sent == 1 && got->out == &ap.n && got->p.src == IP(192, 168, 4, 1) && got->p.dst == PHONE && got->p.flags == ICMP_DUR && got->raw[21] == ICMP_DUR_FRAG);
    assert(rd16(got->raw + 26) == 1280 && is(quote(), PHONE, 6000, PEER, 7000) && conn_count() <= before);
    wifi.n.mtu = 1400;
    big.dst = WEB; big.size = 1500; big.proto = TCP; big.flags = ACK;
    assert(send(&ap.n, big) && got->out == &ap.n && rd16(got->raw + 26) == 1400 && is(quote(), PHONE, 6000, WEB, 7000));
    big.src = BOARD2;
    assert(send(&rc2.n, big) && got->out == &rc2.n && got->p.dst == BOARD2 && rd16(got->raw + 26) == 1400);
    big.df = false; big.src = PHONE; big.proto = UDP;
    assert(send(&ap.n, big) && n_sent == 2 && got->out == &wifi.n && got[1].out == &wifi.n && got[1].p.src == ME_WIFI);        // may be cut
    wifi.n.mtu = 1500;
    // the same for an answer into the tailnet: the device knows it by our address there
    assert(send(tail, (pkt_t){ UDP, .src = PEER, .sport = 7001, .dst = PHONE, .dport = 53 }) && got->p.src == IP(192, 168, 4, 1));
    u16_t m = got->p.sport;
    assert(send(&ap.n, (pkt_t){ UDP, .src = PHONE, .sport = 53, .dst = IP(192, 168, 4, 1), .dport = m, .size = 1400, .df = true }) && got->out == &ap.n && rd16(got->raw + 26) == 1280);
    assert(is(quote(), PHONE, 53, IP(192, 168, 4, 1), m) && !inet_chksum(got->raw + 28, 20));

    // traceroute: we are the first one, also for Windows, which sends pings; those behind us answer through the translation
    for (int k = 0; k < 3; k++) {
        pkt_t t = { (u8_t[]){ UDP, ICMP, TCP }[k], .src = PHONE, .sport = (u16_t)(33000 + k), .dst = WEB, .dport = k == 1 ? 0 : 33434, .flags = k == 1 ? PING : SYN, .ttl = 1 };
        before = conn_count();
        assert(send(&ap.n, t) && got->out == &ap.n && got->p.src == IP(192, 168, 4, 1) && got->p.flags == ICMP_TE && is(quote(), PHONE, t.sport, WEB, t.dport) && conn_count() == before);
        t.ttl = 2;
        assert(send(&ap.n, t) && got->out == &wifi.n && got->p.ttl == 1);
        pkt_t seen = got->p;
        assert(send_error(&wifi.n, IP(10, 0, 0, 1), ME_WIFI, ICMP_TE, 0, 0, seen) && got->out == &ap.n && got->p.src == IP(10, 0, 0, 1) && got->p.dst == PHONE && got->p.flags == ICMP_TE);
        assert(is(quote(), PHONE, t.sport, WEB, t.dport) && !inet_chksum(got->raw + 28, 20));
        assert(send_error(&wifi.n, WEB, ME_WIFI, ICMP_DUR, ICMP_DUR_PORT, 0, seen) && got->out == &ap.n && got->p.src == WEB && is(quote(), PHONE, t.sport, WEB, t.dport));
        assert(send_error(&wifi.n, WEB, ME_WIFI, ICMP_DUR, ICMP_DUR_FRAG, 1300, seen) && rd16(got->raw + 26) == 1300);
        if (k != 1) {       // at another uplink, about a packet nobody sent, straight at the device
            seen.dport++;
            assert(!send_error(&wifi.n, WEB, ME_WIFI, ICMP_DUR, 3, 0, seen));
            seen.dport--;
        }
        assert(!send_error(&usb1.n, WEB, ME_USB, ICMP_DUR, 3, 0, seen) && !send_error(&wifi.n, WEB, PHONE, ICMP_DUR, 3, 0, seen));
    }
    // an error of a device, about a packet that came to it from outside: in our name, about the packet as the other side knows it
    assert(send(&ap.n, (pkt_t){ UDP, .src = PHONE, .sport = 6100, .dst = WEB, .dport = 53 }));
    m = got->p.sport;
    assert(send_error(&ap.n, PHONE, WEB, ICMP_DUR, ICMP_DUR_PORT, 0, (pkt_t){ UDP, .src = WEB, .sport = 53, .dst = PHONE, .dport = 6100 }) && got->out == &wifi.n && got->p.src == ME_WIFI && is(quote(), WEB, 53, ME_WIFI, m));
    assert(!send_error(&ap.n, PHONE, WEB, ICMP_DUR, ICMP_DUR_PORT, 0, (pkt_t){ UDP, .src = WEB, .sport = 53, .dst = PHONE, .dport = 6101 }));
    // between networks: about what was let through only
    pkt_t q = { UDP, .src = PHONE, .sport = 6200, .dst = CAM, .dport = 9 };
    assert(!send_error(&eth.n, CAM, PHONE, ICMP_DUR, 3, 0, q) && send(&ap.n, q) && send_error(&eth.n, CAM, PHONE, ICMP_DUR, 3, 0, q) && got->out == &ap.n && is(quote(), PHONE, 6200, CAM, 9));
    assert(send_error(&ap.n, PHONE, FAR, ICMP_DUR, 3, 0, (pkt_t){ UDP, .src = FAR, .sport = 1, .dst = PHONE, .dport = 2 }) && got->out == &rc2.n);      // within one network always
    // no way: said at once
    ups(false, false, -1);
    assert(send(&ap.n, (pkt_t){ UDP, .src = PHONE, .sport = 6300, .dst = WEB, .dport = 53 }) && got->out == &ap.n && got->p.flags == ICMP_DUR && got->raw[21] == ICMP_DUR_NET);
    ups(true, true, 0);
    netif_set_link_down(&rc2.n);
    assert(send(&ap.n, (pkt_t){ UDP, .src = PHONE, .sport = 6300, .dst = FAR, .dport = 53 }) && got->out == &ap.n && got->p.flags == ICMP_DUR);      // never out at the uplink instead
    netif_set_link_up(&rc2.n);
}

// A device that lies: about a connection that isn't its own, from the same network and from another one
static void test_forged_errors(void) {
    back_to_start();
    plan.net[0].reach_nets = plan.net[1].reach_nets = 3; apply();
    assert(send(&ap.n, (pkt_t){ TCP, .src = PHONE, .sport = 6100, .dst = WEB, .dport = 443, .flags = SYN }));
    pkt_t phones = { TCP, .src = WEB, .sport = 443, .dst = PHONE, .dport = 6100, .flags = ACK };
    assert(send_error(&ap.n, PHONE, WEB, ICMP_DUR, ICMP_DUR_FRAG, 1000, phones) && got->out == &wifi.n && got->p.src == ME_WIFI);
    assert(!send_error(&eth.n, CAM, WEB, ICMP_DUR, ICMP_DUR_FRAG, 68, phones) && !send_error(&rc2.n, FARCAM, WEB, ICMP_DUR, ICMP_DUR_FRAG, 68, phones));
    assert(!send_error(&rc2.n, FAR, WEB, ICMP_DUR, ICMP_DUR_FRAG, 68, phones));         // the same network, but somewhere else
    // to somebody who sent nothing of it
    assert(send(&eth.n, (pkt_t){ UDP, .src = CAM, .sport = 1, .dst = FARCAM, .dport = 2 }));
    assert(!send_error(&eth.n, CAM, PHONE, ICMP_DUR, 3, 0, (pkt_t){ UDP, .src = FARCAM, .sport = 2, .dst = CAM, .dport = 1 }));
    // a board speaks for who is behind it
    assert(send(&rc2.n, (pkt_t){ UDP, .src = FAR, .sport = 6101, .dst = WEB, .dport = 53 }));
    assert(send_error(&rc2.n, BOARD2, WEB, ICMP_DUR, ICMP_DUR_HOST, 0, (pkt_t){ UDP, .src = WEB, .sport = 53, .dst = FAR, .dport = 6101 }) && got->out == &wifi.n && got->p.src == ME_WIFI);
}

// ---------------------------------------------------------------- addresses that are there twice, and a board's other addresses

static void wifi_at(u32_t ip) {
    ip4_addr_t i = { lwip_htonl(ip) }, m = { lwip_htonl(M24) }, g = { lwip_htonl((ip & M24) | 1) };
    netif_set_addr(&wifi.n, &i, &m, &g);
}
static struct netif *own_way(u32_t to) { ip4_addr_t d = { lwip_htonl(to) }; return ip4_route_src(IP4_ADDR_ANY4, &d); }

static void test_twice(void) {
    back_to_start();
    assert(own_way(BEHIND) == &rc2.n && own_way(ROUTER) == &usb1.n);
    // what is behind a board is the network of the uplink in use, too: our questions (names, the server) go to that uplink's router
    wifi_at(IP(192, 168, 9, 50));
    assert(own_way(IP(192, 168, 9, 1)) == &wifi.n && own_way(BOARD2) == &rc2.n);
    ups(true, true, 1);                 // not in use: where the configuration says
    assert(own_way(IP(192, 168, 9, 1)) == &rc2.n);
    ups(true, true, 0);
    // segap_usb says that it isn't routed: then nobody's packet goes there
    plan.net[0].reach_links = 7; apply();
    pkt_t p = { UDP, .src = PHONE, .sport = 5, .dst = IP(192, 168, 9, 1), .dport = 53 };
    assert(send(&ap.n, p) && got->out == &rc2.n);
    segap_side_t s = { .netif = &rc2.e, .link = 1, .client = true, .ip = ip4(IP(10, 48, 1, 1)), .mask = ip4(M24), .peer = ip4(BOARD2), .not_behind = 1 };
    segap_net_sides(&s, 1, 1);
    assert(send(&ap.n, p) && got->out == &wifi.n && got->p.src == IP(192, 168, 9, 50));
    // a board that is the router has the addresses of the uplink in use
    back_to_start();
    wifi_at((ROUTER & M24) | 50);
    assert(own_way(ROUTER) == &wifi.n);
    ups(true, true, 1);
    assert(own_way(ROUTER) == &usb1.n);
    wifi_at(ME_WIFI);
}

static void test_board_inside(void) {   // for a board that is the router we are a device of its own network
    back_to_start();
    const u32_t inside = IP(192, 168, 12, 7), beside = IP(192, 168, 12, 8);
    segap_side_t s = { .netif = &usb1.e, .link = 0, .ip = ip4(ME_USB), .mask = ip4(M24), .peer = ip4(ROUTER), .own = { ip4(IP(192, 168, 8, 1)), ip4(inside) } };
    segap_net_sides(&s, 1, 1);
    ups(false, true, 1);
    pkt_t p = { TCP, .src = PHONE, .sport = 5, .dst = inside, .dport = 80, .flags = SYN };
    assert(!send(&ap.n, p));
    p.dst = beside;                     // what is beside it belongs to the internet, as ever
    assert(send(&ap.n, p) && got->out == &usb1.n);
    p.dst = inside; plan.net[0].reach_links = 1; apply();
    assert(send(&ap.n, p) && got->out == &usb1.n && got->p.src == ME_USB);
    plan.net[0].reach_links = 0; apply();
    ups(true, true, 0);                 // over another uplink that address is somebody else
    p.sport++;
    assert(send(&ap.n, p) && got->out == &wifi.n);
}

static void test_names_for(void) {      // for whom our own DNS server may ask
    back_to_start();
#define ASKS(ip) net_fwd_asks_for(lwip_htonl(ip))
    assert(ASKS(PHONE) && ASKS(CAM) && !ASKS(WEB) && !ASKS(NEAR));
    plan.net[1].internet = false; apply();
    assert(ASKS(PHONE) && !ASKS(CAM));
    plan.net[1].internet = plan.net[1].strict = true; strcpy(plan.net[1].uplink, "usb:u1"); apply();
    assert(!ASKS(CAM));                 // the one in use isn't its own
    ups(true, true, 1);
    assert(ASKS(CAM) && ASKS(PHONE));
    ups(false, false, -1);
    assert(!ASKS(CAM) && !ASKS(PHONE));
#undef ASKS
}

// ---------------------------------------------------------------- our own pings beside translated ones

static int pongs;
static u8_t own_pong(void *arg, struct raw_pcb *pcb, struct pbuf *p, const ip_addr_t *from) {
    const u8_t *b = p->payload;
    if (b[20] != PONG) return 0;
    assert(rd16(b + 24) == 77);
    pongs++;
    pbuf_free(p);
    return 1;
}

static void test_pings(void) {
    back_to_start();
    struct raw_pcb *pcb = raw_new(ICMP);
    raw_recv(pcb, own_pong, NULL);
    pkt_t ping = { ICMP, .src = PHONE, .sport = 77, .dst = WEB, .flags = PING }, pong = { ICMP, .src = WEB, .dst = ME_WIFI, .flags = PONG };
    assert(send(&ap.n, ping));
    u16_t one = got->p.sport;
    ping.src = PHONE2;
    assert(send(&ap.n, ping));
    u16_t two = got->p.sport;
    assert(one != two && one >= 20000 && two >= 20000 && one < 49000 && two < 49000);
    pong.sport = two;
    assert(send(&wifi.n, pong) && got->p.dst == PHONE2 && got->p.sport == 77 && !pongs);
    pong.sport = one;
    assert(send(&wifi.n, pong) && got->p.dst == PHONE && got->p.sport == 77 && !pongs);
    pong.sport = 77;
    assert(!send(&wifi.n, pong) && pongs == 1);         // ours
    clock_ms += 11000;
    pong.sport = one;
    raw_remove(pcb);
    assert(!send(&wifi.n, pong));                       // after 10 s over
}

// ---------------------------------------------------------------- two uplinks

static void test_uplinks(void) {
    back_to_start();
    pkt_t t = { TCP, .src = PHONE, .sport = 7000, .dst = WEB, .dport = 443, .flags = SYN, .seq = 1000 }, u = { UDP, .src = PHONE, .sport = 7100, .dst = WEB, .dport = 443 };
    assert(send(&ap.n, t) && got->out == &wifi.n);
    u16_t tm = got->p.sport;
    assert(send(&wifi.n, (pkt_t){ TCP, .src = WEB, .sport = 443, .dst = ME_WIFI, .dport = tm, .flags = SYN | ACK, .seq = 5000, .ack = 1001 }) && got->p.dst == PHONE);
    t.flags = ACK; t.seq = 1001; t.ack = 5001; t.size = 140;
    assert(send(&ap.n, t) && send(&wifi.n, (pkt_t){ TCP, .src = WEB, .sport = 443, .dst = ME_WIFI, .dport = tm, .flags = ACK, .seq = 5001, .ack = 1101, .size = 1040 }));
    assert(send(&ap.n, u) && got->out == &wifi.n);
    // the other one takes over: what runs stays, what is new goes there
    ups(true, true, 1);
    t.seq = 1101;
    assert(send(&ap.n, t) && got->out == &wifi.n && got->p.src == ME_WIFI && got->p.sport == tm && send(&ap.n, u) && got->out == &wifi.n);
    pkt_t n = u;
    n.sport = 7101;
    assert(send(&ap.n, n) && got->out == &usb1.n && got->p.src == ME_USB);
    assert(send(&wifi.n, (pkt_t){ UDP, .src = WEB, .sport = 443, .dst = ME_WIFI, .dport = 7100 }) == false || got->out == &wifi.n);
    // it fails: the device hears so at once, with the numbers TCP takes seriously, and UDP begins anew at the other one
    n_sent = 0;
    net_fwd_lost(&wifi.e);
    assert(n_sent == 1 && got->out == &ap.n && is(got->p, WEB, 443, PHONE, 7000) && got->p.flags == (RST | ACK) && got->p.seq == 6001 && got->p.ack == 1201);
    ups(false, true, 1);
    assert(send(&ap.n, u) && got->out == &usb1.n && got->p.src == ME_USB);
    // TCP in the middle of what nobody knows: refused, in the other side's name
    assert(send(&ap.n, t) && n_sent == 1 && got->out == &ap.n && is(got->p, WEB, 443, PHONE, 7000) && got->p.flags == RST && got->p.seq == 5001);
    t.flags |= RST;
    assert(!send(&ap.n, t));
    // without an answer yet: the numbers for a device that still waits
    ups(true, true, 0);
    assert(send(&ap.n, (pkt_t){ TCP, .src = PHONE, .sport = 7001, .dst = WEB, .dport = 443, .flags = SYN, .seq = 2000, .size = 40 }));
    n_sent = 0;
    net_fwd_lost(&wifi.e);
    assert(n_sent == 1 && got->p.seq == 0 && got->p.ack == 2001 && got->p.flags == (RST | ACK));

    // a network's own uplink: preferred, or the only one
    strcpy(plan.net[0].uplink, "usb:u1"); apply();
    u.sport = 7200;
    assert(send(&ap.n, u) && got->out == &usb1.n && send(&eth.n, (pkt_t){ UDP, .src = CAM, .sport = 1, .dst = WEB, .dport = 2 }) && got->out == &wifi.n);
    assert(send(&ap.n, (pkt_t){ UDP, .src = PHONE, .sport = 7300, .dst = NEAR, .dport = 80 }) && got->out == &wifi.n);       // beside us there
    ups(true, false, 0);
    u.sport++;
    assert(send(&ap.n, u) && got->out == &wifi.n);
    ups(true, true, 0);
    assert(send(&ap.n, u) && got->out == &wifi.n);      // it stays
    plan.net[0].strict = true; apply();
    assert(send(&ap.n, u) && got->out == &usb1.n);      // not any more
    ups(true, false, 0);
    u.sport++;
    assert(send(&ap.n, u) && got->out == &usb1.n);
    net_fwd_up_t only = { "wifi", &wifi.e, true };
    net_fwd_uplinks(&only, 1, 0);
    assert(send(&ap.n, u) && got->out == &ap.n && got->p.flags == ICMP_DUR);
    strcpy(plan.net[0].uplink, "usb"); plan.net[0].strict = false; apply();
    u.sport++;
    assert(send(&ap.n, u) && got->out == &wifi.n);
    ups(true, true, 0);
    u.sport++;
    assert(send(&ap.n, u) && got->out == &usb1.n);

    // another address at the same uplink: over. The same one again after a short loss: goes on
    strcpy(plan.net[0].uplink, ""); apply();
    t = (pkt_t){ TCP, .src = PHONE, .sport = 7500, .dst = WEB, .dport = 443, .flags = SYN };
    assert(send(&ap.n, t));
    tm = got->p.sport;
    ip4_addr_t zero = { 0 }, mask = { lwip_htonl(M24) }, gw = { lwip_htonl(IP(10, 0, 0, 1)) }, a = { lwip_htonl(ME_WIFI) }, b = { lwip_htonl(IP(10, 0, 0, 6)) };
    netif_set_addr(&wifi.n, &zero, &zero, &zero);
    netif_set_addr(&wifi.n, &a, &mask, &gw);
    assert(send(&wifi.n, (pkt_t){ TCP, .src = WEB, .sport = 443, .dst = ME_WIFI, .dport = tm, .flags = SYN | ACK, .ack = 1 }) && got->out == &ap.n);
    n_sent = 0;
    netif_set_addr(&wifi.n, &b, &mask, &gw);
    assert(n_sent == 1 && got->p.flags == (RST | ACK) && got->out == &ap.n);
    assert(send(&ap.n, t) && got->out == &wifi.n && got->p.src == IP(10, 0, 0, 6));
    netif_set_addr(&wifi.n, &a, &mask, &gw);
}

// ---------------------------------------------------------------- one port with three peers, lifetimes, parts

static void test_udp_peers(void) {
    back_to_start();
    u16_t m = 0;
    for (int i = 0; i < 3; i++) {
        assert(send(&ap.n, (pkt_t){ UDP, .src = PHONE, .sport = 41641, .dst = WEB + (u32_t)i, .dport = (u16_t)(3478 + i) }));
        assert(!i || got->p.sport == m);
        m = got->p.sport;
    }
    assert(m == 41641);         // its own number when it is free
    for (int i = 2; i >= 0; i--) assert(send(&wifi.n, (pkt_t){ UDP, .src = WEB + (u32_t)i, .sport = (u16_t)(3478 + i), .dst = ME_WIFI, .dport = m }) && got->out == &ap.n && got->p.dport == 41641);
    assert(!send(&wifi.n, (pkt_t){ UDP, .src = WEB + 3, .sport = 3481, .dst = ME_WIFI, .dport = m }) || got->out == &wifi.n);
    assert(send(&ap.n, (pkt_t){ UDP, .src = PHONE2, .sport = 41641, .dst = WEB, .dport = 3478 }) && got->p.sport != m);          // another device gets another one
    // 119 s of silence later still, after 121 s no more
    pkt_t in = { UDP, .src = WEB, .sport = 3478, .dst = ME_WIFI, .dport = m };
    clock_ms += 119000;
    assert(send(&wifi.n, in) && got->out == &ap.n);
    clock_ms += 121000;
    assert(!send(&wifi.n, in) || got->out == &wifi.n);
    // TCP: half an hour; a minute after its end, and without an answer
    pkt_t t = { TCP, .src = PHONE, .sport = 8000, .dst = WEB, .dport = 80, .flags = SYN };
    assert(send(&ap.n, t));
    pkt_t back = { TCP, .src = WEB, .sport = 80, .dst = ME_WIFI, .dport = got->p.sport, .flags = SYN | ACK };
    clock_ms += 61000;
    assert(!send(&wifi.n, back) || got->out == &wifi.n);
    assert(send(&ap.n, t));
    back.dport = got->p.sport;
    assert(send(&wifi.n, back) && got->out == &ap.n);
    back.flags = ACK;
    clock_ms += 1790000;
    assert(send(&wifi.n, back) && got->out == &ap.n);
    t.flags = FIN | ACK;
    assert(send(&ap.n, t) && got->out == &wifi.n);
    clock_ms += 50000;
    assert(send(&wifi.n, back) && got->out == &ap.n);
    clock_ms += 61000;
    assert(!send(&wifi.n, back) || got->out == &wifi.n);
}

static void test_parts(void) {
    back_to_start();
    plan.net[0].reach_nets = 2; apply();
    pkt_t p = { UDP, .src = PHONE, .sport = 9000, .dst = WEB, .dport = 9001, .size = 1500, .id = 4711, .part = 0x2000 };
    pkt_t q = p;
    q.part = 185;
    assert(!send(&ap.n, q));        // before the first one: nobody knows it
    assert(send(&ap.n, p) && got->out == &wifi.n && got->p.src == ME_WIFI);
    u16_t m = got->p.sport;
    assert(send(&ap.n, q) && got->out == &wifi.n && got->p.src == ME_WIFI && !memcmp(got->raw + 20, (u8_t[]){ (u8_t)(20 * 7 + 185) }, 1));
    q.id++;
    assert(!send(&ap.n, q));
    p = (pkt_t){ UDP, .src = WEB, .sport = 9001, .dst = ME_WIFI, .dport = m, .size = 1500, .id = 12, .part = 0x2000 };
    assert(send(&wifi.n, p) && got->out == &ap.n && got->p.dport == 9000);
    p.part = 0x2000 | 185;
    assert(send(&wifi.n, p) && got->out == &ap.n && got->p.dst == PHONE && got->p.src == WEB);
    clock_ms += 5500;
    p.part = 370;
    assert(!send(&wifi.n, p));
    // between networks
    p = (pkt_t){ UDP, .src = PHONE, .sport = 9000, .dst = CAM, .dport = 9001, .id = 1, .part = 0x2000, .size = 1500 };
    assert(send(&ap.n, p) && got->out == &eth.n);
    p = (pkt_t){ UDP, .src = CAM, .sport = 9001, .dst = PHONE, .dport = 9000, .id = 2, .part = 185, .size = 1500 };
    assert(!send(&eth.n, p));
    p.part = 0x2000;
    assert(send(&eth.n, p) && got->out == &ap.n);
    p.part = 185;
    assert(send(&eth.n, p) && got->out == &ap.n);
}

// ---------------------------------------------------------------- full

static void test_full(void) {
    back_to_start();
    send(&ap.n, (pkt_t){ UDP, .src = PHONE, .sport = 999, .dst = WEB, .dport = 1 });      // sweeps what is over
    clock_ms += 130000;
    for (u32_t d = 0; d < 4; d++) {
        for (u32_t i = 0; i < 512; i++) {
            assert(send(&ap.n, (pkt_t){ d == 3 ? TCP : UDP, .src = PHONE + d, .sport = (u16_t)(10000 + i), .dst = WEB + i % 7, .dport = 1000, .flags = SYN }) && got->out == &wifi.n);
            clock_ms += 2;
        }
    }
    assert(conn_count() == 2048);
    u16_t last = got->p.sport;
    // the next one works, the oldest UDP goes; TCP stays
    assert(send(&ap.n, (pkt_t){ TCP, .src = PHONE + 9, .sport = 1, .dst = WEB, .dport = 1000, .flags = SYN }) && conn_count() == 2048);
    assert(send(&wifi.n, (pkt_t){ UDP, .src = WEB + 1, .sport = 1000, .dst = ME_WIFI, .dport = 0 }) == false || got->out == &wifi.n);
    assert(send(&wifi.n, (pkt_t){ TCP, .src = WEB + 511 % 7, .sport = 1000, .dst = ME_WIFI, .dport = last, .flags = SYN | ACK }) && got->p.dst == PHONE + 3);
    // one device has at most 512: its 513th takes the place of its own oldest
    for (u32_t i = 0; i < 300; i++) assert(send(&ap.n, (pkt_t){ UDP, .src = PHONE + 2, .sport = (u16_t)(12000 + i), .dst = WEB, .dport = 1000 }) && conn_count() == 2048);
    for (u32_t i = 0; i < 511; i++) assert(send(&ap.n, (pkt_t){ TCP, .src = PHONE + 3, .sport = (u16_t)(10001 + i), .dst = WEB + (i + 1) % 7, .dport = 1000, .flags = SYN }) && conn_count() == 2048);
    // random traffic over a full table, forwards and back: nothing gets mixed up
    for (int i = 0; i < 100000; i++) {
        pkt_t p = { rand() & 1 ? UDP : TCP, .src = PHONE + (u32_t)rand() % 20, .sport = (u16_t)(1024 + rand() % 3000), .dst = WEB + (u32_t)rand() % 50, .dport = (u16_t)(1 + rand() % 5), .flags = SYN };
        clock_ms += (u32_t)rand() % 20;
        assert(send(&ap.n, p) && got->out == &wifi.n && conn_count() <= 2048);
        pkt_t a = { p.proto, .src = p.dst, .sport = p.dport, .dst = ME_WIFI, .dport = got->p.sport, .flags = SYN | ACK };
        assert(send(&wifi.n, a) && got->out == &ap.n && is(got->p, p.dst, p.dport, p.src, p.sport));
    }
    clock_ms += 2000000;
    send(&ap.n, (pkt_t){ UDP, .src = PHONE, .sport = 999, .dst = WEB, .dport = 1 });
    assert(conn_count() == 1);
}

// ---------------------------------------------------------------- 64 devices with real frames: ARP, bytes, blocked ones

static struct { u8_t to[6]; u16_t type; u32_t arp_for; int frames, asked; } wire;
static err_t link_out(struct netif *n, struct pbuf *p) {
    const u8_t *b = p->payload;
    memcpy(wire.to, b, 6);
    wire.type = rd16(b + 12);
    if (wire.type == ETHTYPE_ARP) { wire.asked++; wire.arp_for = rd32(b + 38); } else wire.frames++;
    return ERR_OK;
}

static void frame(const u8_t from[6], u16_t type, const u8_t *data, u16_t n) {
    struct pbuf *p = pbuf_alloc(PBUF_RAW, (u16_t)(14 + n), PBUF_RAM);
    u8_t *b = p->payload;
    memcpy(b, eth.n.hwaddr, 6); memcpy(b + 6, from, 6); wr16(b + 12, type);
    memcpy(b + 14, data, n);
    assert(ethernet_input(p, &eth.n) == ERR_OK);
}

static void test_arp(void) {
    back_to_start();
    eth.n.output = etharp_output; eth.n.linkoutput = link_out; eth.n.hwaddr_len = 6; eth.n.flags |= NETIF_FLAG_ETHARP | NETIF_FLAG_ETHERNET;
    memcpy(eth.n.hwaddr, "\x0e\x5e\xa1\0\0\1", 6);
    u8_t mac[6] = { 0x0E, 0x5E, 0xA1, 1, 0, 0 }, b[1600];
    for (int round = 0; round < 3; round++)
        for (u32_t i = 0; i < 64; i++) {
            mac[5] = (u8_t)i;
            pkt_t p = { UDP, .src = IP(192, 168, 5, 10) + i, .sport = 5000, .dst = WEB, .dport = 53 };
            n_sent = 0;
            frame(mac, ETHTYPE_IP, b, make(b, p));
            assert(n_sent == 1 && got->out == &wifi.n);
            wire.frames = wire.asked = 0;
            send(&wifi.n, (pkt_t){ UDP, .src = WEB, .sport = 53, .dst = ME_WIFI, .dport = got->p.sport });
            if (!round) {
                assert(wire.asked == 1 && !wire.frames && wire.arp_for == p.src);
                u8_t a[28] = { 0, 1, 8, 0, 6, 4, 0, 2 };
                memcpy(a + 8, mac, 6); wr32(a + 14, p.src); memcpy(a + 18, eth.n.hwaddr, 6); wr32(a + 24, IP(192, 168, 5, 1));
                frame(mac, ETHTYPE_ARP, a, 28);
            }
            assert(wire.asked == !round && wire.frames == 1 && !memcmp(wire.to, mac, 6));
        }
    net_count_t c[80];
    assert(net_fwd_counts(c, 80) == 64);
    for (int i = 0; i < 64; i++) assert(c[i].rx == 180 && c[i].tx == 180 && lwip_ntohl(c[i].ip) == IP(192, 168, 5, 10) + c[i].mac[5]);
    // one of them is blocked; then it has another address
    plan.n_blocked = 1;
    memcpy(plan.blocked[0], mac, 5); plan.blocked[0][5] = 7;
    apply();
    for (u32_t i = 0; i < 9; i++) {
        mac[5] = (u8_t)i;
        for (int k = 0; k < 2; k++) {
            n_sent = 0;
            frame(mac, ETHTYPE_IP, b, make(b, (pkt_t){ UDP, .src = IP(192, 168, 5, 10) + i + (k ? 100 : 0), .sport = 5000, .dst = WEB, .dport = 53 }));
            assert((n_sent == 1) == (i != 7));
        }
    }
    assert(net_fwd_counts(c, 80) == 64);
    // another device gets the address of one that has left: from now on its bytes are its own
    const u32_t his = IP(192, 168, 5, 210);
    for (u8_t k = 1; k <= 2; k++) {
        clock_ms += 1000;               // the table is full: the one that was silent longest makes room
        mac[4] = 9; mac[5] = k;
        u8_t a[28] = { 0, 1, 8, 0, 6, 4, 0, 2 };
        memcpy(a + 8, mac, 6); wr32(a + 14, his); memcpy(a + 18, eth.n.hwaddr, 6); wr32(a + 24, IP(192, 168, 5, 1));
        frame(mac, ETHTYPE_ARP, a, 28);
        n_sent = 0;
        frame(mac, ETHTYPE_IP, b, make(b, (pkt_t){ UDP, .src = his, .sport = 5000, .dst = WEB, .dport = 53 }));
        const u16_t port = got->p.sport;
        for (int i = 0; i < 5; i++) send(&wifi.n, (pkt_t){ UDP, .src = WEB, .sport = 53, .dst = ME_WIFI, .dport = port });
    }
    int seen = 0;
    for (int i = net_fwd_counts(c, 80); i--;) if (c[i].mac[4] == 9) { seen++; assert(c[i].tx == 5 * 60); }
    assert(seen == 2);
    eth.n.output = output;
    eth.n.flags &= (u8_t)~(NETIF_FLAG_ETHARP | NETIF_FLAG_ETHERNET);
    // on a HaLow board by the address
    segap_net_blocked(&(esp_ip4_addr_t){ lwip_htonl(FAR) }, 1);
    assert(!send(&rc2.n, (pkt_t){ UDP, .src = FAR, .sport = 1, .dst = WEB, .dport = 53 }) && send(&rc2.n, (pkt_t){ UDP, .src = FAR + 1, .sport = 1, .dst = WEB, .dport = 53 }));
    segap_net_blocked(NULL, 0);
}

// ---------------------------------------------------------------- what comes and goes: plans, boards, networks, the tailnet

static void test_changes(void) {
    pkt_t far = { UDP, .src = FAR, .sport = 1, .dst = WEB, .dport = 53 }, farcam = { UDP, .src = FARCAM, .sport = 1, .dst = WEB, .dport = 53 }, phone = { UDP, .src = PHONE, .sport = 1, .dst = WEB, .dport = 53 };
    back_to_start();
    assert(net_fwd_segs() == 15);
    // a new plan: what is the same on a board goes on until segap_usb has followed; what has other addresses doesn't
    plan.number = 2;
    segap_plan_seg_t a = plan.seg[SEG_FAR], e = plan.seg[SEG_ETH];
    plan.seg[1] = e; plan.seg[2] = a;
    plan.seg[SEG_FARCAM].ip = ip4(IP(10, 49, 2, 65));
    apply();
    assert(net_fwd_segs() == 7 && send(&rc2.n, far) && !send(&rc2.n, farcam));
    sides(1u << SEG_FAR, 1);        // of the old plan: its numbers mean nothing now
    assert(net_fwd_segs() == 3 && !send(&rc2.n, far) && send(&rc2.n, (pkt_t){ UDP, .src = BOARD2, .sport = 1, .dst = WEB, .dport = 53 }));
    sides(1u << 2 | 1u << 3, 2);
    farcam.src = IP(10, 49, 2, 80);
    assert(net_fwd_segs() == 15 && send(&rc2.n, far) && send(&rc2.n, farcam));
    // told for a plan that comes only now
    plan.number = 3;
    sides(1u << 2, 3);
    assert(!send(&rc2.n, far));
    apply();
    assert(send(&rc2.n, far) && !send(&rc2.n, farcam));
    // a link and a network are gone
    plan.number = 4;
    plan.n_link = 1; plan.n_net = 1; plan.n_seg = 1;
    apply();
    assert(net_fwd_segs() == 1 && !send(&rc2.n, far) && !send(&eth.n, (pkt_t){ UDP, .src = CAM, .sport = 1, .dst = WEB, .dport = 53 }) && send(&ap.n, phone));
    back_to_start();
    // two boards that hand out the same addresses, until one of them has others: by our own address there
    ip4_addr_t i = { lwip_htonl(IP(192, 168, 7, 3)) }, m = { lwip_htonl(M24) }, gw = { lwip_htonl(ROUTER) }, me = { lwip_htonl(ME_USB) };
    netif_set_addr(&rc3.n, &i, &m, &gw);
    segap_side_t two[2] = { { .netif = &usb1.e, .link = 0, .ip = ip4(ME_USB), .mask = ip4(M24), .peer = ip4(ROUTER) }, { .netif = &rc3.e, .link = 2, .ip = ip4(IP(192, 168, 7, 3)), .mask = ip4(M24), .peer = ip4(ROUTER) } };
    segap_net_sides(two, 2, 1);
    assert(ip4_route_src(&i, &gw) == &rc3.n && ip4_route_src(&me, &gw) == &usb1.n);
    i.addr = lwip_htonl(IP(10, 48, 2, 1)); gw.addr = lwip_htonl(BOARD3);
    netif_set_addr(&rc3.n, &i, &m, &gw);
    back_to_start();
    // the hotspot stops and comes back
    net_fwd_lan("radio0", NULL, NULL);
    assert(net_fwd_segs() == 14 && !send(&ap.n, phone));
    net_fwd_lan("radio0", "g2", &ap.e);         // another network, not (yet) in the plan
    assert(!send(&ap.n, phone));
    net_fwd_lan("radio0", "g1", &ap.e);
    assert(send(&ap.n, phone));
    // Tailscale restarts
    plan.net[0].tailscale = true; apply();
    pkt_t t = { UDP, .src = PHONE, .sport = 1, .dst = PEER, .dport = 53 };
    assert(send(&ap.n, t) && got->out == tail);
    tail_down();
    assert(send(&ap.n, t) && got->out == &ap.n && got->p.flags == ICMP_DUR);       // not out at the uplink
    tail_up(IP(100, 64, 0, 10));
    assert(send(&ap.n, t) && got->out == tail && got->p.src == IP(100, 64, 0, 10));
    tail_down();
    tail_up(ME_TAIL);
}

static void test_shown(void) {
    back_to_start();
    segap_cidr_t c[8];
    assert(!segap_net_shared(c, 8));
    plan.net[0].share = true; plan.link[0].share = plan.link[2].share = true; apply();
    assert(segap_net_shared(c, 8) == 4 && lwip_ntohl(c[0].ip.addr) == IP(192, 168, 4, 0) && lwip_ntohl(c[1].ip.addr) == IP(10, 49, 1, 0) && lwip_ntohl(c[1].mask.addr) == M26);
    assert(lwip_ntohl(c[2].ip.addr) == ROUTER && c[2].mask.addr == 0xFFFFFFFFu && lwip_ntohl(c[3].ip.addr) == BOARD3 && segap_net_shared(c, 2) == 2);
    plan.block = ip4(IP(10, 49, 0, 0)); plan.block_mask = ip4(0xFFFFF800u); apply();
    assert(segap_net_shared(c, 8) == 4);        // not all of them lie in it
    plan.seg[SEG_AP].ip = ip4(IP(10, 49, 4, 1)); apply();
    assert(segap_net_shared(c, 8) == 3 && lwip_ntohl(c[0].ip.addr) == IP(10, 49, 0, 0));
    back_to_start();
    segap_segment_t g[SEGAP_SEGS];
    segap_net_segment_note("wifi:u2", true, 3, 4, NULL);
    segap_net_segment_note("halow:u2", false, 0, 0, "It didn't start");
    assert(segap_net_segments(g, SEGAP_SEGS) == 4 && g[SEG_AP].up && g[SEG_AP].channel == 6 && g[SEG_AP].clients == 2 && g[SEG_ETH].up && g[SEG_ETH].clients == 3);
    assert(g[SEG_FAR].up && g[SEG_FAR].channel == 3 && g[SEG_FAR].clients == 4 && !strcmp(g[SEG_FAR].net_id, "g1") && !g[SEG_FARCAM].up && !strcmp(g[SEG_FARCAM].problem, "It didn't start"));
    segap_net_sides(NULL, 0, 1);
    assert(segap_net_segments(g, 2) == 2 && !g[SEG_FAR].up && !g[SEG_FAR].channel && !strcmp(g[SEG_FAR].problem, "RC32 2 isn't connected"));
}

// ---------------------------------------------------------------- nonsense

static void test_random(void) {
    back_to_start();
    plan.net[0] = (segap_plan_net_t){ .id = "g1", .internet = true, .tailscale = true, .share = true, .reach_nets = 2, .reach_links = 7 };
    plan.link[1].reach_nets = 3; plan.link[1].share = true; apply();
    static const u32_t addr[] = { PHONE, CAM, FAR, FARCAM, BOARD2, BEHIND, BOARD3, ROUTER, PEER, NEAR, WEB, ME_WIFI, ME_USB, ME_TAIL, IP(192, 168, 4, 1), IP(10, 48, 1, 1) };
    struct netif *in[] = { &ap.n, &eth.n, &wifi.n, &usb1.n, &rc2.n, &rc3.n, tail };
    whole = false;
    for (int i = 0; i < 400000; i++) {
        u16_t n = (u16_t)(20 + rand() % 90);
        u8_t b[110];
        for (u16_t k = 0; k < n; k++) b[k] = (u8_t)rand();
        b[0] = rand() % 20 ? 0x45 : 0x4F; wr16(b + 2, rand() % 20 ? n : (u32_t)rand()); b[8] = rand() % 10 ? 64 : 1; b[9] = (u8_t[]){ 1, 6, 17, 47 }[rand() % 4];
        if (rand() % 4) b[6] = b[7] = 0;
        if (n > 23 && rand() % 2) b[20] = (u8_t[]){ 0, 3, 8, 11, 12 }[rand() % 5];
        if (n > 23 && b[9] != 1 && rand() % 2) { wr16(b + 20, 20000u + (u32_t)rand() % 9); wr16(b + 22, 20000u + (u32_t)rand() % 9); }
        if (n >= 52 && b[9] == 1 && rand() % 2) { b[28] = 0x45; b[34] = b[35] = 0; b[37] = (u8_t[]){ 1, 6, 17 }[rand() % 3]; wr32(b + 40, addr[rand() % 16]); wr32(b + 44, addr[rand() % 16]); }
        wr32(b + 12, addr[rand() % 16]); wr32(b + 16, addr[rand() % 16]);
        b[10] = b[11] = 0;
        u16_t hl = (u16_t)((b[0] & 15) * 4), sum = hl <= n ? inet_chksum(b, hl) : 0;
        memcpy(b + 10, &sum, 2);
        struct pbuf *p = pbuf_alloc(PBUF_LINK, n, PBUF_RAM);
        pbuf_take(p, b, n);
        if (hl > 20) p->flags |= PBUF_FLAG_LLBCAST;         // output() wants plain headers; what is read of these counts
        n_sent = 0;
        struct netif *at = in[rand() % 7];
        at->input(p, at);
        clock_ms += (u32_t)rand() % 30;
    }
    send(&ap.n, (pkt_t){ UDP, .src = PHONE, .sport = 1, .dst = WEB, .dport = 1 });
}

// ---------------------------------------------------------------- names and DHCP

static void test_names(void) {
    ip_addr_t a;
    err_t e = 99;
    esp_ip4_addr_t x = { lwip_htonl(PEER) }, none = { 0 };
    assert(!lwip_hook_netconn_external_resolve("mgmt.example.ts.net", &a, NETCONN_DNS_IPV4, &e));
    assert(segap_net_host_set("mgmt.example.ts.net", x) == ESP_OK);
    assert(lwip_hook_netconn_external_resolve("MGMT.example.ts.net", &a, NETCONN_DNS_IPV4, &e) && e == ERR_OK && ip_2_ip4(&a)->addr == x.addr);
    assert(lwip_hook_netconn_external_resolve("mgmt.example.ts.net", &a, NETCONN_DNS_IPV6, &e) && e != ERR_OK);
    assert(!lwip_hook_netconn_external_resolve("mgmt.example.ts.net.", &a, NETCONN_DNS_IPV4, &e));
    assert(segap_net_host_set("b", x) == 0 && segap_net_host_set("c", x) == 0 && segap_net_host_set("d", x) == 0 && segap_net_host_set("e", x) == ESP_ERR_NO_MEM);
    assert(segap_net_host_set("B", none) == 0 && segap_net_host_set("nobody", none) == 0 && segap_net_host_set("e", x) == 0);
    char big[200];
    memset(big, 'x', 199); big[199] = 0;
    assert(segap_net_host_set(big, x) == ESP_ERR_INVALID_ARG && segap_net_host_set("", x) == ESP_ERR_INVALID_ARG && segap_net_host_set(NULL, x) == ESP_ERR_INVALID_ARG);

    // names are remembered, 64 of them; blocked devices get no answer
    first_plan(); apply();
    u8_t d[250] = { 1, 1, 6 };
    memcpy(d + 28, "\x0e\x5e\xa1\0\0\x07", 6);
    memcpy(d + 236, "\x63\x82\x53\x63\x0c\x05phone\xff", 12);
    assert(segap_lwip_dhcps(d, sizeof d, 1) == 1 && segap_lwip_dhcps(d, 20, 3) == 3);
    char name[33];
    net_client_name(d + 28, name);
    assert(!strcmp(name, "phone"));
    d[33] = 8;
    net_client_name(d + 28, name);
    assert(!name[0]);
    for (int i = 20; i < 83; i++) { d[33] = (u8_t)i; segap_lwip_dhcps(d, sizeof d, 1); }
    d[33] = 7;
    net_client_name(d + 28, name);
    assert(!strcmp(name, "phone"));
    d[33] = 9;
    plan.n_blocked = 1;
    memcpy(plan.blocked[0], d + 28, 6);
    apply();
    assert(segap_lwip_dhcps(d, sizeof d, 1) == 0);
}

// ---------------------------------------------------------------- time per packet

#ifdef MEASURE
static err_t nowhere(struct netif *n, struct pbuf *p, const ip4_addr_t *to) { sent[0].p.sport = rd16((const u8_t *)p->payload + 20); return ERR_OK; }

static void speed(int connections) {
    back_to_start();
    send(&ap.n, (pkt_t){ UDP, .src = PHONE, .sport = 999, .dst = WEB, .dport = 1 });
    static u16_t m[2000];
    static u8_t out[2000][60], in[2000][60];
    if_t *all[] = { &ap, &wifi };
    for (int i = 0; i < 2; i++) all[i]->n.output = nowhere;
    struct timespec a, b;
    for (int round = -1; round < 200; round++) {
        if (!round) clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &a);
        for (int i = 0; i < connections; i++) {
            if (round < 0) make(out[i], (pkt_t){ UDP, .src = PHONE + (u32_t)i % 20, .sport = (u16_t)(5000 + i), .dst = WEB + (u32_t)i % 300, .dport = 443 });
            for (int k = 0; k < 2; k++) {
                struct pbuf *p = pbuf_alloc(PBUF_LINK, 60, PBUF_RAM);
                memcpy(p->payload, k ? in[i] : out[i], 60);
                struct netif *n = k ? &wifi.n : &ap.n;
                n->input(p, n);
                if (round < 0 && !k) { m[i] = sent[0].p.sport; make(in[i], (pkt_t){ UDP, .src = WEB + (u32_t)i % 300, .sport = 443, .dst = ME_WIFI, .dport = m[i] }); }
            }
        }
        clock_ms += 10;
    }
    clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &b);
    assert(conn_count() >= connections);
    for (int i = 0; i < 2; i++) all[i]->n.output = output;
    printf("%4d connections: %.0f ns of a PC per packet, buffer and lwIP's own work included\n", connections, ((double)(b.tv_sec - a.tv_sec) * 1e9 + (double)(b.tv_nsec - a.tv_nsec)) / 200 / connections / 2);
}
#endif

int main(void) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    lwip_init();
    segap_lwip_hooks_start();
    add(&ap.n, IP(192, 168, 4, 1), M24, IP(192, 168, 4, 1));
    add(&eth.n, IP(192, 168, 5, 1), M24, IP(192, 168, 5, 1));
    add(&wifi.n, ME_WIFI, M24, IP(10, 0, 0, 1));
    add(&usb1.n, ME_USB, M24, ROUTER);
    add(&rc2.n, IP(10, 48, 1, 1), M24, BOARD2);
    add(&rc3.n, IP(10, 48, 2, 1), M24, BOARD3);
    tail_up(ME_TAIL);
    netif_set_default(&wifi.n);
    assert(ip_napt_enable_netif(&ap.n, 1) && !ap.n.napt);
    // nobody has said anything yet: nothing gets through
    for (size_t a = 0; a < WHO; a++) for (size_t b = 0; b < WHO; b++) assert(!send(at(&who[a]), (pkt_t){ UDP, .src = who[a].ip, .sport = 1, .dst = who[b].ip, .dport = 2 }));
    first_plan();
    apply();
    net_fwd_lan("radio0", "g1", &ap.e);
    net_fwd_lan("eth", "g2", &eth.e);
#ifdef MEASURE
    speed(20);
    speed(2000);
#else
    test_matrix();
    test_rule_taken_back();
    test_forged();
    test_page();
    test_board_page();
    test_errors();
    test_forged_errors();
    test_twice();
    test_board_inside();
    test_names_for();
    test_pings();
    test_uplinks();
    test_udp_peers();
    test_parts();
    test_full();
    test_arp();
    test_changes();
    test_shown();
    test_random();
    test_names();
    puts("lwIP with segap_net's forwarding: all tests passed");
#endif
}
