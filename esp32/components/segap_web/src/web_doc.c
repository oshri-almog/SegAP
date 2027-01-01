#include "web_doc.h"
#include <stdio.h>
#include <string.h>
#include <strings.h>

static const char NO_MEMORY[] = "Not enough memory";
static const char GIVES[] = "RC32_ROUTER", GETS[] = "PHONE_ROUTER";     // usbLinks[].mode: who is the router
static const char *const role_words[] = { "gives", "gets", "off", "idle" };

static const char *text(const cJSON *o, const char *key) {
    const char *s = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(o, key));
    return s ? s : "";
}

static bool flag(const cJSON *o, const char *key, bool absent) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    return cJSON_IsBool(v) ? cJSON_IsTrue(v) : absent;
}

static bool put(cJSON *o, const char *key, cJSON *value) {
    if (value && (cJSON_GetObjectItemCaseSensitive(o, key) ? cJSON_ReplaceItemInObjectCaseSensitive(o, key, value)
                                                         : cJSON_AddItemToObject(o, key, value))) return true;
    cJSON_Delete(value);
    return false;
}

// The object's list under key, made when it is absent or not a list
static cJSON *list(cJSON *o, const char *key) {
    cJSON *l = cJSON_GetObjectItemCaseSensitive(o, key);
    if (cJSON_IsArray(l)) return l;
    l = cJSON_CreateArray();
    return put(o, key, l) ? l : NULL;
}

cJSON *web_doc_group(const cJSON *doc) {
    cJSON *g;
    cJSON_ArrayForEach(g, cJSON_GetObjectItemCaseSensitive(doc, "groups")) {
        if (cJSON_IsObject(g) && flag(g, "enabled", true)) return g;
    }
    return NULL;
}

const char *web_doc_role_word(web_role_t role) { return (size_t)role < sizeof role_words / sizeof *role_words ? role_words[role] : ""; }

bool web_doc_role_parse(const char *word, web_role_t *role) {
    for (int i = WEB_ROLE_GIVES; word && i < WEB_ROLE_IDLE; i++) {
        if (!strcmp(word, role_words[i])) { *role = (web_role_t)i; return true; }
    }
    return false;
}

static web_role_t role_of(const cJSON *link) {
    if (!flag(link, "enabled", true)) return WEB_ROLE_OFF;
    if (!strcmp(text(link, "mode"), GETS)) return WEB_ROLE_GETS;
    return flag(link, "internetSource", false) ? WEB_ROLE_GIVES : WEB_ROLE_IDLE;
}

bool web_doc_role(const cJSON *doc, const char *serial, web_role_t *role) {
    const cJSON *u;
    cJSON_ArrayForEach(u, cJSON_GetObjectItemCaseSensitive(doc, "usbLinks")) {
        if (!serial[0] || strcasecmp(text(u, "serial"), serial)) continue;
        *role = role_of(u);
        return true;
    }
    return false;
}

cJSON *web_doc_settings(const cJSON *doc) {
    cJSON *out = cJSON_CreateObject(), *hotspot = cJSON_AddObjectToObject(out, "hotspot");
    const cJSON *esp32 = cJSON_GetObjectItemCaseSensitive(doc, "esp32"), *x;
    cJSON_AddStringToObject(hotspot, "ssid", text(doc, "ssid"));
    cJSON_AddStringToObject(hotspot, "gateway", text(web_doc_group(doc), "gateway"));
    cJSON *wifi = cJSON_AddArrayToObject(out, "wifi");
    cJSON_ArrayForEach(x, cJSON_GetObjectItemCaseSensitive(esp32, "wifi")) {
        cJSON *w = cJSON_CreateObject();
        cJSON_AddStringToObject(w, "ssid", text(x, "ssid"));
        cJSON_AddBoolToObject(w, "open", !text(x, "password")[0]);
        cJSON_AddItemToArray(wifi, w);
    }
    const cJSON *order = cJSON_GetObjectItemCaseSensitive(esp32, "uplinks");
    cJSON *uplinks = cJSON_IsArray(order) ? cJSON_Duplicate(order, true) : cJSON_CreateStringArray((const char *[]){ "usb", "wifi", "eth" }, 3);
    cJSON_AddItemToObject(out, "uplinks", uplinks);
    cJSON *boards = cJSON_AddArrayToObject(out, "boards");
    cJSON_ArrayForEach(x, cJSON_GetObjectItemCaseSensitive(doc, "usbLinks")) {
        cJSON *b = cJSON_CreateObject();
        cJSON_AddStringToObject(b, "serial", text(x, "serial"));
        cJSON_AddStringToObject(b, "name", text(x, "name"));
        cJSON_AddStringToObject(b, "role", web_doc_role_word(role_of(x)));
        cJSON_AddItemToArray(boards, b);
    }
    if (hotspot && wifi && uplinks && boards) return out;
    cJSON_Delete(out);
    return NULL;
}

static const char *set_address(cJSON *g, const char *address) {
    unsigned a, b, c, d;
    char own[16], start[16], end[16], rest;
    if (strlen(address) > 15 || strspn(address, "0123456789.") != strlen(address)
        || sscanf(address, "%3u.%3u.%3u.%3u%c", &a, &b, &c, &d, &rest) != 4 || a > 255 || b > 255 || c > 255 || d > 255) {
        return "The address must look like 192.168.4.1";
    }
    if (d >= 100 && d <= 199) return "The address's last number can't be 100 to 199: the devices get those";
    snprintf(own, sizeof own, "%u.%u.%u.%u", a, b, c, d);     // without leading zeros
    snprintf(start, sizeof start, "%u.%u.%u.100", a, b, c);
    snprintf(end, sizeof end, "%u.%u.%u.199", a, b, c);
    bool ok = put(g, "gateway", cJSON_CreateString(own)) && put(g, "prefix", cJSON_CreateNumber(24))
           && put(g, "dhcpStart", cJSON_CreateString(start)) && put(g, "dhcpEnd", cJSON_CreateString(end));
    return ok ? NULL : NO_MEMORY;
}

const char *web_doc_hotspot(cJSON *doc, const char *ssid, const char *password, const char *address) {
    cJSON *g = web_doc_group(doc);
    if ((password || address) && !g) return "All networks are switched off - switch one on";
    const char *problem = address ? set_address(g, address) : NULL;
    if (problem) return problem;
    if (ssid && !put(doc, "ssid", cJSON_CreateString(ssid))) return NO_MEMORY;
    if (password && !put(g, "password", cJSON_CreateString(password))) return NO_MEMORY;
    return NULL;
}

static bool link_id_taken(const cJSON *doc, const char *id) {
    const cJSON *x;
    cJSON_ArrayForEach(x, cJSON_GetObjectItemCaseSensitive(doc, "usbLinks")) if (!strcmp(text(x, "id"), id)) return true;
    cJSON_ArrayForEach(x, cJSON_GetObjectItemCaseSensitive(doc, "groups")) if (!strcmp(text(x, "id"), id)) return true;
    return false;
}

static cJSON *new_link(const cJSON *doc, const char *serial) {
    char id[8], name[16];
    int n = 1;
    size_t l = strlen(serial);
    do snprintf(id, sizeof id, "u%d", n); while (link_id_taken(doc, id) && ++n < 100);
    snprintf(name, sizeof name, "RC32 %s", l > 4 ? serial + l - 4 : serial);
    cJSON *u = cJSON_CreateObject();
    bool ok = cJSON_AddStringToObject(u, "id", id) && cJSON_AddStringToObject(u, "name", name)
           && cJSON_AddStringToObject(u, "serial", serial) && cJSON_AddStringToObject(u, "mode", GIVES)
           && cJSON_AddArrayToObject(u, "canReach") && cJSON_AddArrayToObject(u, "remoteSubnets");
    if (ok) return u;
    cJSON_Delete(u);
    return NULL;
}

// "usb" (every board) or "usb:<id>" must be among the uplinks, else the link would carry nothing. Put first, as in a new board's
// configuration; as "usb:<id>" when the list names single boards.
static bool allow_usb(cJSON *doc, const char *id) {
    cJSON *esp32 = cJSON_GetObjectItemCaseSensitive(doc, "esp32"), *x;
    const cJSON *order = cJSON_GetObjectItemCaseSensitive(esp32, "uplinks");
    if (!cJSON_IsArray(order)) return true;     // absent: all three
    char name[24];
    bool single = false;
    snprintf(name, sizeof name, "usb:%.16s", id);
    cJSON_ArrayForEach(x, order) {
        if (!cJSON_IsString(x)) continue;
        if (!strcmp(x->valuestring, "usb") || !strcmp(x->valuestring, name)) return true;
        if (!strncmp(x->valuestring, "usb:", 4)) single = true;
    }
    cJSON *usb = cJSON_CreateString(single ? name : "usb"), *l = list(esp32, "uplinks");
    if (usb && (l->child ? cJSON_InsertItemInArray(l, 0, usb) : cJSON_AddItemToArray(l, usb))) return true;
    cJSON_Delete(usb);
    return false;
}

// "wifi:<id>" and "halow:<id>" out of every network's radios
static void free_radios(cJSON *doc, const char *id) {
    cJSON *g, *x, *next;
    cJSON_ArrayForEach(g, cJSON_GetObjectItemCaseSensitive(doc, "groups")) {
        cJSON *on = cJSON_GetObjectItemCaseSensitive(g, "on");
        for (x = cJSON_IsArray(on) ? on->child : NULL; x; x = next) {
            next = x->next;
            const char *t = cJSON_IsString(x) ? strchr(x->valuestring, ':') : NULL;
            if (t && !strcmp(t + 1, id)) cJSON_Delete(cJSON_DetachItemViaPointer(on, x));
        }
    }
}

const char *web_doc_set_role(cJSON *doc, const char *serial, web_role_t role) {
    if (role != WEB_ROLE_GIVES && role != WEB_ROLE_GETS && role != WEB_ROLE_OFF) return "Choose what the HaLow board is for";
    cJSON *links = list(doc, "usbLinks"), *u, *mine = NULL;
    if (!links) return NO_MEMORY;
    cJSON_ArrayForEach(u, links) if (!strcasecmp(text(u, "serial"), serial)) mine = u;
    if (!mine && role == WEB_ROLE_OFF) return NULL;
    if (!mine) {
        mine = new_link(doc, serial);
        if (!mine) return NO_MEMORY;
        cJSON_AddItemToArray(links, mine);
    }
    if (role == WEB_ROLE_GIVES) {
        free_radios(doc, text(mine, "id"));
        if (!allow_usb(doc, text(mine, "id"))) return NO_MEMORY;
    }
    // Switched off, it keeps its direction
    if (role != WEB_ROLE_OFF && !put(mine, "mode", cJSON_CreateString(role == WEB_ROLE_GETS ? GETS : GIVES))) return NO_MEMORY;
    bool ok = put(mine, "enabled", cJSON_CreateBool(role != WEB_ROLE_OFF)) && put(mine, "internetSource", cJSON_CreateBool(role == WEB_ROLE_GIVES));
    return ok ? NULL : NO_MEMORY;
}

void web_doc_wipe(cJSON *j) {
    for (; j; j = j->next) {
        if (cJSON_IsString(j) && j->valuestring) {
            volatile char *p = j->valuestring;
            while (*p) *p++ = 0;
        }
        web_doc_wipe(j->child);
    }
}
