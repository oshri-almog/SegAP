// IDF's own lwIP with our hooks and its address translation, on a PC: packets go in at one interface, and we look at what
// comes out. Run: components/segap_net/test_lwip/run.sh in WSL.
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "lwip/icmp.h"
#include "lwip/inet_chksum.h"
#include "lwip/init.h"
#include "lwip/ip.h"
#include "lwip/ip4_napt.h"
#include "lwip/lwip_napt.h"
#include "lwip/netif.h"
#include "lwip/prot/tcp.h"
#include "lwip/prot/udp.h"
#include "lwip/timeouts.h"
#include "net_int.h"
#include "segap_lwip_hooks.h"
#include "wan_side.h"

static u32_t clock_ms = 1000;
u32_t sys_now(void) { return clock_ms; }
unsigned int lwip_port_rand(void) { return (unsigned)rand(); }

struct netif *ip4_route_src_hook(const ip4_addr_t *src, const ip4_addr_t *dest);
struct netif *ip4_route_src_hook(const ip4_addr_t *src, const ip4_addr_t *dest) {
    (void)dest;
    struct netif *n = NULL;
    if (src && !ip4_addr_isany(src)) NETIF_FOREACH(n) if (netif_is_up(n) && netif_is_link_up(n) && !ip4_addr_isany_val(*netif_ip4_addr(n)) && ip4_addr_eq(src, netif_ip4_addr(n))) return n;
    return NULL;
}

static struct netif ap, wifi, usb, tail, rc;
static struct { struct netif *out; u32_t src, dst; u16_t sport, dport; int n; } got;

static err_t output(struct netif *n, struct pbuf *p, const ip4_addr_t *to) {
    (void)to;
    const struct ip_hdr *h = p->payload;
    const u8_t *l4 = (const u8_t *)p->payload + 20;
    assert(inet_chksum(p->payload, IPH_HL_BYTES(h)) == 0);
    got.out = n;
    got.src = lwip_ntohl(h->src.addr);
    got.dst = lwip_ntohl(h->dest.addr);
    got.n++;
    if (p->len < 24) return ERR_OK;
    got.sport = (u16_t)(l4[0] << 8 | l4[1]);
    got.dport = (u16_t)(l4[2] << 8 | l4[3]);
    return ERR_OK;
}

static err_t init(struct netif *n) {
    n->name[0] = 't'; n->name[1] = 'n';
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

#define IP(a, b, c, d) ((u32_t)(a) << 24 | (b) << 16 | (c) << 8 | (d))

// Returns whether something came out.
static bool send(struct netif *in, u8_t proto, u32_t src, u16_t sport, u32_t dst, u16_t dport, u8_t flags) {
    struct pbuf *p = pbuf_alloc(PBUF_LINK, 60, PBUF_RAM);
    memset(p->payload, 0, 60);
    struct ip_hdr *h = p->payload;
    IPH_VHL_SET(h, 4, 5);
    IPH_LEN_SET(h, lwip_htons(60));
    IPH_TTL_SET(h, 64);
    IPH_PROTO_SET(h, proto);
    h->src.addr = lwip_htonl(src);
    h->dest.addr = lwip_htonl(dst);
    IPH_CHKSUM_SET(h, inet_chksum(h, 20));
    u8_t *l = (u8_t *)p->payload + 20;
    if (proto == IP_PROTO_ICMP) { l[0] = flags; l[4] = (u8_t)(sport >> 8); l[5] = (u8_t)sport; }
    else { l[0] = (u8_t)(sport >> 8); l[1] = (u8_t)sport; l[2] = (u8_t)(dport >> 8); l[3] = (u8_t)dport; }
    if (proto == IP_PROTO_TCP) { l[12] = 5 << 4; l[13] = flags; }
    if (proto == IP_PROTO_UDP) l[5] = 40;
    memset(&got, 0, sizeof got);
    assert(in->input(p, in) == ERR_OK);
    return got.n > 0;
}

#define PHONE IP(192, 168, 4, 100)
#define WEB IP(93, 184, 216, 34)
enum { UDP = IP_PROTO_UDP, TCP = IP_PROTO_TCP, ICMP = IP_PROTO_ICMP };

static net_filter_t f;
static void rules(bool on, bool internet, bool tailscale, bool board) {
    f = (net_filter_t){ .on = on, .hotspot_if = netif_get_index(&ap), .ip = IP(192, 168, 4, 1), .mask = 0xFFFFFF00u, .internet = internet, .tailscale = tailscale,
        .n = 1, .board = { { IP(192, 168, 7, 2), 0xFFFFFF00u, board } } };
    net_filter_set(&f, NULL, 0);
}

// ---------------------------------------------------------------- a HaLow board whose router we are

#define BOARD IP(10, 48, 1, 2)
#define BEHIND IP(192, 168, 9, 23)
static void side(bool internet, bool to_hotspot, bool from_hotspot, bool behind) {
    net_side_t s[2] = { { .netif = &rc, .index = netif_get_index(&rc), .client = true, .internet = internet, .to_hotspot = to_hotspot, .from_hotspot = from_hotspot,
        .ip = IP(10, 48, 1, 1), .mask = 0xFFFFFF00u, .n_behind = behind }, { .netif = &usb, .index = netif_get_index(&usb), .ip = IP(192, 168, 7, 2), .mask = 0xFFFFFF00u } };
    s[0].behind[0].ip = IP(192, 168, 9, 0);
    s[0].behind[0].mask = 0xFFFFFF00u;
    net_wan_sides(s, 2);
}

// "destination unreachable" from `src`, about the UDP packet from:fp -> to:tp
static bool unreachable(struct netif *in, u32_t src, u32_t dst, u32_t from, u16_t fp, u32_t to, u16_t tp, size_t len) {
    struct pbuf *p = pbuf_alloc(PBUF_LINK, (u16_t)len, PBUF_RAM);
    u8_t b[60] = { 0x45, 0, 0, 60, 0, 0, 0, 0, 64, 1 };
    u32_t a[4] = { lwip_htonl(src), lwip_htonl(dst), lwip_htonl(from), lwip_htonl(to) };
    memcpy(b + 12, a, 8);
    b[20] = 3; b[21] = 3; b[28] = 0x45; b[28 + 9] = 17;
    memcpy(b + 28 + 12, a + 2, 8);
    b[48] = (u8_t)(fp >> 8); b[49] = (u8_t)fp; b[50] = (u8_t)(tp >> 8); b[51] = (u8_t)tp;
    b[3] = (u8_t)len;
    u16_t sum = inet_chksum(b, 20);
    memcpy(b + 10, &sum, 2);
    pbuf_take(p, b, (u16_t)len);
    memset(&got, 0, sizeof got);
    assert(in->input(p, in) == ERR_OK);
    return got.n > 0;
}

static void test_halow_board(void) {
    u16_t m;
    netif_set_default(&wifi);
    add(&rc, IP(10, 48, 1, 1), 0xFFFFFF00u, BOARD);
    // not set up yet: nothing in any direction, also with the hotspot on
    rules(true, true, false, false);
    assert(!send(&rc, UDP, BOARD, 5000, WEB, 443, 0) && !send(&wifi, UDP, WEB, 443, BOARD, 5000, 0) && !send(&rc, UDP, BOARD, 1, PHONE, 1, 0));
    assert(ip_napt_enable_netif(&rc, 1));
    side(true, false, false, false);
    // internet with the uplink's address, with and without the hotspot, beside the hotspot's own devices
    for (int on = 0; on < 2; on++) {
        rules(on, true, false, false);
        assert(send(&rc, UDP, BOARD, 5000, WEB, 443, 0) && got.out == &wifi && got.src == IP(10, 0, 0, 5));
        m = got.sport;
        assert(send(&wifi, UDP, WEB, 443, IP(10, 0, 0, 5), m, 0) && got.out == &rc && got.dst == BOARD && got.dport == 5000);
        assert(send(&rc, TCP, BOARD, 6100, WEB, 80, 0x02));
        m = got.sport;
        assert(send(&wifi, TCP, WEB, 80, IP(10, 0, 0, 5), m, 0x12) && got.out == &rc && got.dport == 6100);
        assert(send(&rc, ICMP, BOARD, 78, WEB, 0, 8) && send(&wifi, ICMP, WEB, 78, IP(10, 0, 0, 5), 0, 0) && got.dst == BOARD);
        // nothing from an uplink or the tailnet, neither at the board nor at our address there
        assert(!send(&wifi, TCP, IP(10, 0, 0, 77), 1234, BOARD, 80, 0x02) && !send(&wifi, TCP, IP(10, 0, 0, 77), 1234, IP(10, 48, 1, 1), 80, 0x02));
        assert(!send(&usb, UDP, IP(192, 168, 7, 1), 1, BOARD, 80, 0) && !send(&tail, UDP, IP(100, 64, 0, 1), 1, BOARD, 1, 0));
        // nor from the board to another board's network, the tailnet, or with a forged sender
        assert(!send(&rc, UDP, BOARD, 1, IP(192, 168, 7, 1), 80, 0) && !send(&rc, UDP, BOARD, 1, IP(100, 64, 0, 1), 80, 0));
        assert(!send(&rc, UDP, PHONE, 5000, WEB, 443, 0) && !send(&rc, UDP, IP(10, 48, 1, 1), 5000, WEB, 443, 0) && !send(&rc, UDP, BEHIND, 5000, WEB, 443, 0));
        assert(!send(&rc, UDP, BOARD, 1, IP(10, 48, 1, 9), 80, 0));
    }
    assert(send(&ap, UDP, PHONE, 5100, WEB, 443, 0) && got.src == IP(10, 0, 0, 5));
    // our own address there answers the board
    assert(send(&rc, UDP, BOARD, 5, IP(10, 48, 1, 1), 99, 0) && got.out == &rc && got.dst == BOARD);       // "port unreachable"
    // the other uplink takes over
    netif_set_default(&usb);
    assert(send(&rc, UDP, BOARD, 5001, WEB, 443, 0) && got.out == &usb && got.src == IP(192, 168, 7, 2));
    netif_set_default(&wifi);
    // no internet: the uplink's own network neither
    side(false, false, false, false);
    assert(!send(&rc, UDP, BOARD, 5002, WEB, 443, 0) && !send(&rc, UDP, BOARD, 5002, IP(10, 0, 0, 1), 80, 0));

    // hotspot and board: closed; then one way only, and the answers of that way. Addresses stay as they are
    assert(!send(&ap, UDP, PHONE, 4000, BOARD, 80, 0) && !send(&rc, UDP, BOARD, 4000, PHONE, 80, 0));
    side(true, false, true, true);
    assert(!send(&rc, UDP, BOARD, 80, PHONE, 4000, 0));
    assert(send(&ap, UDP, PHONE, 4000, BOARD, 80, 0) && got.out == &rc && got.src == PHONE && got.dst == BOARD);
    assert(send(&rc, UDP, BOARD, 80, PHONE, 4000, 0) && got.out == &ap && got.src == BOARD);
    assert(!send(&rc, UDP, BOARD, 80, PHONE, 4001, 0) && !send(&rc, UDP, BOARD, 81, PHONE, 4000, 0) && !send(&rc, TCP, BOARD, 80, PHONE, 4000, 0x02));
    assert(send(&ap, TCP, PHONE, 4000, BOARD, 80, 0x02) && send(&rc, TCP, BOARD, 80, PHONE, 4000, 0x12) && !send(&rc, TCP, BOARD, 80, PHONE, 4009, 0x12));
    assert(!send(&rc, ICMP, BOARD, 9, PHONE, 0, 8) && !send(&rc, ICMP, BOARD, 9, PHONE, 0, 0));
    assert(send(&ap, ICMP, PHONE, 9, BOARD, 0, 8) && send(&rc, ICMP, BOARD, 9, PHONE, 0, 0) && !send(&rc, ICMP, BOARD, 9, PHONE, 0, 8) && !send(&rc, ICMP, BOARD, 10, PHONE, 0, 0));
    // an error message about a packet that was let through, not about another, not one that is cut off
    assert(unreachable(&rc, BOARD, PHONE, PHONE, 4000, BOARD, 80, 60) && !unreachable(&rc, BOARD, PHONE, PHONE, 4003, BOARD, 80, 60) && !unreachable(&rc, BOARD, PHONE, PHONE, 4000, BOARD, 80, 50));
    // after its time it is closed again
    clock_ms += 120500;
    assert(!send(&rc, UDP, BOARD, 80, PHONE, 4000, 0) && send(&rc, TCP, BOARD, 80, PHONE, 4000, 0x10));
    clock_ms += 1801000;
    assert(!send(&rc, TCP, BOARD, 80, PHONE, 4000, 0x10));
    // more connections than there is room for: the newest work
    for (u16_t i = 0; i < 300; i++) assert(send(&ap, UDP, PHONE, (u16_t)(7000 + i), BOARD, 80, 0) && send(&rc, UDP, BOARD, 80, PHONE, (u16_t)(7000 + i), 0));
    assert(!send(&rc, UDP, BOARD, 80, PHONE, 7000, 0));
    // broadcasts into the other network
    assert(!send(&ap, UDP, PHONE, 1, IP(10, 48, 1, 255), 80, 0));
    side(true, true, false, true);
    assert(send(&rc, UDP, BOARD, 4100, PHONE, 80, 0) && got.out == &ap && send(&ap, UDP, PHONE, 80, BOARD, 4100, 0) && !send(&ap, UDP, PHONE, 80, BOARD, 4101, 0));
    assert(!send(&rc, UDP, BOARD, 1, IP(192, 168, 4, 255), 80, 0));
    rules(false, true, false, false);
    assert(!send(&rc, UDP, BOARD, 4100, PHONE, 80, 0));

    // networks behind the board: the way there, for the hotspot's devices and for ourselves; their internet
    rules(true, true, false, false);
    side(true, false, true, true);
    assert(send(&ap, UDP, PHONE, 4200, BEHIND, 80, 0) && got.out == &rc && got.src == PHONE && send(&rc, UDP, BEHIND, 80, PHONE, 4200, 0) && got.out == &ap);
    assert(send(&rc, UDP, BEHIND, 4300, WEB, 443, 0) && got.out == &wifi && got.src == IP(10, 0, 0, 5));
    m = got.sport;
    assert(send(&wifi, UDP, WEB, 443, IP(10, 0, 0, 5), m, 0) && got.out == &rc && got.dst == BEHIND);
    assert(!send(&wifi, UDP, IP(10, 0, 0, 77), 1, BEHIND, 80, 0));
    ip4_addr_t to = { lwip_htonl(BEHIND) }, web = { lwip_htonl(WEB) }, own = { lwip_htonl(IP(10, 0, 0, 5)) };
    assert(ip4_route(&to) == &rc && ip4_route(&web) == &wifi && ip4_route_src(&own, &to) == &wifi);
    netif_set_link_down(&rc);
    assert(ip4_route(&to) == &wifi && !send(&ap, UDP, PHONE, 4200, BEHIND, 80, 0));      // never out at the uplink instead
    netif_set_link_up(&rc);
    side(true, false, true, false);
    assert(ip4_route(&to) == &wifi);

    // random packets, short ones too: nothing may be read beyond them
    for (int i = 0; i < 200000; i++) {
        u16_t n = (u16_t)(20 + rand() % 60);
        struct pbuf *p = pbuf_alloc(PBUF_LINK, n, PBUF_RAM);
        u8_t *b = p->payload;
        for (u16_t k = 0; k < n; k++) b[k] = (u8_t)rand();
        b[0] = rand() % 20 ? 0x45 : 0x4F; b[2] = 0; b[3] = (u8_t)n; b[8] = 64; b[9] = (u8_t[]){ 1, 6, 17, 47 }[rand() % 4];
        if (rand() % 4) b[6] = b[7] = 0;
        if (n > 20 && rand() % 2) b[20] = (u8_t[]){ 0, 3, 8, 11 }[rand() % 4];
        u32_t from = lwip_htonl(rand() % 2 ? BOARD : PHONE), dst = lwip_htonl(rand() % 2 ? PHONE : BOARD);
        memcpy(b + 12, &from, 4); memcpy(b + 16, &dst, 4);
        b[10] = b[11] = 0;
        u16_t hl = (u16_t)((b[0] & 15) * 4), sum = hl <= n ? inet_chksum(b, hl) : 0;
        memcpy(b + 10, &sum, 2);
        struct netif *in = rand() % 2 ? &rc : &ap;
        in->input(p, in);
    }
    // gone: closed, and the hotspot's address translation is still on
    net_wan_sides(NULL, 0);
    assert(ip_napt_enable_netif(&rc, 0) && !send(&rc, UDP, BOARD, 5000, WEB, 443, 0) && !send(&wifi, UDP, WEB, 443, BOARD, 1, 0));
    netif_set_down(&rc);
    assert(send(&ap, UDP, PHONE, 5300, WEB, 443, 0) && got.out == &wifi && got.src == IP(10, 0, 0, 5));
    m = got.sport;
    assert(send(&wifi, UDP, WEB, 443, IP(10, 0, 0, 5), m, 0) && got.dst == PHONE);
}

int main(void) {
    lwip_init();
    add(&ap, IP(192, 168, 4, 1), 0xFFFFFF00u, IP(192, 168, 4, 1));
    add(&wifi, IP(10, 0, 0, 5), 0xFFFFFF00u, IP(10, 0, 0, 1));
    add(&usb, IP(192, 168, 7, 2), 0xFFFFFF00u, IP(192, 168, 7, 1));
    add(&tail, IP(100, 64, 0, 9), 0xFFC00000u, 0);
    netif_set_default(&wifi);
    assert(ip_napt_enable_netif(&ap, 1));

    // the hotspot is off or not set up: nothing is forwarded, in either direction
    assert(!send(&ap, UDP, PHONE, 5000, WEB, 443, 0) && !send(&wifi, UDP, WEB, 443, PHONE, 5000, 0));

    // internet: out with the uplink's address, the answer comes back to the device
    rules(true, true, false, false);
    assert(send(&ap, UDP, PHONE, 5000, WEB, 443, 0) && got.out == &wifi && got.src == IP(10, 0, 0, 5) && got.dst == WEB);
    u16_t m = got.sport;
    assert(send(&wifi, UDP, WEB, 443, IP(10, 0, 0, 5), m, 0) && got.out == &ap && got.dst == PHONE && got.dport == 5000);
    // 119 s of silence later still, after 121 s no more
    clock_ms += 119000; sys_check_timeouts();
    assert(send(&wifi, UDP, WEB, 443, IP(10, 0, 0, 5), m, 0) && got.dst == PHONE);
    clock_ms += 121000; sys_check_timeouts(); clock_ms += 5000; sys_check_timeouts();
    send(&wifi, UDP, WEB, 443, IP(10, 0, 0, 5), m, 0);
    assert(got.out == &wifi && got.dst == WEB);     // the board's own "port unreachable", nothing to the device
    // TCP and ping
    assert(send(&ap, TCP, PHONE, 6000, WEB, 80, 0x02) && got.src == IP(10, 0, 0, 5));
    m = got.sport;
    assert(send(&wifi, TCP, WEB, 80, IP(10, 0, 0, 5), m, 0x12) && got.out == &ap && got.dst == PHONE && got.dport == 6000);
    assert(send(&ap, ICMP, PHONE, 77, WEB, 0, 8) && got.src == IP(10, 0, 0, 5));
    assert(send(&wifi, ICMP, WEB, 77, IP(10, 0, 0, 5), 0, 0) && got.dst == PHONE);

    // from outside straight at a device: dropped, whoever asks; so is one uplink's traffic to another
    assert(!send(&wifi, TCP, IP(10, 0, 0, 77), 1234, PHONE, 80, 0x02) && !send(&usb, UDP, IP(192, 168, 7, 1), 1234, PHONE, 80, 0) && !send(&tail, UDP, IP(100, 64, 0, 1), 1, PHONE, 1, 0));
    assert(!send(&wifi, UDP, IP(10, 0, 0, 77), 1234, IP(192, 168, 7, 1), 80, 0) && !send(&tail, UDP, IP(100, 64, 0, 1), 1234, WEB, 80, 0));
    assert(!send(&wifi, UDP, IP(10, 0, 0, 77), 1234, IP(100, 64, 0, 1), 80, 0));

    // the tailnet and a HaLow board only when allowed; internet off doesn't close them
    assert(!send(&ap, UDP, PHONE, 5000, IP(100, 64, 0, 1), 80, 0) && !send(&ap, UDP, PHONE, 5000, IP(192, 168, 7, 1), 80, 0));
    rules(true, false, true, true);
    assert(send(&ap, UDP, PHONE, 5000, IP(100, 64, 0, 1), 80, 0) && got.out == &tail && got.src == IP(100, 64, 0, 9));
    m = got.sport;
    assert(send(&tail, UDP, IP(100, 64, 0, 1), 80, IP(100, 64, 0, 9), m, 0) && got.dst == PHONE);
    assert(send(&ap, UDP, PHONE, 5001, IP(192, 168, 7, 1), 80, 0) && got.out == &usb && got.src == IP(192, 168, 7, 2));
    assert(!send(&ap, UDP, PHONE, 5000, WEB, 443, 0) && !send(&ap, TCP, PHONE, 5000, IP(10, 0, 0, 1), 80, 0x02));

    // another uplink takes over: new packets leave there with its address
    rules(true, true, false, false);
    netif_set_default(&usb);
    assert(send(&ap, UDP, PHONE, 5002, WEB, 443, 0) && got.out == &usb && got.src == IP(192, 168, 7, 2));
    test_halow_board();
    rules(true, true, false, false);

    // names with a fixed address
    ip_addr_t a;
    err_t e = 99;
    esp_ip4_addr_t x = { lwip_htonl(IP(100, 64, 0, 1)) }, none = { 0 };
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

    // DHCP: names are remembered, blocked devices get no answer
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
    for (int i = 20; i < 60; i++) { d[33] = (u8_t)i; segap_lwip_dhcps(d, sizeof d, 1); }
    d[33] = 9;
    net_filter_set(&f, (const uint8_t (*)[6])(d + 28), 1);
    assert(segap_lwip_dhcps(d, sizeof d, 1) == 0);
    puts("lwIP with segap_net's hooks: all tests passed");
}
