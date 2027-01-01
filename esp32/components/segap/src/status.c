// The state of everything as JSON, and what the board can't do right now.
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "core_int.h"
#include "esp_heap_caps.h"

static const char *const ap_words[] = { "STOPPED", "STARTING", "RUNNING", "FAILED" };
static const char *const board_words[] = { "STARTING", "READY", "NO_LEASE", "CONSOLE", "BUSY", "OFF", "ERROR" };
static const char *const ts_words[] = { "NoState", "Starting", "Starting", "Running", "NeedsLogin", "Stopped" };
static const char *const agent_words[] = { "OFF", "ENROLLING", "TAILNET", "CONNECTING", "CONNECTED", "WAITING", "REMOVED" };
static const char *const update_words[] = { "NONE", "LOADING", "READY", "FAILED" };
#define WORD(list, i) ((size_t)(i) < sizeof list / sizeof *list ? list[i] : "")

static void text(cJSON *o, const char *key, const char *v) { if (v && *v) cJSON_AddStringToObject(o, key, v); else cJSON_AddNullToObject(o, key); }
static void address(cJSON *o, const char *key, esp_ip4_addr_t ip) {
    char t[16];
    text(o, key, ip.addr ? esp_ip4addr_ntoa(&ip, t, sizeof t) : NULL);
}

static void add_uplinks(cJSON *o) {
    segap_uplink_t *u = core_psram(SEGAP_UPLINKS * sizeof *u), cur;
    bool online = segap_net_current(&cur);
    cJSON_AddBoolToObject(o, "online", core_online());
    text(o, "uplink", online ? cur.name : NULL);
    size_t n = u ? segap_net_uplinks(u, SEGAP_UPLINKS) : 0;
    cJSON *list = cJSON_AddArrayToObject(o, "uplinks");
    for (size_t i = 0; i < n; i++) {
        cJSON *x = cJSON_CreateObject();
        cJSON_AddStringToObject(x, "name", u[i].name);
        cJSON_AddBoolToObject(x, "up", u[i].up);
        if (u[i].internet < 0) cJSON_AddNullToObject(x, "internet"); else cJSON_AddBoolToObject(x, "internet", u[i].internet);
        cJSON_AddBoolToObject(x, "current", u[i].current);
        address(x, "ip", u[i].ip);
        address(x, "gateway", u[i].gateway);
        cJSON_AddNumberToObject(x, "metric", u[i].metric);
        text(x, "problem", u[i].problem);
        if (u[i].ssid[0]) cJSON_AddStringToObject(x, "ssid", u[i].ssid);
        if (u[i].rssi) cJSON_AddNumberToObject(x, "rssi", u[i].rssi);
        cJSON_AddItemToArray(list, x);
    }
    free(u);
}

static void add_hotspot(cJSON *o) {
    segap_hotspot_t h;
    segap_client_t *c = core_psram(SEGAP_CLIENTS * sizeof *c);
    segap_net_hotspot(&h);
    cJSON *x = cJSON_AddObjectToObject(o, "hotspot");
    cJSON_AddStringToObject(x, "state", WORD(ap_words, h.state));
    text(x, "reason", h.reason);
    cJSON_AddStringToObject(x, "ssid", h.ssid);
    cJSON_AddNumberToObject(x, "channel", h.channel);
    address(x, "ip", h.ip);
    cJSON *list = cJSON_AddArrayToObject(x, "clients");
    size_t n = c ? segap_net_clients(c, SEGAP_CLIENTS) : 0;
    for (size_t i = 0; i < n; i++) {
        char mac[18];
        const uint8_t *m = c[i].mac;
        snprintf(mac, sizeof mac, "%02x:%02x:%02x:%02x:%02x:%02x", m[0], m[1], m[2], m[3], m[4], m[5]);
        cJSON *y = cJSON_CreateObject();
        cJSON_AddStringToObject(y, "mac", mac);
        address(y, "ip", c[i].ip);
        cJSON_AddStringToObject(y, "hostname", c[i].hostname);
        cJSON_AddNumberToObject(y, "rssi", c[i].rssi);
        cJSON_AddNumberToObject(y, "connectedS", c[i].connected_s);
        cJSON_AddItemToArray(list, y);
    }
    free(c);
}

static void add_boards(cJSON *o) {
    segap_usb_board_t *b = core_psram(SEGAP_USB_BOARDS * sizeof *b);
    size_t n = b ? segap_usb_boards(b, SEGAP_USB_BOARDS) : 0;
    cJSON *list = cJSON_AddArrayToObject(o, "boards");
    for (size_t i = 0; i < n; i++) {
        cJSON *x = cJSON_CreateObject();
        cJSON_AddStringToObject(x, "serial", b[i].serial);
        cJSON_AddStringToObject(x, "name", b[i].name);
        text(x, "linkId", b[i].link_id);
        cJSON_AddStringToObject(x, "state", WORD(board_words, b[i].state));
        cJSON_AddStringToObject(x, "mode", b[i].mode);
        cJSON_AddStringToObject(x, "fw", b[i].fw);
        address(x, "ip", b[i].ip);
        cJSON_AddBoolToObject(x, "up", b[i].up);
        text(x, "error", b[i].error);
        cJSON_AddItemToArray(list, x);
    }
    free(b);
}

static void add_server(cJSON *o) {
    segap_ts_status_t t;
    segap_ts_status(&t);
    cJSON *x = cJSON_AddObjectToObject(o, "tailscale");
    cJSON_AddStringToObject(x, "state", WORD(ts_words, t.state));
    address(x, "ip", t.ip);
    cJSON_AddStringToObject(x, "name", t.name);
    cJSON_AddStringToObject(x, "hostname", t.hostname);
    text(x, "error", t.error);
    segap_agent_status_t a;
    segap_agent_status(&a);
    char url[140];
    snprintf(url, sizeof url, a.server[0] ? "https://%s" : "", a.server);
    x = cJSON_AddObjectToObject(o, "server");
    cJSON_AddStringToObject(x, "state", WORD(agent_words, a.state));
    cJSON_AddStringToObject(x, "message", a.message);
    cJSON_AddStringToObject(x, "name", a.server_name);
    cJSON_AddStringToObject(x, "url", url);
    cJSON_AddBoolToObject(x, "enrolled", a.enrolled);
}

static void add_rest(cJSON *o) {
    char rev[SEGAP_REV_SIZE];
    segap_cfg_rev(rev);
    cJSON *x = cJSON_AddObjectToObject(o, "config");
    cJSON_AddStringToObject(x, "rev", rev);
    cJSON_AddNumberToObject(x, "trialS", segap_cfg_trial_left());
    segap_update_status_t u;
    segap_update_status(&u);
    x = cJSON_AddObjectToObject(o, "update");
    cJSON_AddStringToObject(x, "state", WORD(update_words, u.state));
    cJSON_AddStringToObject(x, "version", u.version);
    cJSON_AddNumberToObject(x, "done", u.done);
    cJSON_AddNumberToObject(x, "size", u.size);
    cJSON_AddStringToObject(x, "message", u.message);
    cJSON_AddBoolToObject(x, "trial", u.trial);
    x = cJSON_AddObjectToObject(o, "memory");
    // What DMA reaches: the drivers need exactly that, and it is what runs out. About 40 KB of slower memory lie apart.
    cJSON_AddNumberToObject(x, "internalFree", heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA));
    cJSON_AddNumberToObject(x, "internalMin", heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA));
    cJSON_AddNumberToObject(x, "psramFree", heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
}

static void add_safety(cJSON *o) {
    segap_crash_t c;
    cJSON_AddNumberToObject(o, "safeMode", segap_safe_mode());
    cJSON_AddStringToObject(o, "lastStart", segap_last_start());
    cJSON_AddBoolToObject(o, "remote", segap_remote_allowed());
    if (!segap_crash(&c)) { cJSON_AddNullToObject(o, "crash"); return; }
    char pc[12];
    snprintf(pc, sizeof pc, "0x%08lx", (unsigned long)c.pc);
    cJSON *x = cJSON_AddObjectToObject(o, "crash");
    cJSON_AddStringToObject(x, "task", c.task);
    cJSON_AddStringToObject(x, "version", c.version);
    cJSON_AddStringToObject(x, "elfSha", c.sha);
    cJSON_AddStringToObject(x, "pc", pc);
    cJSON_AddStringToObject(x, "reason", c.reason);
    cJSON_AddNumberToObject(x, "size", c.size);
}

cJSON *segap_status_json(void) {
    const segap_ident_t *id = segap_ident();
    segap_agent_status_t a;
    segap_agent_status(&a);
    int64_t now = segap_time_ms();
    cJSON *o = cJSON_CreateObject();
    if (!o || !segap_board()) { cJSON_Delete(o); return NULL; }
    cJSON_AddStringToObject(o, "product", id->product);
    cJSON_AddStringToObject(o, "version", id->version);
    cJSON_AddStringToObject(o, "model", segap_board()->model);
    cJSON_AddStringToObject(o, "name", a.device_name[0] ? a.device_name : id->hostname);
    cJSON_AddNumberToObject(o, "uptimeS", core_ms() / 1000);
    if (now > 0) cJSON_AddNumberToObject(o, "timeMs", now); else cJSON_AddNullToObject(o, "timeMs");
    add_safety(o);
    add_uplinks(o);
    add_hotspot(o);
    add_boards(o);
    add_server(o);
    add_rest(o);
    cJSON_AddItemToObject(o, "warnings", segap_warnings());
    return o;
}

// ---------------------------------------------------------------- warnings

static void warn(cJSON *list, const char *format, ...) __attribute__((format(printf, 2, 3)));
static void warn(cJSON *list, const char *format, ...) {
    char t[240];
    va_list a;
    va_start(a, format);
    vsnprintf(t, sizeof t, format, a);
    va_end(a);
    cJSON_AddItemToArray(list, cJSON_CreateString(t));
}

// Nothing to repair: that uplink just isn't used here. The texts of segap_net and segap_usb.
static bool unused(const char *problem) {
    static const char *const texts[] = { "Nothing is plugged into the USB port", "No USB link is set as the internet source",
        "Its USB link is switched off", "No Wi-Fi network is saved", "No cable" };
    for (size_t i = 0; i < sizeof texts / sizeof *texts; i++) if (!strcmp(problem, texts[i])) return true;
    return false;
}

static void warn_usb(cJSON *list) {
    segap_why_t why = { 0 };
    if (!segap_usb_problem(&why)) return;
    const cJSON *w;     // it may be the uplink's problem already
    cJSON_ArrayForEach(w, list) if (cJSON_IsString(w) && strstr(w->valuestring, why.text)) return;
    warn(list, "USB port: %s", why.text);
}

static void warn_safety(cJSON *list) {
    guard_rec_t *r = core_psram(sizeof *r);
    if (!r) return;
    core_guard_get(r);
    if (segap_safe_mode()) warn(list, "Safe mode %d after several crashes: only what is needed to reach the device runs. End it on the setup page or with \"safe off\"", segap_safe_mode());
    if (r->off[0]) warn(list, "\"%s\" is left out: the device crashed three times with it. \"safe off\" or an update tries it again", r->off);
    if (r->given_up[0] && strcmp(r->given_up, segap_ident()->version)) warn(list, "Firmware %s crashed again and again and was given up", r->given_up);
    if (segap_cfg_newer()) warn(list, "A newer firmware wrote the settings: this one leaves out what it can't do");
    free(r);
}

static void warn_config(cJSON *list) {
    cJSON *doc = segap_cfg_get(NULL);
    const cJSON *rules = cJSON_GetObjectItemCaseSensitive(cJSON_GetObjectItemCaseSensitive(doc, "acl"), "rules");
    if (cJSON_GetArraySize(rules)) warn(list, "This board doesn't enforce the access policy");
    cJSON_Delete(doc);
    if (!core_cfg_write_ok()) warn(list, "The board's storage can't be written: changes are lost with the next restart");
}

cJSON *segap_warnings(void) {
    cJSON *list = cJSON_CreateArray();
    if (!list) return NULL;
    segap_why_t why = { 0 };
    segap_radio_state_t radio = segap_net_radio(NULL, &why);
    if (radio == SEGAP_RADIO_FAILED) warn(list, "The board's Wi-Fi radio doesn't work: %s", why.text[0] ? why.text : "no answer from it");
    if (radio == SEGAP_RADIO_UPDATING) warn(list, "The Wi-Fi radio gets new firmware: don't switch the board off");
    segap_hotspot_t h;
    segap_net_hotspot(&h);
    if (h.reason[0] && radio != SEGAP_RADIO_FAILED) warn(list, "Hotspot: %s", h.reason);
    segap_uplink_t *u = core_psram(SEGAP_UPLINKS * sizeof *u);
    size_t n = u ? segap_net_uplinks(u, SEGAP_UPLINKS) : 0;
    for (size_t i = 0; i < n; i++) if (u[i].problem[0] && !unused(u[i].problem)) warn(list, "Uplink %s: %s", u[i].name, u[i].problem);
    free(u);
    warn_usb(list);
    warn_config(list);
    warn_safety(list);
    segap_update_status_t up;
    segap_update_status(&up);
    if (up.rolled_back[0]) warn(list, "Firmware %s did not prove itself and was given up", up.rolled_back);
    return list;
}
