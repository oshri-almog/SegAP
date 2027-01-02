// Reading a configuration document: what the rules (config_rules.c) and the plan (plan_build.c) share. Plain C with cJSON.
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "cJSON.h"

#define MASK "\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2"    // SEGAP_MASK
#define MAX_LINKS 4             // SEGAP_LINKS

static inline cJSON *get(const cJSON *o, const char *key) {     // NULL when absent or null
    cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    return cJSON_IsNull(v) ? NULL : v;
}
static inline const char *str(const cJSON *o, const char *key, const char *def) {
    const cJSON *v = get(o, key);
    return cJSON_IsString(v) && v->valuestring ? v->valuestring : def;
}
static inline int num(const cJSON *o, const char *key, int def) {
    const cJSON *v = get(o, key);
    return cJSON_IsNumber(v) ? v->valueint : def;
}
static inline bool flag(const cJSON *o, const char *key, bool def) {
    const cJSON *v = get(o, key);
    return cJSON_IsBool(v) ? cJSON_IsTrue(v) : def;
}
static inline const char *elem(const cJSON *v) { return cJSON_IsString(v) && v->valuestring ? v->valuestring : ""; }
static inline cJSON *find(const cJSON *list, const char *key, const char *value) {      // the first object with this text
    cJSON *v;
    if (cJSON_IsArray(list)) cJSON_ArrayForEach(v, list) if (cJSON_IsObject(v) && !strcmp(str(v, key, ""), value)) return v;
    return NULL;
}

// ---------------------------------------------------------------- addresses, in host order

typedef struct { uint32_t ip; bool ok; } ip_t;
static inline ip_t ipv4(const char *s) {
    uint32_t v = 0;
    for (int i = 0; i < 4; i++) {
        size_t n = strspn(s, "0123456789");
        if (n < 1 || n > 3 || (n > 1 && *s == '0')) return (ip_t){ 0 };
        int x = atoi(s);
        s += n;
        if (x > 255 || *s != (i < 3 ? '.' : 0)) return (ip_t){ 0 };
        v = v << 8 | (uint32_t)x;
        s++;
    }
    return (ip_t){ v, true };
}
static inline uint32_t mask_of(int prefix) { return prefix <= 0 ? 0 : prefix >= 32 ? ~0u : ~0u << (32 - prefix); }

typedef struct { uint32_t ip; int prefix; bool ok; } net_t;
static inline bool overlap(net_t a, net_t b) { return a.ok && b.ok && !((a.ip ^ b.ip) & mask_of(a.prefix < b.prefix ? a.prefix : b.prefix)); }
static inline net_t net_of(const cJSON *o) {        // of a network or a link: gateway and prefix
    ip_t gw = ipv4(str(o, "gateway", ""));
    int prefix = num(o, "prefix", 24);
    return (net_t){ gw.ip, prefix, gw.ok && prefix >= 16 && prefix <= 30 };
}
static inline net_t cidr(const char *s) {           // "192.168.150.0/24"; ok: it can be read
    char a[16];
    size_t n = strcspn(s, "/"), d = s[n] ? strspn(s + n + 1, "0123456789") : 0;
    if (n >= sizeof a || d < 1 || d > 2 || s[n + 1 + d]) return (net_t){ 0 };
    memcpy(a, s, n);
    a[n] = 0;
    ip_t ip = ipv4(a);
    int prefix = atoi(s + n + 1);
    return (net_t){ ip.ip, prefix, ip.ok && prefix <= 32 };
}
static inline net_t static_net(const cJSON *port) { // of a port's fixed address as WAN
    const cJSON *a = get(port, "address");
    ip_t ip = ipv4(str(a, "ip", ""));
    int prefix = num(a, "prefix", 24);
    return (net_t){ ip.ip, prefix, ip.ok && prefix >= 8 && prefix <= 30 };
}

static inline bool mac_ok(const char *s) {
    for (int i = 0; i < 17; i++) {
        char c = s[i];
        if (i % 3 == 2 ? c != ':' && c != '-' : !(c && strchr("0123456789abcdefABCDEF", c))) return false;
    }
    return s[17] == 0;
}
// A value that the ESP-NOW client can send
static inline bool now_field_ok(const char *s) {
    static const char *const own[] = { "online", "uplink", "uptimeS", "memoryKB", "clients", "rssi", "lat", "lon" };
    for (size_t i = 0; i < sizeof own / sizeof *own; i++) if (!strcmp(s, own[i])) return true;
    if (strncmp(s, "project.", 8)) return false;
    size_t n = strlen(s + 8);
    return n >= 1 && n <= 23 && strspn(s + 8, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-") == n;
}
static inline bool id_ok(const char *s) {
    size_t n = strlen(s);
    return n >= 1 && n <= 16 && strspn(s, "abcdefghijklmnopqrstuvwxyz0123456789") == n;
}

// ---------------------------------------------------------------- networks and where they are

static inline bool is_phone(const cJSON *link) { return !strcmp(str(link, "mode", ""), "PHONE_ROUTER"); }   // this device is the router
static inline bool is_source(const cJSON *link) { return !is_phone(link) && flag(link, "internetSource", false); }
static inline const char *net_ssid(const cJSON *doc, const cJSON *g) {      // its name on the air
    const char *own = str(g, "ssid", "");
    return *own ? own : str(doc, "ssid", "");
}
static inline bool on_5ghz(const cJSON *doc) {      // the own radio's band, as it is wanted
    const cJSON *bands = get(doc, "bands"), *b;
    if (!cJSON_GetArraySize(bands)) return flag(doc, "band5", false);
    cJSON_ArrayForEach(b, bands) if (strcmp(elem(b), "5g")) return false;
    return true;
}

// Radios and ports by rank: the first one a network is on has the network's own subnet. As bits they say where a network is.
enum { ON_RADIO0, ON_ETH, ON_USBETH, ON_USBPORT, ON_BOARDS };       // from here on two for each link: Wi-Fi, HaLow
#define ON_RADIOS (~(1u << ON_ETH | 1u << ON_USBETH | 1u << ON_USBPORT))
#define ON_RANKS  (ON_BOARDS + 2 * MAX_LINKS)
#define ON_NO_LINK (-1)         // a board's radio whose link isn't there any more
#define ON_UNKNOWN (-2)
static inline int on_rank(const cJSON *doc, const char *name) {
    static const char *const own[] = { "radio0", "eth", "usbeth", "usbport" };
    for (int i = 0; i < ON_BOARDS; i++) if (!strcmp(name, own[i])) return i;
    bool halow = !strncmp(name, "halow:", 6);
    const char *id = name + (halow ? 6 : 5);
    if ((!halow && strncmp(name, "wifi:", 5)) || !id_ok(id)) return ON_UNKNOWN;
    const cJSON *l;
    int i = 0;
    cJSON_ArrayForEach(l, get(doc, "usbLinks")) {
        if (i == MAX_LINKS) break;
        if (!strcmp(str(l, "id", ""), id)) return ON_BOARDS + 2 * i + halow;
        i++;
    }
    return ON_NO_LINK;
}
static inline uint32_t on_bits(const cJSON *doc, const cJSON *g) {
    const cJSON *on = get(g, "on"), *v;
    uint32_t bits = 0;
    if (!cJSON_IsArray(on)) return 1u << ON_RADIO0;
    cJSON_ArrayForEach(v, on) {
        int r = on_rank(doc, elem(v));
        if (r >= 0) bits |= 1u << r;
    }
    return bits;
}
static inline const cJSON *rank_link(const cJSON *doc, int rank) { return rank < ON_BOARDS ? NULL : cJSON_GetArrayItem(get(doc, "usbLinks"), (rank - ON_BOARDS) / 2); }
// Two networks are on two different radios, not only on the same one
static inline bool two_radios(uint32_t a, uint32_t b) {
    a &= ON_RADIOS;
    b &= ON_RADIOS;
    return a && b && !(a == b && !(a & (a - 1)));
}

// The link that an uplink's name means: "usb:u1", also written "usb.u1". NULL: another name, or no such link
static inline const char *uplink_link(const char *name) { return !strncmp(name, "usb", 3) && (name[3] == ':' || name[3] == '.') ? name + 4 : NULL; }
