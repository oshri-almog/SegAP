#include "board_rules.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "console_parse.h"

static void copy(char *out, size_t size, const char *s) {
    snprintf(out, size, "%s", s ? s : "");
    // cut in the middle of a UTF-8 character: drop its start
    size_t n = strlen(out);
    if (s && strlen(s) > n) {
        while (n && ((unsigned char)out[n - 1] & 0xC0) == 0x80) n--;
        if (n && (unsigned char)out[n - 1] >= 0xC0) n--;
        out[n] = 0;
    }
    for (; *out; out++) if ((unsigned char)*out < 0x20 || *out == 0x7F) *out = ' ';
}

static const char *str(const cJSON *o, const char *key) {
    const char *s = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(o, key));
    return s ? s : "";
}

static bool flag(const cJSON *o, const char *key, bool absent) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    return cJSON_IsBool(v) ? cJSON_IsTrue(v) : absent;
}

bool board_serial(const char *t, char out[13]) {
    int n = 0;
    out[0] = 0;
    for (; t && *t; t++) {
        char c = *t;
        if (c == ':' || c == '-' || c == ' ') continue;
        if (c >= 'a' && c <= 'f') c = (char)(c - 32);
        if (!((c >= '0' && c <= '9') || (c >= 'A' && c <= 'F')) || n == 12) { out[0] = 0; return false; }
        out[n++] = c;
    }
    out[n == 12 ? 12 : 0] = 0;
    return n == 12;
}

static int num(const cJSON *o, const char *key) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    return cJSON_IsNumber(v) ? v->valueint : 0;
}

static const cJSON *obj(const cJSON *o, const char *key) { return cJSON_GetObjectItemCaseSensitive(o, key); }

static bool lists(const cJSON *o, const char *key, const char *word) {
    const cJSON *x;
    cJSON_ArrayForEach(x, obj(o, key)) if (cJSON_IsString(x) && !strcmp(x->valuestring, word)) return true;
    return false;
}

bool board_mac(const char *t, uint8_t out[6]) {
    char s[13];
    memset(out, 0, 6);
    if (!board_serial(t, s)) return false;
    for (int i = 0; i < 6; i++) { char x[3] = { s[2 * i], s[2 * i + 1], 0 }; out[i] = (uint8_t)strtoul(x, NULL, 16); }
    return true;
}

static void read_caps(const cJSON *sys, board_status_t *o) {
    const cJSON *c = obj(sys, "caps");
    o->can_wan = lists(c, "usb_modes", "wan");
    o->can_confirm = flag(obj(c, "mgmt"), "confirm", false);
    o->can_wifi = flag(c, "wifi", false);
    o->can_eth = flag(c, "eth", false);
    o->can_client = lists(c, "halow_modes", "sta");
    o->can_ap = lists(c, "halow_modes", "ap");
    o->can_mesh = lists(c, "halow_modes", "mesh_gw");
    o->can_isolate = flag(c, "lan_isolate", false);
    o->can_block = flag(c, "wifi_blocked", false);
    o->can_position = flag(c, "gps_set", false);
}

static void read_radios(const cJSON *j, board_status_t *o) {
    const cJSON *w = obj(j, "wifi"), *h = obj(j, "halow");
    copy(o->wifi, sizeof o->wifi, str(w, "mode"));
    o->wifi_up = str(w, "ap_mac")[0] != 0;
    o->wifi_channel = (uint8_t)num(w, "ap_channel");
    o->wifi_clients = (uint8_t)cJSON_GetArraySize(obj(w, "clients"));
    copy(o->halow, sizeof o->halow, str(h, "mode"));
    bool up = !strcmp(o->halow, "sta") || !strcmp(o->halow, "mesh_point");      // an uplink: it has to be connected
    o->halow_up = flag(h, "started", false) && (!up || flag(h, "connected", false));
    copy(o->region, sizeof o->region, str(h, "region"));
    o->halow_channel = (uint8_t)num(h, "channel");
    o->halow_bw = (uint8_t)num(h, "bw");
    o->halow_clients = (uint8_t)(cJSON_GetArraySize(obj(h, "clients")) + cJSON_GetArraySize(obj(h, "peers")));
    o->halow_khz = num(h, "freq_khz") > 0 ? (uint32_t)num(h, "freq_khz") : 0;
    o->halow_rssi = (int8_t)num(h, "rssi");
    board_mac(str(h, "bssid"), o->halow_bssid);
}

static void add_own(board_status_t *o, const char *text) {
    const uint32_t ip = board_ip4(text);
    for (int i = 0; ip && i < 6 && o->own[i] != ip; i++) if (!o->own[i]) { o->own[i] = ip; return; }
}

static void read_own(const cJSON *j, board_status_t *o) {
    const cJSON *x;
    add_own(o, str(obj(j, "usb"), "ip"));
    add_own(o, str(obj(j, "halow"), "ip"));
    add_own(o, str(obj(j, "wifi"), "ap_ip"));
    add_own(o, str(obj(j, "wifi"), "sta_ip"));
    add_own(o, str(obj(j, "eth"), "ip"));
    cJSON_ArrayForEach(x, obj(j, "lans")) add_own(o, str(x, "ip"));
    cJSON_ArrayForEach(x, obj(j, "uplinks")) add_own(o, str(x, "ip"));
}

bool board_status_read(const cJSON *j, board_status_t *o) {
    memset(o, 0, sizeof *o);
    const cJSON *sys = obj(j, "sys"), *usb = obj(j, "usb"), *wait = obj(sys, "config_pending");
    if (!cJSON_IsObject(sys) || !cJSON_IsObject(usb) || !str(sys, "fw")[0]) return false;
    copy(o->fw, sizeof o->fw, str(sys, "fw"));
    copy(o->hostname, sizeof o->hostname, str(sys, "hostname"));
    copy(o->kind, sizeof o->kind, str(sys, "board"));
    copy(o->rev, sizeof o->rev, str(sys, "rev"));
    copy(o->wait_rev, sizeof o->wait_rev, str(wait, "rev"));
    copy(o->wait_prev, sizeof o->wait_prev, str(wait, "prev_rev"));
    const char *m = str(usb, "mode");
    if (!m[0] || !strcmp(m, "off") || !strcmp(m, "lan") || !strcmp(m, "wan")) copy(o->mode, sizeof o->mode, m[0] ? m : "off");
    copy(o->usb_error, sizeof o->usb_error, str(usb, "error"));
    o->paused = str(usb, "paused")[0] != 0;
    o->restart_due = flag(sys, "restart_pending", false);
    o->factory_login = flag(sys, "default_pass", false);
    o->eth_link = flag(obj(j, "eth"), "link", false);
    read_own(j, o);
    read_caps(sys, o);
    read_radios(j, o);
    return true;
}

// ---------------------------------------------------------------- state

#define PAUSED "The board is in flashing or safe mode: unplug it and plug it in again"

static const char *first(const char *a, const char *b) { return a && a[0] ? a : b && b[0] ? b : ""; }
static const char *why_not(const board_view_t *v) { return first(v->link_error, first(v->failed, v->op_error)); }

static board_st_t client_state(const board_view_t *v, char *e, size_t size) {
    if (v->peer_ms < BOARD_PEER_MS) {
        copy(e, size, first(v->link_error, first(v->api_error, first(v->failed, v->op_error))));
        return BS_READY;
    }
    if (v->known && v->st.paused) { copy(e, size, PAUSED); return BS_ERROR; }
    if (v->net_up_ms < BOARD_LEASE_MS) return BS_STARTING;
    if (why_not(v)[0]) copy(e, size, why_not(v));
    else if (v->known && strcmp(v->st.mode, "wan") != 0) copy(e, size, "The board doesn't get its internet from this device yet: its USB mode must be WAN");
    else copy(e, size, "The board doesn't answer on USB: unplug it and plug it in again");
    return BS_NO_LEASE;
}

static board_st_t net_state(const board_view_t *v, char *e, size_t size) {
    if (v->client && v->net_up && v->lease) return client_state(v, e, size);
    if (v->net_up && v->lease) {
        copy(e, size, first(v->link_error, first(v->api_error, first(v->failed, v->op_error))));
        return BS_READY;
    }
    if (v->known && v->st.paused) { copy(e, size, PAUSED); return BS_ERROR; }
    if (!v->net_up) {
        if (v->attached_ms < BOARD_GRACE_MS) return BS_STARTING;
        copy(e, size, first(v->link_error, first(v->st.usb_error, "The board's USB network doesn't start: unplug it and plug it in again")));
        return BS_ERROR;
    }
    if (v->net_up_ms < BOARD_LEASE_MS) return BS_STARTING;
    if (why_not(v)[0]) copy(e, size, why_not(v));
    else if (!v->halow) copy(e, size, "The network adapter gives no address (DHCP)");
    else if (v->known && !strcmp(v->st.mode, "wan")) copy(e, size, "The board takes its internet from USB: its USB mode must be LAN");
    else copy(e, size, "The board gives no address: its USB mode must be LAN");
    return BS_NO_LEASE;
}

static board_st_t console_state(const board_view_t *v, char *e, size_t size) {
    if (v->known && v->st.paused) { copy(e, size, PAUSED); return BS_ERROR; }
    if (v->known && !strcmp(v->st.mode, "off")) { copy(e, size, first(v->failed, v->op_error)); return BS_CONSOLE; }
    if (v->attached_ms < BOARD_GRACE_MS) return BS_STARTING;
    if (!v->known) copy(e, size, "An ESP32 is plugged in that doesn't answer like a HaLow board: flashing mode, or other firmware");
    else copy(e, size, first(v->st.usb_error, "The board's USB network is switched on but doesn't run: unplug it and plug it in again"));
    return BS_ERROR;
}

board_st_t board_state(const board_view_t *v, char *e, size_t size) {
    e[0] = 0;
    if (v->busy) return BS_BUSY;
    if (v->link && !v->link_enabled) return BS_OFF;
    if (v->client && !v->halow) { copy(e, size, "This USB network adapter can't get its internet from this device"); return BS_ERROR; }
    if (!v->has_net) return console_state(v, e, size);
    if (!v->link) {
        if (v->attached_ms < BOARD_GRACE_MS) return BS_STARTING;    // a link is added once its status is known
        copy(e, size, first(v->link_error, v->op_error));
        if (!e[0] && v->known && !strcmp(v->st.mode, "wan")) copy(e, size, "The board takes its internet from USB: make it the router to use it here");
        return BS_OFF;
    }
    return net_state(v, e, size);
}

bool board_op_over(bool ready, bool *away, uint32_t since, uint32_t max) {
    if (!ready) *away = true;
    return since >= max || (ready && (*away || since >= 20000));
}

bool board_silent_restart(uint32_t silent, uint32_t since, int restarts) {
    if (silent < 60000) return false;
    return restarts <= 0 || since >= 60000u << (restarts - 1 < 4 ? restarts - 1 : 4);
}

// ---------------------------------------------------------------- the link of a new board

uint32_t board_ip4(const char *s) {
    uint32_t v = 0;
    for (int part = 0; part < 4; part++) {
        int n = 0, x = 0;
        while (*s >= '0' && *s <= '9' && n < 4) { x = x * 10 + (*s++ - '0'); n++; }
        if (n < 1 || n > 3 || x > 255 || (part < 3 && *s++ != '.')) return 0;
        v = v << 8 | (uint32_t)x;
    }
    return *s ? 0 : v;
}

void board_ip4_text(uint32_t ip, char out[16]) {
    snprintf(out, 16, "%u.%u.%u.%u", (unsigned)(ip >> 24), (unsigned)(ip >> 16 & 255), (unsigned)(ip >> 8 & 255), (unsigned)(ip & 255));
}

// Also by a name that was left when its link went: the new board would get what the old one had.
static bool named(const cJSON *list, const char *id) {          // "wifi:u1", "halow:u1", "usb:u1"
    const cJSON *x;
    cJSON_ArrayForEach(x, list) {
        const char *s = x->string ? x->string : cJSON_GetStringValue(x), *p = s ? strchr(s, ':') : NULL;
        if (p && !strcmp(p + 1, id)) return true;
    }
    return false;
}

static bool id_used(const cJSON *doc, const char *id) {
    static const char *const in[] = { "usbLinks", "groups" };
    const cJSON *g;
    cJSON_ArrayForEach(g, obj(doc, "groups")) if (named(obj(g, "on"), id)) return true;
    cJSON_ArrayForEach(g, obj(doc, "profiles")) if (named(obj(g, "radios"), id)) return true;
    if (named(obj(obj(doc, "esp32"), "uplinks"), id) || named(obj(obj(doc, "esp32"), "uplinkCheck"), id)) return true;
    for (int i = 0; i < 2; i++) {
        const cJSON *x;
        cJSON_ArrayForEach(x, obj(doc, in[i])) if (!strcmp(str(x, "id"), id)) return true;
    }
    return false;
}

const char *board_link_add(cJSON *doc, const char *serial, bool internet) {
    cJSON *links = cJSON_GetObjectItemCaseSensitive(doc, "usbLinks");
    const cJSON *x;
    char s[13];
    cJSON_ArrayForEach(x, links) if (board_serial(str(x, "serial"), s) && !strcmp(s, serial)) return NULL;
    if (!cJSON_IsArray(links)) {
        cJSON_DeleteItemFromObjectCaseSensitive(doc, "usbLinks");
        links = cJSON_AddArrayToObject(doc, "usbLinks");
        if (!links) return "Not enough memory";
    }
    if (cJSON_GetArraySize(links) >= 4) return "At most 4 USB links";
    char id[17], name[16];
    for (int n = 1; ; n++) {
        snprintf(id, sizeof id, "u%d", n);
        if (!id_used(doc, id)) break;
    }
    snprintf(name, sizeof name, "RC32 %s", serial + 8);
    cJSON *l = cJSON_CreateObject();
    if (!l) return "Not enough memory";
    bool ok = cJSON_AddStringToObject(l, "id", id) && cJSON_AddStringToObject(l, "name", name) && cJSON_AddStringToObject(l, "serial", serial) &&
              cJSON_AddStringToObject(l, "mode", "RC32_ROUTER") && cJSON_AddBoolToObject(l, "enabled", true) &&
              cJSON_AddBoolToObject(l, "internetSource", internet) && cJSON_AddArrayToObject(l, "canReach") &&
              cJSON_AddArrayToObject(l, "remoteSubnets");
    if (!ok || !cJSON_AddItemToArray(links, l)) { cJSON_Delete(l); return "Not enough memory"; }
    return NULL;
}

bool board_frame_from(const uint8_t *f, size_t n, uint32_t ip) {
    if (n < 34 || f[12] != 0x08 || (f[13] != 0x00 && f[13] != 0x06)) return false;
    const uint8_t *a = f + (f[13] ? 28 : 26);       // ARP: the sender's address; IPv4: the source
    return ((uint32_t)a[0] << 24 | (uint32_t)a[1] << 16 | (uint32_t)a[2] << 8 | a[3]) == ip;
}

static const cJSON *unit(const cJSON *units, const char *name) {        // NULL name: the board itself
    const cJSON *u;
    cJSON_ArrayForEach(u, units) if (name ? name[0] && !strcmp(str(u, "name"), name) : flag(u, "self", false)) return u;
    return NULL;
}

bool board_loop(const cJSON *j, const char (*own)[13], int n, char name[33]) {
    const cJSON *units = obj(j, "units"), *u = unit(units, NULL);
    for (int hops = 0; u && hops < 32; hops++) {
        if (!(u = unit(units, str(u, "parent")))) return false;
        char s[13];
        if (!board_serial(str(u, "fm"), s)) continue;
        for (int i = 0; i < n; i++) if (!strcmp(own[i], s)) { copy(name, 33, str(u, "name")); return true; }
    }
    return false;
}

int board_blocked(const cJSON *j, const uint8_t (*mac)[6], int n, uint32_t *out, int max) {
    const cJSON *d;
    int k = 0;
    cJSON_ArrayForEach(d, obj(j, "devices")) {
        uint8_t m[6];
        const uint32_t ip = board_ip4(str(d, "ip"));
        if (k == max) break;
        if (!ip || !board_mac(str(d, "mac"), m)) continue;
        for (int i = 0; i < n; i++) if (!memcmp(mac[i], m, 6)) { out[k++] = ip; break; }
    }
    return k;
}

// ---------------------------------------------------------------- login, API

static bool plain(const char *s) {
    for (; *s; s++) if ((unsigned char)*s < 0x20 || *s == 0x7F) return false;
    return true;
}

const char *board_login_problem(const char *user, const char *pass) {
    if (strlen(user) > 64) return "The user name is too long (at most 64 characters)";
    if (strlen(pass) > 128) return "The password is too long (at most 128 characters)";
    if (!plain(user) || !plain(pass)) return "The login can't contain line ends or other control characters";
    if (strchr(user, ':')) return "The user name can't contain a colon";
    return NULL;
}

const char *board_pass_problem(const char *p) {
    size_t n = strlen(p);
    if (n < 8) return "The board's new password must have at least 8 characters";
    if (n > 63) return "The board's new password can have at most 63 characters";
    for (; *p; p++) if (*p < 32 || *p > 126) return "Use plain ASCII characters only for the board's new password";
    return NULL;
}

char *board_pass_line(const char *p) {
    static const char head[] = "config set {\"sys\":{\"admin_pass\":\"";
    char *line = malloc(sizeof head + 2 * strlen(p) + 4);       // no copy of the password in memory that isn't wiped
    if (!line) return NULL;
    char *o = line + sizeof head - 1;
    memcpy(line, head, sizeof head - 1);
    for (; *p; p++) {
        if (*p == '"' || *p == '\\') *o++ = '\\';
        *o++ = *p;
    }
    memcpy(o, "\"}}", 4);
    return line;
}

bool board_may_try(const board_tries_t *t, uint32_t now) { return t->fails < 4 || now - t->last >= BOARD_QUIET_MS; }

void board_tried(board_tries_t *t, int code, uint32_t now) {
    if (code >= 200 && code <= 299) t->fails = 0;
    if (code != 401) return;
    if (t->fails && now - t->last >= BOARD_QUIET_MS) t->fails = 0;
    t->fails++;
    t->last = now;
}

void board_login_join(char out[LOGIN_TEXT_MAX], const char *user, const char *pass) {
    snprintf(out, LOGIN_TEXT_MAX, "%.64s\n%.128s", user[0] ? user : "admin", pass);
}

bool board_login_split(const char *t, char user[65], char pass[129]) {
    const char *nl = strchr(t, '\n');
    user[0] = pass[0] = 0;
    if (!nl || nl == t || nl - t > 64 || strlen(nl + 1) > 128) return false;
    memcpy(user, t, (size_t)(nl - t));
    user[nl - t] = 0;
    strcpy(pass, nl + 1);
    return true;
}

void board_http_error(int code, const char *body, char *out, size_t size) {
    char said[90] = "";
    if (body && con_json_depth_ok(body, strlen(body), JSON_DEPTH_MAX)) {
        cJSON *j = cJSON_Parse(body);
        const char *s = str(j, "error");
        if (s[0]) copy(said, sizeof said, s);
        else if (!j && body[0] != '<' && body[0] != '{') copy(said, sizeof said, body);
        cJSON_Delete(j);
    }
    if (code <= 0) copy(out, size, "Can't reach the board");
    else if (code == 401) copy(out, size, "wrong RC32 password: type the board's own admin password, or set a new one over USB (setup page)");
    else if (code == 403) snprintf(out, size, "The board refuses SegAP: %s", said[0] ? said : "access denied");
    else if (said[0]) copy(out, size, said);
    else snprintf(out, size, "The board answered with an error (HTTP %d)", code);
}

bool board_mask_ok(uint32_t m) {
    uint32_t inv = ~m;
    return (inv & (inv + 1)) == 0 && m >= 0xFFFF0000u && m <= 0xFFFFFFFCu;
}
