#include "web_doc.h"
#include <stdio.h>
#include <string.h>
#include <strings.h>

static const char NO_MEMORY[] = "Not enough memory";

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
        cJSON_AddBoolToObject(b, "enabled", flag(x, "enabled", true));
        cJSON_AddBoolToObject(b, "uplink", flag(x, "internetSource", false));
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
           && cJSON_AddStringToObject(u, "serial", serial) && cJSON_AddStringToObject(u, "mode", "RC32_ROUTER")
           && cJSON_AddArrayToObject(u, "canReach") && cJSON_AddArrayToObject(u, "remoteSubnets");
    if (ok) return u;
    cJSON_Delete(u);
    return NULL;
}

// "usb" must be among the uplinks, else the link would carry nothing. First, as in a new board's configuration.
static bool allow_usb(cJSON *doc) {
    cJSON *esp32 = cJSON_GetObjectItemCaseSensitive(doc, "esp32"), *x;
    const cJSON *order = cJSON_GetObjectItemCaseSensitive(esp32, "uplinks");
    if (!cJSON_IsArray(order)) return true;     // absent: all three
    cJSON_ArrayForEach(x, order) if (cJSON_IsString(x) && !strcmp(x->valuestring, "usb")) return true;
    cJSON *usb = cJSON_CreateString("usb"), *l = list(esp32, "uplinks");
    if (usb && (l->child ? cJSON_InsertItemInArray(l, 0, usb) : cJSON_AddItemToArray(l, usb))) return true;
    cJSON_Delete(usb);
    return false;
}

const char *web_doc_uplink(cJSON *doc, const char *serial, bool on) {
    cJSON *links = list(doc, "usbLinks"), *u, *mine = NULL;
    if (!links) return NO_MEMORY;
    cJSON_ArrayForEach(u, links) if (!strcasecmp(text(u, "serial"), serial)) mine = u;
    if (!mine && !on) return NULL;
    if (!mine) {
        mine = new_link(doc, serial);
        if (!mine) return NO_MEMORY;
        cJSON_AddItemToArray(links, mine);
    }
    if (on) {
        cJSON_ArrayForEach(u, links) {
            if (u != mine && flag(u, "internetSource", false) && !put(u, "internetSource", cJSON_CreateFalse())) return NO_MEMORY;
        }
        if (!put(mine, "enabled", cJSON_CreateTrue()) || !allow_usb(doc)) return NO_MEMORY;
    }
    return put(mine, "internetSource", cJSON_CreateBool(on)) ? NULL : NO_MEMORY;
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
