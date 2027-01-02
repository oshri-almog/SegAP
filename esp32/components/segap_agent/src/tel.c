// The telemetry: what the server's schemas (shared/src/protocol.ts, telSchema) take, from the contract's functions.
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "proto.h"
#include "text.h"
#include "updater.h"

#ifdef ESP_PLATFORM
#include "esp_heap_caps.h"
#include "esp_timer.h"
static uint32_t uptime_s(void) { return esp_timer_get_time() / 1000000; }
static size_t free_mb(void) { return heap_caps_get_free_size(MALLOC_CAP_SPIRAM) >> 20; }
#else
static uint32_t uptime_s(void) { return 60; }
static size_t free_mb(void) { return 20; }
#endif

const char *ag_hotspot_word(segap_ap_state_t s) {
    switch (s) {
    case SEGAP_AP_STOPPED: return "STOPPED";
    case SEGAP_AP_STARTING: return "STARTING";
    case SEGAP_AP_RUNNING: return "RUNNING";
    case SEGAP_AP_FAILED: return "FAILED";
    }
    return "UNKNOWN";
}

static double tenth(float v) { return floor(v * 10.0 + 0.5) / 10; }

static void add_ip(cJSON *o, const char *key, esp_ip4_addr_t ip) {
    char t[16];
    snprintf(t, sizeof t, IPSTR, IP2STR(&ip));
    ag_add_text(o, key, ip.addr ? t : NULL, 15);
}

// "10.192.47.193" and /26: "10.192.47.192/26"
static void add_cidr(cJSON *o, const char *key, esp_ip4_addr_t ip, esp_ip4_addr_t mask) {
    char t[20];
    esp_ip4_addr_t net = { ip.addr & mask.addr };
    snprintf(t, sizeof t, IPSTR "/%d", IP2STR(&net), __builtin_popcount(mask.addr));
    cJSON_AddStringToObject(o, key, t);
}

static void add_mac(cJSON *o, const char *key, const uint8_t m[6]) {
    char t[18];
    snprintf(t, sizeof t, "%02X:%02X:%02X:%02X:%02X:%02X", m[0], m[1], m[2], m[3], m[4], m[5]);
    cJSON_AddStringToObject(o, key, t);
}

static cJSON *engine(const segap_hotspot_t *h, const segap_uplink_t *current) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "state", ag_hotspot_word(h->state));
    cJSON_AddStringToObject(o, "backend", "esp32");
    ag_add_text(o, "profileId", h->profile_id, 64);
    ag_add_text(o, "ssid", h->ssid, 64);
    ag_add_int(o, "channel", h->channel, h->channel > 0);
    cJSON_AddStringToObject(o, "iface", "ap0");
    ag_add_text(o, "upstream", current ? current->device : NULL, 32);
    ag_add_text(o, "reason", h->reason, 400);
    return o;
}

static cJSON *clients(const segap_hotspot_t *h, int64_t now) {
    segap_client_t *c = ag_big_alloc(SEGAP_CLIENTS * sizeof *c);
    size_t n = c ? segap_net_clients(c, SEGAP_CLIENTS) : 0;
    cJSON *list = cJSON_CreateArray();
    for (size_t i = 0; i < n; i++) {
        cJSON *o = cJSON_CreateObject();
        add_mac(o, "mac", c[i].mac);
        ag_add_text(o, "groupId", c[i].net_id[0] ? c[i].net_id : h->group_id, 64);
        ag_add_text(o, "on", c[i].on, 32);
        add_ip(o, "ip", c[i].ip);
        ag_add_text(o, "hostname", c[i].hostname, 128);
        ag_add_int(o, "rssi", c[i].rssi, c[i].rssi != 0);
        ag_add_int(o, "connectedSince", (double)(now - c[i].connected_s * 1000LL), now > c[i].connected_s * 1000LL);
        cJSON_AddItemToArray(list, o);
    }
    free(c);
    return list;
}

// ---------------------------------------------------------------- positions

static bool want_live = true;       // what the server said last
void tel_live_places(bool wanted) { want_live = wanted; }

// How live positions leave this device: -1 not at all, 0 as they are, else rounded to a grid of so many metres.
static int places(const segap_plan_t *p) { return !want_live || !p || !p->gps.share ? -1 : p->gps.precision_m; }

static double grid(double v, double step) { return floor(floor(v / step + 0.5) * step * 1e6 + 0.5) / 1e6; }

// The position in o, when there is one
static void blur(cJSON *o, int m) {
    cJSON *lat = cJSON_GetObjectItemCaseSensitive(o, "lat"), *lon = cJSON_GetObjectItemCaseSensitive(o, "lon");
    if (m < 0 || !cJSON_IsNumber(lat) || !cJSON_IsNumber(lon)) {
        if (!m) return;
        cJSON_DeleteItemFromObjectCaseSensitive(o, "lat");
        cJSON_DeleteItemFromObjectCaseSensitive(o, "lon");
    } else if (m > 0) {
        double step = m / 111320.0, y = grid(fmin(fmax(lat->valuedouble, -90), 90), step), c = cos(y * 3.14159265358979 / 180);
        cJSON_SetNumberValue(lat, y);
        cJSON_SetNumberValue(lon, grid(lon->valuedouble, step / (c > 0.01 ? c : 0.01)));
    }
}

// In a board's own answer: its receiver's, the one this device gave it, and those of the units around it
static void blur_board(cJSON *raw, int m) {
    cJSON *gps = cJSON_GetObjectItemCaseSensitive(raw, "gps"), *u;
    blur(gps, m);
    blur(cJSON_GetObjectItemCaseSensitive(gps, "host"), m);
    cJSON_ArrayForEach(u, cJSON_GetObjectItemCaseSensitive(raw, "units")) blur(u, m);
}

static cJSON *location(const cJSON *cfg, int64_t now) {
    segap_location_t l = { 0 };
    bool any = segap_location_public(&l), fixed = !any || !strcmp(l.source, "fixed");
    if (!fixed && !want_live) any = false;
    if (!any) {                     // the set position is a setting, always told
        const cJSON *set = cJSON_GetObjectItemCaseSensitive(cfg, "location");
        const cJSON *lat = cJSON_GetObjectItemCaseSensitive(set, "lat"), *lon = cJSON_GetObjectItemCaseSensitive(set, "lon");
        if (!cJSON_IsNumber(lat) || !cJSON_IsNumber(lon)) return cJSON_CreateNull();
        l = (segap_location_t){ .lat = lat->valuedouble, .lon = lon->valuedouble };
        fixed = true;
    }
    if (!(l.lat >= -90 && l.lat <= 90) || !(l.lon >= -180 && l.lon <= 180)) return cJSON_CreateNull();
    cJSON *o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "lat", l.lat);
    cJSON_AddNumberToObject(o, "lon", l.lon);
    cJSON_AddStringToObject(o, "source", fixed ? "fixed" : l.source);
    if (fixed) return o;
    // the server drops a position whose time is far from the report's: without one it would take an old one for new
    int64_t time = l.time_ms > 0 ? l.time_ms : now - l.age_ms;
    ag_add_int(o, "time", (double)time, time > 0);
    ag_add_text_opt(o, "from", l.serial, 32);
    if (l.acc_m > 0) cJSON_AddNumberToObject(o, "accM", tenth(l.acc_m));
    if (l.has_alt) cJSON_AddNumberToObject(o, "altM", tenth(l.alt_m));
    if (l.speed_kmh >= 0) cJSON_AddNumberToObject(o, "speedKmh", tenth(l.speed_kmh));
    if (l.has_course) cJSON_AddNumberToObject(o, "courseDeg", tenth(l.course_deg));
    if (l.hdop > 0) cJSON_AddNumberToObject(o, "hdop", tenth(l.hdop));
    if (l.sats) cJSON_AddNumberToObject(o, "sats", l.sats);
    return o;
}

// The receiver on this device's own pins
cJSON *tel_gps(void) {
    cJSON *s = segap_gps_status(), *o = cJSON_CreateObject();
    const cJSON *sats = cJSON_GetObjectItemCaseSensitive(s, "sats");
    segap_location_t l = { 0 };
    bool own = segap_location(&l) && !strcmp(l.source, "gps");
    const char *state = ag_json_str(s, "state");
    ag_add_text(o, "state", *state ? state : "off", 16);
    if (own || cJSON_IsNumber(sats)) cJSON_AddNumberToObject(o, "sats", own ? l.sats : floor(sats->valuedouble));
    if (own && l.hdop > 0) cJSON_AddNumberToObject(o, "hdop", tenth(l.hdop));
    if (own) cJSON_AddNumberToObject(o, "fixAgeS", l.age_ms / 1000);
    ag_add_text_opt(o, "error", ag_json_str(s, "error"), 200);
    cJSON_Delete(s);
    return o;
}

// ---------------------------------------------------------------- sensors and switches

static cJSON *value_named(cJSON *values, const char *name) {
    cJSON *v;
    cJSON_ArrayForEach(v, values) if (!strcmp(ag_json_str(v, "name"), name)) return v;
    return NULL;
}

// Another SegAP nearby tells its position as the values "lat" and "lon": where it is, this device is too.
static void blur_values(cJSON *values, int m) {
    cJSON *v, *lat = cJSON_GetObjectItemCaseSensitive(value_named(values, "lat"), "value"), *lon = cJSON_GetObjectItemCaseSensitive(value_named(values, "lon"), "value");
    if (m > 0 && cJSON_IsNumber(lat) && cJSON_IsNumber(lon)) {
        cJSON *place = cJSON_CreateObject();
        cJSON_AddNumberToObject(place, "lat", lat->valuedouble);
        cJSON_AddNumberToObject(place, "lon", lon->valuedouble);
        blur(place, m);
        cJSON_SetNumberValue(lat, cJSON_GetObjectItemCaseSensitive(place, "lat")->valuedouble);
        cJSON_SetNumberValue(lon, cJSON_GetObjectItemCaseSensitive(place, "lon")->valuedouble);
        cJSON_Delete(place);
    } else while ((v = value_named(values, "lat")) || (v = value_named(values, "lon"))) cJSON_Delete(cJSON_DetachItemViaPointer(values, v));
}

cJSON *tel_things(size_t max, bool values) {
    cJSON *o = segap_things_json(max, values), *d;
    segap_plan_t *p = segap_plan_get();
    int m = places(p);
    segap_plan_free(p);
    cJSON_ArrayForEach(d, cJSON_GetObjectItemCaseSensitive(o, "devices")) {
        cJSON_DeleteItemFromObjectCaseSensitive(d, "raw");
        if (m) blur_values(cJSON_GetObjectItemCaseSensitive(d, "values"), m);
    }
    return o;
}

// NULL: no service and no device
static cJSON *things(bool watched) {
    cJSON *o = tel_things(watched ? 64 : 32, watched);
    cJSON_DeleteItemFromObjectCaseSensitive(o, "more");
    if (cJSON_GetArraySize(cJSON_GetObjectItemCaseSensitive(o, "services")) || cJSON_GetArraySize(cJSON_GetObjectItemCaseSensitive(o, "devices"))) return o;
    cJSON_Delete(o);
    return NULL;
}

// ---------------------------------------------------------------- HaLow boards

// The board's own JSON as it came, with its age. Anything but an object would make the whole report invalid.
static void add_raw(cJSON *o, const char *key, const char *at_key, const char *serial, segap_board_json_t what, int m, int64_t now) {
    uint32_t age = 0;
    cJSON *raw = segap_usb_board_json(serial, what, &age);
    bool ok = cJSON_IsObject(raw) && now >= age;
    if (!ok) {
        cJSON_Delete(raw);
        raw = cJSON_CreateNull();
    } else if (m) blur_board(raw, m);
    cJSON_AddItemToObject(o, key, raw);
    ag_add_int(o, at_key, (double)(now - age), ok);
}

static const char *board_error(const segap_usb_board_t *b) {
    if (b->error[0]) return b->error;
    switch (b->state) {
    case SEGAP_BOARD_STARTING: return "starting";
    case SEGAP_BOARD_NO_LEASE: return "no address from the board";
    case SEGAP_BOARD_CONSOLE: return "USB networking is off on the board";
    case SEGAP_BOARD_BUSY: return "its settings are being changed";
    case SEGAP_BOARD_OFF: return "switched off";
    case SEGAP_BOARD_READY: return b->up ? NULL : "the board doesn't answer";
    case SEGAP_BOARD_ERROR: break;
    }
    return "not working";
}

static cJSON *board(const cJSON *link, const segap_usb_board_t *b, int m, int64_t now) {
    static const char *const logins[] = { "ok", "unknown", "refused", "asked", "locked" };
    const char *id = ag_json_str(link, "id"), *serial = ag_json_str(link, "serial"), *mode = ag_json_str(link, "mode");
    cJSON *o = cJSON_CreateObject();
    const cJSON *enabled = cJSON_GetObjectItemCaseSensitive(link, "enabled");
    cJSON_AddStringToObject(o, "linkId", id);
    ag_add_text(o, "serial", serial, 64);
    ag_add_text(o, "name", ag_json_str(link, "name"), 80);
    ag_add_text(o, "mode", *mode ? mode : "RC32_ROUTER", 32);
    cJSON_AddBoolToObject(o, "enabled", !cJSON_IsFalse(enabled));
    cJSON_AddBoolToObject(o, "up", b && b->up);
    if (!b) {
        cJSON_AddStringToObject(o, "error", cJSON_IsFalse(enabled) ? "switched off" : "not plugged in");
        return o;
    }
    char iface[8] = "";
    esp_netif_t *netif = segap_usb_netif(serial);
    if (netif && esp_netif_get_netif_impl_name(netif, iface) != ESP_OK) iface[0] = 0;
    ag_add_text(o, "iface", iface, 32);
    add_ip(o, "ip", b->ip);
    add_ip(o, "phoneIp", b->own_ip);
    ag_add_text(o, "error", board_error(b), 400);
    ag_add_text(o, "where", b->where, 16);
    cJSON *owns = cJSON_AddArrayToObject(o, "owns");
    for (size_t i = 0; i < sizeof b->owns / sizeof *b->owns && b->owns[i][0]; i++) cJSON_AddItemToArray(owns, cJSON_CreateString(b->owns[i]));
    cJSON_AddStringToObject(o, "login", logins[b->login]);
    cJSON_AddBoolToObject(o, "pending", b->pending);
    ag_add_text(o, "failed", b->failed, 200);
    cJSON_AddBoolToObject(o, "factoryLogin", b->factory_login);
    add_raw(o, "status", "statusAt", serial, SEGAP_BOARD_STATUS, m, now);
    add_raw(o, "clients", "clientsAt", serial, SEGAP_BOARD_CLIENTS, m, now);
    return o;
}

// One that no link names: a fifth, one whose link was deleted, one that gets its internet over USB from somebody else.
static cJSON *strange_board(const segap_usb_board_t *b) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "linkId", "");
    ag_add_text(o, "serial", b->serial, 64);
    ag_add_text(o, "name", b->name, 80);
    cJSON_AddBoolToObject(o, "up", false);
    ag_add_text(o, "where", b->where, 16);
    ag_add_text(o, "error", b->error[0] ? b->error : NULL, 400);
    return o;
}

// One entry per link of the configuration, as from the other routers, and the boards without one.
static cJSON *boards(const cJSON *cfg, int m, int64_t now) {
    segap_usb_board_t *b = ag_big_alloc(SEGAP_USB_BOARDS * sizeof *b);
    size_t n = b ? segap_usb_boards(b, SEGAP_USB_BOARDS) : 0;
    cJSON *list = cJSON_CreateArray();
    const cJSON *l;
    cJSON_ArrayForEach(l, cJSON_GetObjectItemCaseSensitive(cfg, "usbLinks")) {
        size_t i = 0;
        while (i < n && strcmp(b[i].serial, ag_json_str(l, "serial"))) i++;
        if (cJSON_IsObject(l) && cJSON_GetArraySize(list) < 8) cJSON_AddItemToArray(list, board(l, i < n ? b + i : NULL, m, now));
    }
    for (size_t i = 0; i < n && cJSON_GetArraySize(list) < 8; i++) {
        const cJSON *x = NULL;
        cJSON_ArrayForEach(x, list) if (!strcmp(ag_json_str(x, "serial"), b[i].serial)) break;
        if (!x) cJSON_AddItemToArray(list, strange_board(b + i));
    }
    free(b);
    return list;
}

// ---------------------------------------------------------------- networks, radios, ports, uplinks

static cJSON *segments(const segap_segment_t *s, size_t n, const segap_plan_t *p) {
    cJSON *list = cJSON_CreateArray();
    for (size_t i = 0; i < n; i++) {
        cJSON *o = cJSON_CreateObject();
        ag_add_text(o, "group", s[i].net_id, 64);
        cJSON_AddStringToObject(o, "on", s[i].on);
        add_cidr(o, "cidr", s[i].ip, s[i].mask);
        add_ip(o, "gateway", s[i].ip);
        ag_add_text(o, "ssid", s[i].ssid, 64);
        ag_add_int(o, "channel", s[i].channel, s[i].channel > 0);
        cJSON_AddBoolToObject(o, "up", s[i].up);
        for (int k = 0; p && k < p->n_seg; k++)
            if (!strcmp(p->seg[k].name, s[i].on) && !strcmp(p->net[p->seg[k].net].id, s[i].net_id)) cJSON_AddBoolToObject(o, "first", p->seg[k].first);
        cJSON_AddNumberToObject(o, "clients", s[i].clients);
        ag_add_text(o, "problem", s[i].problem, 200);
        cJSON_AddItemToArray(list, o);
    }
    return list;
}

static cJSON *radio(const char *name, bool band5, int channel, bool shared, bool up) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "name", name);
    cJSON_AddStringToObject(o, "id", name);
    cJSON_AddStringToObject(o, "band", band5 ? "5g" : "2g");
    ag_add_int(o, "channel", channel, channel > 0);
    cJSON_AddBoolToObject(o, "sharedWithUplink", shared);
    cJSON_AddBoolToObject(o, "up", up);
    return o;
}

// This device's own radio, and those of boards that carry a network
static cJSON *radios(const segap_hotspot_t *h, const segap_segment_t *s, size_t n) {
    cJSON *list = cJSON_CreateArray();
    segap_radio_t r = { 0 };
    segap_radio_state_t state = segap_net_radio_info(&r, NULL);
    if (state != SEGAP_RADIO_NONE) {
        bool band5 = false;
        for (size_t i = 0; i < n; i++) if (!strcmp(s[i].on, "radio0")) band5 = s[i].band5;
        cJSON *o = radio("radio0", band5, h->channel, h->shared, state == SEGAP_RADIO_UP), *bands = cJSON_AddArrayToObject(o, "bands");
        ag_add_text(o, "chip", r.chip_name, 24);
        ag_add_text(o, "fw", r.version, 24);
        cJSON_AddItemToArray(bands, cJSON_CreateString("2g"));
        if (r.band5) cJSON_AddItemToArray(bands, cJSON_CreateString("5g"));
        cJSON_AddNumberToObject(o, "nets", r.nets ? r.nets : 1);
        cJSON_AddItemToArray(list, o);
    }
    for (size_t i = 0; i < n && cJSON_GetArraySize(list) < 8; i++)
        if (!strncmp(s[i].on, "wifi:", 5)) cJSON_AddItemToArray(list, radio(s[i].on, false, s[i].channel, false, s[i].up));
    return list;
}

static const char *main_port(const segap_plan_t *p) {
    switch (segap_usbport_state(NULL)) {
    case SEGAP_USBPORT_CONSOLE: case SEGAP_USBPORT_HELD: return "console";
    case SEGAP_USBPORT_BOARDS: return "boards";
    case SEGAP_USBPORT_WAITING: case SEGAP_USBPORT_RUNNING: case SEGAP_USBPORT_ASLEEP: return "network";
    case SEGAP_USBPORT_ERROR: break;
    }
    return p && p->usbport.use == SEGAP_PORT_BOARDS ? "boards" : "network";
}

static cJSON *ports(const segap_plan_t *plan) {
    static const char *const roles[] = { "off", "wan", "lan" };
    cJSON *list = cJSON_CreateArray();
    segap_port_t *p = ag_big_alloc(3 * sizeof *p);
    size_t n = p ? segap_net_ports(p, 3) : 0;
    segap_why_t why = { 0 };
    bool main = false;
    for (size_t i = 0; i < n; i++) {
        cJSON *o = cJSON_CreateObject();
        cJSON_AddStringToObject(o, "name", p[i].name);
        ag_add_text(o, "model", p[i].model, 80);
        cJSON_AddBoolToObject(o, "present", p[i].present);
        cJSON_AddBoolToObject(o, "up", p[i].up);
        cJSON_AddStringToObject(o, "role", roles[p[i].role]);
        ag_add_int(o, "mbit", p[i].mbit, p[i].mbit > 0);
        if (p[i].present) add_mac(o, "mac", p[i].mac);
        why.text[0] = 0;
        if (!strcmp(p[i].name, "usbport")) {
            main = true;
            cJSON_AddStringToObject(o, "use", main_port(plan));
            segap_usbport_state(&why);
        } else if (!strcmp(p[i].name, "eth")) segap_eth_state((char[16]){ 0 }, &why);
        ag_add_text(o, "error", p[i].problem[0] ? p[i].problem : why.text, 200);
        cJSON_AddItemToArray(list, o);
    }
    free(p);
    if (!main && segap_board()->usb_main) {         // the console's or the boards': no network port, but it is there
        cJSON *o = cJSON_CreateObject();
        why.text[0] = 0;
        segap_usbport_state(&why);
        cJSON_AddStringToObject(o, "name", "usbport");
        cJSON_AddBoolToObject(o, "present", true);
        cJSON_AddStringToObject(o, "role", "off");
        cJSON_AddStringToObject(o, "use", main_port(plan));
        ag_add_text(o, "error", why.text, 200);
        cJSON_AddItemToArray(list, o);
    }
    return list;
}

static cJSON *storage(void) {
    static const char *const words[] = { "OFF", "NONE", "READY", "UNREADABLE", "EXFAT", "FULL", "READONLY", "EJECTED" };
    segap_store_state_t s;
    segap_store_state(&s);
    if (s.state == SEGAP_CARD_OFF) return cJSON_CreateNull();
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "path", "/sd");
    ag_add_int(o, "freeMB", s.free_mb, s.total_mb > 0);
    ag_add_int(o, "totalMB", s.total_mb, s.total_mb > 0);
    cJSON_AddStringToObject(o, "state", words[s.state]);
    ag_add_text(o, "error", s.error, 200);
    return o;
}

static cJSON *router(const segap_hotspot_t *h, const segap_plan_t *p) {
    cJSON *o = cJSON_CreateObject();
    segap_segment_t *s = ag_big_alloc(SEGAP_SEGS * sizeof *s);
    size_t n = s ? segap_net_segments(s, SEGAP_SEGS) : 0;
    cJSON_AddNumberToObject(o, "uptimeS", uptime_s());
    cJSON_AddNumberToObject(o, "memAvailMB", free_mb());
    cJSON_AddItemToObject(o, "storage", storage());
    cJSON_AddItemToObject(o, "radios", radios(h, s, n));
    cJSON_AddItemToObject(o, "segments", segments(s, n, p));
    free(s);
    cJSON_AddItemToObject(o, "ports", ports(p));
    cJSON_AddItemToObject(o, "gps", tel_gps());
    cJSON_AddNumberToObject(o, "safeMode", segap_safe_mode());
    segap_crash_t c;
    char crash[200];
    bool any = segap_crash(&c);
    if (any) snprintf(crash, sizeof crash, "%s in %s: %s", c.version[0] ? c.version : "?", c.task, c.reason);
    ag_add_text(o, "crash", any ? crash : NULL, 200);
    cJSON *all = segap_warnings(), *some = cJSON_AddArrayToObject(o, "warnings");
    const cJSON *w;
    char text[601];
    cJSON_ArrayForEach(w, all) {
        if (!cJSON_IsString(w) || cJSON_GetArraySize(some) >= 16) continue;
        ag_clip(text, w->valuestring, sizeof text - 1);
        cJSON_AddItemToArray(some, cJSON_CreateString(text));
    }
    cJSON_Delete(all);
    cJSON_AddItemToObject(o, "update", updater_tel());
    return o;
}

// A board's is "usb.<link>" here, "usb:<link>" in the configuration: the server's editor joins both lists and must not see one twice.
static cJSON *uplinks(const segap_uplink_t *u, size_t n) {
    static const char *const words[] = { "DOWN", "CHECKING", "STANDBY", "ACTIVE", "FAILED", "REFUSED" };
    cJSON *list = cJSON_CreateArray();
    for (size_t i = 0; i < n; i++) {
        cJSON *o = cJSON_CreateObject();
        bool usb = !strncmp(u[i].name, "usb:", 4);
        char name[SEGAP_NAME];
        snprintf(name, sizeof name, "%s%s", usb ? "usb." : u[i].name, usb ? u[i].name + 4 : "");
        cJSON_AddStringToObject(o, "name", name);
        ag_add_text_opt(o, "link", usb ? name + 4 : NULL, 16);
        ag_add_text(o, "label", u[i].label, 80);
        cJSON_AddStringToObject(o, "state", words[u[i].state]);
        cJSON_AddBoolToObject(o, "current", u[i].current);
        cJSON_AddBoolToObject(o, "pinned", u[i].pinned);
        ag_add_int(o, "rttMs", u[i].rtt_ms, u[i].rtt_ms > 0);
        cJSON_AddNumberToObject(o, "sinceS", u[i].since_s);
        ag_add_text(o, "device", u[i].device, 32);
        cJSON_AddBoolToObject(o, "up", u[i].up);
        add_ip(o, "gateway", u[i].gateway);
        cJSON_AddNumberToObject(o, "metric", u[i].metric);
        if (u[i].internet < 0) cJSON_AddNullToObject(o, "internet");
        else cJSON_AddBoolToObject(o, "internet", u[i].internet > 0);
        add_ip(o, "ip", u[i].ip);
        cJSON_AddItemToArray(list, o);
    }
    return list;
}

static cJSON *tailscale(void) {
    static const char *const words[] = { "NoState", "Starting", "Starting", "Running", "NeedsLogin", "Stopped" };
    cJSON *list = cJSON_CreateArray();
    segap_ts_status_t s;
    segap_ts_status(&s);
    if (s.state == SEGAP_TS_OFF) return list;
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "group", "router");
    cJSON_AddStringToObject(o, "state", words[s.state]);
    ag_add_text(o, "nodeId", s.node_id, 64);
    ag_add_text(o, "hostname", s.hostname, 80);
    add_ip(o, "ip", s.ip);
    ag_add_text(o, "error", s.error, 400);
    cJSON *routes = cJSON_AddArrayToObject(o, "routes");
    for (int i = 0; i < s.n_routes && i < 8; i++) {
        cJSON *r = cJSON_CreateObject();
        cJSON_AddStringToObject(r, "cidr", s.routes[i]);
        cJSON_AddItemToArray(routes, r);
    }
    cJSON_AddItemToArray(list, o);
    return list;
}

static cJSON *body(bool watched, bool kept) {
    int64_t now = segap_time_ms();
    char rev[SEGAP_REV_SIZE] = "";
    segap_hotspot_t h;
    segap_uplink_t *u = ag_big_alloc(SEGAP_UPLINKS * sizeof *u);
    cJSON *cfg = segap_cfg_stored(rev);
    segap_plan_t *plan = segap_plan_get();
    segap_net_hotspot(&h);
    size_t n = u ? segap_net_uplinks(u, SEGAP_UPLINKS) : 0, current = 0;
    while (current < n && !u[current].current) current++;

    cJSON *o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "time", (double)now);
    cJSON_AddBoolToObject(o, "watch", watched);
    cJSON *phone = cJSON_AddObjectToObject(o, "phone");
    ag_add_text(phone, "configRev", rev, 128);
    cJSON_AddItemToObject(phone, "engine", engine(&h, current < n ? u + current : NULL));
    cJSON_AddItemToObject(phone, "clients", clients(&h, now));
    cJSON_AddNullToObject(phone, "battery");
    cJSON_AddItemToObject(phone, "location", location(cfg, now));
    cJSON_AddItemToObject(o, "rc32", boards(cfg, places(plan), now));
    cJSON *r = router(&h, plan), *t = kept ? NULL : things(watched);
    if (t) cJSON_AddItemToObject(r, "things", t);
    cJSON_AddItemToObject(o, "router", r);
    cJSON_AddItemToObject(o, "uplinks", uplinks(u, n));
    free(u);
    cJSON_AddItemToObject(o, "ts", tailscale());
    cJSON *project = segap_project_telemetry();
    if (project) cJSON_AddItemToObject(o, "project", project);
    cJSON_Delete(cfg);
    segap_plan_free(plan);
    return o;
}

cJSON *tel_body(bool watched) { return body(watched, false); }

static char *message(cJSON *o, uint32_t seq) {
    cJSON_AddStringToObject(o, "t", "tel");
    cJSON_AddNumberToObject(o, "seq", seq);
    return proto_print(o);
}

char *tel_message(uint32_t seq, bool watched) { return message(body(watched, false), seq); }
char *tel_message_kept(uint32_t seq) { return message(body(false, true), seq); }
