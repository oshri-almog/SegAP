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

bool board_status_read(const cJSON *j, board_status_t *o) {
    memset(o, 0, sizeof *o);
    const cJSON *sys = cJSON_GetObjectItemCaseSensitive(j, "sys"), *usb = cJSON_GetObjectItemCaseSensitive(j, "usb");
    if (!cJSON_IsObject(sys) || !cJSON_IsObject(usb) || !str(sys, "fw")[0]) return false;
    copy(o->fw, sizeof o->fw, str(sys, "fw"));
    copy(o->hostname, sizeof o->hostname, str(sys, "hostname"));
    const char *m = str(usb, "mode");
    if (!m[0] || !strcmp(m, "off") || !strcmp(m, "lan") || !strcmp(m, "wan")) copy(o->mode, sizeof o->mode, m[0] ? m : "off");
    copy(o->usb_error, sizeof o->usb_error, str(usb, "error"));
    o->paused = str(usb, "paused")[0] != 0;
    const cJSON *m2, *caps = cJSON_GetObjectItemCaseSensitive(sys, "caps");
    cJSON_ArrayForEach(m2, cJSON_GetObjectItemCaseSensitive(caps, "usb_modes")) o->can_wan |= cJSON_IsString(m2) && !strcmp(m2->valuestring, "wan");
    return true;
}

// ---------------------------------------------------------------- state

#define PAUSED "The board is in flashing or safe mode: unplug it and plug it in again"

static const char *first(const char *a, const char *b) { return a && a[0] ? a : b && b[0] ? b : ""; }

static board_st_t client_state(const board_view_t *v, char *e, size_t size) {
    if (v->peer_ms < BOARD_PEER_MS) {
        copy(e, size, first(v->link_error, first(v->api_error, v->op_error)));
        return BS_READY;
    }
    if (v->known && v->st.paused) { copy(e, size, PAUSED); return BS_ERROR; }
    if (v->net_up_ms < BOARD_LEASE_MS) return BS_STARTING;
    if (first(v->link_error, v->op_error)[0]) copy(e, size, first(v->link_error, v->op_error));
    else if (v->known && strcmp(v->st.mode, "wan") != 0) copy(e, size, "The board isn't set up as this board's client yet: its USB mode must be WAN");
    else copy(e, size, "The board doesn't answer on USB: unplug it and plug it in again");
    return BS_NO_LEASE;
}

static board_st_t net_state(const board_view_t *v, char *e, size_t size) {
    if (v->client && v->net_up && v->lease) return client_state(v, e, size);
    if (v->net_up && v->lease) {
        copy(e, size, first(v->link_error, first(v->api_error, v->op_error)));
        return BS_READY;
    }
    if (v->known && v->st.paused) { copy(e, size, PAUSED); return BS_ERROR; }
    if (!v->net_up) {
        if (v->attached_ms < BOARD_GRACE_MS) return BS_STARTING;
        copy(e, size, first(v->link_error, first(v->st.usb_error, "The board's USB network doesn't start: unplug it and plug it in again")));
        return BS_ERROR;
    }
    if (v->net_up_ms < BOARD_LEASE_MS) return BS_STARTING;
    if (first(v->link_error, v->op_error)[0]) copy(e, size, first(v->link_error, v->op_error));
    else if (!v->halow) copy(e, size, "The network adapter gives no address (DHCP)");
    else if (v->known && !strcmp(v->st.mode, "wan")) copy(e, size, "The board takes its internet from USB: its USB mode must be LAN");
    else copy(e, size, "The board gives no address: its USB mode must be LAN");
    return BS_NO_LEASE;
}

static board_st_t console_state(const board_view_t *v, char *e, size_t size) {
    if (v->known && v->st.paused) { copy(e, size, PAUSED); return BS_ERROR; }
    if (v->known && !strcmp(v->st.mode, "off")) { copy(e, size, v->op_error); return BS_CONSOLE; }
    if (v->attached_ms < BOARD_GRACE_MS) return BS_STARTING;
    if (!v->known) copy(e, size, "An ESP32 is plugged in that doesn't answer like a HaLow board: flashing mode, or other firmware");
    else copy(e, size, first(v->st.usb_error, "The board's USB network is switched on but doesn't run: unplug it and plug it in again"));
    return BS_ERROR;
}

board_st_t board_state(const board_view_t *v, char *e, size_t size) {
    e[0] = 0;
    if (v->busy) return BS_BUSY;
    if (v->link && !v->link_enabled) return BS_OFF;
    if (v->client && !v->halow) { copy(e, size, "This USB network adapter can't get its internet from this board"); return BS_ERROR; }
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

// ---------------------------------------------------------------- config

static uint32_t ip4(const char *s) {        // 0 = none, or not one
    uint32_t v = 0;
    for (int part = 0; part < 4; part++) {
        int n = 0, x = 0;
        while (*s >= '0' && *s <= '9' && n < 4) { x = x * 10 + (*s++ - '0'); n++; }
        if (n < 1 || n > 3 || x > 255 || (part < 3 && *s++ != '.')) return 0;
        v = v << 8 | (uint32_t)x;
    }
    return *s ? 0 : v;
}
static void ip4_text(uint32_t ip, char out[16]) {
    snprintf(out, 16, "%u.%u.%u.%u", (unsigned)(ip >> 24), (unsigned)(ip >> 16 & 255), (unsigned)(ip >> 8 & 255), (unsigned)(ip & 255));
}
static uint32_t mask_of(int prefix) { return prefix < 1 || prefix > 32 ? 0 : 0xFFFFFFFFu << (32 - prefix); }

static bool names(const cJSON *o, const char *id) {     // whether its canReach has that id
    const cJSON *x;
    cJSON_ArrayForEach(x, cJSON_GetObjectItemCaseSensitive(o, "canReach")) if (id[0] && cJSON_IsString(x) && !strcmp(x->valuestring, id)) return true;
    return false;
}

static const cJSON *hotspot_group(const cJSON *doc) {
    const cJSON *g;
    cJSON_ArrayForEach(g, cJSON_GetObjectItemCaseSensitive(doc, "groups")) if (cJSON_IsObject(g) && flag(g, "enabled", true)) return g;
    return NULL;
}

static void read_behind(const cJSON *l, board_link_t *o) {
    const cJSON *x;
    cJSON_ArrayForEach(x, cJSON_GetObjectItemCaseSensitive(l, "remoteSubnets")) {
        char t[16];
        const char *s = cJSON_IsString(x) ? x->valuestring : "", *slash = strchr(s, '/');
        size_t n = slash ? (size_t)(slash - s) : 0;
        if (!n || n >= sizeof t || o->n_behind == BOARD_BEHIND) continue;
        memcpy(t, s, n);
        t[n] = 0;
        board_net_t net = { ip4(t), mask_of(atoi(slash + 1)) };
        if (net.ip && net.mask) o->behind[o->n_behind++] = net;
    }
}

static void read_client(const cJSON *doc, const cJSON *l, board_link_t *o) {
    const cJSON *p = cJSON_GetObjectItemCaseSensitive(l, "prefix"), *g = hotspot_group(doc);
    o->mask = mask_of(cJSON_IsNumber(p) ? p->valueint : 24);
    o->ip = ip4(str(l, "gateway"));
    o->peer = ip4(str(l, "peerIp"));
    if (!o->mask || !o->peer || o->ip == o->peer || ((o->ip ^ o->peer) & o->mask)) o->ip = 0;
    const cJSON *d1 = cJSON_GetObjectItemCaseSensitive(l, "dns1"), *d2 = cJSON_GetObjectItemCaseSensitive(l, "dns2");
    o->dns1 = cJSON_IsString(d1) ? ip4(d1->valuestring) : 0x01010101;
    o->dns2 = cJSON_IsString(d2) ? ip4(d2->valuestring) : 0x08080808;
    o->share = flag(l, "internet", true);
    o->to_hotspot = names(l, str(g, "id"));
    o->from_hotspot = names(g, o->id);
    read_behind(l, o);
}

bool board_link_find(const cJSON *doc, const char *serial, board_link_t *o) {
    memset(o, 0, sizeof *o);
    const cJSON *l;
    char s[13];
    cJSON_ArrayForEach(l, cJSON_GetObjectItemCaseSensitive(doc, "usbLinks")) {
        if (!board_serial(str(l, "serial"), s) || strcmp(s, serial) != 0 || !str(l, "id")[0]) continue;
        copy(o->id, sizeof o->id, str(l, "id"));
        copy(o->name, sizeof o->name, first(str(l, "name"), str(l, "id")));
        o->enabled = flag(l, "enabled", true);
        o->router = strcmp(str(l, "mode"), "PHONE_ROUTER") != 0;
        o->internet = o->router && flag(l, "internetSource", false);
        if (!o->router) read_client(doc, l, o);
        return true;
    }
    return false;
}

bool board_link_same(const board_link_t *a, const board_link_t *b) {
    return a->enabled == b->enabled && a->router == b->router && a->ip == b->ip && a->mask == b->mask && a->peer == b->peer && a->dns1 == b->dns1 && a->dns2 == b->dns2;
}

static bool has_source(const cJSON *links) {
    const cJSON *x;
    cJSON_ArrayForEach(x, links) if (flag(x, "internetSource", false) && strcmp(str(x, "mode"), "PHONE_ROUTER") != 0) return true;
    return false;
}

const char *board_link_to_router(cJSON *doc, const char *serial, bool source) {
    cJSON *l;
    const cJSON *links = cJSON_GetObjectItemCaseSensitive(doc, "usbLinks");
    source = source && !has_source(links);
    char s[13];
    cJSON_ArrayForEach(l, cJSON_GetObjectItemCaseSensitive(doc, "usbLinks")) {
        if (!board_serial(str(l, "serial"), s) || strcmp(s, serial) != 0 || strcmp(str(l, "mode"), "PHONE_ROUTER") != 0) continue;
        cJSON *m = cJSON_CreateString("RC32_ROUTER");
        if (!m || !cJSON_ReplaceItemInObjectCaseSensitive(l, "mode", m)) { cJSON_Delete(m); return "Not enough memory"; }
        if (!source) continue;
        cJSON_DeleteItemFromObjectCaseSensitive(l, "internetSource");
        if (!cJSON_AddTrueToObject(l, "internetSource")) return "Not enough memory";
    }
    return NULL;
}

static bool id_used(const cJSON *doc, const char *id) {
    static const char *const lists[] = { "usbLinks", "groups" };
    for (int i = 0; i < 2; i++) {
        const cJSON *x;
        cJSON_ArrayForEach(x, cJSON_GetObjectItemCaseSensitive(doc, lists[i])) if (!strcmp(str(x, "id"), id)) return true;
    }
    return false;
}

const char *board_link_add(cJSON *doc, const char *serial, bool halow) {
    board_link_t old;
    if (board_link_find(doc, serial, &old)) return NULL;
    cJSON *links = cJSON_GetObjectItemCaseSensitive(doc, "usbLinks");
    if (!cJSON_IsArray(links)) {
        cJSON_DeleteItemFromObjectCaseSensitive(doc, "usbLinks");
        links = cJSON_AddArrayToObject(doc, "usbLinks");
        if (!links) return "Not enough memory";
    }
    if (cJSON_GetArraySize(links) >= 4) return "At most 4 USB links";
    bool internet = !has_source(links);
    char id[17], name[16];
    for (int n = 1; ; n++) {
        snprintf(id, sizeof id, "u%d", n);
        if (!id_used(doc, id)) break;
    }
    snprintf(name, sizeof name, "%s %s", halow ? "RC32" : "USB", serial + 8);
    cJSON *l = cJSON_CreateObject();
    if (!l) return "Not enough memory";
    bool ok = cJSON_AddStringToObject(l, "id", id) && cJSON_AddStringToObject(l, "name", name) && cJSON_AddStringToObject(l, "serial", serial) &&
              cJSON_AddStringToObject(l, "mode", "RC32_ROUTER") && cJSON_AddBoolToObject(l, "enabled", true) &&
              cJSON_AddBoolToObject(l, "internetSource", internet) && cJSON_AddArrayToObject(l, "canReach") &&
              cJSON_AddArrayToObject(l, "remoteSubnets");
    if (!ok || !cJSON_AddItemToArray(links, l)) { cJSON_Delete(l); return "Not enough memory"; }
    return NULL;
}

// ---------------------------------------------------------------- the board as our client

bool board_config_read(const cJSON *j, board_config_t *o) {
    memset(o, 0, sizeof *o);
    const cJSON *sys = cJSON_GetObjectItemCaseSensitive(j, "sys"), *usb = cJSON_GetObjectItemCaseSensitive(j, "usb");
    if (!cJSON_IsObject(sys) || !cJSON_IsObject(usb)) return false;
    const cJSON *ifs = cJSON_GetObjectItemCaseSensitive(cJSON_GetObjectItemCaseSensitive(j, "wan"), "ifs"), *w = cJSON_GetObjectItemCaseSensitive(ifs, "usb");
    copy(o->mode, sizeof o->mode, str(usb, "mode"));
    copy(o->user, sizeof o->user, str(sys, "admin_user"));
    o->has_wan_admin = cJSON_GetObjectItemCaseSensitive(usb, "wan_admin") != NULL;
    o->dhcp = flag(w, "dhcp", true);
    o->ip = ip4(str(w, "ip"));
    o->mask = ip4(str(w, "mask"));
    o->gw = ip4(str(w, "gw"));
    o->dns1 = ip4(str(w, "dns1"));
    o->dns2 = ip4(str(w, "dns2"));
    return true;
}

bool board_wan_done(const board_config_t *c, const board_link_t *l) {
    return !strcmp(c->mode, "wan") && !c->dhcp && c->ip == l->peer && c->mask == l->mask && c->gw == l->ip && c->dns1 == l->dns1 && c->dns2 == l->dns2;
}

char *board_wan_line(const board_config_t *c, const board_link_t *l) {
    char t[5][16], out[320];
    const uint32_t ip[5] = { l->dns1, l->dns2, l->ip, l->peer, l->mask };
    for (int i = 0; i < 5; i++) ip4_text(ip[i], t[i]);
    int n = snprintf(out, sizeof out, "config set {\"usb\":{\"mode\":\"wan\"%s},\"wan\":{\"ifs\":{\"usb\":{\"dhcp\":false,\"dns1\":\"%s\",\"dns2\":\"%s\",\"gw\":\"%s\",\"ip\":\"%s\",\"mask\":\"%s\"}}}}",
                     c->has_wan_admin ? "" : ",\"wan_admin\":true", t[0], t[1], t[2], t[3], t[4]);
    char *line = malloc((size_t)n + 1);
    if (line) memcpy(line, out, (size_t)n + 1);
    return line;
}

bool board_frame_from(const uint8_t *f, size_t n, uint32_t ip) {
    if (n < 34 || f[12] != 0x08 || (f[13] != 0x00 && f[13] != 0x06)) return false;
    const uint8_t *a = f + (f[13] ? 28 : 26);       // ARP: the sender's address; IPv4: the source
    return ((uint32_t)a[0] << 24 | (uint32_t)a[1] << 16 | (uint32_t)a[2] << 8 | a[3]) == ip;
}

#define TURN_AGAIN_MS 30000
#define TURN_NET_MS   45000     // back on USB, and still not our client
#define TURN_LOST_MS  150000    // not even back on the network

turn_act_t board_turn_step(board_turn_t *t, const turn_input_t *in, uint32_t now) {
    if (in->busy) return TURN_NOTHING;
    if (t->back) return (t->back_sent || in->talks) && now - t->at >= (t->back_sent ? 5000 : t->tries ? TURN_AGAIN_MS : 0) ? TURN_BACK : TURN_NOTHING;
    uint32_t since = now - t->at;
    if (t->sent) {
        if (in->peer_ms < BOARD_PEER_MS && in->net_up) { t->sent = false; t->done = true; return TURN_NOTHING; }
        bool lost = in->net_up ? in->net_up_ms >= TURN_NET_MS && since >= TURN_NET_MS : since >= TURN_LOST_MS && in->attached_ms >= TURN_NET_MS;
        if (!lost) return TURN_NOTHING;
        t->sent = false;
        t->tries = 0;
        t->done = !t->was_router;
        t->back = t->was_router;
        return t->back && in->talks ? TURN_BACK : TURN_NOTHING;
    }
    return !t->done && in->talks && (!t->tries || since >= TURN_AGAIN_MS) ? TURN_SEND : TURN_NOTHING;
}

void board_turn_result(board_turn_t *t, turn_result_t r, bool was_router, uint32_t now) {
    t->at = now;
    t->tries++;
    t->was_router = was_router;
    if (r == TURN_PAUSED) { t->tries = 1; return; }
    if (r == TURN_FAILED && t->tries < 2) return;
    t->sent = r == TURN_SENT;
    t->done = !t->sent;
    if (r != TURN_REFUSED && r != TURN_FAILED) return;
    t->back = t->back_sent = was_router;        // it was not changed: only the config has to follow
    t->at = now - 5000;
}

void board_turn_wait(board_turn_t *t, uint32_t now) {
    t->at = now;
    t->tries++;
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
