// The uplinks: who is there, who reaches the internet (pings bound to each), who carries the traffic (default route and DNS).
// The task sg_check does it all; it waits for nothing but its own timers.
#include <errno.h>
#include <stdatomic.h>
#include <string.h>
#include "esp_random.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/task.h"
#include "lwip/sockets.h"
#include "lwip/tcpip.h"
#include "mdns.h"
#include "net_int.h"

#define PING_MS 1500
static const uint32_t targets[] = { 0x01010101, 0x08080808 };

// Shown to others: under net_lock
typedef struct {
    esp_netif_t *netif;
    bool usable;
    char problem[96], ssid[33], device[8];
    int8_t rssi;
    esp_netif_ip_info_t ip;
    net_link_t link;
    segap_fault_t fault;            // segap_net_uplink_fault()
    int64_t fault_end;
} slot_t;
static slot_t slot[NET_UPLINKS];
static uint8_t order[NET_UPLINKS] = { NET_USB, NET_WIFI, NET_ETH }, n_order = NET_UPLINKS;
static int current = -1;            // a slot's number
static bool online;
static int64_t online_at, offline_at;
static net_subnet_t subnets[NET_SUBNETS];
static int n_subnets;
static esp_ip4_addr_t dns[2];

static TaskHandle_t task;
static esp_netif_t *nothing;
static atomic_uint look_want, look_done;            // net_uplink_ask

// Only for sg_check
static struct { esp_netif_t *netif; int sock; uint32_t ip; uint16_t id, seq; int target; bool waiting; int64_t until, next; } probe[NET_UPLINKS];

// ---------------------------------------------------------------- what the others tell and ask

void net_uplink_look(void) { if (task) xTaskNotifyGive(task); }

uint32_t net_uplink_ask(void) {
    uint32_t t = atomic_fetch_add(&look_want, 1) + 1;
    net_uplink_look();
    return t;
}

bool net_uplink_asked(uint32_t t) { return !task || (int32_t)(atomic_load(&look_done) - t) >= 0; }

void net_uplink_config(const net_uplink_cfg_t *c) {
    net_lock();
    if (c->n_order) { memcpy(order, c->order, sizeof order); n_order = c->n_order; }
    net_unlock();
    net_uplink_look();
}

void net_uplink_wifi(const char *ssid, int8_t rssi) {
    net_lock();
    strlcpy(slot[NET_WIFI].ssid, ssid, sizeof slot[0].ssid);
    slot[NET_WIFI].rssi = rssi;
    net_unlock();
}

esp_err_t segap_net_uplink_add(const char *name, esp_netif_t *netif) {
    if (!name || !netif) return ESP_ERR_INVALID_ARG;
    for (int k = 0; k < NET_UPLINKS; k++) if (!strcmp(name, net_uplink_name[k])) {
        net_lock();
        if (slot[k].netif != netif) { slot[k].netif = netif; slot[k].usable = false; slot[k].problem[0] = 0; }
        net_unlock();
        net_uplink_look();
        return ESP_OK;
    }
    return ESP_ERR_INVALID_ARG;
}

void segap_net_uplink_update(esp_netif_t *netif, bool usable, const char *problem) {
    bool changed = false;
    if (!problem || usable) problem = "";
    net_lock();
    for (int k = 0; k < NET_UPLINKS; k++) if (netif && slot[k].netif == netif) {
        changed |= slot[k].usable != usable || strncmp(slot[k].problem, problem, sizeof slot[k].problem - 1);
        slot[k].usable = usable;
        strlcpy(slot[k].problem, problem, sizeof slot[k].problem);
    }
    net_unlock();
    if (changed || usable) net_uplink_look();       // usable again: its address may be another one
}

esp_err_t segap_net_uplink_fault(const char *name, segap_fault_t f, uint32_t seconds, segap_why_t *why) {
    for (int k = 0; k < NET_UPLINKS; k++) if (name && !strcmp(name, net_uplink_name[k])) {
        if (seconds > 3600) seconds = 3600;
        net_lock();
        slot[k].fault = f;
        slot[k].fault_end = net_ms() + seconds * 1000LL;
        net_unlock();
        segap_log(ESP_LOG_WARN, SEGAP_LOG_NET, f ? "test: uplink %s fails for %lu s" : "test: uplink %s works again", name, (unsigned long)seconds);
        net_uplink_look();
        return ESP_OK;
    }
    return segap_fail(why, ESP_ERR_NOT_FOUND, "There is no uplink of that name: usb, wifi or eth");
}

static bool on_board(int k) {
    const segap_board_t *b = segap_board();
    return slot[k].netif || (b && (k == NET_USB ? b->usb_host : k == NET_WIFI ? b->radio : b->eth.address >= 0));
}

static void show(int k, int place, segap_uplink_t *u) {
    const slot_t *s = &slot[k];
    memset(u, 0, sizeof *u);
    strlcpy(u->name, net_uplink_name[k], sizeof u->name);
    strlcpy(u->device, s->device, sizeof u->device);
    u->up = s->link.up;
    u->internet = s->link.up ? s->link.internet : -1;
    u->current = k == current;
    u->metric = (place + 1) * 10;
    u->ip = s->ip.ip;
    u->mask = s->ip.netmask;
    u->gateway = s->ip.gw;
    if (k == NET_WIFI) { strlcpy(u->ssid, s->ssid, sizeof u->ssid); u->rssi = s->rssi; }
    strlcpy(u->problem, s->problem[0] ? s->problem : u->internet == 0 ? "No answer from the internet" : "", sizeof u->problem);
}

size_t segap_net_uplinks(segap_uplink_t *out, size_t max) {
    size_t n = 0;
    net_lock();
    for (int i = 0; i < n_order && n < max; i++) if (on_board(order[i])) show(order[i], i, &out[n++]);
    net_unlock();
    return n;
}

bool segap_net_current(segap_uplink_t *out) {
    if (out) memset(out, 0, sizeof *out);
    net_lock();
    bool on = online && current >= 0;
    if (on && out) for (int i = 0; i < n_order; i++) if (order[i] == current) show(current, i, out);
    net_unlock();
    return on;
}

void segap_net_dns(esp_ip4_addr_t out[2]) {
    net_lock();
    memcpy(out, dns, sizeof dns);
    net_unlock();
}

void net_uplink_times(int64_t *offline_ms, int64_t *online_ms) {
    int64_t now = net_ms();
    net_lock();
    *offline_ms = online ? 0 : now - offline_at + 1;
    *online_ms = online ? now - online_at + 1 : 0;
    net_unlock();
}

bool net_uplink_up(bool *other) {
    bool any = false;
    *other = false;
    net_lock();
    for (int k = 0; k < NET_UPLINKS; k++) {
        any |= slot[k].link.up;
        *other |= k != NET_WIFI && slot[k].link.up && slot[k].link.internet == 1;
    }
    net_unlock();
    return any;
}

esp_netif_t *net_uplink_find(const char *name) {
    esp_netif_t *n = NULL;
    net_lock();
    for (int k = 0; k < NET_UPLINKS; k++) if (!strcmp(name, net_uplink_name[k]) && slot[k].link.up) n = slot[k].netif;
    net_unlock();
    return n;
}

int net_subnets(net_subnet_t out[NET_SUBNETS]) {
    net_lock();
    int n = n_subnets;
    memcpy(out, subnets, (size_t)n * sizeof *out);
    net_unlock();
    out[n++] = (net_subnet_t){ .ip = NET_TAILNET, .mask = NET_TAILNET_MASK, .what = "Tailscale" };
    return n;
}

// ---------------------------------------------------------------- the interfaces' addresses

typedef struct { net_subnet_t list[NET_SUBNETS]; int n; } netifs_t;

static esp_err_t collect(void *arg) {               // in lwIP's task: no interface goes away meanwhile
    netifs_t *a = arg;
    for (esp_netif_t *n = NULL; (n = esp_netif_next_unsafe(n)) != NULL && a->n < NET_SUBNETS - 1;) {
        esp_netif_ip_info_t ip;
        const char *key = esp_netif_get_ifkey(n);
        if (!key || !strcmp(key, "WIFI_AP_DEF") || !esp_netif_is_netif_up(n) || esp_netif_get_ip_info(n, &ip) != ESP_OK || !ip.ip.addr) continue;
        net_subnet_t *s = &a->list[a->n++];
        s->ip = lwip_ntohl(ip.ip.addr);
        s->mask = lwip_ntohl(ip.netmask.addr);
        s->own = n;
        strlcpy(s->what, !strcmp(key, "WIFI_STA_DEF") ? "the Wi-Fi uplink" : !strcmp(key, "ETH_DEF") ? "Ethernet" : "the HaLow board on USB", sizeof s->what);
    }
    return ESP_OK;
}

static void refresh_subnets(void) {
    static netifs_t a;
    memset(&a, 0, sizeof a);
    esp_netif_tcpip_exec(collect, &a);
    net_lock();
    bool changed = a.n != n_subnets || memcmp(a.list, subnets, sizeof subnets);
    if (changed) { memcpy(subnets, a.list, sizeof subnets); n_subnets = a.n; }
    net_unlock();
    if (changed) net_post(NET_MSG_LOOK, 0, 0);      // the hotspot may have to step aside, or may come back
}

// ---------------------------------------------------------------- checks

static void probe_close(int k) {
    if (probe[k].sock >= 0) close(probe[k].sock);
    probe[k].sock = -1;
    probe[k].waiting = false;
}

static void probe_open(int k, esp_netif_t *netif) {
    int s = socket(AF_INET, SOCK_RAW, IPPROTO_ICMP);
    if (s < 0) return;
    if (net_bind(s, netif) != ESP_OK) { close(s); return; }
    probe[k].sock = s;
    probe[k].id = (uint16_t)esp_random();
}

static bool probe_send(int k, int target, int64_t now) {
    uint8_t p[NET_PING_SIZE];
    struct sockaddr_in to = { .sin_family = AF_INET, .sin_addr.s_addr = lwip_htonl(targets[target]) };
    size_t n = net_ping_build(p, probe[k].id, ++probe[k].seq);
    probe[k].target = target;
    probe[k].waiting = true;
    probe[k].until = now + PING_MS;
    return sendto(probe[k].sock, p, n, MSG_DONTWAIT, (struct sockaddr *)&to, sizeof to) == (int)n;
}

static bool probe_answered(int k) {
    uint8_t p[128];
    int n;
    bool yes = false;
    while ((n = recv(probe[k].sock, p, sizeof p, MSG_DONTWAIT)) > 0) yes |= net_ping_answer(p, (size_t)n, targets[probe[k].target], probe[k].id, probe[k].seq);
    return yes;
}

static void probe_result(int k, bool ok, int64_t now) {
    probe[k].waiting = false;
    net_lock();
    int8_t before = slot[k].link.internet;
    net_link_result(&slot[k].link, ok, now);
    int8_t after = slot[k].link.internet;
    probe[k].next = now + net_check_delay(&slot[k].link);
    net_unlock();
    if (before != after) segap_log(after == 1 ? ESP_LOG_INFO : ESP_LOG_WARN, SEGAP_LOG_NET, "uplink %s %s the internet", net_uplink_name[k], after == 1 ? "reaches" : "doesn't reach");
}

static void probe_step(int k, int64_t now) {
    if (!slot[k].link.up) { probe_close(k); return; }
    if (probe[k].waiting) {
        if (probe_answered(k) && slot[k].fault == SEGAP_FAULT_NONE) probe_result(k, true, now);
        else if (now >= probe[k].until) {
            if (probe[k].target + 1 < (int)(sizeof targets / sizeof *targets)) probe_send(k, probe[k].target + 1, now);
            else probe_result(k, false, now);
        }
    } else if (now >= probe[k].next) {
        if (probe[k].sock < 0) probe_open(k, probe[k].netif);
        if (probe[k].sock >= 0) { probe_answered(k); probe_send(k, 0, now); }     // the first call empties the socket
        else probe[k].next = now + 3000;
    }
}

// ---------------------------------------------------------------- choosing

// Another interface or address: everything known about the uplink is void. Returns whether its address changed.
static bool slot_step(int k) {
    net_lock();
    esp_netif_t *netif = slot[k].netif;
    if (slot[k].fault && net_ms() >= slot[k].fault_end) slot[k].fault = SEGAP_FAULT_NONE;
    bool usable = slot[k].usable && slot[k].fault != SEGAP_FAULT_LINK, wanted = memchr(order, k, n_order) != NULL;
    net_unlock();
    esp_netif_ip_info_t ip = { 0 };
    if (netif && esp_netif_get_ip_info(netif, &ip) != ESP_OK) memset(&ip, 0, sizeof ip);
    bool other = netif != probe[k].netif || ip.ip.addr != probe[k].ip;
    char device[8] = "";
    if (other) {
        probe_close(k);
        probe[k].netif = netif;
        probe[k].ip = ip.ip.addr;
        probe[k].next = 0;
        if (netif) esp_netif_get_netif_impl_name(netif, device);
    }
    net_lock();
    if (other) { net_link_up(&slot[k].link, false); strlcpy(slot[k].device, device, sizeof device); }
    if (!slot[k].link.up) probe[k].next = 0;
    net_link_up(&slot[k].link, netif && usable && wanted && ip.ip.addr);
    slot[k].ip = ip;
    net_unlock();
    return other && ip.ip.addr;
}

// The board's name on the HaLow network; mDNS knows the other interfaces by itself.
static void announce(esp_netif_t *n) {
    static esp_netif_t *known;
    if (known != n && mdns_register_netif(n) != ESP_OK) return;
    known = n;
    mdns_netif_action(n, MDNS_EVENT_ENABLE_IP4 | MDNS_EVENT_ANNOUNCE_IP4);
}

static bool dns_get(esp_netif_t *n, esp_netif_dns_type_t t, uint32_t *ip) {
    esp_netif_dns_info_t d = { 0 };
    bool ok = esp_netif_get_dns_info(n, t, &d) == ESP_OK && d.ip.type == ESP_IPADDR_TYPE_V4;
    *ip = ok ? d.ip.u_addr.ip4.addr : 0;
    return *ip != 0;
}

static void dns_default(esp_netif_t *n, esp_netif_dns_type_t t, uint32_t ip) {
    uint32_t had;
    if (dns_get(n, t, &had)) return;
    esp_netif_dns_info_t d = { .ip = { .type = ESP_IPADDR_TYPE_V4, .u_addr.ip4.addr = lwip_htonl(ip) } };
    esp_netif_set_dns_info(n, t, &d);
}

static void route_to(esp_netif_t *n) {
    if (n) {
        dns_default(n, ESP_NETIF_DNS_MAIN, targets[0]);         // the network named none
        dns_default(n, ESP_NETIF_DNS_FALLBACK, targets[1]);
    }
    if (n || nothing) esp_netif_set_default_netif(n ? n : nothing);     // takes the DNS servers along
}

// esp_netif clears the DNS servers in use whenever any interface starts its DHCP client: put them back.
static void route_check(esp_netif_t *n) {
    uint32_t want = 0, have = 0, second = 0;
    if (n && dns_get(n, ESP_NETIF_DNS_MAIN, &want)) {
        dns_get(NULL, ESP_NETIF_DNS_MAIN, &have);
        if (have != want) route_to(n);
        dns_get(n, ESP_NETIF_DNS_BACKUP, &second);
        if (!second) dns_get(n, ESP_NETIF_DNS_FALLBACK, &second);
    } else if (n) route_to(n);
    net_lock();
    dns[0].addr = want;
    dns[1].addr = second;
    net_unlock();
}

static esp_netif_t *choose(bool new_address, int64_t now) {
    net_link_t l[NET_UPLINKS];
    int at = -1;
    net_lock();
    int before = current, n = n_order;
    for (int i = 0; i < n; i++) { l[i] = slot[order[i]].link; if (order[i] == before) at = i; }
    int pick = net_pick_uplink(l, n, at);
    current = pick < 0 ? -1 : order[pick];
    int k = current;
    bool on = k >= 0 && slot[k].link.internet == 1, was = online;
    online = on;
    if (on && !was) online_at = now;
    if (!on && was) offline_at = now;
    esp_netif_t *netif = k < 0 ? NULL : slot[k].netif;
    net_unlock();
    if (k != before || (k >= 0 && new_address)) {
        route_to(netif);
        segap_log(ESP_LOG_INFO, SEGAP_LOG_NET, k < 0 ? "no uplink" : "traffic goes over %s", k < 0 ? "" : net_uplink_name[k]);
        if (k >= 0) segap_emit(SEGAP_EVENT_UPLINK_CHANGED, net_uplink_name[k], 0, true);
    }
    if (on != was) segap_emit(on ? SEGAP_EVENT_ONLINE : SEGAP_EVENT_OFFLINE, k < 0 ? NULL : net_uplink_name[k], 0, true);
    if (k != before || on != was) net_post(NET_MSG_LOOK, 0, 0);
    return netif;
}

// Posted into lwIP's task once a second: when it hangs, its own name is the one that is noted down.
// lwIP's task is late only while a call waits for it: else a hanging sg_check, which asks it, would be reported as lwIP.
static int lwip_watch;
static atomic_bool lwip_asked;
static void lwip_answer(void *arg) {
    segap_busy(lwip_watch, UINT32_MAX);
    atomic_store(&lwip_asked, false);
}
static void lwip_ask(void) {
    static bool full;
    if (atomic_load(&lwip_asked)) return;
    if (!full) segap_alive(lwip_watch);             // from here on its time runs, also while there is no room for the call
    atomic_store(&lwip_asked, true);
    full = tcpip_try_callback(lwip_answer, NULL) != ERR_OK;
    if (full) atomic_store(&lwip_asked, false);
}

static void check_task(void *arg) {
    int64_t slow = 0;
    int watch = segap_watch_add("sg_check", SEGAP_WATCH_S);
    lwip_watch = segap_watch_add("lwIP", SEGAP_WATCH_S - 5);        // earlier than sg_check, which would wait for it
    for (;;) {
        int64_t now = net_ms(), next = now + 1000;
        segap_alive(watch);
        unsigned ticket = atomic_load(&look_want);
        bool new_address = false;
        for (int k = 0; k < NET_UPLINKS; k++) {
            if (slot_step(k)) {
                new_address |= k == current;
                if (k == NET_USB) announce(probe[k].netif);
            }
            probe_step(k, now);
            if (probe[k].waiting) next = now + 30;
            else if (slot[k].link.up && probe[k].next < next) next = probe[k].next;
        }
        esp_netif_t *n = choose(new_address, now);
        atomic_store(&look_done, ticket);
        if (now >= slow || new_address) {
            slow = now + 1000;
            lwip_ask();
            refresh_subnets();
            route_check(n);
            net_clock_tick(n != NULL);
        }
        int64_t wait = next - net_ms();
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(wait < 10 ? 10 : wait));
    }
}

esp_err_t net_uplink_start(esp_netif_t *none) {
    nothing = none;
    offline_at = net_ms();
    for (int k = 0; k < NET_UPLINKS; k++) { probe[k].sock = -1; slot[k].link.internet = -1; }
    route_to(NULL);     // from now on esp_netif leaves the default route to us
    // 6 KB: the log's line buffer alone takes 400 bytes, printf more
    return xTaskCreateWithCaps(check_task, "sg_check", 6144, NULL, 5, &task, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}
