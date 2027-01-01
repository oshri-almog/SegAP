// segap_net/src/ports.c with interfaces that only note what is done to them: roles and their changes, cable in and out, a router on a LAN's
// cable, addresses that clash, and every frame is freed exactly once (address checks).
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include "ap_int.h"
#include "esp_netif_net_stack.h"
#include "esp_random.h"
#include "lwip/etharp.h"

// ---------------------------------------------------------------- the world around it

struct esp_netif_obj {
    char key[12];
    esp_netif_driver_ifconfig_t driver;
    esp_netif_ip_info_t ip;
    esp_netif_dhcp_status_t dhcp;
    int started, connected, frames;
    uint8_t mac[6];
};
static int64_t now = 1000;
int64_t net_ms(void) { return now; }
static int locked, looks, posts, events;
void net_lock(void) { assert(!locked++); }
void net_unlock(void) { assert(!--locked); }
void net_uplink_look(void) { assert(!locked); looks++; }
void net_post(net_msg_kind_t kind, int id, int value) { posts++; }
void segap_emit(int id, const char *text, uint32_t flags, bool local) { events++; }
static bool verbose;
void segap_log(int level, int tag, const char *f, ...) {
    char s[400];
    va_list a;
    va_start(a, f);
    int n = vsnprintf(s, sizeof s, f, a);
    va_end(a);
    assert(!locked && n < (int)sizeof s);
    if (verbose) puts(s);
}
const segap_ident_t *segap_ident(void) { static const segap_ident_t i = { "segap-test" }; return &i; }
static const char *safe_part;       // NULL: no safe mode
segap_safe_t segap_safe_mode(void) { return SEGAP_SAFE_1; }
bool segap_safe_allows(const char *part) { return !safe_part || !strcmp(part, safe_part); }
uint32_t esp_random(void) { return 0x1234567; }

esp_netif_t *esp_netif_new(const esp_netif_config_t *c) { esp_netif_t *n = calloc(1, sizeof *n); strcpy(n->key, c->base->if_key); return n; }
void esp_netif_destroy(esp_netif_t *n) { free(n); }
esp_err_t esp_netif_attach(esp_netif_t *n, void *d) { return ((esp_netif_driver_base_t *)d)->post_attach(n, d); }
esp_err_t esp_netif_set_driver_config(esp_netif_t *n, const esp_netif_driver_ifconfig_t *c) { n->driver = *c; return ESP_OK; }
esp_err_t esp_netif_set_mac(esp_netif_t *n, uint8_t mac[]) { memcpy(n->mac, mac, 6); return ESP_OK; }
esp_err_t esp_netif_set_hostname(esp_netif_t *n, const char *name) { return ESP_OK; }
esp_err_t esp_netif_get_ip_info(esp_netif_t *n, esp_netif_ip_info_t *ip) { *ip = n->ip; return ESP_OK; }
esp_err_t esp_netif_set_ip_info(esp_netif_t *n, const esp_netif_ip_info_t *ip) { assert(n->dhcp == ESP_NETIF_DHCP_STOPPED); n->ip = *ip; return ESP_OK; }
static uint32_t dns_set[2];
esp_err_t esp_netif_set_dns_info(esp_netif_t *n, esp_netif_dns_type_t t, esp_netif_dns_info_t *d) { dns_set[t] = d->ip.u_addr.ip4.addr; return ESP_OK; }
esp_err_t esp_netif_dhcpc_get_status(esp_netif_t *n, esp_netif_dhcp_status_t *s) { *s = n->dhcp; return ESP_OK; }
esp_err_t esp_netif_dhcpc_start(esp_netif_t *n) { n->dhcp = ESP_NETIF_DHCP_INIT; n->ip = (esp_netif_ip_info_t){ 0 }; return ESP_OK; }
esp_err_t esp_netif_dhcpc_stop(esp_netif_t *n) { n->dhcp = ESP_NETIF_DHCP_STOPPED; return ESP_OK; }
void esp_netif_action_start(void *n, const void *base, int id, void *data) { ((esp_netif_t *)n)->started++; }
void esp_netif_action_connected(void *v, const void *base, int id, void *data) { esp_netif_t *n = v; assert(!n->connected); n->connected = 1; }
void esp_netif_action_disconnected(void *v, const void *base, int id, void *data) {
    esp_netif_t *n = v;
    assert(n->connected);
    n->connected = 0;
    if (n->dhcp != ESP_NETIF_DHCP_STOPPED) n->ip = (esp_netif_ip_info_t){ 0 };
}
esp_err_t esp_netif_receive(esp_netif_t *n, void *frame, size_t len, void *eb) { n->frames++; n->driver.driver_free_rx_buffer(n->driver.handle, eb); return ESP_OK; }
esp_err_t esp_netif_tcpip_exec(esp_err_t (*fn)(void *), void *arg) { assert(!locked); return fn(arg); }
void *esp_netif_get_netif_impl(esp_netif_t *n) { return n; }

static esp_netif_t *wan, *lan, *fwd;
static char uplink[24], uplink_problem[120];
static bool usable;
esp_err_t segap_net_uplink_add(const char *name, const char *label, esp_netif_t *n) { assert(!wan && *label); wan = n; strcpy(uplink, name); return ESP_OK; }
void segap_net_uplink_update(esp_netif_t *n, bool yes, const char *problem) { if (n == wan) { usable = yes; strcpy(uplink_problem, problem ? problem : ""); } }
void segap_net_uplink_remove(esp_netif_t *n) { assert(n == wan); wan = NULL; usable = false; uplink[0] = 0; }
static int ups, lan_fails;
esp_err_t net_lan_up(esp_netif_t *n, const segap_plan_t *p, int seg) {
    if (lan_fails) { lan_fails--; return ESP_FAIL; }
    lan = n; ups++;
    n->ip.ip = p->seg[seg].ip; n->ip.netmask = p->seg[seg].mask;
    return ESP_OK;
}
void net_lan_down(esp_netif_t *n) { if (lan == n) lan = NULL; }
net_lan_cfg_t net_lan_cfg(const segap_plan_t *p, int seg) {
    net_lan_cfg_t c;
    memset(&c, 0, sizeof c);
    if (seg >= 0) { c.ip = p->seg[seg].ip.addr; c.mask = p->seg[seg].mask.addr; }
    return c;
}
static bool clash;
bool net_lan_clash(net_lan_clash_t *k, const segap_plan_t *p, int seg, const esp_netif_t *n, int64_t t) { strcpy(k->text, "The Wi-Fi uplink has the same addresses"); return clash; }
bool net_lan_dns_stale(const esp_netif_t *n, int clients) { return false; }
void net_fwd_lan(const char *on, const char *id, esp_netif_t *n) { assert(!n || *id); fwd = n; }
void net_client_name(const uint8_t mac[6], char name[33]) { strcpy(name, "pc"); }
void net_client_bytes(segap_client_t *l, size_t n) { for (size_t i = 0; i < n; i++) { l[i].rx += 7; l[i].tx += 9; } }
segap_plan_t *net_plan_copy(const segap_plan_t *p) { segap_plan_t *n = malloc(sizeof *n); memcpy(n, p, sizeof *n); return n; }
void segap_plan_free(segap_plan_t *p) { free(p); }
int segap_plan_seg_by_name(const segap_plan_t *p, const char *on) { for (int i = 0; i < p->n_seg; i++) if (!strcmp(p->seg[i].name, on)) return i; return -1; }

static uint32_t arp_ip[ARP_TABLE_SIZE];
int etharp_get_entry(size_t i, ip4_addr_t **ip, struct netif **netif, struct eth_addr **mac) {
    static ip4_addr_t a; static struct eth_addr m;
    if (!arp_ip[i]) return 0;
    a.addr = arp_ip[i]; m.addr[5] = (uint8_t)i;
    *ip = &a; *netif = (struct netif *)lan; *mac = &m;
    return 1;
}

// ---------------------------------------------------------------- the driver, and a router on the cable

static int sent;
static uint8_t last[1600];
static size_t last_n;
static esp_err_t drive(void *arg, const void *frame, size_t n) { assert(arg == &sent); sent++; memcpy(last, frame, n); last_n = n; return ESP_OK; }
static int add(const char *name) { return segap_net_port_add(&(segap_port_driver_t){ .name = name, .model = "W5500", .mac = { 2, 0, 0, 0, 0, 9 }, .send = drive, .arg = &sent }); }
static void arrive(int p, size_t n) { segap_net_port_input(p, calloc(1, n), n); }
static void offer(int p) {              // the router answers the last DISCOVER
    uint8_t *f = malloc(last_n);
    memcpy(f, last, last_n);
    f[35] = 67; f[37] = 68; f[42] = 2;
    segap_net_port_input(p, f, last_n);
}

static segap_plan_t plan;
static void tick(int seconds) { for (int i = 0; i < seconds; i++) { now += 1000; net_ports_tick(now); } net_ports_tick(now); }
static void take(void) { plan.number++; net_ports_plan(&plan); net_ports_tick(now); }
static void as_uplink(const char *name) { memset(&plan.uplink, 0, sizeof plan.uplink); plan.n_uplink = *name != 0; strcpy(plan.uplink[0].name, name); plan.eth.addr.dhcp = plan.usbeth.addr.dhcp = plan.usbport.addr.dhcp = true; }
static void as_lan(const char *name) {
    plan.n_net = 1;
    strcpy(plan.net[0].id, "g1");
    plan.n_seg = *name != 0;
    plan.seg[0] = (segap_plan_seg_t){ .ip.addr = htonl(0x0A000001), .mask.addr = htonl(0xFFFFFF00) };
    strcpy(plan.seg[0].name, name);
}
static segap_port_t shown(void) {
    segap_port_t p[3] = { 0 };
    assert(segap_net_ports(p, 3) == 1);
    return p[0];
}

int main(int argc, char **argv) {
    verbose = argc > 1;
    segap_port_t p[3];
    net_ports_tick(now);                                    // before the first plan
    assert(add("lan9") == -1 && add(NULL) == -1);
    segap_net_port_link(-1, true, 10); segap_net_port_problem(3, "x"); segap_net_port_gone(7); arrive(-1, 60);

    // Found, but not in the configuration: shown, off, silent
    take();
    assert(segap_net_ports(p, 3) == 0 && net_ports_settled(plan.number));
    as_uplink("eth"); take();                               // the standard order, on a device without Ethernet
    assert(segap_net_ports(p, 3) == 0 && !wan && net_ports_settled(plan.number));
    // somebody looked for a module, then switched Ethernet off: nothing stays of it
    strcpy(plan.eth.module, "auto"); segap_net_port_problem(0, "No Ethernet module answers"); take();
    assert(segap_net_ports(p, 3) == 1);
    strcpy(plan.eth.module, "none"); segap_net_port_gone(0); segap_net_port_problem(0, ""); take();
    assert(segap_net_ports(p, 3) == 0 && net_ports_settled(plan.number));
    plan.eth.module[0] = 0;
    as_uplink(""); take();
    int eth = add("eth");
    segap_net_port_link(eth, true, 100);
    tick(5);
    assert(shown().present && shown().role == SEGAP_ROLE_OFF && !sent && !wan && !lan && shown().mbit == 100);
    arrive(eth, 60);

    // WAN by DHCP
    as_uplink("eth");
    take();
    assert(wan && !strcmp(wan->key, "ETH_WAN") && !strcmp(uplink, "eth") && wan->started == 1 && wan->connected && !usable && net_ports_settled(plan.number));
    assert(shown().role == SEGAP_ROLE_WAN && !shown().up && strstr(shown().problem, "Waiting") && wan->mac[5] == 9);
    tick(25);
    assert(strstr(uplink_problem, "No address"));
    wan->ip.ip.addr = htonl(0xC0A80105);
    tick(1);
    assert(usable && shown().up && !*shown().problem && shown().ip.addr == htonl(0xC0A80105));
    arrive(eth, 100);
    uint8_t frame[80] = { 0 };
    assert(wan->frames == 1 && wan->driver.transmit(wan->driver.handle, frame, sizeof frame) == ESP_OK && sent == 1 && shown().rx == 100 && shown().tx == 80);
    take();                                                 // a plan that changes nothing here
    assert(wan->connected && usable);
    segap_net_port_link(eth, false, 0);                     // out and in again within a moment: DHCP starts anew
    segap_net_port_link(eth, true, 100);
    tick(0);
    assert(wan->connected && !usable && !wan->ip.ip.addr && strstr(uplink_problem, "Waiting"));
    segap_net_port_link(eth, false, 0);
    tick(0);
    assert(!wan->connected && !strcmp(uplink_problem, "No cable"));
    assert(wan->driver.transmit(wan->driver.handle, frame, sizeof frame) != ESP_OK);
    arrive(eth, 60);
    segap_net_port_link(eth, true, 1000);

    // WAN with a fixed address, and back
    plan.eth.addr = (segap_plan_addr_t){ .ip.addr = htonl(0xC0A80107), .mask.addr = htonl(0xFFFFFF00), .gateway.addr = htonl(0xC0A80101), .dns1.addr = 5, .dns2.addr = 6 };
    take();
    assert(usable && wan->ip.ip.addr == htonl(0xC0A80107) && wan->dhcp == ESP_NETIF_DHCP_STOPPED && dns_set[0] == 5 && dns_set[1] == 6);
    plan.eth.addr = (segap_plan_addr_t){ .dhcp = true };
    take();
    assert(!usable && wan->dhcp != ESP_NETIF_DHCP_STOPPED);

    // The same port becomes a LAN: first the question for a router
    esp_netif_t *was = wan;
    as_uplink("");
    as_lan("eth");
    sent = 0;
    take();
    assert(!wan && !was->connected && !lan && sent == 1 && last_n == NET_DISCOVER_SIZE && !net_ports_settled(plan.number) && strstr(shown().problem, "Looking"));
    tick(2);
    assert(!lan && sent == 3);
    tick(1);
    assert(lan && !strcmp(lan->key, "LAN_ETH") && fwd == lan && sent == 3 && net_ports_settled(plan.number) && shown().role == SEGAP_ROLE_LAN && shown().up && !strcmp(shown().net_id, "g1"));
    assert(was->driver.transmit(was->driver.handle, frame, sizeof frame) != ESP_OK);
    arrive(eth, 60);
    assert(lan->frames == 1 && was->frames == 1);

    // Its devices
    arp_ip[2] = htonl(0x0A000064);
    arp_ip[3] = htonl(0x0B000001);                          // a foreign address on this cable
    tick(6);
    segap_client_t c[4];
    assert(net_ports_clients(c, 4) == 1 && c[0].ip.addr == arp_ip[2] && !strcmp(c[0].on, "eth") && !strcmp(c[0].hostname, "pc") && c[0].rx == 7 && shown().clients == 1);
    tick(10);
    assert(net_ports_clients(c, 4) == 1 && c[0].connected_s >= 10 && c[0].connected_s < 17 && net_ports_clients(c, 0) == 0);

    // A slow router answers somebody else: off, asked again after a minute
    offer(eth);
    tick(0);
    assert(!lan && !fwd && strstr(shown().problem, "There is a router on this cable"));
    tick(6);
    assert(net_ports_clients(c, 4) == 0);
    sent = 0;
    tick(50);
    assert(!sent);
    tick(4);
    assert(sent >= 1);
    offer(eth);
    tick(0);
    assert(!lan && strstr(shown().problem, "set the port to WAN") && net_ports_settled(plan.number));
    tick(64);
    assert(lan && !*shown().problem);

    // An uplink with the same addresses
    clash = true;
    tick(1);
    assert(!lan && strstr(shown().problem, "same addresses"));
    clash = false;
    tick(4);
    assert(lan);

    // Cable out; the module fails and is gone with a reason, which stays; it comes back
    segap_net_port_link(eth, false, 0);
    tick(1);
    assert(!lan && !strcmp(shown().problem, "No cable"));
    segap_net_port_gone(eth);
    segap_net_port_problem(eth, "The module doesn't answer: check its wires");
    tick(1);
    assert(!shown().present && strstr(shown().problem, "check its wires") && shown().role == SEGAP_ROLE_LAN);
    add("eth");
    tick(1);
    assert(!strcmp(shown().problem, "No cable"));
    segap_net_port_link(eth, true, 100);
    lan_fails = 1;
    tick(3);
    tick(1);
    assert(!lan && strstr(shown().problem, "addresses don't work"));
    tick(65);
    assert(lan);
    int before = ups;
    take();
    plan.seg[0].ip.addr = htonl(0x0A000101);                // other addresses
    take();
    tick(4);
    assert(ups == before + 1 && lan->ip.ip.addr == htonl(0x0A000101));

    // Safe mode: only the part that reached the server
    safe_part = "usbport";
    tick(1);
    assert(!lan && strstr(shown().problem, "safe mode"));
    safe_part = "eth";
    tick(5);
    assert(lan);
    safe_part = NULL;

    // The main USB port as a LAN: a computer on it may have a DHCP server, and nobody is asked
    segap_net_port_gone(eth);
    as_lan("usbport");
    take();
    assert(!lan && segap_net_ports(p, 3) == 1 && !p[0].present && strstr(p[0].problem, "isn't a network port yet"));
    int usb = add("usbport");
    sent = 0;
    segap_net_port_link(usb, true, 12);
    tick(0);
    assert(lan && !strcmp(lan->key, "LAN_PORT") && !sent);
    offer(usb);
    tick(1);
    assert(lan);

    // Two at once, and a plan that comes before the last one was taken
    as_lan("usbport");
    as_uplink("usbeth");
    plan.number++;
    net_ports_plan(&plan);
    plan.number++;
    net_ports_plan(&plan);
    net_ports_tick(now);
    assert(net_ports_settled(plan.number) && !net_ports_settled(plan.number - 1) && lan && wan && !strcmp(wan->key, "USB_ETH") && strstr(uplink_problem, "No USB Ethernet adapter"));
    add("eth");
    assert(segap_net_ports(p, 3) == 3 && segap_net_ports(p, 1) == 1);
    assert(events && posts && looks);
    puts("ports: ok");
    fflush(stdout);
    _Exit(0);                           // the interfaces and the last plan are never given back
}
