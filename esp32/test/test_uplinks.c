// segap_net's uplink.c, probe.c and net.c as a whole, with IDF's own lwIP (raw sockets, routing of pings) and pretended networks that
// answer pings or don't. One thread; the clock runs from one wake of the task to the next. test/run.sh uplinks
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
#include "uplink.c"
#include "lwip/init.h"
#include "lwip/inet_chksum.h"
#include "lwip/ip.h"
#include "lwip/raw.h"

#define A(a, b, c, d) ((uint32_t)(a) << 24 | (b) << 16 | (c) << 8 | (d))

// ---------------------------------------------------------------- clock, FreeRTOS

static int64_t clock_ms = 1;
int64_t esp_timer_get_time(void) { return clock_ms * 1000; }
u32_t sys_now(void) { return (u32_t)clock_ms; }
uint32_t esp_random(void) { return (uint32_t)rand(); }
static int locks;
static bool woken;
SemaphoreHandle_t xSemaphoreCreateMutexStatic(StaticSemaphore_t *s) { s->taken = 0; return s; }
int xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms) { (void)ms; assert(!s->taken); s->taken = 1; locks++; return pdTRUE; }
void xSemaphoreGive(SemaphoreHandle_t s) { assert(s->taken); s->taken = 0; locks--; }
void xTaskNotifyGive(TaskHandle_t t) { assert(t); woken = true; }
uint32_t ulTaskNotifyTake(int clear, uint32_t ms) { (void)clear; (void)ms; abort(); }
int xTaskCreateWithCaps(void (*fn)(void *), const char *n, uint32_t s, void *a, int p, TaskHandle_t *out, int c) { (void)fn; (void)n; (void)s; (void)a; (void)p; (void)c; *out = &woken; return pdPASS; }
err_t tcpip_try_callback(void (*fn)(void *), void *arg) { fn(arg); return ERR_OK; }

// ---------------------------------------------------------------- interfaces and what lies behind them

struct esp_netif_obj {
    struct netif nif;
    char key[16];
    esp_netif_ip_info_t ip;
    uint32_t dns[3];
    bool gateway, internet, second_only;    // what answers; second_only: 8.8.8.8 but not 1.1.1.1
    int rtt, pings, registered;
    esp_netif_t *next;
};
static esp_netif_t *all, *default_netif, wifi, usb0, usb1, port, lan, board_link;
static uint32_t dns_now;
static struct { esp_netif_t *n; uint8_t d[60]; int64_t at; } flying[64];

static err_t wire(struct netif *i, struct pbuf *p) {
    esp_netif_t *n = i->state;
    uint8_t d[60];
    assert(p->tot_len == 60 && pbuf_copy_partial(p, d, 60, 0) == 60);
    assert(inet_chksum(d, 20) == 0 && inet_chksum(d + 20, 40) == 0 && d[9] == 1 && d[20] == 8);
    uint32_t to = A(d[16], d[17], d[18], d[19]), id = (uint32_t)(d[24] << 8 | d[25]);
    assert(A(d[12], d[13], d[14], d[15]) == lwip_ntohl(n->ip.ip.addr) && id >= 1 && id <= 9999);
    n->pings++;
    bool near = ((to ^ lwip_ntohl(n->ip.ip.addr)) & lwip_ntohl(n->ip.netmask.addr)) == 0;
    if (near ? !n->gateway : !n->internet || (n->second_only && to == A(1, 1, 1, 1))) return ERR_OK;
    int k = 0;
    while (flying[k].n) k++;
    memcpy(flying[k].d, d, 60);
    memcpy(flying[k].d + 12, d + 16, 4);
    memcpy(flying[k].d + 16, d + 12, 4);
    d[20] = flying[k].d[20] = 0;
    memset(flying[k].d + 22, 0, 2);
    memset(flying[k].d + 10, 0, 2);
    uint16_t c = inet_chksum(flying[k].d + 20, 40);
    memcpy(flying[k].d + 22, &c, 2);
    c = inet_chksum(flying[k].d, 20);
    memcpy(flying[k].d + 10, &c, 2);
    flying[k].at = clock_ms + n->rtt;
    flying[k].n = n;
    return ERR_OK;
}

static void deliver(esp_netif_t *n, const uint8_t *d) {
    struct pbuf *p = pbuf_alloc(PBUF_LINK, 60, PBUF_RAM);
    memcpy(p->payload, d, 60);
    assert(n->nif.input(p, &n->nif) == ERR_OK);
}

static err_t to_wire(struct netif *i, struct pbuf *p, const ip4_addr_t *to) { (void)to; return i->linkoutput(i, p); }
static err_t init(struct netif *i) { i->name[0] = 't'; i->name[1] = '0'; i->output = to_wire; i->linkoutput = wire; i->mtu = 1500; i->flags = NETIF_FLAG_LINK_UP; return ERR_OK; }

static void address(esp_netif_t *n, uint32_t ip, int prefix, uint32_t gw) {
    n->ip = (esp_netif_ip_info_t){ { lwip_htonl(ip) }, { lwip_htonl(ip ? net_mask(prefix) : 0) }, { lwip_htonl(gw) } };
    ip4_addr_t a = { n->ip.ip.addr }, m = { n->ip.netmask.addr }, g = { n->ip.gw.addr };
    netif_set_addr(&n->nif, &a, &m, &g);
}

static void make(esp_netif_t *n, const char *key) {
    strcpy(n->key, key);
    assert(netif_add(&n->nif, NULL, NULL, NULL, n, init, ip_input));
    netif_set_up(&n->nif);
    n->rtt = 30;
    n->next = all;
    all = n;
}

esp_err_t esp_netif_tcpip_exec(esp_netif_callback_fn fn, void *ctx) { assert(!locks); return fn(ctx); }
esp_err_t esp_netif_get_ip_info(esp_netif_t *n, esp_netif_ip_info_t *out) { *out = n->ip; return ESP_OK; }
esp_err_t esp_netif_get_dns_info(esp_netif_t *n, esp_netif_dns_type_t t, esp_netif_dns_info_t *o) { memset(o, 0, sizeof *o); o->ip.u_addr.ip4.addr = n ? n->dns[t] : t ? 0 : dns_now; return ESP_OK; }
esp_err_t esp_netif_set_dns_info(esp_netif_t *n, esp_netif_dns_type_t t, esp_netif_dns_info_t *i) { n->dns[t] = i->ip.u_addr.ip4.addr; return ESP_OK; }
esp_err_t esp_netif_set_default_netif(esp_netif_t *n) { assert(!locks); default_netif = n; dns_now = n->dns[0]; return ESP_OK; }
esp_err_t esp_netif_get_netif_impl_name(esp_netif_t *n, char *name) { sprintf(name, "%c%c%d", n->nif.name[0], n->nif.name[1], n->nif.num); return ESP_OK; }
const char *esp_netif_get_ifkey(esp_netif_t *n) { return n->key; }
esp_netif_t *esp_netif_next_unsafe(esp_netif_t *n) { return n ? n->next : all; }
bool esp_netif_is_netif_up(esp_netif_t *n) { return netif_is_up(&n->nif); }
void *esp_netif_get_netif_impl(esp_netif_t *n) { return &n->nif; }
char *esp_ip4addr_ntoa(const esp_ip4_addr_t *a, char *out, int size) { snprintf(out, (size_t)size, IPSTR, IP2STR(a)); return out; }
esp_err_t mdns_register_netif(esp_netif_t *n) { assert(!locks); return n->registered++ ? ESP_ERR_INVALID_STATE : ESP_OK; }
esp_err_t mdns_netif_action(esp_netif_t *n, int what) { (void)what; assert(n->registered); return ESP_OK; }

// ---------------------------------------------------------------- the rest of SegAP

static char events[256], moved[64], logged[4096];
static int looks, lost_calls, lwip_seen, clients_radio0, clients_board;
static esp_netif_t *lost_last;
static net_fwd_up_t fwd[SEGAP_UPLINKS];
static int n_fwd, fwd_current;
static const char *only;            // safe mode: what is allowed
static segap_ap_state_t ap_state;
static uint32_t ap_ip;
static bool port_is_lan;
static const segap_board_t board = { .radio = true, .usb_host = true, .eth = { .address = -1 } };

void segap_log(esp_log_level_t l, const char *tag, const char *f, ...) {
    (void)l; (void)tag;
    assert(!locks);
    va_list v;
    va_start(v, f);
    size_t n = strlen(logged);
    if (n > 3500) n = 0;
    n += (size_t)vsnprintf(logged + n, sizeof logged - n - 1, f, v);
    strcpy(logged + n, "\n");
    va_end(v);
}
esp_err_t segap_fail(segap_why_t *why, esp_err_t e, const char *f, ...) {
    va_list v;
    va_start(v, f);
    if (why) vsnprintf(why->text, sizeof why->text, f, v);
    va_end(v);
    return e;
}
void segap_emit(segap_event_t id, const char *text, uint32_t flags, bool local) {
    (void)flags; (void)local;
    assert(!locks);
    snprintf(events + strlen(events), sizeof events - strlen(events), "%s%s ", id == SEGAP_EVENT_ONLINE ? "+" : id == SEGAP_EVENT_OFFLINE ? "-" : ">", text ? text : "");
}
const segap_board_t *segap_board(void) { return &board; }
bool segap_safe_allows(const char *part) { return !only || !strcmp(only, part); }
segap_safe_t segap_safe_mode(void) { return only ? SEGAP_SAFE_1 : SEGAP_SAFE_NO; }
int segap_watch_add(const char *t, uint32_t s) { (void)t; (void)s; return 3; }
void segap_alive(int n) { (void)n; }
void segap_busy(int n, uint32_t seconds) { (void)n; lwip_seen += seconds == UINT32_MAX; }
void segap_plan_move(const char *on, const char *id) { assert(!locks); snprintf(moved, sizeof moved, "%s %s", on, id); }
void net_post(net_msg_kind_t k, int id, int v) { (void)k; (void)id; (void)v; looks++; }
void net_fwd_uplinks(const net_fwd_up_t *l, int n, int cur) { assert(!locks); memcpy(fwd, l, sizeof fwd); n_fwd = n; fwd_current = cur; }
void net_fwd_lost(esp_netif_t *n) { assert(!locks); lost_calls++; lost_last = n; }
void net_clock_tick(bool up) { (void)up; }
void net_ports_tick(int64_t now) { (void)now; }
void net_memory_start(void) { }
void segap_lwip_hooks_start(void) { }
void net_ap_start(void) { }
esp_err_t net_ports_start(void) { return ESP_OK; }
esp_err_t net_wifi_start(void) { return segap_net_uplink_add("wifi", "Wi-Fi", &wifi); }
esp_netif_t *net_sta(void) { return &wifi; }
void segap_net_hotspot(segap_hotspot_t *h) { memset(h, 0, sizeof *h); h->state = ap_state; h->ip.addr = lwip_htonl(ap_ip); h->mask.addr = lwip_htonl(0xFFFFFF00u); strcpy(h->group_id, "g1"); }
size_t segap_net_ports(segap_port_t *o, size_t max) {
    assert(max == 3);
    if (!port_is_lan) return 0;
    *o = (segap_port_t){ .name = "eth", .present = true, .up = true, .role = SEGAP_ROLE_LAN, .ip.addr = lwip_htonl(A(10, 7, 0, 1)), .mask.addr = lwip_htonl(0xFFFFFF00u), .net_id = "g2" };
    return 1;
}
size_t segap_net_clients(segap_client_t *o, size_t max) {
    assert(!locks && max == SEGAP_CLIENTS);
    for (int i = 0; i < clients_radio0; i++) { o[i].ip.addr = lwip_htonl(A(10, 192, 8, 10 + i)); strcpy(o[i].on, "radio0"); strcpy(o[i].net_id, "g1"); }
    return (size_t)clients_radio0;
}
size_t segap_net_segments(segap_segment_t *o, size_t max) { (void)max; strcpy(o->on, "wifi:u2"); strcpy(o->net_id, "g1"); o->clients = (uint8_t)clients_board; return 1; }
size_t segap_usb_boards(segap_usb_board_t *o, size_t max) { assert(max == 4); o->up = true; o->ip.addr = lwip_htonl(A(10, 48, 1, 2)); strcpy(o->serial, "0E5EA1000002"); return 1; }
esp_netif_t *segap_usb_netif(const char *s) { assert(!strcmp(s, "0E5EA1000002")); return &board_link; }

// ---------------------------------------------------------------- time passes

static void run(int64_t ms) {
    int64_t end = clock_ms + ms, next = clock_ms;
    while (clock_ms < end) {
        for (int i = 0; i < 64; i++) if (flying[i].n && flying[i].at <= clock_ms) { esp_netif_t *n = flying[i].n; flying[i].n = NULL; deliver(n, flying[i].d); }
        if (woken || clock_ms >= next) {
            woken = false;
            next = step(clock_ms);
            assert(!locks && next <= clock_ms + 1000);
            if (next < clock_ms + 10) next = clock_ms + 10;
        }
        clock_ms++;
    }
}

static segap_uplink_t look(const char *name) {
    segap_uplink_t u[SEGAP_UPLINKS];
    size_t n = segap_net_uplinks(u, SEGAP_UPLINKS);
    for (size_t i = 0; i < n; i++) if (!strcmp(u[i].name, name)) return u[i];
    return (segap_uplink_t){ .metric = -1 };
}
static const char *now_on(void) { static segap_uplink_t u; return segap_net_current(&u) ? u.name : ""; }
#define ON(name) assert(!strcmp(now_on(), name))
#define EVENTS(text) do { if (strcmp(events, text)) { printf("events: %s\n", events); assert(0); } events[0] = 0; } while (0)
#define SAYS(name, text) do { segap_uplink_t x_ = look(name); if (!strstr(x_.problem, text)) { printf("%s: \"%s\"\n", name, x_.problem); assert(0); } } while (0)

static segap_plan_t plan;
static void plan_make(const char *first, ...) {
    va_list v;
    va_start(v, first);
    plan.n_uplink = 0;
    for (const char *s = first; s; s = va_arg(v, const char *)) strcpy(plan.uplink[plan.n_uplink++].name, s);
    va_end(v);
    net_uplink_plan(&plan);
}

static void up(esp_netif_t *n, uint32_t ip, int prefix, uint32_t gw) {
    n->gateway = n->internet = true;
    address(n, ip, prefix, gw);
    segap_net_uplink_update(n, true, NULL);
}

// ---------------------------------------------------------------- tests

static void test_start(void) {
    make(&wifi, "WIFI_STA_DEF"); make(&usb0, "USB0"); make(&usb1, "USB1"); make(&port, "ETH_WAN"); make(&lan, "WIFI_AP_DEF"); make(&board_link, "USB2");
    lan.gateway = board_link.gateway = true;
    assert(segap_net_start() == ESP_OK && default_netif == &wifi);
    run(2000);
    segap_uplink_t u[SEGAP_UPLINKS];
    assert(segap_net_uplinks(u, SEGAP_UPLINKS) == 2);           // no Ethernet on this board; "usb" isn't there, but could be
    assert(!strcmp(u[1].name, "wifi") && u[1].state == SEGAP_UP_DOWN && u[1].internet == -1 && !segap_net_current(NULL));
    SAYS("wifi", "Not connected");
    plan.n_link = 2;
    strcpy(plan.link[0].id, "u1"); strcpy(plan.link[0].name, "XIAO");
    strcpy(plan.link[1].id, "u2"); strcpy(plan.link[1].name, "RC32 A");
    plan.failback_s = 60;
    plan_make("usb:u1", "usb:u2", "wifi", NULL);
    run(100);
    assert(segap_net_uplinks(u, SEGAP_UPLINKS) == 3 && !strcmp(u[0].label, "XIAO") && u[0].metric == 10 && u[2].metric == 30);
    SAYS("usb:u1", "The board is not plugged in");

    net_uplink_wifi("Office", -60);
    wifi.dns[0] = lwip_htonl(A(192, 168, 1, 1));
    up(&wifi, A(192, 168, 1, 7), 24, A(192, 168, 1, 1));
    run(1);
    assert(look("wifi").state == SEGAP_UP_CHECKING && look("wifi").current);
    run(200);
    ON("wifi");
    segap_uplink_t w = look("wifi");
    assert(w.state == SEGAP_UP_ACTIVE && w.rtt_ms >= 30 && w.rtt_ms < 40 && w.since_s == 0 && w.rssi == -60 && !strcmp(w.ssid, "Office") && !w.problem[0] && w.device[0] == 't');
    EVENTS(">wifi +wifi ");
    assert(default_netif == &wifi && dns_now == wifi.dns[0] && wifi.dns[2] == lwip_htonl(A(8, 8, 8, 8)) && n_fwd == 1 && fwd_current == 0 && fwd[0].internet && fwd[0].netif == &wifi);
    esp_ip4_addr_t d[2];
    segap_net_dns(d);
    assert(d[0].addr == wifi.dns[0]);
    dns_now = 0;                                                // esp_netif forgot it
    run(1100);
    assert(dns_now == wifi.dns[0]);

    assert(segap_net_uplink_add("usb:u1", "XIAO", &usb0) == ESP_OK && segap_net_uplink_add("usb:u2", "RC32 A", &usb1) == ESP_OK);
    SAYS("usb:u2", "Not connected");
    segap_net_uplink_update(&usb0, false, "The board gives no address");
    SAYS("usb:u1", "The board gives no address");
    up(&usb0, A(192, 168, 180, 2), 24, A(192, 168, 180, 1));
    usb1.second_only = true;
    up(&usb1, A(192, 168, 181, 2), 24, A(192, 168, 181, 1));
    run(11000);
    ON("usb:u1");                                               // the first 90 s: at once, but 10 s apart doesn't count either
    EVENTS(">usb:u1 ");
    assert(look("usb:u2").state == SEGAP_UP_STANDBY && look("wifi").state == SEGAP_UP_STANDBY && n_fwd == 3 && fwd_current == 0);       // 8.8.8.8 alone is enough
    assert(net_uplink_find("usb") == &usb0 && net_uplink_find("usb.u2") == &usb1 && net_uplink_find("wifi") == &wifi && !net_uplink_find("eth"));
    usb1.second_only = false;
    bool other;
    assert(net_uplink_up(&other) && other);
    run(100000);
    assert(!lost_calls && look("usb:u1").rx > 1000 && look("usb:u1").tx >= look("usb:u1").rx && lwip_seen > 50);
}

static void test_failover(void) {
    usb0.internet = false;
    run(18000);
    ON("usb:u2");
    assert(look("usb:u1").state == SEGAP_UP_FAILED && lost_calls == 1 && lost_last == &usb0 && default_netif == &usb1);
    SAYS("usb:u1", "Its router 192.168.180.1 answers, but the internet doesn't");
    usb0.gateway = false;
    run(20000);
    SAYS("usb:u1", "not even from its router 192.168.180.1");
    usb0.gateway = usb0.internet = true;
    run(30000);
    ON("usb:u2");
    segap_uplink_t u = look("usb:u1");
    assert(u.state == SEGAP_UP_STANDBY && u.back_in_s > 20 && u.back_in_s <= 60);
    run(u.back_in_s * 1000 + 50);
    ON("usb:u1");
    EVENTS(">usb:u2 >usb:u1 ");
    assert(lost_calls == 1);                                    // the other one's connections stay where they are

    segap_net_uplink_update(&usb0, false, "The cable is out");  // the link: at once
    run(2);
    ON("usb:u2");
    assert(lost_calls == 2);
    address(&usb0, 0, 0, 0);
    run(1000);
    up(&usb0, A(192, 168, 180, 2), 24, A(192, 168, 180, 1));
    run(63000);
    ON("usb:u1");
    events[0] = 0;

    // alone and without internet: its connections wait, it may come back in time
    segap_net_uplink_update(&wifi, false, "Office is gone");
    segap_net_uplink_update(&usb1, false, NULL);
    run(1000);
    int had = lost_calls;
    usb0.internet = false;
    run(20000);
    assert(!segap_net_current(NULL) && look("usb:u1").current && look("usb:u1").state == SEGAP_UP_FAILED && lost_calls == had);
    EVENTS("-usb:u1 ");
    int64_t off, on;
    net_uplink_times(&off, &on);
    assert(off > 1000 && !on);
    up(&wifi, A(192, 168, 1, 7), 24, A(192, 168, 1, 1));
    run(500);
    ON("wifi");
    assert(lost_calls == had + 1 && lost_last == &usb0);
    usb0.internet = true;
    up(&usb1, A(192, 168, 181, 2), 24, A(192, 168, 181, 1));
    run(130000);
    ON("usb:u1");
    EVENTS(">wifi +wifi >usb:u2 >usb:u1 ");
}

static void test_user(void) {
    segap_why_t why;
    assert(segap_net_uplink_use("eth", &why) == ESP_ERR_NOT_FOUND && strstr(why.text, "eth is not an uplink"));
    assert(segap_net_uplink_use("wifi", &why) == ESP_OK);
    run(50);
    ON("wifi");
    assert(look("wifi").pinned && !look("usb:u1").pinned);
    run(200000);
    ON("wifi");
    assert(!look("usb:u1").back_in_s);

    assert(segap_net_uplink_fault("wifi", SEGAP_FAULT_INTERNET, 100, &why) == ESP_OK && segap_net_uplink_fault("nix", 1, 1, &why) == ESP_ERR_NOT_FOUND);
    run(20000);
    ON("usb:u1");
    SAYS("wifi", "A test makes it fail");
    assert(look("wifi").fault == SEGAP_FAULT_INTERNET && look("wifi").state == SEGAP_UP_FAILED && look("wifi").pinned);
    assert(segap_net_uplink_use("wifi", &why) == ESP_ERR_INVALID_STATE && strstr(why.text, "no internet"));
    run(110000);
    ON("wifi");                                                 // the test is over, and it is still the one the user wanted
    assert(!look("wifi").fault);
    assert(segap_net_uplink_use("auto", &why) == ESP_OK);
    run(50);
    ON("usb:u1");
    assert(segap_net_uplink_fault("usb:u1", SEGAP_FAULT_LINK, 0, &why) == ESP_OK);
    run(20);
    ON("usb:u2");
    assert(look("usb:u1").state == SEGAP_UP_DOWN && segap_net_uplink_use("usb:u1", &why) == ESP_ERR_INVALID_STATE && strstr(why.text, "XIAO is not connected"));
    run(290000); ON("usb:u2");
    run(80000); ON("usb:u1");                                   // 300 s, and a minute
    assert(segap_net_uplink_fault("usb:u1", SEGAP_FAULT_GATEWAY, 30, &why) == ESP_OK);
    run(20000);
    ON("usb:u2");
    segap_net_uplink_fault("usb:u1", SEGAP_FAULT_NONE, 0, NULL);

    plan_make("wifi", "usb:u2", NULL);                          // another order counts at once; what isn't named is no uplink
    uint32_t t = net_uplink_ask();
    assert(!net_uplink_asked(t));
    run(3);
    assert(net_uplink_asked(t) && look("usb:u1").metric == -1 && default_netif == &wifi);
    ON("wifi");

    plan.uplink[0].gateway_check = true;                        // a network that blocks ping to the internet
    wifi.internet = false;
    net_uplink_plan(&plan);
    run(60000);
    ON("wifi");
    wifi.gateway = false;
    run(20000);
    ON("usb:u2");
    SAYS("wifi", "Its router 192.168.1.1 doesn't answer");
    plan.uplink[0].gateway_check = false;
    wifi.gateway = wifi.internet = true;
    plan.failback_s = 0;                                        // never back by itself
    net_uplink_plan(&plan);
    run(300000);
    ON("usb:u2");
    assert(look("wifi").state == SEGAP_UP_STANDBY && !look("wifi").back_in_s);
    plan.failback_s = 60;
    plan_make("usb:u1", "usb:u2", "wifi", NULL);
    run(50);
    ON("usb:u1");                                               // not checked for minutes, and all the same without the minute

    // rounds only as often as asked for: in use 2 pings every 5 s, standby every 15 s
    usb0.pings = usb1.pings = 0;
    run(150000);
    assert(usb0.pings >= 58 && usb0.pings <= 62 && usb1.pings >= 18 && usb1.pings <= 22);
    plan.probe.every_s = 10;
    plan.probe.host[0].addr = lwip_htonl(A(9, 9, 9, 9));
    net_uplink_plan(&plan);
    usb0.pings = 0;
    run(150000);
    assert(usb0.pings >= 28 && usb0.pings <= 33);
    memset(&plan.probe, 0, sizeof plan.probe);
    net_uplink_plan(&plan);
}

static void test_boards(void) {
    lost_calls = 0;
    assert(segap_net_uplink_add("usb:u1", "XIAO", &port) == ESP_OK);           // the same board on another interface
    run(20);
    ON("usb:u2");
    assert(lost_calls == 1 && lost_last == &usb0 && look("usb:u1").state == SEGAP_UP_DOWN);
    segap_net_uplink_remove(&port);
    assert(segap_net_uplink_add("usb:u1", "XIAO", &usb0) == ESP_OK);
    segap_net_uplink_update(&usb0, true, NULL);
    run(70000);
    ON("usb:u1");
    assert(segap_net_uplink_add("usb:u9", "New", &usb0) == ESP_OK);            // another board there: not in the order
    run(20);
    ON("usb:u2");
    assert(look("usb:u1").state == SEGAP_UP_DOWN);
    segap_net_uplink_remove(&usb0);
    assert(segap_net_uplink_add("usb:u1", "XIAO", &usb0) == ESP_OK);           // removed and back before anybody looked
    segap_net_uplink_update(&usb0, true, NULL);
    run(70000);
    ON("usb:u1");
    segap_net_uplink_remove(&usb0);
    run(20);
    ON("usb:u2");
    assert(!net_uplink_find("usb:u1") && net_uplink_find("usb") == &usb1);
    segap_net_uplink_add("usb:u1", "XIAO", &usb0);
    segap_net_uplink_update(&usb0, true, NULL);
    run(70000);
    ON("usb:u1");

    static esp_netif_t many[NET_SLOTS];
    int fit = 0;
    for (int i = 0; i < NET_SLOTS; i++) {
        char name[SEGAP_NAME], key[8];
        snprintf(name, sizeof name, "usb:m%d", i);
        snprintf(key, sizeof key, "USB9");
        make(&many[i], key);
        fit += segap_net_uplink_add(name, NULL, &many[i]) == ESP_OK;
    }
    assert(fit == NET_SLOTS - 3 && segap_net_uplink_add("usb:a_name_that_is_too_long", NULL, &port) == ESP_ERR_INVALID_ARG);
    for (int i = 0; i < NET_SLOTS; i++) segap_net_uplink_remove(&many[i]);
    run(2000);
    ON("usb:u1");
    only = "usb:u2";                                            // safe mode
    run(20000);
    ON("usb:u2");
    assert(look("usb:u1").state == SEGAP_UP_REFUSED);
    SAYS("wifi", "Safe mode");
    only = NULL;
    run(90000);
    ON("usb:u1");
}

static bool in_subnets(uint32_t ip) {
    net_subnet_t s[NET_SUBNETS];
    int n = net_subnets(s);
    assert(s[n - 1].ip == NET_TAILNET);
    for (int i = 0; i < n; i++) if (s[i].ip == ip) return true;
    return false;
}

static void test_addresses(void) {
    plan.n_net = 1;
    strcpy(plan.net[0].id, "g1");
    strcpy(plan.net[0].name, "Home");
    plan.n_seg = 2;
    plan.seg[0] = (segap_plan_seg_t){ .on = SEGAP_ON_RADIO0, .name = "radio0", .link = -1, .first = true, .ip.addr = lwip_htonl(A(10, 192, 8, 1)), .mask.addr = lwip_htonl(0xFFFFFF00u) };
    plan.seg[1] = (segap_plan_seg_t){ .on = SEGAP_ON_BOARD_WIFI, .name = "wifi:u2", .ip.addr = lwip_htonl(A(10, 49, 200, 193)), .mask.addr = lwip_htonl(0xFFFFFFC0u) };
    net_uplink_plan(&plan);
    address(&lan, A(10, 192, 8, 1), 24, 0);
    ap_state = SEGAP_AP_RUNNING;
    ap_ip = A(10, 192, 8, 1);
    clients_radio0 = 2;
    run(1500);
    assert(!in_subnets(A(10, 192, 8, 1)) && in_subnets(A(192, 168, 1, 7)));

    // an uplink comes with the addresses of a network that has devices, while another one works: refused, and the hotspot never hears of it
    address(&wifi, A(10, 192, 8, 77), 24, A(10, 192, 8, 254));
    run(1500);
    assert(look("wifi").state == SEGAP_UP_REFUSED && !in_subnets(A(10, 192, 8, 77)) && !net_uplink_find("wifi"));
    SAYS("wifi", "\"Home\", which has devices");
    clients_radio0 = 0;
    run(30000);
    assert(look("wifi").state == SEGAP_UP_REFUSED);             // they will come back
    segap_net_uplink_update(&usb1, false, NULL);
    usb0.internet = false;
    run(20000);
    ON("wifi");                                                 // the last way out: now the network has to go
    assert(in_subnets(A(10, 192, 8, 77)));
    ap_state = SEGAP_AP_STOPPED;
    usb0.internet = true;
    run(90000);
    ON("usb:u1");
    assert(look("wifi").state == SEGAP_UP_STANDBY && in_subnets(A(10, 192, 8, 77)));
    address(&wifi, A(192, 168, 1, 7), 24, A(192, 168, 1, 1));
    segap_net_uplink_update(&wifi, true, NULL);
    run(2000);

    // the same with a subnet that this device chose: it moves after 30 s, but only for an uplink in use
    moved[0] = 0;
    address(&wifi, A(10, 49, 200, 200), 24, A(10, 49, 200, 1));
    run(60000);
    assert(!moved[0] && look("wifi").state == SEGAP_UP_STANDBY);
    segap_net_uplink_use("wifi", NULL);
    run(29000);
    assert(!moved[0]);
    run(2000);
    assert(!strcmp(moved, "wifi:u2 g1"));
    moved[0] = 0;
    run(20000);
    assert(!moved[0]);                                          // once, and then again after 30 s
    plan.seg[1].ip.addr = lwip_htonl(A(10, 49, 199, 193));
    net_uplink_plan(&plan);
    run(60000);
    assert(!moved[0]);
    segap_net_uplink_use(NULL, NULL);
    strcpy(plan.net[0].uplink, "wifi");                         // in use because a network asks for it
    plan.seg[1].ip.addr = lwip_htonl(A(10, 49, 200, 193));
    net_uplink_plan(&plan);
    run(32000);
    ON("usb:u1");
    assert(moved[0]);

    // segap_net_clash()
    segap_why_t why;
#define CLASH(ip_, own) segap_net_clash((esp_ip4_addr_t){ lwip_htonl(ip_) }, (esp_ip4_addr_t){ lwip_htonl(0xFFFFFF00u) }, own, &why)
    assert(CLASH(A(192, 168, 180, 9), NULL) && strstr(why.text, "192.168.180.0/24") && strstr(why.text, "the uplink XIAO") && !CLASH(A(192, 168, 180, 9), &usb0));
    assert(CLASH(A(10, 49, 200, 9), NULL) && strstr(why.text, "the Wi-Fi uplink"));
    assert(CLASH(A(100, 100, 1, 1), NULL) && strstr(why.text, "Tailscale") && !CLASH(A(10, 192, 8, 9), NULL) && !CLASH(A(172, 16, 0, 1), NULL));
    ap_state = SEGAP_AP_RUNNING;
    assert(CLASH(A(10, 192, 8, 9), NULL) && strstr(why.text, "the network Home"));
    assert(!CLASH(A(10, 7, 0, 9), NULL));
    port_is_lan = true;
    assert(CLASH(A(10, 7, 0, 9), NULL));
}

static void test_map(void) {
    esp_ip4_addr_t phone = { lwip_htonl(A(10, 192, 8, 10)) }, second = { lwip_htonl(A(10, 192, 8, 11)) }, rc32 = { lwip_htonl(A(10, 48, 1, 2)) };
    uint16_t rtt = 0;
    uint8_t loss = 77;
    address(&board_link, A(10, 48, 1, 1), 24, 0);
    board_link.rtt = 4;
    lan.pings = 0;
    clients_radio0 = 2;
    run(20000);
    assert(!lan.pings && !segap_net_rtt(phone, &rtt, &loss));   // nobody looks
    segap_net_watch_pings(30);
    run(20000);
    assert(segap_net_rtt(phone, &rtt, &loss) && rtt >= 30 && rtt < 45 && loss == 0 && segap_net_rtt(second, NULL, NULL));
    assert(segap_net_rtt(rc32, &rtt, &loss) && rtt >= 4 && rtt < 15 && lan.pings >= 6 && lan.pings <= 10);
    lan.gateway = false;
    run(20000);
    assert(segap_net_rtt(phone, &rtt, &loss) && loss > 20 && loss < 80);
    int had = lan.pings;
    run(60000);
    assert(lan.pings == had);
    run(60000);
    assert(!segap_net_rtt(phone, &rtt, &loss));                 // too old
}

// Foreign packets, and answers that come too late or from the wrong side, change nothing.
static void test_strangers(void) {
    uint8_t d[60] = { 0x45, 0, 0, 60, 0, 0, 0, 0, 64, 1, 0, 0, 1, 1, 1, 1 };
    memcpy(d + 16, &usb0.ip.ip.addr, 4);
    usb0.internet = false;
    for (int i = 0; i < 20000; i++) {
        d[20] = rand() % 4 ? 0 : (uint8_t)rand();
        for (int k = 24; k < 28; k++) d[k] = (uint8_t)rand();
        d[24] &= 0x27;
        memset(d + 10, 0, 2);
        uint16_t c = inet_chksum(d, 20);
        memcpy(d + 10, &c, 2);
        memset(d + 22, 0, 2);
        c = inet_chksum(d + 20, 40);
        memcpy(d + 22, &c, 2);
        if (d[20] == 8) continue;       // lwIP would answer, which the wire doesn't expect
        deliver(&usb0, d);
        if (i % 1000 == 0) run(1000);
    }
    ON("wifi");
    usb0.internet = true;
}

int main(void) {
    setvbuf(stdout, NULL, _IONBF, 0);
    srand(7);
    lwip_init();
    test_start();
    test_failover();
    test_user();
    test_boards();
    test_addresses();
    test_map();
    test_strangers();
    printf("uplinks: all tests passed, %lld minutes of the board's time\n", (long long)(clock_ms / 60000));
}
