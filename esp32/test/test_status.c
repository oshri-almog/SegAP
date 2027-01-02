// segap_status_json(), segap_warnings() and the console's commands that show things, with every interface behind them faked: empty,
// ordinary, and with every list and text as full as it gets. components/segap/src/status.c, console_look.c.
#include <stdio.h>
#include "esp_netif_ip_addr.h"
static char *esp_ip4addr_ntoa(const esp_ip4_addr_t *a, char *t, int n) { snprintf(t, n, IPSTR, IP2STR(a)); return t; }
#include "status.c"
#include <assert.h>
#include <math.h>

static enum { EMPTY, RIG, FULL } what;
static bool no_plan;
#define N(rig, full) ((size_t)(what == EMPTY ? 0 : what == RIG ? rig : full))
#define FULLEST(t) (memset(t, '"', sizeof t - 1), t[sizeof t - 1] = 0)
#define ALL(t) do { if (what == FULL) FULLEST(t); } while (0)

// ---------------------------------------------------------------- the device

void *core_psram(size_t n) { void *p = malloc(n); memset(p, 0xA5, n); return p; }
int64_t core_ms(void) { return 1234567; }
bool core_online(void) { return what != EMPTY; }
bool core_connected(void) { return false; }
void core_warn_config(cJSON *list) { if (what == FULL) cJSON_AddItemToArray(list, cJSON_CreateString("The last change of the settings was taken back: RC32 A did not take them")); }
bool core_cfg_write_ok(void) { return what != FULL; }
const char *esp_err_to_name(esp_err_t e) { return e ? "ESP_FAIL" : "ESP_OK"; }
const segap_ident_t *segap_ident(void) { static const segap_ident_t i = { .product = "segap", .version = "0.3.0-1", .hostname = "segap-0001" }; return &i; }
static const char *board_id = "firebeetle2-p4";
const segap_board_t *segap_board(void) { return segap_board_find(board_id); }
segap_safe_t segap_safe_mode(void) { return what == FULL ? SEGAP_SAFE_2 : SEGAP_SAFE_NO; }
const char *segap_last_start(void) { return "power on"; }
bool segap_remote_allowed(void) { return false; }
bool segap_crash(segap_crash_t *c) { memset(c, 0, sizeof *c); ALL(c->task); ALL(c->reason); return what == FULL; }
void core_guard_get(guard_rec_t *r) { memset(r, 0, sizeof *r); if (what == FULL) { strcpy(r->off, "card"); FULLEST(r->given_up); } }
size_t heap_caps_get_free_size(uint32_t c) { return 100000; }
size_t heap_caps_get_minimum_free_size(uint32_t c) { return 90000; }
const char *segap_pin_user(int g) { return g == 32 ? "GPS" : NULL; }
bool segap_pin_ok(int g, bool o, segap_why_t *w) { return g == 4; }
esp_err_t segap_fail(segap_why_t *w, esp_err_t e, const char *f, ...) { if (w) strcpy(w->text, "no"); return e; }
static const char *used;
void core_usage(const char *c) { used = c; }

// ---------------------------------------------------------------- the configuration

cJSON *segap_cfg_get(char rev[SEGAP_REV_SIZE]) { return cJSON_Parse("{\"acl\":{\"rules\":[]}}"); }
void segap_cfg_rev(char rev[SEGAP_REV_SIZE]) { strcpy(rev, "0123456789abcdef"); }
bool segap_cfg_newer(void) { return false; }
static uint32_t trial, steps;
static segap_by_t trial_by;
static int undone;
uint32_t segap_cfg_trial_left(void) { return trial; }
segap_by_t segap_cfg_trial_by(void) { return trial_by; }
uint32_t segap_cfg_steps(void) { return steps; }
esp_err_t segap_cfg_keep(void) { return steps ? ESP_ERR_INVALID_STATE : ESP_OK; }
void segap_cfg_undo(const char *why) { undone++; }

static segap_plan_t plan;
segap_plan_t *segap_plan_get(void) {
    if (no_plan) return NULL;
    segap_plan_t *p = malloc(sizeof *p);
    memcpy(p, &plan, sizeof plan);
    return p;
}
void segap_plan_free(segap_plan_t *p) { free(p); }

// ---------------------------------------------------------------- the network

static void up(segap_uplink_t *u, int i) {
    memset(u, 0, sizeof *u);
    strcpy(u->name, i ? "wifi" : "usb:u1"); strcpy(u->label, i ? "Wi-Fi" : "XIAO"); strcpy(u->device, "us0");
    u->state = i ? SEGAP_UP_FAILED : SEGAP_UP_ACTIVE; u->up = true; u->internet = i ? 0 : 1; u->current = !i; u->metric = 10 * (i + 1); u->rtt_ms = i ? 0 : 31; u->since_s = 840;
    u->ip.addr = 0x0201A8C0; u->mask.addr = 0xFFFFFF; u->gateway.addr = 0x0101A8C0; u->rx = 5000000000ull;
    if (i) strcpy(u->problem, "No answer, not even from its router: check the cable or the signal");
    ALL(u->name); ALL(u->label); ALL(u->device); ALL(u->ssid); ALL(u->problem);
}
size_t segap_net_uplinks(segap_uplink_t *o, size_t max) { size_t n = N(2, max); for (size_t i = 0; i < n; i++) up(&o[i], (int)i); return n; }
bool segap_net_current(segap_uplink_t *o) { up(o, 0); return what != EMPTY; }
static char asked[40];
esp_err_t segap_net_uplink_use(const char *n, segap_why_t *w) { strcpy(asked, n); return strcmp(n, "eth") ? ESP_OK : segap_fail(w, ESP_ERR_INVALID_STATE, "no"); }
esp_err_t segap_net_uplink_fault(const char *n, segap_fault_t f, uint32_t s, segap_why_t *w) { snprintf(asked, sizeof asked, "%s %d %u", n, f, s); return ESP_OK; }
void segap_net_dns(esp_ip4_addr_t d[2]) { d[0].addr = d[1].addr = 0x01010101; }
void segap_net_hotspot(segap_hotspot_t *h) { memset(h, 0, sizeof *h); ALL(h->ssid); ALL(h->reason); }
segap_radio_state_t segap_net_radio(char v[20], segap_why_t *w) { return what == EMPTY ? SEGAP_RADIO_NONE : SEGAP_RADIO_UP; }
segap_radio_state_t segap_net_radio_info(segap_radio_t *r, segap_why_t *w) {
    memset(r, 0, sizeof *r);
    if (what != EMPTY) { strcpy(r->chip_name, "ESP32-C6"); strcpy(r->version, "2.13.1"); r->nets = 1; r->band5 = what == FULL; }
    return segap_net_radio(NULL, NULL);
}
size_t segap_net_segments(segap_segment_t *o, size_t max) {
    size_t n = N(3, max);
    for (size_t i = 0; i < n; i++) {
        segap_segment_t *s = &o[i];
        memset(s, 0, sizeof *s);
        strcpy(s->on, i == 0 ? "radio0" : i == 1 ? "wifi:u2" : "halow:u2"); strcpy(s->net_id, "g1"); s->up = true; s->channel = i < 2 ? 3 : 0;
        s->ip.addr = 0x0108C00A; s->mask.addr = i ? 0xC0FFFFFF : 0xFFFFFF; s->clients = 3;
        if (i) strcpy(s->problem, "RC32 A didn't come back");
        ALL(s->net_id); ALL(s->ssid); ALL(s->problem);
    }
    return n;
}
size_t segap_net_clients(segap_client_t *o, size_t max) { size_t n = N(1, max); for (size_t i = 0; i < n; i++) { memset(&o[i], 0, sizeof *o); ALL(o[i].hostname); ALL(o[i].on); } return n; }
size_t segap_net_ports(segap_port_t *o, size_t max) {
    assert(max == 3);
    size_t n = N(1, max);
    for (size_t i = 0; i < n; i++) {
        memset(&o[i], 0, sizeof *o);
        strcpy(o[i].name, "eth"); strcpy(o[i].model, "W5500"); o[i].present = true; o[i].role = SEGAP_ROLE_LAN;
        strcpy(o[i].problem, "There is a router on this cable: set the port to WAN");
        ALL(o[i].model); ALL(o[i].net_id); ALL(o[i].problem);
    }
    return n;
}
esp_err_t segap_net_survey(bool five, segap_channel_t *o, size_t *n, segap_why_t *w) {
    if (five) return segap_fail(w, ESP_ERR_NOT_SUPPORTED, "no");
    *n = 2;
    o[0] = (segap_channel_t){ 1, 7, -40, false };
    o[1] = (segap_channel_t){ 6, 0, 0, true };
    return ESP_OK;
}
int64_t segap_time_ms(void) { return what == EMPTY ? 0 : 1800000000000; }

// ---------------------------------------------------------------- boards, ports, the rest

static const char *again = "-";
void segap_usb_try_again(const char *s) { again = s; }
size_t segap_usb_boards(segap_usb_board_t *o, size_t max) {
    size_t n = N(1, max);
    for (size_t i = 0; i < n; i++) {
        segap_usb_board_t *b = &o[i];
        memset(b, 0, sizeof *b);
        strcpy(b->serial, "0E5EA1000002"); strcpy(b->link_id, "u2"); strcpy(b->name, "RC32 A"); strcpy(b->where, "hub 2"); strcpy(b->board, "rc32"); strcpy(b->halow, "ap");
        b->can_wifi = b->can_ap = true; strcpy(b->owns[0], "usb"); strcpy(b->owns[1], "wifi"); strcpy(b->failed, "wrong HaLow password"); b->login = SEGAP_LOGIN_ASKED;
        ALL(b->name); ALL(b->where); ALL(b->board); ALL(b->halow); ALL(b->login_why); ALL(b->failed); ALL(b->error); ALL(b->fw);
        for (int k = 0; k < 4; k++) ALL(b->owns[k]);
    }
    return n;
}
void segap_usb_show(void) { }
bool segap_usb_problem(segap_why_t *w) { strcpy(w->text, "Something on port 2 of the hub doesn't answer"); return what == RIG; }
segap_usbport_state_t segap_usbport_state(segap_why_t *w) { if (what == FULL && w) FULLEST(w->text); return what == FULL ? SEGAP_USBPORT_HELD : SEGAP_USBPORT_CONSOLE; }
segap_eth_state_t segap_eth_state(char m[16], segap_why_t *w) { m[0] = 0; return what == FULL ? SEGAP_ETH_NONE : SEGAP_ETH_OFF; }
static int looks;
void segap_eth_look(void) { looks++; }
bool segap_location(segap_location_t *l) { memset(l, 0, sizeof *l); l->lat = 1.5; strcpy(l->source, "board"); strcpy(l->serial, "0E5EA1000002"); l->acc_m = what == FULL ? INFINITY : 6; return what != EMPTY; }
cJSON *segap_gps_status(void) { return cJSON_Parse(what == FULL ? "{\"state\":\"none\",\"error\":\"no receiver\"}" : "{\"state\":\"off\"}"); }
void segap_store_state(segap_store_state_t *s) { memset(s, 0, sizeof *s); if (what == FULL) { s->state = SEGAP_CARD_FULL; s->total_mb = 29810; FULLEST(s->name); FULLEST(s->error); } }
cJSON *segap_store_list(const char *d, int f, int m, segap_why_t *w) { return !strcmp(d, "logs") ? cJSON_Parse("[{\"name\":\"a.log\",\"size\":12}]") : NULL; }
esp_err_t segap_store_eject(segap_why_t *w) { return ESP_FAIL; }
void segap_store_mount(void) { looks++; }
void segap_ts_status(segap_ts_status_t *s) { memset(s, 0, sizeof *s); }
void segap_ts_server_text(char *out, size_t n) { strlcpy(out, "relay 4", n); }
void segap_agent_status(segap_agent_status_t *s) { memset(s, 0, sizeof *s); }
void segap_update_status(segap_update_status_t *s) { memset(s, 0, sizeof *s); if (what == RIG) { s->what = SEGAP_FW_RADIO; s->build = 2; } }

// ---------------------------------------------------------------- the radio, sensors, updates

static bool lane_up;
void segap_lane_status(segap_lane_status_t *s) {
    memset(s, 0, sizeof *s);
    s->state = what == EMPTY ? SEGAP_LANE_NO_RADIO : what == RIG ? SEGAP_LANE_UP : SEGAP_LANE_OLD;
    if (what == RIG) { s->abilities = LANE_CAN_ESPNOW; s->known = true; s->heap_free = 66000; s->chip_revision = 102; s->flash_size = 4 << 20; s->echo_us = 812; s->wifi_channel = 6; }
}
bool segap_lane_can(uint8_t a) { assert(a == LANE_CAN_ESPNOW); return lane_up; }
void segap_radio_fw(segap_radio_fw_t *f) {
    memset(f, 0, sizeof *f);
    if (what == EMPTY) return;
    f->possible = true; f->wanted = 1; f->running = what == RIG; f->stored = 1; f->needed = what == FULL;
    ALL(f->problem);
}
static uint32_t echo_bytes, echo_count;
esp_err_t segap_lane_echo(uint32_t bytes, uint32_t count, segap_lane_echo_t *o, segap_why_t *w) {
    echo_bytes = bytes; echo_count = count;
    if (what == FULL) return segap_fail(w, ESP_ERR_NOT_SUPPORTED, "no");
    *o = (segap_lane_echo_t){ count, count - 1, 0, 600, 812, 2000 };
    return ESP_OK;
}
cJSON *segap_things_json(size_t max, bool values) {
    if (what == EMPTY) return NULL;
    cJSON *t = cJSON_Parse(what == RIG ?
        "{\"services\":[{\"via\":\"zigbee\",\"mode\":\"x\"},{\"via\":\"espnow\",\"title\":\"ESP-NOW\",\"mode\":\"gateway\",\"state\":\"running\",\"why\":null,\"mac\":\"0e:5e:a1:00:00:01\",\"channel\":6,\"heard\":1200}],\"devices\":["
        "{\"id\":\"n:0e5ea1000051\",\"name\":\"Garden\",\"listed\":true,\"format\":\"segap\",\"silent\":true,\"rssi\":-61,\"lastS\":1200,\"values\":[{\"name\":\"temp\",\"value\":21.5,\"unit\":\"C\",\"ageS\":1200},{\"name\":\"open\",\"value\":true,\"unit\":\"\",\"ageS\":2},{\"name\":\"mode\",\"value\":\"eco\",\"ageS\":2}]},"
        "{\"id\":\"n:0e5ea1000052\",\"name\":\"\",\"listed\":false,\"format\":\"raw\",\"silent\":false}],\"more\":false}" :
        "{\"services\":[{\"via\":\"espnow\",\"mode\":\"gateway\",\"state\":\"radio_old\",\"why\":\"The radio needs new firmware: System, Updates\"}],\"devices\":[]}");
    assert(t);
    return t;
}
static segap_updates_pick_t picked;
static int checked = -1;
esp_err_t segap_updates_install(const segap_updates_pick_t *p, segap_why_t *w) { picked = *p; return p->from == SEGAP_FROM_SERVER ? segap_fail(w, ESP_ERR_NOT_ALLOWED, "no") : ESP_OK; }
esp_err_t segap_updates_check(segap_from_t f, segap_why_t *w) { checked = f; return ESP_OK; }
static bool no_releases;
cJSON *segap_updates_json(bool all) {
    if (what == EMPTY) return NULL;
    if (all && no_releases) return cJSON_Parse("{\"github\":{\"possible\":false,\"checkedAt\":null,\"newer\":null,\"error\":null},\"server\":{\"possible\":false,\"checkedAt\":null}}");
    return cJSON_Parse(!all ? "{\"auto\":\"off\",\"newer\":null}" : what == FULL ? "{}" :
        "{\"running\":{\"version\":\"0.4.0-1\",\"trial\":true},\"now\":{\"state\":\"LOADING\",\"version\":\"0.4.1-1\",\"message\":\"\",\"done\":1024,\"size\":2048},\"github\":{\"checkedAt\":1,\"newer\":\"0.4.1-1\",\"error\":null},"
        "\"server\":{\"checkedAt\":null,\"device\":null,\"error\":\"This management server can't hand out firmware\"},\"auto\":{\"mode\":\"github\",\"hour\":4,\"zone\":\"utc\",\"test\":false,\"blocked\":null},"
        "\"last\":{\"what\":\"device\",\"from\":\"0.3.0-1\",\"to\":\"0.4.0-1\",\"ok\":true,\"message\":\"\"}}");
}

// ---------------------------------------------------------------- tests

static const cJSON *at(const cJSON *o, const char *path) {
    char p[80];
    strcpy(p, path);
    for (char *k = strtok(p, "."); k && o; k = strtok(NULL, ".")) o = *k >= '0' && *k <= '9' ? cJSON_GetArrayItem(o, atoi(k)) : cJSON_GetObjectItemCaseSensitive(o, k);
    return o;
}
static void want(const cJSON *o, const char *path, const char *value) {     // value: as JSON
    char *t = cJSON_PrintUnformatted(at(o, path));
    if (!t || strcmp(t, value)) { printf("%s: wanted %s, got %s\n", path, value, t ? t : "nothing"); abort(); }
    free(t);
}
static bool warned(const cJSON *s, const char *with) { const cJSON *w; cJSON_ArrayForEach(w, at(s, "warnings")) if (strstr(w->valuestring, with)) return true; return false; }

static cJSON *status(void) {
    cJSON *s = segap_status_json();
    char *t = cJSON_PrintUnformatted(s);
    cJSON *again_ = cJSON_Parse(t);
    assert(again_ && cJSON_GetArraySize(again_) == cJSON_GetArraySize(s));
    cJSON_Delete(again_);
    // everything of 0.2 and of 0.3 is always there
    static const char *const keys[] = { "product", "version", "model", "name", "uptimeS", "timeMs", "safeMode", "lastStart", "remote", "crash", "online", "uplink", "uplinks", "radio", "hotspot",
        "segments", "ports", "usbPort", "ethernet", "boards", "notOn", "location", "gps", "card", "tailscale", "server", "config", "update", "updates", "things", "memory", "warnings" };
    for (size_t i = 0; i < sizeof keys / sizeof *keys; i++) if (!cJSON_HasObjectItem(s, keys[i])) { puts(keys[i]); abort(); }
    free(t);
    return s;
}

static void test_json(void) {
    what = EMPTY;
    cJSON *s = status();
    want(s, "location", "null"); want(s, "uplinks", "[]"); want(s, "segments", "[]"); want(s, "ports", "[]"); want(s, "boards", "[]"); want(s, "warnings", "[]");
    want(s, "notOn", "[\"usbPort\",\"eth\",\"gps\",\"storage\"]"); want(s, "card.state", "\"OFF\""); want(s, "config.trialBy", "null"); want(s, "radio.chip", "null"); want(s, "usbPort.state", "\"CONSOLE\""); want(s, "ethernet.state", "\"OFF\""); want(s, "ethernet.model", "null");
    want(s, "radio.fw", "{\"possible\":false,\"running\":0,\"stored\":0,\"wanted\":0,\"needed\":false,\"problem\":null,\"lane\":\"NO_RADIO\"}"); want(s, "things", "{\"espnow\":{\"mode\":\"off\",\"state\":\"off\",\"why\":null},\"devices\":0,\"silent\":0}");
    want(s, "updates", "null"); want(s, "update.what", "\"device\""); want(s, "update.build", "0");
    cJSON_Delete(s);
    lane_up = true;
    s = status(); want(s, "notOn", "[\"usbPort\",\"eth\",\"gps\",\"storage\",\"espnow\"]"); cJSON_Delete(s);
    what = RIG;
    trial = 60; trial_by = SEGAP_BY_PAGE_TRIAL; steps = SEGAP_STEP_NET | SEGAP_STEP_RESTART | SEGAP_STEP_RADIO;
    plan.usbport.use = SEGAP_PORT_BOARDS; strcpy(plan.eth.module, "w5500"); plan.gps.mode = SEGAP_GPS_AUTO; plan.storage.enabled = true; plan.espnow.mode = SEGAP_NOW_GATEWAY;
    s = status();
    want(s, "uplinks.0.name", "\"usb:u1\""); want(s, "uplinks.0.state", "\"ACTIVE\""); want(s, "uplinks.0.rttMs", "31"); want(s, "uplinks.1.rttMs", "null"); want(s, "uplinks.0.rx", "5000000000");
    want(s, "uplinks.0.label", "\"XIAO\""); want(s, "uplinks.0.sinceS", "840"); want(s, "radio.bands", "[\"2g\"]"); want(s, "segments.1.prefix", "26"); want(s, "segments.0.band", "\"2g\"");
    assert(!at(s, "segments.2.band") && !at(s, "uplinks.0.fault"));
    want(s, "ports.0.role", "\"LAN\""); want(s, "boards.0.can", "[\"wifi\",\"ap\"]"); want(s, "boards.0.owns", "[\"usb\",\"wifi\"]"); want(s, "boards.0.login", "\"ASKED\""); want(s, "boards.0.halow.mode", "\"ap\"");
    want(s, "notOn", "[]"); want(s, "location.source", "\"board\""); want(s, "config.trialBy", "\"PAGE\""); want(s, "config.steps", "[\"NET\",\"RESTART\",\"RADIO\"]");
    want(s, "radio.fw.lane", "\"UP\""); want(s, "radio.fw.running", "1"); want(s, "things", "{\"espnow\":{\"mode\":\"gateway\",\"state\":\"running\",\"why\":null},\"devices\":1,\"silent\":1}");
    want(s, "update.what", "\"radio\""); want(s, "update.build", "2"); want(s, "updates.auto", "\"off\""); assert(!warned(s, "ESP-NOW"));
    assert(warned(s, "RC32 A: wrong HaLow password") && warned(s, "RC32 A, Wi-Fi: RC32 A didn't") && warned(s, "RC32 A, HaLow: ") && warned(s, "Ethernet: There is a router") && warned(s, "Uplink Wi-Fi: No answer")
        && warned(s, "USB port: Something on port 2"));
    cJSON_Delete(s);
    trial_by = SEGAP_BY_CONSOLE;
    s = status();
    want(s, "config.trialBy", "\"PORT\"");
    cJSON_Delete(s);
    trial_by = SEGAP_BY_SERVER;
    no_plan = true;
    s = status();
    want(s, "notOn", "[]"); want(s, "config.trialBy", "\"SERVER\"");
    cJSON_Delete(s);
    no_plan = false;
    what = FULL;
    s = status();
    assert(cJSON_GetArraySize(at(s, "segments")) == SEGAP_SEGS && cJSON_GetArraySize(at(s, "uplinks")) == SEGAP_UPLINKS && cJSON_GetArraySize(at(s, "boards.0.owns")) == 4);
    assert(warned(s, "The SD card stays off") && warned(s, "Safe mode 2") && warned(s, "GPS: no receiver") && warned(s, "Ethernet module: none was found"));
    assert(warned(s, "ESP-NOW: The radio needs new firmware") && warned(s, "The radio's firmware: \"\"")); want(s, "radio.fw.needed", "true"); want(s, "radio.fw.lane", "\"OLD\"");
    cJSON_Delete(s);
    // a device nobody has tried: nothing to switch on
    memset(&plan, 0, sizeof plan);
    board_id = "waveshare-p4-nano";
    lane_up = false;
    s = status();
    want(s, "notOn", "[]");
    cJSON_Delete(s);
    board_id = "firebeetle2-p4";
}

static char *out;
static const char *say(void (*fn)(int, char **), const char *line) {
    static char words[100];
    char *w[8];
    size_t size;
    int n = 0;
    free(out);
    used = NULL;
    strcpy(words, line);
    for (char *p = strtok(words, " "); p; p = strtok(NULL, " ")) w[n++] = p;
    FILE *f = open_memstream(&out, &size), *was = stdout;
    stdout = f;
    fn(n, w);
    stdout = was;
    fclose(f);
    return out;
}
#define SAYS(fn, line, text) do { if (!strstr(say(fn, line), text)) { printf("%s: no \"%s\" in\n%s", line, text, out); abort(); } } while (0)

static void test_commands(void) {
    for (int i = EMPTY; i <= FULL; i++) for (no_plan = false; ; no_plan = true) {
        what = i;
        plan.n_net = i == FULL ? SEGAP_NETS : 0; plan.n_seg = i == FULL ? SEGAP_SEGS : 0; plan.n_link = i == FULL ? SEGAP_LINKS : 0; plan.n_uplink = i == FULL ? SEGAP_UPLINKS : 0;
        for (int k = 0; k < SEGAP_LINKS; k++) { plan.link[k].n_behind = 8; FULLEST(plan.link[k].name); FULLEST(plan.link[k].halow.ssid); strcpy(plan.link[k].halow.password, "secret-halow"); }
        for (int k = 0; k < SEGAP_NETS; k++) { FULLEST(plan.net[k].name); strcpy(plan.net[k].password, "secret-net"); }
        strcpy(plan.wifi[0].password, "secret-wifi");
        say(core_cmd_net, "net"); say(core_cmd_usb, "usb"); say(core_cmd_ports, "ports"); say(core_cmd_uplink, "uplink"); say(core_cmd_settings, "settings"); say(core_cmd_pins, "pins"); say(core_cmd_card, "card"); say(core_cmd_radio, "radio"); say(core_cmd_things, "things"); say(core_cmd_update, "update");
        assert(!strstr(say(core_cmd_plan, "plan"), "secret") && *out);
        if (no_plan) break;
    }
    no_plan = false;
    what = RIG;
    SAYS(core_cmd_net, "net", "usb:u1"); SAYS(core_cmd_net, "net", "wifi:u2"); SAYS(core_cmd_usb, "usb", "on hub 2"); SAYS(core_cmd_ports, "ports", "main USB port: console");
    SAYS(core_cmd_uplink, "uplink use usb:u1", "until the next restart"); assert(!strcmp(asked, "usb:u1"));
    SAYS(core_cmd_uplink, "uplink use eth", "no");
    SAYS(core_cmd_uplink, "uplink fault wifi internet 30", "fails for 30 s"); assert(!strcmp(asked, "wifi 3 30"));
    SAYS(core_cmd_uplink, "uplink fault wifi none", "itself again");
    strcpy(asked, "x");
    const char *const wrong[] = { "uplink use", "uplink fault", "uplink fault wifi", "uplink fault wifi x", "uplink fault wifi link 1 2", "uplink x y z" };
    for (size_t i = 0; i < sizeof wrong / sizeof *wrong; i++) { say(core_cmd_uplink, wrong[i]); assert(used && !strcmp(asked, "x")); }
    SAYS(core_cmd_usb, "usb again", "once more"); assert(!again);
    SAYS(core_cmd_usb, "usb again 0E5EA1000002", "once more"); assert(again && !strcmp(again, "0E5EA1000002"));
    SAYS(core_cmd_survey, "survey", "<- best"); SAYS(core_cmd_survey, "survey 5g", "no"); say(core_cmd_survey, "survey x"); assert(used);
    SAYS(core_cmd_settings, "settings", "Waiting for the network"); SAYS(core_cmd_settings, "settings keep", "Not yet"); SAYS(core_cmd_settings, "settings undo", "come back"); assert(undone == 1);
    trial = steps = 0;
    SAYS(core_cmd_settings, "settings keep", "Kept"); SAYS(core_cmd_settings, "settings undo", "Nothing is on trial"); assert(undone == 1);
    SAYS(core_cmd_card, "card list", "a.log"); SAYS(core_cmd_card, "card list x", "can't be read"); SAYS(core_cmd_card, "card eject", "ESP_FAIL"); SAYS(core_cmd_card, "card mount", "Looking");
    SAYS(core_cmd_ports, "ports look", "Looking"); assert(looks == 2);
    SAYS(core_cmd_radio, "radio", "firmware 2.13.1, build 1 (stored 1, wanted 1)\n"); SAYS(core_cmd_radio, "radio", "up, with ESP-NOW; "); SAYS(core_cmd_radio, "radio", "64 KB free"); SAYS(core_cmd_radio, "radio", "chip v1.2, 4 MB");
    SAYS(core_cmd_radio, "radio echo", "99 of 100 messages of 50 bytes"); SAYS(core_cmd_radio, "radio echo 1400 20", "812 on average"); assert(echo_bytes == 1400 && echo_count == 20);
    const char *const bad[] = { "radio x", "radio echo 0", "radio echo 1501", "radio echo 50 1001", "radio echo 50 -1", "radio echo 1 1 1", "radio load x" };
    echo_bytes = 0;
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) { say(core_cmd_radio, bad[i]); assert(used && !echo_bytes); }
    SAYS(core_cmd_radio, "radio load", "being loaded"); assert(picked.what == SEGAP_FW_RADIO && picked.from == SEGAP_FROM_GITHUB && !picked.by_server && !picked.version[0]);
    SAYS(core_cmd_things, "things", "ESP-NOW: gateway, running; address 0e:5e:a1:00:00:01, channel 6"); SAYS(core_cmd_things, "things", "\"Garden\" segap, -61 dBm, heard 1200 s ago, SILENT"); SAYS(core_cmd_things, "things", "temp = 21.5 C"); SAYS(core_cmd_things, "things", "open = yes");
    SAYS(core_cmd_things, "things", "mode = eco"); SAYS(core_cmd_things, "things", "not in the list");
    SAYS(core_cmd_update, "update", "firmware 0.4.0-1, on trial"); SAYS(core_cmd_update, "update", "(1 of 2 KB)"); SAYS(core_cmd_update, "update", "GitHub: has 0.4.1-1\n"); SAYS(core_cmd_update, "update", "management server: not asked yet; This"); SAYS(core_cmd_update, "update", "at 4 o'clock (utc), no test versions\n");
    SAYS(core_cmd_update, "update", "last: device from 0.3.0-1 to 0.4.0-1: ok");
    SAYS(core_cmd_update, "update check", "Looking"); assert(checked == SEGAP_FROM_GITHUB); SAYS(core_cmd_update, "update check server", "Looking"); assert(checked == SEGAP_FROM_SERVER);
    SAYS(core_cmd_update, "update install", "being loaded"); assert(picked.what == SEGAP_FW_DEVICE && picked.from == SEGAP_FROM_GITHUB); SAYS(core_cmd_update, "update install server", "no"); assert(picked.from == SEGAP_FROM_SERVER);
    no_releases = true;
    SAYS(core_cmd_update, "update", "GitHub: this firmware has no releases there\n"); SAYS(core_cmd_update, "update", "management server: not asked yet\n");
    no_releases = false;
    const char *const bad2[] = { "update x", "update check x", "update install github now" };
    checked = -1;
    for (size_t i = 0; i < sizeof bad2 / sizeof *bad2; i++) { say(core_cmd_update, bad2[i]); assert(used && checked == -1); }
    SAYS(core_cmd_pins, "pins", "GPIO32 GPS\n"); SAYS(core_cmd_pins, "pins", "GPIO4  free\n");
    free(out);
}

int main(void) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    test_json(); test_commands();
    puts("status: all good");
}
