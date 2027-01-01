// GET map: everything the page needs to draw the network, in pieces. The boards' lists of devices go out as the text they came in: up to
// 100 KB each, so never as cJSON. What belongs together is worked out in the browser (page/map.js).
#include <stdio.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "web_int.h"

#define WATCH_S 20              // the page asks every 5 s while the map is open

typedef struct {
    segap_plan_t *plan;         // NULL = none yet
    segap_segment_t *seg;
    segap_uplink_t *up;
    segap_usb_board_t *board;
    segap_client_t *client;
    segap_port_t port[3];
    size_t segs, ups, boards, clients, ports;
} all_t;

static void text(cJSON *o, const char *key, const char *v) { if (v && *v) cJSON_AddStringToObject(o, key, v); else cJSON_AddNullToObject(o, key); }
static void address(cJSON *o, const char *key, esp_ip4_addr_t ip) {
    char t[16];
    snprintf(t, sizeof t, IPSTR, IP2STR(&ip));
    text(o, key, ip.addr ? t : NULL);
}
static void mac_text(cJSON *o, const char *key, const uint8_t m[6]) {
    char t[18];
    snprintf(t, sizeof t, "%02x:%02x:%02x:%02x:%02x:%02x", m[0], m[1], m[2], m[3], m[4], m[5]);
    cJSON_AddStringToObject(o, key, t);
}

static void add_rtt(cJSON *o, esp_ip4_addr_t ip) {
    uint16_t ms = 0;
    uint8_t loss = 0;
    bool known = ip.addr && segap_net_rtt(ip, &ms, &loss);
    if (known && loss < 100) cJSON_AddNumberToObject(o, "rttMs", ms); else cJSON_AddNullToObject(o, "rttMs");
    if (known) cJSON_AddNumberToObject(o, "loss", loss); else cJSON_AddNullToObject(o, "loss");
}

static bool collect(all_t *a) {
    memset(a, 0, sizeof *a);
    a->seg = heap_caps_calloc(SEGAP_SEGS, sizeof *a->seg, MALLOC_CAP_SPIRAM);
    a->up = heap_caps_calloc(SEGAP_UPLINKS, sizeof *a->up, MALLOC_CAP_SPIRAM);
    a->board = heap_caps_calloc(SEGAP_USB_BOARDS, sizeof *a->board, MALLOC_CAP_SPIRAM);
    a->client = heap_caps_calloc(SEGAP_CLIENTS, sizeof *a->client, MALLOC_CAP_SPIRAM);
    if (!a->seg || !a->up || !a->board || !a->client) return false;
    a->plan = segap_plan_get();
    a->segs = segap_net_segments(a->seg, SEGAP_SEGS);
    a->ups = segap_net_uplinks(a->up, SEGAP_UPLINKS);
    a->boards = segap_usb_boards(a->board, SEGAP_USB_BOARDS);
    a->clients = segap_net_clients(a->client, SEGAP_CLIENTS);
    a->ports = segap_net_ports(a->port, 3);
    return true;
}

static void release(all_t *a) {
    if (a->plan) segap_plan_free(a->plan);
    free(a->seg);
    free(a->up);
    free(a->board);
    free(a->client);
}

// ---------------------------------------------------------------- this device

static void add_if(cJSON *ifs, const char *name, const char *role, bool up) {
    cJSON *x = cJSON_CreateArray();
    cJSON_AddItemToArray(x, cJSON_CreateString(name));
    cJSON_AddItemToArray(x, cJSON_CreateString(role));
    cJSON_AddItemToArray(x, cJSON_CreateBool(up));
    cJSON_AddItemToArray(ifs, x);
}

static void add_me(cJSON *o, const all_t *a) {
    segap_agent_status_t *g = heap_caps_calloc(1, sizeof *g, MALLOC_CAP_SPIRAM);
    if (g) segap_agent_status(g);
    cJSON *me = cJSON_AddObjectToObject(o, "me");
    cJSON_AddStringToObject(me, "name", g && g->device_name[0] ? g->device_name : segap_ident()->hostname);
    free(g);
    esp_ip4_addr_t ip = { 0 };
    for (size_t i = 0; i < a->segs && !ip.addr; i++) if (a->seg[i].up && !strchr(a->seg[i].on, ':')) ip = a->seg[i].ip;     // not a board's own address
    for (size_t i = 0; i < a->ups && !ip.addr; i++) if (a->up[i].current) ip = a->up[i].ip;
    address(me, "ip", ip);
    cJSON_AddNumberToObject(me, "uptimeS", web_now_ms() / 1000);
    cJSON *gps = segap_gps_status();
    if (!gps || !cJSON_AddItemToObject(me, "gps", gps)) { cJSON_Delete(gps); cJSON_AddNullToObject(me, "gps"); }
    cJSON *ifs = cJSON_AddArrayToObject(me, "ifs");
    bool ap = false, sta = false, up = false;
    for (size_t i = 0; i < a->segs; i++) if (!strcmp(a->seg[i].on, "radio0")) { ap = true; up |= a->seg[i].up; }
    for (size_t i = 0; i < a->ups; i++) if (!strcmp(a->up[i].name, "wifi")) { sta = true; up |= a->up[i].up; }
    if (ap || sta) add_if(ifs, "wifi", ap && sta ? "apsta" : ap ? "ap" : "sta", up);
    for (size_t i = 0; i < a->ports; i++) {
        const segap_port_t *p = &a->port[i];
        if (p->role != SEGAP_ROLE_OFF) add_if(ifs, p->name, p->role == SEGAP_ROLE_WAN ? "wan" : "lan", p->up);
    }
}

// ---------------------------------------------------------------- networks and their devices

static void add_networks(cJSON *o, const all_t *a) {
    cJSON *list = cJSON_AddArrayToObject(o, "networks");
    const segap_plan_t *p = a->plan;
    for (int i = 0; p && i < p->n_net; i++) {
        cJSON *x = cJSON_CreateObject();
        cJSON_AddStringToObject(x, "id", p->net[i].id);
        cJSON_AddStringToObject(x, "name", p->net[i].name);
        esp_ip4_addr_t gateway = { 0 };
        for (int s = p->n_seg - 1; s >= 0; s--) if (p->seg[s].net == i && (p->seg[s].first || !gateway.addr)) gateway = p->seg[s].ip;
        address(x, "gateway", gateway);
        cJSON *on = cJSON_AddArrayToObject(x, "on");
        for (int s = 0; s < p->n_seg; s++) if (p->seg[s].net == i) cJSON_AddItemToArray(on, cJSON_CreateString(p->seg[s].name));
        cJSON_AddItemToArray(list, x);
    }
}

static void add_clients(cJSON *o, const all_t *a) {
    cJSON *list = cJSON_AddArrayToObject(o, "clients");
    for (size_t i = 0; i < a->clients; i++) {
        const segap_client_t *c = &a->client[i];
        const char *band = NULL;
        for (size_t s = 0; s < a->segs; s++) if (!strcmp(c->on, "radio0") && !strcmp(a->seg[s].on, "radio0")) band = a->seg[s].band5 ? "5g" : "2g";
        cJSON *x = cJSON_CreateObject();
        mac_text(x, "mac", c->mac);
        address(x, "ip", c->ip);
        cJSON_AddStringToObject(x, "host", c->hostname);
        cJSON_AddStringToObject(x, "on", c->on);
        text(x, "net", c->net_id);
        if (c->rssi) cJSON_AddNumberToObject(x, "rssi", c->rssi); else cJSON_AddNullToObject(x, "rssi");
        text(x, "band", band);
        add_rtt(x, c->ip);
        cJSON_AddNumberToObject(x, "ageS", 0);
        cJSON_AddNumberToObject(x, "connectedS", c->connected_s);
        cJSON_AddNumberToObject(x, "rx", (double)c->rx);
        cJSON_AddNumberToObject(x, "tx", (double)c->tx);
        cJSON_AddItemToArray(list, x);
    }
}

// ---------------------------------------------------------------- boards

static void add_job(cJSON *o, const all_t *a, const segap_usb_board_t *b) {
    static const char *const states[] = { "down", "checking", "standby", "active", "failed", "refused" };
    int l = a->plan ? segap_plan_link_by_serial(a->plan, b->serial) : -1;
    const segap_plan_link_t *link = l < 0 ? NULL : &a->plan->link[l];
    const char *role = !link || !link->enabled ? "off" : !link->router ? "lan" : link->source ? "wan" : "off", *state = NULL;
    char name[SEGAP_NAME];
    snprintf(name, sizeof name, "usb:%s", b->link_id);
    for (size_t i = 0; i < a->ups; i++) if (b->link_id[0] && !strcmp(a->up[i].name, name) && a->up[i].state <= SEGAP_UP_REFUSED) state = states[a->up[i].state];
    cJSON_AddStringToObject(o, "role", role);
    text(o, "uplink", state);
}

static void add_radios(cJSON *o, const all_t *a, const segap_usb_board_t *b) {
    cJSON *list = cJSON_AddArrayToObject(o, "on");
    for (size_t i = 0; i < a->segs; i++) {
        const char *id = strchr(a->seg[i].on, ':');
        if (!id || !b->link_id[0] || strcmp(id + 1, b->link_id)) continue;
        cJSON *x = cJSON_CreateObject();
        cJSON_AddStringToObject(x, "on", a->seg[i].on);
        cJSON_AddStringToObject(x, "net", a->seg[i].net_id);
        cJSON_AddNumberToObject(x, "channel", a->seg[i].channel);
        cJSON_AddBoolToObject(x, "up", a->seg[i].up);
        cJSON_AddItemToArray(list, x);
    }
}

static cJSON *board_json(const all_t *a, const segap_usb_board_t *b) {
    static const char *const states[] = { "STARTING", "READY", "NO_LEASE", "CONSOLE", "BUSY", "OFF", "ERROR" };    // as in the status
    cJSON *o = cJSON_CreateObject();
    uint8_t own[6];
    uint32_t age = 0;
    cJSON_AddStringToObject(o, "serial", b->serial);
    text(o, "linkId", b->link_id);
    cJSON_AddStringToObject(o, "name", b->name);
    address(o, "ip", b->ip);
    cJSON_AddStringToObject(o, "state", (size_t)b->state < sizeof states / sizeof *states ? states[b->state] : "");
    text(o, "error", b->error);
    add_job(o, a, b);
    esp_netif_t *netif = segap_usb_netif(b->serial);
    if (netif && esp_netif_get_mac(netif, own) == ESP_OK) mac_text(o, "ownMac", own); else cJSON_AddNullToObject(o, "ownMac");
    add_rtt(o, b->ip);
    char *status = segap_usb_board_text(b->serial, SEGAP_BOARD_STATUS, NULL, &age);
    if (status) cJSON_AddNumberToObject(o, "statusAgeS", age / 1000); else cJSON_AddNullToObject(o, "statusAgeS");
    free(status);
    cJSON *halow = cJSON_AddObjectToObject(o, "halow");
    text(halow, "mode", b->halow);
    cJSON_AddBoolToObject(halow, "up", b->halow_up);
    cJSON_AddNumberToObject(halow, "khz", b->halow_khz);
    cJSON_AddNumberToObject(halow, "rssi", b->halow_rssi);
    add_radios(o, a, b);
    return o;
}

static esp_err_t send(httpd_req_t *r, const char *s) { return httpd_resp_send_chunk(r, s, (ssize_t)strlen(s)); }

// The object without its last brace, so that something can follow
static esp_err_t send_open(httpd_req_t *r, cJSON *o) {
    char *t = cJSON_PrintUnformatted(o);
    cJSON_Delete(o);
    size_t n = t ? strlen(t) : 0;
    esp_err_t e = n > 2 ? httpd_resp_send_chunk(r, t, (ssize_t)n - 1) : ESP_FAIL;
    cJSON_free(t);
    return e;
}

static esp_err_t send_board(httpd_req_t *r, const all_t *a, const segap_usb_board_t *b) {
    char part[64];
    size_t n = 0;
    uint32_t age = 0;
    esp_err_t e = send_open(r, board_json(a, b));
    char *list = segap_usb_board_text(b->serial, SEGAP_BOARD_CLIENTS, &n, &age);
    // Cut off or broken it would break the whole answer
    bool good = list && list[strspn(list, " \t\r\n")] == '{' && web_json_ok(list, n, 16);
    if (good) snprintf(part, sizeof part, ",\"clientsAgeS\":%lu,\"clients\":", (unsigned long)(age / 1000));
    else strcpy(part, ",\"clientsAgeS\":null,\"clients\":null");
    if (e == ESP_OK) e = send(r, part);
    if (e == ESP_OK && good) e = httpd_resp_send_chunk(r, list, (ssize_t)n);
    free(list);
    return e == ESP_OK ? send(r, "}") : e;
}

esp_err_t web_get_map(httpd_req_t *r) {
    char watch[4];
    if (web_query(r, "watch", watch, sizeof watch) && !strcmp(watch, "1")) {
        segap_usb_watch(WATCH_S);
        segap_net_watch_pings(WATCH_S);
    }
    all_t *a = heap_caps_calloc(1, sizeof *a, MALLOC_CAP_SPIRAM);
    if (!a || !collect(a)) {
        if (a) release(a);
        free(a);
        return web_json(r, NULL);
    }
    cJSON *o = cJSON_CreateObject();
    const char *current = NULL;
    for (size_t i = 0; i < a->ups; i++) if (a->up[i].current) current = a->up[i].name;
    add_me(o, a);
    text(o, "uplink", current);
    add_networks(o, a);
    add_clients(o, a);
    web_head(r, 200);
    httpd_resp_set_type(r, HTTPD_TYPE_JSON);
    esp_err_t e = send_open(r, o);
    if (e == ESP_OK) e = send(r, ",\"boards\":[");
    for (size_t i = 0; i < a->boards && e == ESP_OK; i++) {
        if (i) e = send(r, ",");
        if (e == ESP_OK) e = send_board(r, a, &a->board[i]);
    }
    if (e == ESP_OK) e = send(r, "]}");
    release(a);
    free(a);
    return e == ESP_OK ? httpd_resp_send_chunk(r, NULL, 0) : ESP_FAIL;      // broken off: the browser sees that it isn't complete
}
