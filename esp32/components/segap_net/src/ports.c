// The ports: Ethernet, USB Ethernet and the main USB port as WAN or LAN. The drivers hand over frames only. Each port has
// two interfaces, made when first needed and never destroyed: as an uplink, whose address Tailscale offers, and as a LAN, whose address it
// doesn't (that follows from the interfaces' names). The port feeds the one in use. The work is done in sg_check, by net_ports_tick().
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_attr.h"
#include "esp_netif.h"
#include "esp_netif_net_stack.h"
#include "esp_random.h"
#include "freertos/FreeRTOS.h"
#include "lwip/def.h"
#include "lwip/etharp.h"
#include "ap_int.h"

#define PORTS 3
#define DEVICES 16              // per port
enum { ETH, USBETH, USBPORT };
static const struct { const char *name, *label, *wan, *lan, *missing, *unplugged; } port_info[PORTS] = {
    [ETH] = { "eth", "Ethernet", "ETH_WAN", "LAN_ETH", "No Ethernet port found", "No cable" },
    [USBETH] = { "usbeth", "USB Ethernet", "USB_ETH", "LAN_USBETH", "No USB Ethernet adapter plugged in", "No cable" },
    [USBPORT] = { "usbport", "USB port", "USB_PORT", "LAN_PORT", "The main USB port isn't a network port yet", "Nothing plugged into the main USB port" },
};

typedef struct { esp_netif_driver_base_t base; int port; } glue_t;      // base must be first (esp_netif_attach)
typedef enum { DOWN, ASKING, WAITING, LAN, WAN } state_t;   // ASKING: whether there is a DHCP server on the cable; WAITING: it can't be a LAN now
typedef struct {
    // Under net_lock, by the driver's calls
    bool present, link;
    uint16_t mbit;
    char model[40], trouble[120];       // trouble: the driver's problem
    uint8_t mac[6];
    unsigned change;                    // one more with every new device and link
    // Under net_lock too, by sg_check
    segap_role_t role;
    bool up, named;                     // named: in the configuration
    char problem[120], net_id[17];
    esp_ip4_addr_t ip, mask;
    int n_client;                       // in clients[] and since[]
    // Only in lwIP's task
    esp_err_t (*send)(void *arg, const void *frame, size_t n);
    void *arg;
    // Any task
    _Atomic(esp_netif_t *) feeds;       // frames go to this interface, NULL = nowhere
    atomic_uint question;               // of our DISCOVER, 0 = none is open
    atomic_bool router;                 // a DHCP server spoke on the cable
    uint64_t rx, tx;                    // under `counting`
    // Only in sg_check
    state_t state;
    unsigned seen;                      // `change` when the state was entered
    esp_netif_t *wan, *lan;
    glue_t glue[2];
    bool uplink;                        // segap_net_uplink_add was done
    bool had_ip;
    net_lan_cfg_t lan_cfg;
    segap_plan_addr_t addr;
    int64_t at;                         // when the state was entered
    int asked;                          // DISCOVERs sent
    char wait[80];                      // WAITING: why
    net_lan_clash_t clash;
    bool told;                          // the event PORT was sent for what is shown
} port_t;
static port_t port[PORTS];
static EXT_RAM_BSS_ATTR segap_client_t clients[PORTS][DEVICES];
static EXT_RAM_BSS_ATTR int64_t since[PORTS][DEVICES];
static portMUX_TYPE counting = portMUX_INITIALIZER_UNLOCKED;
static segap_plan_t *plan, *next_plan;      // next_plan: under net_lock
static uint32_t settled;                    // the plan they follow; under net_lock

// ---------------------------------------------------------------- the drivers' side

static int by_name(const char *name) {
    for (int i = 0; name && i < PORTS; i++) if (!strcmp(name, port_info[i].name)) return i;
    return -1;
}

typedef struct { int i; const segap_port_driver_t *d; } driver_arg_t;
static esp_err_t driver_set(void *arg) {        // in lwIP's task, where send is called: never in the middle of a frame
    const driver_arg_t *a = arg;
    port[a->i].send = a->d ? a->d->send : NULL;
    port[a->i].arg = a->d ? a->d->arg : NULL;
    return ESP_OK;
}

int segap_net_port_add(const segap_port_driver_t *d) {
    int i = d ? by_name(d->name) : -1;
    if (i < 0 || !d->send) return -1;
    esp_netif_tcpip_exec(driver_set, &(driver_arg_t){ i, d });
    net_lock();
    port_t *p = &port[i];
    p->present = true;
    p->link = false;
    p->trouble[0] = 0;
    strlcpy(p->model, d->model ? d->model : "", sizeof p->model);
    memcpy(p->mac, d->mac, 6);
    p->change++;
    net_unlock();
    net_uplink_look();
    return i;
}

void segap_net_port_link(int i, bool up, uint16_t mbit) {
    if (i < 0 || i >= PORTS) return;
    net_lock();
    bool change = port[i].present && port[i].link != up;
    if (change) { port[i].link = up; port[i].change++; }
    port[i].mbit = up ? mbit : 0;
    net_unlock();
    if (change) net_uplink_look();
}

void segap_net_port_input(int i, void *frame, size_t n) {
    if (i < 0 || i >= PORTS) { free(frame); return; }
    port_t *p = &port[i];
    unsigned question = atomic_load(&p->question);
    esp_netif_t *to = atomic_load(&p->feeds);
    // A router that is slower than our question is noticed when it answers somebody else
    if (i != USBPORT && (question || to == p->lan) && net_dhcp_answer(frame, n, question) && !atomic_exchange(&p->router, true)) net_uplink_look();
    if (!to) { free(frame); return; }
    taskENTER_CRITICAL(&counting);
    p->rx += n;
    taskEXIT_CRITICAL(&counting);
    esp_netif_receive(to, frame, n, frame);     // frees it in any case, see free_rx
}

void segap_net_port_problem(int i, const char *text) {
    if (i < 0 || i >= PORTS) return;
    net_lock();
    strlcpy(port[i].trouble, text ? text : "", sizeof port[i].trouble);
    net_unlock();
    net_uplink_look();
}

void segap_net_port_gone(int i) {
    if (i < 0 || i >= PORTS) return;
    esp_netif_tcpip_exec(driver_set, &(driver_arg_t){ i, NULL });
    net_lock();
    port[i].present = port[i].link = false;
    port[i].mbit = 0;
    port[i].model[0] = 0;
    port[i].change++;
    net_unlock();
    net_uplink_look();
}

// ---------------------------------------------------------------- the interfaces

static esp_err_t transmit(void *h, void *data, size_t len) {        // in lwIP's task
    port_t *p = &port[((glue_t *)h)->port];
    if (!p->send || atomic_load(&p->feeds) != ((glue_t *)h)->base.netif) return ESP_ERR_INVALID_STATE;
    esp_err_t e = p->send(p->arg, data, len);
    if (e != ESP_OK) return e;
    taskENTER_CRITICAL(&counting);
    p->tx += len;
    taskEXIT_CRITICAL(&counting);
    return ESP_OK;
}
static esp_err_t transmit_wrap(void *h, void *data, size_t len, void *pbuf) { return transmit(h, data, len); }
static void free_rx(void *h, void *data) { free(data); }

static esp_err_t post_attach(esp_netif_t *netif, void *args) {
    glue_t *g = args;
    g->base.netif = netif;
    const esp_netif_driver_ifconfig_t c = { .handle = g, .transmit = transmit, .transmit_wrap = transmit_wrap, .driver_free_rx_buffer = free_rx };
    return esp_netif_set_driver_config(netif, &c);
}

static esp_netif_t *make(int i, bool lan) {
    const char *key = lan ? port_info[i].lan : port_info[i].wan;
    esp_netif_inherent_config_t base = { .if_key = key, .if_desc = key, .route_prio = lan ? 1 : 10 };   // uplink.c chooses the way to the internet
    if (lan) base.flags = ESP_NETIF_DHCP_SERVER | ESP_NETIF_FLAG_AUTOUP;
    else {
        base.flags = ESP_NETIF_DHCP_CLIENT | ESP_NETIF_FLAG_GARP | ESP_NETIF_FLAG_EVENT_IP_MODIFIED;
        base.get_ip_event = IP_EVENT_ETH_GOT_IP;
        base.lost_ip_event = IP_EVENT_ETH_LOST_IP;
    }
    const esp_netif_config_t c = { .base = &base, .stack = ESP_NETIF_NETSTACK_DEFAULT_ETH };
    esp_netif_t *netif = esp_netif_new(&c);
    if (!netif) return NULL;
    glue_t *g = &port[i].glue[lan];
    g->base.post_attach = post_attach;
    g->port = i;
    if (esp_netif_attach(netif, g) != ESP_OK) { esp_netif_destroy(netif); return NULL; }
    uint8_t mac[6];
    net_lock();
    memcpy(mac, port[i].mac, 6);
    net_unlock();
    esp_netif_set_mac(netif, mac);
    if (!lan) esp_netif_action_start(netif, NULL, 0, NULL);
    esp_netif_set_hostname(netif, segap_ident()->hostname);
    return netif;
}

static esp_err_t ask(void *arg) {               // in lwIP's task
    port_t *p = arg;
    static uint8_t frame[NET_DISCOVER_SIZE];
    if (!p->send) return ESP_ERR_INVALID_STATE;
    return p->send(p->arg, frame, net_discover(frame, p->mac, atomic_load(&p->question)));
}

// ---------------------------------------------------------------- one port

static void enter(port_t *p, state_t s, int64_t now) {
    p->state = s;
    p->at = now;
}

static const char *wait(port_t *p, const char *why, int64_t now) {
    strlcpy(p->wait, why, sizeof p->wait);
    enter(p, WAITING, now);
    return p->wait;
}

static void go_down(port_t *p, int64_t now) {
    atomic_store(&p->question, 0);
    if (p->state == LAN) {
        net_fwd_lan(port_info[p - port].name, "", NULL);
        atomic_store(&p->feeds, NULL);
        net_lan_down(p->lan);
    } else if (p->state == WAN) {
        atomic_store(&p->feeds, NULL);
        esp_netif_action_disconnected(p->wan, NULL, 0, NULL);
        segap_net_uplink_update(p->wan, false, port_info[p - port].unplugged);
    }
    p->had_ip = false;
    enter(p, DOWN, now);
}

static const char *wan_up(port_t *p, int64_t now) {
    const segap_plan_addr_t *a = &p->addr;
    esp_netif_dhcp_status_t dhcp = ESP_NETIF_DHCP_INIT;
    esp_netif_dhcpc_get_status(p->wan, &dhcp);
    esp_netif_set_mac(p->wan, p->mac);
    if (a->dhcp) {
        if (dhcp == ESP_NETIF_DHCP_STOPPED) esp_netif_dhcpc_start(p->wan);
    } else {
        if (dhcp != ESP_NETIF_DHCP_STOPPED) esp_netif_dhcpc_stop(p->wan);
        const esp_netif_ip_info_t ip = { .ip = a->ip, .netmask = a->mask, .gw = a->gateway };
        if (esp_netif_set_ip_info(p->wan, &ip) != ESP_OK) return "The fixed address can't be set";
        for (int k = 0; k < 2; k++) {
            esp_netif_dns_info_t d = { .ip = { .type = ESP_IPADDR_TYPE_V4, .u_addr.ip4 = k ? a->dns2 : a->dns1 } };
            if (d.ip.u_addr.ip4.addr) esp_netif_set_dns_info(p->wan, k ? ESP_NETIF_DNS_BACKUP : ESP_NETIF_DNS_MAIN, &d);
        }
    }
    atomic_store(&p->feeds, p->wan);
    esp_netif_action_connected(p->wan, NULL, 0, NULL);          // starts DHCP
    enter(p, WAN, now);
    return NULL;
}

// Returns what is wrong, "" = nothing
static const char *wan_step(port_t *p, int64_t now) {
    if (p->state == DOWN) {
        const char *e = wan_up(p, now);
        if (e) return e;
    }
    esp_netif_ip_info_t ip = { 0 };
    bool has = esp_netif_get_ip_info(p->wan, &ip) == ESP_OK && ip.ip.addr;
    const char *none = now - p->at < 20000 ? "Waiting for an address" : "No address: is there a router on this cable, and does it give out addresses?";
    if (has != p->had_ip) segap_log(ESP_LOG_INFO, SEGAP_LOG_NET, has ? "%s: address " IPSTR : "%s: the address was lost", port_info[p - port].label, IP2STR(&ip.ip));
    if (!has && p->had_ip) p->at = now;
    p->had_ip = has;
    segap_net_uplink_update(p->wan, has, has ? NULL : none);
    return has ? "" : none;
}

static const char *lan_step(port_t *p, int seg, int64_t now) {
    int i = (int)(p - port);
    static const char *const router = "There is a router on this cable: set the port to WAN";
    if (net_lan_clash(&p->clash, plan, seg, p->lan, now)) {
        if (p->state != DOWN) go_down(p, now);
        return p->clash.text;
    }
    if (p->state == LAN && atomic_load(&p->router)) {
        segap_log(ESP_LOG_WARN, SEGAP_LOG_NET, "%s: another DHCP server answers on this cable: the network there is switched off", port_info[i].label);
        go_down(p, now);
        wait(p, router, now);
    }
    if (p->state == WAITING) {
        if (now - p->at < 60000) return p->wait;
        enter(p, DOWN, now);                    // the router may be gone although the cable stayed in, behind a switch
    }
    if (p->state == DOWN && i != USBPORT) {
        atomic_store(&p->router, false);
        atomic_store(&p->question, esp_random() | 1);
        p->asked = 0;
        enter(p, ASKING, now);
    }
    if (p->state == ASKING) {
        if (atomic_load(&p->router)) { atomic_store(&p->question, 0); return wait(p, router, now); }
        if (now - p->at >= p->asked * 1000 && p->asked < 3) { p->asked++; esp_netif_tcpip_exec(ask, p); }
        if (now - p->at < 3000) return "Looking for a router on this cable";
        atomic_store(&p->question, 0);
    }
    if (p->state != LAN || net_lan_dns_stale(p->lan, p->n_client)) {
        esp_netif_set_mac(p->lan, p->mac);
        esp_err_t e = net_lan_up(p->lan, plan, seg);
        if (e != ESP_OK) {
            char text[80];
            snprintf(text, sizeof text, "The addresses don't work (%s)", esp_err_to_name(e));
            if (p->state == LAN) go_down(p, now); else net_lan_down(p->lan);
            return wait(p, text, now);
        }
        atomic_store(&p->feeds, p->lan);
        net_fwd_lan(port_info[i].name, plan->net[plan->seg[seg].net].id, p->lan);
        enter(p, LAN, now);
    }
    return "";
}

// ---------------------------------------------------------------- devices on a LAN port: those that lwIP knows by ARP

typedef struct { struct netif *netif; uint32_t ip, mask; segap_client_t *out; int n; } list_t;
static esp_err_t neighbours(void *arg) {
    list_t *l = arg;
    for (size_t i = 0; i < ARP_TABLE_SIZE && l->n < DEVICES; i++) {
        ip4_addr_t *ip;
        struct netif *netif;
        struct eth_addr *mac;
        if (!etharp_get_entry(i, &ip, &netif, &mac) || netif != l->netif || ((ip->addr ^ l->ip) & l->mask)) continue;
        memcpy(l->out[l->n].mac, mac, 6);
        l->out[l->n++].ip.addr = ip->addr;
    }
    return ESP_OK;
}

static void clients_step(port_t *p, int64_t now) {
    static EXT_RAM_BSS_ATTR segap_client_t next[DEVICES];
    int64_t next_since[DEVICES];
    int me = (int)(p - port);
    memset(next, 0, sizeof next);
    list_t l = { .ip = p->ip.addr, .mask = p->mask.addr, .out = next };
    if (p->state == LAN) { l.netif = esp_netif_get_netif_impl(p->lan); esp_netif_tcpip_exec(neighbours, &l); }
    for (int i = 0; i < l.n; i++) {
        strlcpy(next[i].on, port_info[p - port].name, sizeof next[i].on);
        strlcpy(next[i].net_id, p->net_id, sizeof next[i].net_id);
        net_client_name(next[i].mac, next[i].hostname);
        next_since[i] = now;
        for (int k = 0; k < p->n_client; k++) if (!memcmp(clients[me][k].mac, next[i].mac, 6)) next_since[i] = since[me][k];
    }
    net_client_bytes(next, (size_t)l.n);
    net_lock();
    memcpy(clients[me], next, sizeof next);
    memcpy(since[me], next_since, (size_t)l.n * sizeof next_since[0]);
    p->n_client = l.n;
    net_unlock();
}

size_t net_ports_clients(segap_client_t *out, size_t max) {
    size_t n = 0;
    int64_t now = net_ms();
    net_lock();
    for (int i = 0; i < PORTS; i++) for (int k = 0; k < port[i].n_client && n < max; k++) {
        out[n] = clients[i][k];
        out[n++].connected_s = (uint32_t)((now - since[i][k]) / 1000);
    }
    net_unlock();
    return n;
}

// ---------------------------------------------------------------- all of them

static int lan_seg(int i) { return plan ? segap_plan_seg_by_name(plan, port_info[i].name) : -1; }
static bool is_uplink(int i) {
    // Ethernet stands in the standard order: no port of a device that has none and no module named
    if (i == ETH && plan && !port[i].present && !port[i].trouble[0] && (!plan->eth.module[0] || !strcmp(plan->eth.module, "none"))) return false;
    for (int k = 0; plan && k < plan->n_uplink; k++) if (!strcmp(plan->uplink[k].name, port_info[i].name)) return true;
    return false;
}

static void show(port_t *p, segap_role_t role, int seg, bool named, const char *problem) {
    esp_netif_ip_info_t ip = { 0 };
    bool up = p->state == LAN || (p->state == WAN && p->had_ip);
    if (up) esp_netif_get_ip_info(p->state == LAN ? p->lan : p->wan, &ip);
    net_lock();
    bool changed = p->role != role || p->up != up || strcmp(p->problem, problem);
    p->role = role;
    p->up = up;
    p->named = named;
    p->ip = ip.ip;
    p->mask = ip.netmask;
    strlcpy(p->net_id, seg < 0 ? "" : plan->net[plan->seg[seg].net].id, sizeof p->net_id);
    strlcpy(p->problem, problem, sizeof p->problem);
    net_unlock();
    if (!changed) return;
    static const char *const roles[] = { "off", "WAN", "LAN" };
    if (named || p->present) segap_log(*problem && role && p->present ? ESP_LOG_WARN : ESP_LOG_INFO, SEGAP_LOG_NET, "%s (%s): %s%s%s", port_info[p - port].label, roles[role],
        up ? "up" : "down", *problem ? ": " : "", problem);
    segap_emit(SEGAP_EVENT_PORT, port_info[p - port].name, 0, true);
}

static void port_step(int i, int64_t now) {
    port_t *p = &port[i];
    const char *name = port_info[i].name;
    int seg = lan_seg(i);
    bool named = seg >= 0 || is_uplink(i), safe = named && !segap_safe_allows(name);
    segap_role_t role = safe ? SEGAP_ROLE_OFF : seg >= 0 ? SEGAP_ROLE_LAN : named ? SEGAP_ROLE_WAN : SEGAP_ROLE_OFF;
    net_lock();
    bool present = p->present, link = present && p->link;
    unsigned change = p->change;
    char trouble[sizeof p->trouble];
    memcpy(trouble, p->trouble, sizeof trouble);
    net_unlock();

    const segap_plan_addr_t *a = i == ETH ? &plan->eth.addr : i == USBETH ? &plan->usbeth.addr : &plan->usbport.addr;
    const net_lan_cfg_t lan = net_lan_cfg(plan, role == SEGAP_ROLE_LAN ? seg : -1);
    bool other = change != p->seen || role != p->role || memcmp(&lan, &p->lan_cfg, sizeof lan) || memcmp(a, &p->addr, sizeof *a)
        || (role == SEGAP_ROLE_LAN && strcmp(p->net_id, plan->net[plan->seg[seg].net].id));
    if (other) {
        if (p->state != DOWN) go_down(p, now);
        p->seen = change;
        p->lan_cfg = lan;
        p->addr = *a;
        p->clash.at = 0;
    }
    if (role == SEGAP_ROLE_WAN && !p->wan) p->wan = make(i, false);
    if (role == SEGAP_ROLE_LAN && !p->lan) p->lan = make(i, true);
    if (role == SEGAP_ROLE_WAN && p->wan && !p->uplink) p->uplink = segap_net_uplink_add(name, port_info[i].label, p->wan) == ESP_OK;
    if (role != SEGAP_ROLE_WAN && p->uplink) { segap_net_uplink_remove(p->wan); p->uplink = false; }

    const char *problem = "";
    if (safe) problem = segap_safe_mode() ? "Off in safe mode" : "Left out: the device crashed three times with it";
    else if (role == SEGAP_ROLE_OFF) problem = trouble;
    else if (!present || !link || (role == SEGAP_ROLE_WAN ? !p->wan : !p->lan)) {
        problem = trouble[0] ? trouble : !present ? port_info[i].missing : !link ? port_info[i].unplugged : "Not enough memory";
        if (role == SEGAP_ROLE_WAN && p->wan) segap_net_uplink_update(p->wan, false, problem);
    } else {
        problem = role == SEGAP_ROLE_WAN ? wan_step(p, now) : lan_step(p, seg, now);
        if (!*problem) problem = trouble;
    }
    show(p, role, role == SEGAP_ROLE_LAN ? seg : -1, named, problem);
}

void net_ports_tick(int64_t now) {
    static int64_t clients_at;
    net_lock();
    segap_plan_t *n = next_plan;
    next_plan = NULL;
    net_unlock();
    if (n) { segap_plan_free(plan); plan = n; }
    if (!plan) return;
    bool asking = false;
    for (int i = 0; i < PORTS; i++) { port_step(i, now); asking |= port[i].state == ASKING; }
    if (now >= clients_at) {
        clients_at = now + 5000;
        for (int i = 0; i < PORTS; i++) if (port[i].state == LAN || port[i].n_client) clients_step(&port[i], now);
    }
    net_lock();
    bool done = !asking && !next_plan && settled != plan->number;
    if (done) settled = plan->number;
    net_unlock();
    if (done) net_post(NET_MSG_LOOK, 0, 0);
}

void net_ports_plan(const segap_plan_t *p) {
    segap_plan_t *n = net_plan_copy(p), *old;
    if (!n) { segap_log(ESP_LOG_ERROR, SEGAP_LOG_NET, "no memory for the new configuration: the ports stay as they are"); return; }
    net_lock();
    old = next_plan;
    next_plan = n;
    net_unlock();
    segap_plan_free(old);
    net_uplink_look();
}

bool net_ports_settled(uint32_t number) {
    net_lock();
    bool yes = settled == number;
    net_unlock();
    return yes;
}

size_t segap_net_ports(segap_port_t *out, size_t max) {
    size_t n = 0;
    net_lock();
    for (int i = 0; i < PORTS && n < max; i++) {
        const port_t *p = &port[i];
        if (!p->present && !p->named) continue;
        segap_port_t *o = &out[n++];
        memset(o, 0, sizeof *o);
        strlcpy(o->name, port_info[i].name, sizeof o->name);
        strlcpy(o->model, p->model, sizeof o->model);
        o->present = p->present;
        o->up = p->up;
        o->role = p->role;
        o->mbit = p->mbit;
        memcpy(o->mac, p->mac, 6);
        o->ip = p->ip;
        o->mask = p->mask;
        memcpy(o->net_id, p->net_id, sizeof o->net_id);
        o->clients = (uint8_t)p->n_client;
        taskENTER_CRITICAL(&counting);
        o->rx = p->rx;
        o->tx = p->tx;
        taskEXIT_CRITICAL(&counting);
        memcpy(o->problem, p->problem, sizeof o->problem);
    }
    net_unlock();
    return n;
}

esp_err_t net_ports_start(void) { return ESP_OK; }
