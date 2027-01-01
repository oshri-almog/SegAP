// segap_net/src/dhcp_fixed.c with ESP-IDF's real DHCP server and lwIP: fixed addresses, the same address again after a restart, nobody gets
// an address that is meant for another one, and what the server does by itself still works.
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include "dhcp_fixed.h"
#include "dhcpserver/dhcpserver.h"
#include "lwip/etharp.h"
#include "lwip/init.h"
#include "lwip/netif.h"
#include "lwip/timeouts.h"
#include "lwip/udp.h"
#include "netif/ethernet.h"

static uint32_t clock_ms = 1000;
u32_t sys_now(void) { return clock_ms; }
u32_t sys_jiffies(void) { return clock_ms; }
unsigned lwip_port_rand(void) { return 4; }

static uint8_t out[1600];
static int out_n;
static err_t link_out(struct netif *n, struct pbuf *p) { (void)n; if (p->tot_len > 300) out_n = pbuf_copy_partial(p, out, sizeof out, 0); return ERR_OK; }
static err_t netif_start(struct netif *n) {
    n->name[0] = 'a'; n->name[1] = 'p';
    n->output = etharp_output;
    n->linkoutput = link_out;
    n->mtu = 1500;
    n->hwaddr_len = 6;
    n->flags = NETIF_FLAG_BROADCAST | NETIF_FLAG_ETHARP | NETIF_FLAG_LINK_UP;
    return ERR_OK;
}

enum { NOTHING, DISCOVER, OFFER, REQUEST, DECLINE, ACK, NAK, RELEASE };
static uint32_t IP(int a, int b, int c, int d) { return lwip_htonl((uint32_t)a << 24 | (uint32_t)b << 16 | (uint32_t)c << 8 | (uint32_t)d); }
#define A(n) IP(10, 0, 0, n)

static struct netif ap, eth;
static dhcps_t *server;
static void leased(void *arg, u8_t ip[4], u8_t mac[6]) { (void)arg; (void)ip; (void)mac; }

static uint8_t *mac_of(int i) { static uint8_t m[6]; memcpy(m, (uint8_t[]){ 2, 0, 0, 0, (uint8_t)(i >> 8), (uint8_t)i }, 6); return m; }

static uint32_t given;                  // the address in the answer
static int talk_on(struct netif *netif, int device, int type, uint32_t asked, uint32_t has) {
    uint8_t m[300] = { 1, 1, 6 };
    memcpy(m + 12, &has, 4);
    memcpy(m + 28, mac_of(device), 6);
    uint8_t *o = m + 236;
    memcpy(o, (uint8_t[]){ 0x63, 0x82, 0x53, 0x63, 0, 53, 1, (uint8_t)type }, 8);
    o += 8;
    if (asked) { *o++ = 50; *o++ = 4; memcpy(o, &asked, 4); o += 4; }
    *o++ = 255;
    struct udp_pcb *pcb = udp_pcbs;
    while (pcb && pcb->netif_idx != netif_get_index(netif)) pcb = pcb->next;
    assert(pcb);
    struct pbuf *p = pbuf_alloc(PBUF_TRANSPORT, sizeof m, PBUF_RAM);
    pbuf_take(p, m, sizeof m);
    out_n = 0;
    given = 0;
    const ip_addr_t from = IPADDR4_INIT(0);
    pcb->recv(pcb->recv_arg, pcb, p, &from, 68);
    if (!out_n) return NOTHING;
    const uint8_t *d = out + 14 + 20 + 8;
    assert(!memcmp(d + 28, mac_of(device), 6));
    memcpy(&given, d + 16, 4);
    assert(d[240] == 53);
    return d[242];
}
static int talk(int device, int type, uint32_t asked, uint32_t has) { return talk_on(&ap, device, type, asked, has); }

static uint32_t join(int device) {      // as a device without a memory
    if (talk(device, DISCOVER, 0, 0) != OFFER) return 0;
    uint32_t ip = given;
    assert(talk(device, REQUEST, ip, 0) == ACK && given == ip);
    return ip;
}

static dhcps_t *serve(struct netif *n, uint32_t ip, uint32_t mask, uint32_t first, uint32_t last) {
    dhcps_t *d = dhcps_new();
    ip4_addr_t m = { mask }, own = { ip };
    netif_add(n, &own, &m, &own, NULL, netif_start, ethernet_input);
    netif_set_up(n);
    dhcps_lease_t range = { .enable = true, .start_ip.addr = first, .end_ip.addr = last };
    u32_t lease = 60;                   // minutes
    dhcps_set_new_lease_cb(d, leased, NULL);
    dhcps_set_option_info(d, 1, &m, sizeof m);      // SUBNET_MASK
    dhcps_set_option_info(d, 50, &range, sizeof range);
    dhcps_set_option_info(d, 51, &lease, sizeof lease);
    assert(dhcps_start(d, n, own) == ERR_OK);
    assert(dhcp_fixed_hook(n) && dhcp_fixed_hook(n));       // twice does no harm
    return d;
}
static void start(int first, int last) { server = serve(&ap, A(1), IP(255, 255, 255, 0), A(first), A(last)); }
static void stop(void) { dhcps_stop(server, &ap); dhcps_delete(server); netif_remove(&ap); }

static void fix(int n, ...) {           // device, address, ...
    dhcp_fixed_t f[DHCP_FIXED];
    va_list a;
    va_start(a, n);
    for (int i = 0; i < n; i++) { memcpy(f[i].mac, mac_of(va_arg(a, int)), 6); f[i].ip = va_arg(a, uint32_t); }
    va_end(a);
    dhcp_fixed_set(f, n);
}

static void seconds(int n) { while (n--) { clock_ms += 1000; sys_check_timeouts(); } }

int main(void) {
    lwip_init();
    dhcp_kept_t flash = { 0 };
    dhcp_kept_load(&flash);             // nothing stored yet

    start(100, 109);
    assert(join(1) == A(100) && join(2) == A(101) && join(3) == A(102));
    assert(join(2) == A(101) && talk(2, REQUEST, 0, A(101)) == ACK);    // again, and a renewal
    assert(dhcp_kept_changed(&flash) && flash.version == DHCP_KEPT_VERSION && !dhcp_kept_changed(&flash));
    join(1);
    assert(!dhcp_kept_changed(&flash));                                 // the same address isn't written again

    // The device restarts: everybody has the address of before, in any order, whether it asks for it or not
    stop();
    start(100, 109);
    assert(join(3) == A(102) && talk(2, REQUEST, A(101), 0) == ACK && talk(1, REQUEST, 0, A(100)) == ACK);
    assert(join(4) == A(103));
    stop();
    start(100, 109);
    assert(join(5) == A(104));                                          // .100-.103 wait for their devices
    assert(join(4) == A(103));
    assert(talk(6, REQUEST, A(100), 0) == NAK && join(6) == A(105));    // another one's

    // Fixed addresses: in the range, below and above it
    fix(4, 1, A(107), 2, A(20), 3, A(200), 9, A(106));
    assert(talk(1, REQUEST, 0, A(100)) == NAK && join(1) == A(107));
    assert(join(2) == A(20) && join(3) == A(200) && join(3) == A(200) && talk(3, REQUEST, 0, A(200)) == ACK);
    assert(join(7) == A(100) && join(8) == A(101) && join(10) == A(102));   // free since those three have another one
    assert(join(12) == A(108) && join(13) == A(109));                   // not .106, which is meant for device 9
    stop();
    start(100, 109);                                                    // all ten are somebody's, nobody is here: the one of the longest absence
    assert(join(14) == A(104) && join(6) == A(105));
    assert(join(9) == A(106));
    fix(1, 11, A(105));                                                 // device 6 has it: it gets another one at the next renewal
    assert(join(11) == A(105));
    assert(talk(6, REQUEST, 0, A(105)) == NAK && join(6) && given != A(105));

    // All given away: no answer, not somebody's fixed address
    fix(1, 30, A(103));
    for (int i = 40; i < 50; i++) join(i);
    unsigned no = dhcp_refused();
    assert(!join(50) && dhcp_refused() == no + 1 && join(30) == A(103));
    stop();

    // An address somebody uses by hand
    fix(0);
    start(100, 101);
    dhcp_kept_t empty = { .version = DHCP_KEPT_VERSION };
    dhcp_kept_load(&empty);
    assert(join(1) == A(100));
    talk(1, DECLINE, A(100), 0);
    assert(join(1) == A(101) && !join(2));
    seconds(601);
    assert(join(2) == A(100));
    talk(2, RELEASE, 0, A(100));
    assert(join(2) == A(100) && join(1) == A(101));

    // A lease ends without the device: its address is free, but still its own when it comes back first
    seconds(3700);
    assert(join(2) == A(100) && join(1) == A(101));
    stop();

    // Two networks: one device on both, a fixed address in the second one only; a /16 with the fixed address in another /24
    dhcp_kept_load(&empty);
    fix(2, 1, IP(10, 7, 1, 50), 3, IP(10, 7, 3, 250));
    start(100, 120);
    dhcps_t *second = serve(&eth, IP(10, 7, 0, 1), IP(255, 255, 0, 0), IP(10, 7, 0, 10), IP(10, 7, 0, 99));
    assert(join(1) == A(100) && talk_on(&eth, 1, DISCOVER, 0, 0) == OFFER && given == IP(10, 7, 1, 50));
    assert(talk_on(&eth, 1, REQUEST, given, 0) == ACK && join(1) == A(100));
    assert(talk_on(&eth, 3, DISCOVER, 0, 0) == OFFER && given == IP(10, 7, 3, 250) && talk_on(&eth, 3, REQUEST, given, 0) == ACK);
    assert(talk_on(&eth, 4, DISCOVER, 0, 0) == OFFER && given == IP(10, 7, 0, 10));
    dhcps_stop(second, &eth);
    dhcps_delete(second);

    // Hundreds of devices pass by: the latest are remembered, and never two with one address
    for (int i = 100; i < 400; i++) {
        uint32_t ip = join(i);
        assert(ip && talk(i, RELEASE, 0, ip) == NOTHING);
    }
    dhcp_kept_changed(&flash);
    int n = 0;
    for (int i = 0; i < DHCP_KEPT; i++) {
        n += flash.e[i].ip != 0;
        for (int k = 0; k < i; k++) assert(!flash.e[i].ip || flash.e[i].ip != flash.e[k].ip);
    }
    assert(n >= 21);

    // Broken messages don't get anywhere
    struct udp_pcb *pcb = udp_pcbs;
    for (int len = 1; len < 300; len++) {
        struct pbuf *p = pbuf_alloc(PBUF_TRANSPORT, (u16_t)len, PBUF_RAM);
        for (int i = 0; i < len; i++) ((uint8_t *)p->payload)[i] = (uint8_t)(i == 0 ? 1 : i == 2 ? 6 : i == 236 ? 0x63 : i == 237 ? 0x82 : i == 238 ? 0x53 : i == 239 ? 0x63 : len * 7 + i);
        const ip_addr_t from = IPADDR4_INIT(0);
        pcb->recv(pcb->recv_arg, pcb, p, &from, 68);
    }
    stop();
    puts("dhcp: ok");
    return 0;
}
