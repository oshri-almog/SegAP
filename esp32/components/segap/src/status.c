// The state of everything as JSON, and what the board can't do right now.
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "core_int.h"
#include "esp_heap_caps.h"
#include "lane_wire.h"

static const char *const ap_words[] = { "STOPPED", "STARTING", "RUNNING", "FAILED" };
static const char *const board_words[] = { "STARTING", "READY", "NO_LEASE", "CONSOLE", "BUSY", "OFF", "ERROR" };
static const char *const ts_words[] = { "NoState", "Starting", "Starting", "Running", "NeedsLogin", "Stopped" };
static const char *const agent_words[] = { "OFF", "ENROLLING", "TAILNET", "CONNECTING", "CONNECTED", "WAITING", "REMOVED" };
static const char *const update_words[] = { "NONE", "LOADING", "READY", "FAILED" };
static const char *const up_words[] = { "DOWN", "CHECKING", "STANDBY", "ACTIVE", "FAILED", "REFUSED" };
static const char *const fault_words[] = { "none", "link", "gateway", "internet" };
static const char *const role_words[] = { "OFF", "WAN", "LAN" };
static const char *const radio_words[] = { "NONE", "STARTING", "UPDATING", "UP", "FAILED" };
static const char *const port_words[] = { "CONSOLE", "HELD", "BOARDS", "WAITING", "RUNNING", "ASLEEP", "ERROR" };
static const char *const eth_words[] = { "OFF", "LOOKING", "NONE", "RUNNING", "SILENT" };
static const char *const login_words[] = { "OK", "UNKNOWN", "REFUSED", "ASKED", "LOCKED" };
static const char *const lane_words[] = { "OFF", "NO_RADIO", "WAITING", "OLD", "UP", "SILENT" };
static const char *const card_words[] = { "OFF", "NONE", "READY", "UNREADABLE", "EXFAT", "FULL", "READONLY", "EJECTED" };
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
        cJSON_AddStringToObject(x, "label", u[i].label[0] ? u[i].label : u[i].name);
        cJSON_AddStringToObject(x, "state", WORD(up_words, u[i].state));
        cJSON_AddBoolToObject(x, "up", u[i].up);
        if (u[i].internet < 0) cJSON_AddNullToObject(x, "internet"); else cJSON_AddBoolToObject(x, "internet", u[i].internet);
        cJSON_AddBoolToObject(x, "current", u[i].current);
        cJSON_AddBoolToObject(x, "pinned", u[i].pinned);
        address(x, "ip", u[i].ip);
        address(x, "gateway", u[i].gateway);
        cJSON_AddNumberToObject(x, "metric", u[i].metric);
        if (u[i].rtt_ms) cJSON_AddNumberToObject(x, "rttMs", u[i].rtt_ms); else cJSON_AddNullToObject(x, "rttMs");
        cJSON_AddNumberToObject(x, "sinceS", u[i].since_s);
        cJSON_AddNumberToObject(x, "backInS", u[i].back_in_s);
        cJSON_AddNumberToObject(x, "rx", u[i].rx);
        cJSON_AddNumberToObject(x, "tx", u[i].tx);
        if (u[i].fault) cJSON_AddStringToObject(x, "fault", WORD(fault_words, u[i].fault));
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
        cJSON_AddStringToObject(y, "on", c[i].on[0] ? c[i].on : "radio0");
        cJSON_AddStringToObject(y, "net", c[i].net_id);
        cJSON_AddNumberToObject(y, "rx", c[i].rx);
        cJSON_AddNumberToObject(y, "tx", c[i].tx);
        cJSON_AddNumberToObject(y, "connectedS", c[i].connected_s);
        cJSON_AddItemToArray(list, y);
    }
    free(c);
}

static cJSON *band(bool five) { return cJSON_CreateString(five ? "5g" : "2g"); }

static void add_radio(cJSON *o) {
    segap_radio_t r = { 0 };
    cJSON *x = cJSON_AddObjectToObject(o, "radio"), *bands = cJSON_CreateArray();
    cJSON_AddStringToObject(x, "state", WORD(radio_words, segap_net_radio_info(&r, NULL)));
    text(x, "chip", r.chip_name);
    text(x, "version", r.version);
    if (segap_board()->radio) cJSON_AddItemToArray(bands, band(false));
    if (r.band5) cJSON_AddItemToArray(bands, band(true));
    cJSON_AddItemToObject(x, "bands", bands);
    cJSON_AddNumberToObject(x, "nets", r.nets);
    segap_radio_fw_t f = { 0 };
    segap_lane_status_t l = { 0 };
    segap_radio_fw(&f);
    segap_lane_status(&l);
    x = cJSON_AddObjectToObject(x, "fw");
    cJSON_AddBoolToObject(x, "possible", f.possible);
    cJSON_AddNumberToObject(x, "running", f.running);
    cJSON_AddNumberToObject(x, "stored", f.stored);
    cJSON_AddNumberToObject(x, "wanted", f.wanted);
    cJSON_AddBoolToObject(x, "needed", f.needed);
    text(x, "problem", f.problem);
    cJSON_AddStringToObject(x, "lane", WORD(lane_words, l.state));
}

static const char *of(const cJSON *o, const char *key) { const char *t = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(o, key)); return t ? t : ""; }

static const cJSON *service(const cJSON *things, const char *via) {
    const cJSON *s;
    cJSON_ArrayForEach(s, cJSON_GetObjectItemCaseSensitive(things, "services")) if (!strcmp(of(s, "via"), via)) return s;
    return NULL;
}

// Sensors and switches: what the user has listed, and whether the service runs. All of it is in "GET things".
static void add_things(cJSON *o) {
    cJSON *t = segap_things_json(SEGAP_THINGS, false);
    const cJSON *now = service(t, "espnow"), *d;
    int listed = 0, silent = 0;
    cJSON_ArrayForEach(d, cJSON_GetObjectItemCaseSensitive(t, "devices")) {
        listed += cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(d, "listed"));
        silent += cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(d, "silent"));
    }
    cJSON *x = cJSON_AddObjectToObject(o, "things"), *y = cJSON_AddObjectToObject(x, "espnow");
    cJSON_AddStringToObject(y, "mode", now ? of(now, "mode") : "off");
    cJSON_AddStringToObject(y, "state", now ? of(now, "state") : "off");
    text(y, "why", of(now, "why"));
    cJSON_AddNumberToObject(x, "devices", listed);
    cJSON_AddNumberToObject(x, "silent", silent);
    cJSON_Delete(t);
}

static void add_segments(cJSON *o) {
    segap_segment_t *s = core_psram(SEGAP_SEGS * sizeof *s);
    size_t n = s ? segap_net_segments(s, SEGAP_SEGS) : 0;
    cJSON *list = cJSON_AddArrayToObject(o, "segments");
    for (size_t i = 0; i < n; i++) {
        cJSON *x = cJSON_CreateObject();
        cJSON_AddStringToObject(x, "on", s[i].on);
        cJSON_AddStringToObject(x, "net", s[i].net_id);
        cJSON_AddStringToObject(x, "ssid", s[i].ssid);
        cJSON_AddBoolToObject(x, "up", s[i].up);
        cJSON_AddNumberToObject(x, "channel", s[i].channel);
        if (!strncmp(s[i].on, "radio", 5) || !strncmp(s[i].on, "wifi:", 5)) cJSON_AddItemToObject(x, "band", band(s[i].band5));
        address(x, "ip", s[i].ip);
        cJSON_AddNumberToObject(x, "prefix", __builtin_popcount(s[i].mask.addr));
        cJSON_AddNumberToObject(x, "clients", s[i].clients);
        text(x, "problem", s[i].problem);
        cJSON_AddItemToArray(list, x);
    }
    free(s);
}

static void add_ports(cJSON *o) {
    segap_port_t *p = core_psram(3 * sizeof *p);
    segap_why_t why = { 0 };
    size_t n = p ? segap_net_ports(p, 3) : 0;
    cJSON *list = cJSON_AddArrayToObject(o, "ports");
    for (size_t i = 0; i < n; i++) {
        cJSON *x = cJSON_CreateObject();
        cJSON_AddStringToObject(x, "name", p[i].name);
        text(x, "model", p[i].model);
        cJSON_AddBoolToObject(x, "present", p[i].present);
        cJSON_AddBoolToObject(x, "up", p[i].up);
        cJSON_AddStringToObject(x, "role", WORD(role_words, p[i].role));
        cJSON_AddNumberToObject(x, "mbit", p[i].mbit);
        address(x, "ip", p[i].ip);
        text(x, "net", p[i].net_id);
        cJSON_AddNumberToObject(x, "clients", p[i].clients);
        cJSON_AddNumberToObject(x, "rx", p[i].rx);
        cJSON_AddNumberToObject(x, "tx", p[i].tx);
        text(x, "problem", p[i].problem);
        cJSON_AddItemToArray(list, x);
    }
    free(p);
    cJSON *u = cJSON_AddObjectToObject(o, "usbPort");
    cJSON_AddStringToObject(u, "state", WORD(port_words, segap_usbport_state(&why)));
    text(u, "why", why.text);
    char model[16] = "";
    why.text[0] = 0;
    u = cJSON_AddObjectToObject(o, "ethernet");
    cJSON_AddStringToObject(u, "state", WORD(eth_words, segap_eth_state(model, &why)));
    text(u, "model", model);
    text(u, "why", why.text);
}

static void add_halow(cJSON *o, const segap_usb_board_t *b) {
    if (!b->halow[0]) { cJSON_AddNullToObject(o, "halow"); return; }
    cJSON *x = cJSON_AddObjectToObject(o, "halow");
    cJSON_AddStringToObject(x, "mode", b->halow);
    cJSON_AddBoolToObject(x, "up", b->halow_up);
    cJSON_AddNumberToObject(x, "khz", b->halow_khz);
    cJSON_AddNumberToObject(x, "rssi", b->halow_rssi);
}

static void add_abilities(cJSON *o, const segap_usb_board_t *b) {
    const struct { const char *word; bool can; } list[] = { { "wifi", b->can_wifi }, { "client", b->can_client }, { "ap", b->can_ap },
        { "mesh", b->can_mesh }, { "isolate", b->can_isolate }, { "position", b->can_position } };
    cJSON *x = cJSON_AddArrayToObject(o, "can");
    for (size_t i = 0; i < sizeof list / sizeof *list; i++) if (list[i].can) cJSON_AddItemToArray(x, cJSON_CreateString(list[i].word));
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
        text(x, "where", b[i].where);
        text(x, "board", b[i].board);
        add_abilities(x, &b[i]);
        add_halow(x, &b[i]);
        cJSON_AddStringToObject(x, "login", WORD(login_words, b[i].login));
        text(x, "loginWhy", b[i].login_why);
        cJSON_AddBoolToObject(x, "factoryLogin", b[i].factory_login);
        cJSON_AddBoolToObject(x, "pending", b[i].pending);
        text(x, "failed", b[i].failed);
        cJSON *owns = cJSON_AddArrayToObject(x, "owns");
        for (int k = 0; k < 4 && b[i].owns[k][0]; k++) cJSON_AddItemToArray(owns, cJSON_CreateString(b[i].owns[k]));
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

// What this device has and the configuration leaves off: for the card "Not switched on".
static void add_not_on(cJSON *o) {
    const segap_board_t *b = segap_board();
    segap_plan_t *p = segap_plan_get();
    cJSON *x = cJSON_AddArrayToObject(o, "notOn");
    if (!p) return;
    bool module = p->eth.module[0] && strcmp(p->eth.module, "none");
    if (b->usb_main && p->usbport.use == SEGAP_PORT_CONSOLE) cJSON_AddItemToArray(x, cJSON_CreateString("usbPort"));
    if (b->eth.address < 0 && b->eth_spi.sclk >= 0 && !module) cJSON_AddItemToArray(x, cJSON_CreateString("eth"));
    if (b->gps.rx >= 0 && p->gps.mode == SEGAP_GPS_OFF) cJSON_AddItemToArray(x, cJSON_CreateString("gps"));
    if (b->sd.clk >= 0 && !p->storage.enabled) cJSON_AddItemToArray(x, cJSON_CreateString("storage"));
    if (p->espnow.mode == SEGAP_NOW_OFF && segap_lane_can(LANE_CAN_ESPNOW)) cJSON_AddItemToArray(x, cJSON_CreateString("espnow"));
    segap_plan_free(p);
}

static void add_location(cJSON *o) {
    segap_location_t l;
    if (segap_location(&l)) {
        cJSON *x = cJSON_AddObjectToObject(o, "location");
        cJSON_AddNumberToObject(x, "lat", l.lat);
        cJSON_AddNumberToObject(x, "lon", l.lon);
        cJSON_AddNumberToObject(x, "accM", l.acc_m);
        cJSON_AddNumberToObject(x, "ageS", l.age_ms / 1000);
        cJSON_AddStringToObject(x, "source", l.source);
        text(x, "serial", l.serial);
    } else cJSON_AddNullToObject(o, "location");
    cJSON_AddItemToObject(o, "gps", segap_gps_status());
    segap_store_state_t s;
    segap_store_state(&s);
    cJSON *x = cJSON_AddObjectToObject(o, "card");
    cJSON_AddStringToObject(x, "state", WORD(card_words, s.state));
    cJSON_AddStringToObject(x, "name", s.name);
    cJSON_AddNumberToObject(x, "totalMB", s.total_mb);
    cJSON_AddNumberToObject(x, "freeMB", s.free_mb);
    text(x, "error", s.error);
}

static void add_config(cJSON *o) {
    static const struct { uint32_t bit; const char *word; } words[] = { { SEGAP_STEP_NET, "NET" }, { SEGAP_STEP_BOARDS, "BOARDS" }, { SEGAP_STEP_TAILNET, "TAILNET" },
        { SEGAP_STEP_RESTART, "RESTART" }, { SEGAP_STEP_RADIO, "RADIO" } };
    char rev[SEGAP_REV_SIZE];
    segap_cfg_rev(rev);
    cJSON *x = cJSON_AddObjectToObject(o, "config");
    cJSON_AddStringToObject(x, "rev", rev);
    uint32_t left = segap_cfg_trial_left(), open = segap_cfg_steps();
    cJSON_AddNumberToObject(x, "trialS", left);
    segap_by_t by = segap_cfg_trial_by();
    text(x, "trialBy", !left ? NULL : by == SEGAP_BY_SERVER ? "SERVER" : by == SEGAP_BY_CONSOLE ? "PORT" : "PAGE");
    cJSON *steps = cJSON_AddArrayToObject(x, "steps");
    for (size_t i = 0; i < sizeof words / sizeof *words; i++) if (open & words[i].bit) cJSON_AddItemToArray(steps, cJSON_CreateString(words[i].word));
}

static void add_rest(cJSON *o) {
    cJSON *x;
    segap_update_status_t u;
    segap_update_status(&u);
    x = cJSON_AddObjectToObject(o, "update");
    cJSON_AddStringToObject(x, "state", WORD(update_words, u.state));
    cJSON_AddStringToObject(x, "version", u.version);
    cJSON_AddNumberToObject(x, "done", u.done);
    cJSON_AddNumberToObject(x, "size", u.size);
    cJSON_AddStringToObject(x, "message", u.message);
    cJSON_AddBoolToObject(x, "trial", u.trial);
    cJSON_AddStringToObject(x, "what", u.what == SEGAP_FW_RADIO ? "radio" : "device");
    cJSON_AddNumberToObject(x, "build", u.build);
    x = segap_updates_json(false);
    cJSON_AddItemToObject(o, "updates", x ? x : cJSON_CreateNull());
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
    add_radio(o);
    add_hotspot(o);
    add_segments(o);
    add_ports(o);
    add_boards(o);
    add_things(o);
    add_not_on(o);
    add_location(o);
    add_server(o);
    add_config(o);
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
        "Its USB link is switched off", "No Wi-Fi network is saved", "No cable", "Not connected", "The board is not plugged in",
        "No USB Ethernet adapter is plugged in",
        "The board isn't plugged in", "No USB Ethernet adapter plugged in", "Nothing plugged into the main USB port" };
    for (size_t i = 0; i < sizeof texts / sizeof *texts; i++) if (!strcmp(problem, texts[i])) return true;
    return false;
}

static void warn_boards(cJSON *list) {
    segap_usb_board_t *b = core_psram(SEGAP_USB_BOARDS * sizeof *b);
    segap_segment_t *s = core_psram(SEGAP_SEGS * sizeof *s);
    size_t n = b ? segap_usb_boards(b, SEGAP_USB_BOARDS) : 0, k = s ? segap_net_segments(s, SEGAP_SEGS) : 0;
    for (size_t i = 0; i < n; i++) if (b[i].failed[0]) warn(list, "%s: %s", b[i].name, b[i].failed);
    for (size_t i = 0; i < k; i++) {        // the own radio's problem is the hotspot's reason
        bool halow = !strncmp(s[i].on, "halow:", 6);
        if (!s[i].problem[0] || (!halow && strncmp(s[i].on, "wifi:", 5))) continue;
        const char *id = strchr(s[i].on, ':') + 1, *name = id;
        for (size_t m = 0; m < n; m++) if (!strcmp(b[m].link_id, id)) name = b[m].name;
        warn(list, "%s, %s: %s", name, halow ? "HaLow" : "Wi-Fi", s[i].problem);
    }
    free(b);
    free(s);
}

// As an uplink a port is in the list of uplinks.
static void warn_ports(cJSON *list) {
    segap_port_t *p = core_psram(3 * sizeof *p);
    size_t n = p ? segap_net_ports(p, 3) : 0;
    for (size_t i = 0; i < n; i++) if (p[i].problem[0] && p[i].role == SEGAP_ROLE_LAN && !unused(p[i].problem))
        warn(list, "%s: %s", !strcmp(p[i].name, "eth") ? "Ethernet" : !strcmp(p[i].name, "usbeth") ? "USB Ethernet" : "USB port", p[i].problem);
    free(p);
}

static void warn_drivers(cJSON *list) {
    segap_why_t why = { 0 };
    segap_store_state_t s;
    segap_usbport_state_t u = segap_usbport_state(&why);
    if (u == SEGAP_USBPORT_HELD) warn(list, "%s", why.text[0] ? why.text : "A computer is plugged into the main USB port: it stays the console until the next start");
    if (u == SEGAP_USBPORT_ERROR) warn(list, "Main USB port: %s", why.text[0] ? why.text : "its driver did not start");
    why.text[0] = 0;
    char model[16];
    segap_eth_state_t e = segap_eth_state(model, &why);
    if (e == SEGAP_ETH_NONE || e == SEGAP_ETH_SILENT) warn(list, "Ethernet module: %s", why.text[0] ? why.text : e == SEGAP_ETH_NONE ? "none was found: check its wires" : "it doesn't answer any more");
    cJSON *g = segap_gps_status();
    const cJSON *t = cJSON_GetObjectItemCaseSensitive(g, "error"), *state = cJSON_GetObjectItemCaseSensitive(g, "state");
    bool off = cJSON_IsString(state) && !strcmp(state->valuestring, "off");      // for safe mode, or as the one that crashes: warn_safety()
    if (cJSON_IsString(t) && *t->valuestring && !off) warn(list, "GPS: %s", t->valuestring);
    cJSON_Delete(g);
    segap_store_state(&s);
    if (s.state != SEGAP_CARD_EJECTED && s.error[0] && !(s.state == SEGAP_CARD_OFF && segap_safe_mode() != SEGAP_SAFE_NO)) warn(list, "SD card: %s", s.error);
}

static void warn_things(cJSON *list) {
    segap_radio_fw_t f = { 0 };
    segap_radio_fw(&f);
    if (f.problem[0]) warn(list, "The radio's firmware: %s", f.problem);
    cJSON *t = segap_things_json(0, false);
    const cJSON *now = service(t, "espnow");
    const char *state = of(now, "state");
    if (!strcmp(state, "failed") || !strcmp(state, "radio_old")) warn(list, "ESP-NOW: %s", *of(now, "why") ? of(now, "why") : "it doesn't run");
    cJSON_Delete(t);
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
    const char *off = !strcmp(r->off, "eth") ? "Ethernet" : !strcmp(r->off, "usbport") ? "The main USB port" : !strcmp(r->off, "gps") ? "GPS" : !strcmp(r->off, "card") ? "The SD card" :
                      !strcmp(r->off, "espnow") ? "ESP-NOW" : !strcmp(r->off, "lane") ? "The link to the radio's own functions" : r->off;
    if (*off) warn(list, "%s stays off: the device crashed three times with it. \"safe off\" on the console or an update tries it again", off);
    if (r->given_up[0] && strcmp(r->given_up, segap_ident()->version)) warn(list, "Firmware %s crashed again and again and was given up", r->given_up);
    if (segap_cfg_newer()) warn(list, "A newer firmware wrote the settings: this one leaves out what it can't do");
    free(r);
}

static void warn_config(cJSON *list) {
    cJSON *doc = segap_cfg_get(NULL);
    const cJSON *rules = cJSON_GetObjectItemCaseSensitive(cJSON_GetObjectItemCaseSensitive(doc, "acl"), "rules");
    if (cJSON_GetArraySize(rules)) warn(list, "This device doesn't enforce the access policy");
    cJSON_Delete(doc);
    core_warn_config(list);
    if (!core_cfg_write_ok()) warn(list, "The device's storage can't be written: changes are lost with the next restart");
}

cJSON *segap_warnings(void) {
    cJSON *list = cJSON_CreateArray();
    if (!list) return NULL;
    segap_why_t why = { 0 };
    segap_radio_state_t radio = segap_net_radio(NULL, &why);
    if (radio == SEGAP_RADIO_FAILED) warn(list, "SegAP's own Wi-Fi radio doesn't work: %s", why.text[0] ? why.text : "no answer from it");
    if (radio == SEGAP_RADIO_UPDATING) warn(list, "The Wi-Fi radio gets new firmware: don't switch the device off");
    segap_hotspot_t h;
    segap_net_hotspot(&h);
    if (h.reason[0] && radio != SEGAP_RADIO_FAILED) warn(list, "Hotspot: %s", h.reason);
    segap_uplink_t *u = core_psram(SEGAP_UPLINKS * sizeof *u);
    size_t n = u ? segap_net_uplinks(u, SEGAP_UPLINKS) : 0;
    for (size_t i = 0; i < n; i++) if (u[i].problem[0] && !unused(u[i].problem)) warn(list, "Uplink %s: %s", u[i].label[0] ? u[i].label : u[i].name, u[i].problem);
    free(u);
    warn_usb(list);
    warn_boards(list);
    warn_ports(list);
    warn_drivers(list);
    warn_things(list);
    warn_config(list);
    warn_safety(list);
    segap_update_status_t up;
    segap_update_status(&up);
    if (up.rolled_back[0]) warn(list, "Firmware %s did not prove itself and was given up", up.rolled_back);
    return list;
}
