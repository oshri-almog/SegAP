#include "board_rules.h"
#include <stdio.h>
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
    return true;
}

// ---------------------------------------------------------------- state

#define PAUSED "The board is in flashing or safe mode: unplug it and plug it in again"

static const char *first(const char *a, const char *b) { return a && a[0] ? a : b && b[0] ? b : ""; }

static board_st_t net_state(const board_view_t *v, char *e, size_t size) {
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

bool board_link_find(const cJSON *doc, const char *serial, board_link_t *o) {
    memset(o, 0, sizeof *o);
    const cJSON *l;
    char s[13];
    cJSON_ArrayForEach(l, cJSON_GetObjectItemCaseSensitive(doc, "usbLinks")) {
        if (!board_serial(str(l, "serial"), s) || strcmp(s, serial) != 0 || !str(l, "id")[0]) continue;
        copy(o->id, sizeof o->id, str(l, "id"));
        copy(o->name, sizeof o->name, first(str(l, "name"), str(l, "id")));
        o->enabled = flag(l, "enabled", true);
        o->internet = flag(l, "internetSource", false);
        o->router = !strcmp(first(str(l, "mode"), "RC32_ROUTER"), "RC32_ROUTER");
        return true;
    }
    return false;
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
    bool internet = true;
    const cJSON *x;
    cJSON_ArrayForEach(x, links) if (flag(x, "internetSource", false)) internet = false;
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
    else if (code == 401) copy(out, size, "wrong RC32 password");
    else if (code == 403) snprintf(out, size, "The board refuses SegAP: %s", said[0] ? said : "access denied");
    else if (said[0]) copy(out, size, said);
    else snprintf(out, size, "The board answered with an error (HTTP %d)", code);
}

bool board_mask_ok(uint32_t m) {
    uint32_t inv = ~m;
    return (inv & (inv + 1)) == 0 && m >= 0xFFFF0000u && m <= 0xFFFFFFFCu;
}
