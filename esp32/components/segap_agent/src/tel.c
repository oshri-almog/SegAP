// The telemetry: what the server's schemas (shared/src/protocol.ts, telSchema) take, from the contract's functions.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "proto.h"
#include "text.h"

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

static void add_ip(cJSON *o, const char *key, esp_ip4_addr_t ip) {
    char t[16];
    snprintf(t, sizeof t, IPSTR, IP2STR(&ip));
    ag_add_text(o, key, ip.addr ? t : NULL, 15);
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
        char mac[18];
        const uint8_t *m = c[i].mac;
        snprintf(mac, sizeof mac, "%02X:%02X:%02X:%02X:%02X:%02X", m[0], m[1], m[2], m[3], m[4], m[5]);
        cJSON_AddStringToObject(o, "mac", mac);
        ag_add_text(o, "groupId", h->group_id, 64);
        add_ip(o, "ip", c[i].ip);
        ag_add_text(o, "hostname", c[i].hostname, 128);
        ag_add_int(o, "rssi", c[i].rssi, c[i].rssi != 0);
        ag_add_int(o, "connectedSince", (double)(now - c[i].connected_s * 1000LL), now > c[i].connected_s * 1000LL);
        cJSON_AddItemToArray(list, o);
    }
    free(c);
    return list;
}

static cJSON *location(const cJSON *cfg) {
    const cJSON *l = cJSON_GetObjectItemCaseSensitive(cfg, "location");
    const cJSON *lat = cJSON_GetObjectItemCaseSensitive(l, "lat"), *lon = cJSON_GetObjectItemCaseSensitive(l, "lon");
    if (!cJSON_IsNumber(lat) || !cJSON_IsNumber(lon) || !(lat->valuedouble >= -90 && lat->valuedouble <= 90) ||
        !(lon->valuedouble >= -180 && lon->valuedouble <= 180)) return cJSON_CreateNull();
    cJSON *o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "lat", lat->valuedouble);
    cJSON_AddNumberToObject(o, "lon", lon->valuedouble);
    cJSON_AddStringToObject(o, "source", "fixed");
    return o;
}

// The board's own JSON as it came, with its age. Anything but an object would make the whole report invalid.
static void add_raw(cJSON *o, const char *key, const char *at_key, const char *serial, segap_board_json_t what, int64_t now) {
    uint32_t age = 0;
    cJSON *raw = segap_usb_board_json(serial, what, &age);
    bool ok = cJSON_IsObject(raw) && now >= age;
    if (!ok) {
        cJSON_Delete(raw);
        raw = cJSON_CreateNull();
    }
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

static cJSON *board(const cJSON *link, const segap_usb_board_t *b, int64_t now) {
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
    cJSON_AddStringToObject(o, "iface", "usb0");
    add_ip(o, "ip", b->ip);
    add_ip(o, "phoneIp", b->own_ip);
    ag_add_text(o, "error", board_error(b), 400);
    add_raw(o, "status", "statusAt", serial, SEGAP_BOARD_STATUS, now);
    add_raw(o, "clients", "clientsAt", serial, SEGAP_BOARD_CLIENTS, now);
    return o;
}

// One entry per link of the configuration, as from the other routers.
static cJSON *boards(const cJSON *cfg, int64_t now) {
    segap_usb_board_t *b = ag_big_alloc(SEGAP_USB_BOARDS * sizeof *b);
    size_t n = b ? segap_usb_boards(b, SEGAP_USB_BOARDS) : 0;
    cJSON *list = cJSON_CreateArray();
    const cJSON *l;
    cJSON_ArrayForEach(l, cJSON_GetObjectItemCaseSensitive(cfg, "usbLinks")) {
        size_t i = 0;
        while (i < n && strcmp(b[i].serial, ag_json_str(l, "serial"))) i++;
        if (cJSON_IsObject(l) && cJSON_GetArraySize(list) < 8) cJSON_AddItemToArray(list, board(l, i < n ? b + i : NULL, now));
    }
    free(b);
    return list;
}

static cJSON *router(const segap_hotspot_t *h) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "uptimeS", uptime_s());
    cJSON_AddNumberToObject(o, "memAvailMB", free_mb());
    cJSON_AddNullToObject(o, "storage");
    cJSON *radios = cJSON_AddArrayToObject(o, "radios");
    segap_radio_state_t r = segap_net_radio(NULL, NULL);
    if (r != SEGAP_RADIO_NONE) {
        cJSON *x = cJSON_CreateObject();
        cJSON_AddStringToObject(x, "name", "radio0");
        cJSON_AddStringToObject(x, "band", "2g");
        ag_add_int(x, "channel", h->channel, h->channel > 0);
        cJSON_AddBoolToObject(x, "sharedWithUplink", h->shared);
        cJSON_AddBoolToObject(x, "up", r == SEGAP_RADIO_UP);
        cJSON_AddItemToArray(radios, x);
    }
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
    return o;
}

static cJSON *uplinks(const segap_uplink_t *u, size_t n) {
    cJSON *list = cJSON_CreateArray();
    for (size_t i = 0; i < n; i++) {
        cJSON *o = cJSON_CreateObject();
        cJSON_AddStringToObject(o, "name", u[i].name);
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
    cJSON_AddItemToArray(list, o);
    return list;
}

cJSON *tel_body(bool watched) {
    int64_t now = segap_time_ms();
    char rev[SEGAP_REV_SIZE] = "";
    segap_hotspot_t h;
    segap_uplink_t *u = ag_big_alloc(SEGAP_UPLINKS * sizeof *u);
    cJSON *cfg = segap_cfg_get(rev);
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
    cJSON_AddItemToObject(phone, "location", location(cfg));
    cJSON_AddItemToObject(o, "rc32", boards(cfg, now));
    cJSON_AddItemToObject(o, "router", router(&h));
    cJSON_AddItemToObject(o, "uplinks", uplinks(u, n));
    free(u);
    cJSON_AddItemToObject(o, "ts", tailscale());
    cJSON *project = segap_project_telemetry();
    if (project) cJSON_AddItemToObject(o, "project", project);
    cJSON_Delete(cfg);
    return o;
}

char *tel_message(uint32_t seq, bool watched) {
    cJSON *o = tel_body(watched);
    cJSON_AddStringToObject(o, "t", "tel");
    cJSON_AddNumberToObject(o, "seq", seq);
    return proto_print(o);
}
