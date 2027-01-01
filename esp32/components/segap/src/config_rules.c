#include "config_rules.h"
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "text.h"

#define MASK "\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2"    // SEGAP_MASK
#define MAX_PROBLEMS 50
#define NAME "%.48s"            // names come from outside and may be long

// ---------------------------------------------------------------- the known keys

typedef struct key {
    const char *key;
    char type;                  // s text, n whole number, b true or false, o object, S list of texts, O list of objects
    uint8_t bit;                // which part of the board a change touches; 0 = none
    const char *def;            // default, as JSON
    const struct key *sub;      // keys of the object, or of the list's objects
} spec_t;

static const spec_t group_keys[] = {
    { "enabled", 'b', CFG_HOTSPOT, "true", NULL },
    { "id", 's', CFG_HOTSPOT, "\"\"", NULL },
    { "name", 's', 0, "\"\"", NULL },
    { "password", 's', CFG_HOTSPOT, "\"\"", NULL },
    { "gateway", 's', CFG_HOTSPOT, "\"\"", NULL },
    { "prefix", 'n', CFG_HOTSPOT, "24", NULL },
    { "dhcpStart", 's', CFG_HOTSPOT, "\"\"", NULL },
    { "dhcpEnd", 's', CFG_HOTSPOT, "\"\"", NULL },
    { "leaseHours", 'n', CFG_HOTSPOT, "12", NULL },
    { "dns1", 's', CFG_HOTSPOT, "\"1.1.1.1\"", NULL },
    { "dns2", 's', CFG_HOTSPOT, "\"\"", NULL },
    { "internet", 'b', CFG_HOTSPOT, "true", NULL },
    { "tailscale", 'b', CFG_HOTSPOT, "false", NULL },
    { "devicesSeeEachOther", 'b', CFG_HOTSPOT, "true", NULL },
    { "canReach", 'S', CFG_HOTSPOT, "[]", NULL },
    { "exitNodeIp", 's', CFG_HOTSPOT, "\"\"", NULL },
    { "shareSubnet", 'b', CFG_HOTSPOT, "false", NULL },
    { "uplink", 's', CFG_HOTSPOT, "\"\"", NULL },
    { 0 } };
static const spec_t profile_keys[] = {
    { "id", 's', 0, NULL, NULL }, { "name", 's', 0, NULL, NULL }, { "ssid", 's', 0, NULL, NULL }, { 0 } };
static const spec_t link_keys[] = {
    { "id", 's', CFG_USB, "\"\"", NULL },
    { "name", 's', CFG_USB, "\"\"", NULL },
    { "serial", 's', CFG_USB, "\"\"", NULL },
    { "mode", 's', CFG_USB, "\"RC32_ROUTER\"", NULL },
    { "enabled", 'b', CFG_USB, "true", NULL },
    { "internetSource", 'b', CFG_USB, "false", NULL },
    { "remoteSubnets", 'S', CFG_USB, "[]", NULL },
    { "canReach", 'S', CFG_USB, "[]", NULL },
    { "tailscale", 'b', CFG_USB, "false", NULL },
    { "gateway", 's', 0, NULL, NULL }, { "prefix", 'n', 0, NULL, NULL }, { "peerIp", 's', 0, NULL, NULL },
    { "dns1", 's', 0, NULL, NULL }, { "dns2", 's', 0, NULL, NULL }, { "internet", 'b', 0, NULL, NULL },
    { 0 } };
// In force only when this board is the RC32's router
static const spec_t phone_keys[] = {
    { "gateway", 's', CFG_USB, "\"\"", NULL },
    { "prefix", 'n', CFG_USB, "24", NULL },
    { "peerIp", 's', CFG_USB, "\"\"", NULL },
    { "dns1", 's', CFG_USB, "\"1.1.1.1\"", NULL },
    { "dns2", 's', CFG_USB, "\"8.8.8.8\"", NULL },
    { "internet", 'b', CFG_USB, "true", NULL },
    { 0 } };
static const spec_t wifi_keys[] = {
    { "ssid", 's', CFG_UPLINKS, "\"\"", NULL }, { "password", 's', CFG_UPLINKS, "\"\"", NULL }, { 0 } };
static const spec_t esp_keys[] = {
    { "uplinks", 'S', CFG_UPLINKS, "[\"usb\",\"wifi\",\"eth\"]", NULL },
    { "wifi", 'O', CFG_UPLINKS, "[]", wifi_keys },
    { "hotspotFallback", 'b', CFG_HOTSPOT, "false", NULL },
    { "country", 's', CFG_UPLINKS, "\"\"", NULL },
    { "security", 's', CFG_HOTSPOT, "\"wpa2\"", NULL },
    { 0 } };
static const spec_t top_keys[] = {
    { "ssid", 's', CFG_HOTSPOT, "\"\"", NULL },
    { "channel", 'n', CFG_HOTSPOT, "6", NULL },
    { "hidden", 'b', CFG_HOTSPOT, "false", NULL },
    { "maxClients", 'n', CFG_HOTSPOT, "10", NULL },
    { "txPower", 'n', CFG_HOTSPOT, "0", NULL },
    { "bandwidth40", 'b', CFG_HOTSPOT, "false", NULL },
    { "keepWidth24", 'b', CFG_HOTSPOT, "false", NULL },
    { "band5", 'b', CFG_HOTSPOT, "false", NULL },
    { "bands", 'S', CFG_HOTSPOT, "[\"2g\"]", NULL },
    { "groups", 'O', CFG_HOTSPOT, "[]", group_keys },
    { "staticLeases", 'O', 0, NULL, NULL },
    { "blockedMacs", 'S', CFG_HOTSPOT, "[]", NULL },
    { "profiles", 'O', 0, NULL, profile_keys },
    { "activeProfile", 's', CFG_HOTSPOT, "\"\"", NULL },
    { "usbLinks", 'O', CFG_USB, "[]", link_keys },
    { "esp32", 'o', CFG_UPLINKS | CFG_HOTSPOT, "{}", esp_keys },
    { 0 } };

// The hotspot settings that every profile has a copy of (the server's HotspotSettings)
static const char *const setting_keys[] = { "ssid", "channel", "hidden", "maxClients", "bssid", "iface", "wifiMode", "strictIsolation",
    "band5", "channel5", "txPower", "bandwidth40", "macMode", "engineMode", "bands", "width5", "keepWidth24" };
#define SETTINGS (sizeof setting_keys / sizeof *setting_keys)

// ---------------------------------------------------------------- reading

static cJSON *get(const cJSON *o, const char *key) {    // NULL when absent or null
    cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    return cJSON_IsNull(v) ? NULL : v;
}
static const char *str(const cJSON *o, const char *key, const char *def) {
    const cJSON *v = get(o, key);
    return cJSON_IsString(v) && v->valuestring ? v->valuestring : def;
}
static int num(const cJSON *o, const char *key, int def) {
    const cJSON *v = get(o, key);
    return cJSON_IsNumber(v) ? v->valueint : def;
}
static bool flag(const cJSON *o, const char *key, bool def) {
    const cJSON *v = get(o, key);
    return cJSON_IsBool(v) ? cJSON_IsTrue(v) : def;
}
static const char *elem(const cJSON *v) { return cJSON_IsString(v) && v->valuestring ? v->valuestring : ""; }
static cJSON *find(const cJSON *list, const char *key, const char *value) {     // the first object with this text
    cJSON *v;
    if (cJSON_IsArray(list)) cJSON_ArrayForEach(v, list) if (cJSON_IsObject(v) && !strcmp(str(v, key, ""), value)) return v;
    return NULL;
}
// Sets a key, replacing it if it is there. Takes the value over; false: no memory.
static bool put(cJSON *o, const char *key, cJSON *v) {
    if (!v) return false;
    bool ok = cJSON_GetObjectItemCaseSensitive(o, key) ? cJSON_ReplaceItemInObjectCaseSensitive(o, key, v) : cJSON_AddItemToObject(o, key, v);
    if (!ok) cJSON_Delete(v);
    return ok;
}
static bool put_str(cJSON *o, const char *key, const char *v) { return put(o, key, cJSON_CreateString(v)); }

typedef struct { uint32_t ip; bool ok; } ip_t;
static ip_t ipv4(const char *s) {
    uint32_t v = 0;
    for (int i = 0; i < 4; i++) {
        size_t n = strspn(s, "0123456789");
        if (n < 1 || n > 3 || (n > 1 && *s == '0')) return (ip_t){ 0 };
        int x = atoi(s);
        s += n;
        if (x > 255 || *s != (i < 3 ? '.' : 0)) return (ip_t){ 0 };
        v = v << 8 | x;
        s++;
    }
    return (ip_t){ v, true };
}
static uint32_t mask_of(int prefix) { return prefix <= 0 ? 0 : prefix >= 32 ? ~0u : ~0u << (32 - prefix); }
static bool private_ip(uint32_t ip) { return ip >> 24 == 10 || ip >> 20 == 0xAC1 || ip >> 16 == 0xC0A8; }

typedef struct { uint32_t ip; int prefix; bool ok; } net_t;
static bool overlap(net_t a, net_t b) { return a.ok && b.ok && !((a.ip ^ b.ip) & mask_of(a.prefix < b.prefix ? a.prefix : b.prefix)); }
static net_t net_of(const cJSON *o) {       // of a network or a link: gateway and prefix
    ip_t gw = ipv4(str(o, "gateway", ""));
    int prefix = num(o, "prefix", 24);
    return (net_t){ gw.ip, prefix, gw.ok && prefix >= 16 && prefix <= 30 };
}
static net_t cidr(const char *s) {          // "192.168.150.0/24"; ok: it can be read
    char a[16];
    size_t n = strcspn(s, "/"), d = s[n] ? strspn(s + n + 1, "0123456789") : 0;
    if (n >= sizeof a || d < 1 || d > 2 || s[n + 1 + d]) return (net_t){ 0 };
    memcpy(a, s, n);
    a[n] = 0;
    ip_t ip = ipv4(a);
    int prefix = atoi(s + n + 1);
    return (net_t){ ip.ip, prefix, ip.ok && prefix <= 32 };
}
typedef struct { char t[20]; } cidr_t;
static cidr_t cidr_text(net_t n) {
    cidr_t c;
    uint32_t a = n.ip & mask_of(n.prefix);
    snprintf(c.t, sizeof c.t, "%u.%u.%u.%u/%d", (unsigned)(a >> 24), (unsigned)(a >> 16 & 255), (unsigned)(a >> 8 & 255), (unsigned)(a & 255), n.prefix);
    return c;
}
static bool is_phone(const cJSON *link) { return !strcmp(str(link, "mode", ""), "PHONE_ROUTER"); }     // this board is the router

static bool mac_ok(const char *s) {
    for (int i = 0; i < 17; i++) {
        char c = s[i];
        if (i % 3 == 2 ? c != ':' && c != '-' : !(c && strchr("0123456789abcdefABCDEF", c))) return false;
    }
    return s[17] == 0;
}
static bool id_ok(const char *s) {
    size_t n = strlen(s);
    return n >= 1 && n <= 16 && strspn(s, "abcdefghijklmnopqrstuvwxyz0123456789") == n;
}

// ---------------------------------------------------------------- problems

static void add(cJSON *problems, const char *format, ...) __attribute__((format(printf, 2, 3)));
static void add(cJSON *problems, const char *format, ...) {
    char t[320];
    va_list a;
    va_start(a, format);
    vsnprintf(t, sizeof t, format, a);
    va_end(a);
    sg_utf8_trim(t);
    sg_one_line(t);
    const cJSON *p;
    int n = 0;
    cJSON_ArrayForEach(p, problems) {
        if (!strcmp(elem(p), t)) return;
        n++;
    }
    if (n < MAX_PROBLEMS) cJSON_AddItemToArray(problems, cJSON_CreateString(t));
}

static bool strings_ok(const cJSON *v) {
    if (v->string && !sg_utf8_ok(v->string)) return false;
    if (cJSON_IsString(v) && (!v->valuestring || !sg_utf8_ok(v->valuestring))) return false;
    const cJSON *c;
    cJSON_ArrayForEach(c, v) if (!strings_ok(c)) return false;
    return true;
}
static bool depth_ok(const cJSON *v, int left) {
    if (!cJSON_IsArray(v) && !cJSON_IsObject(v)) return true;
    if (!left) return false;
    const cJSON *c;
    cJSON_ArrayForEach(c, v) if (!depth_ok(c, left - 1)) return false;
    return true;
}

bool cfg_rules_readable(const cJSON *doc, cJSON *problems) {
    if (!cJSON_IsObject(doc)) add(problems, "config must be a JSON object");
    else if (!depth_ok(doc, CFG_MAX_DEPTH)) add(problems, "The configuration is too large (at most 64 KB)");
    else if (!strings_ok(doc)) add(problems, "The configuration has text that isn't UTF-8");
    else return true;
    return false;
}

// ---------------------------------------------------------------- types

static bool type_ok(const cJSON *v, char type) {
    switch (type) {
    case 's': return cJSON_IsString(v);
    case 'n': return cJSON_IsNumber(v);
    case 'b': return cJSON_IsBool(v);
    case 'o': return cJSON_IsObject(v);
    default:  return cJSON_IsArray(v);
    }
}
static const char *type_name(char type) {
    return type == 's' ? "a text" : type == 'n' ? "a number" : type == 'b' ? "true or false" : type == 'o' ? "an object" : "a list";
}

static void check_types(const cJSON *o, const spec_t *t, const char *path, cJSON *problems) {
    for (; t->key; t++) {
        const cJSON *v = get(o, t->key);
        if (!v) continue;
        char p[64];
        snprintf(p, sizeof p, "%s%s", path, t->key);
        if (!type_ok(v, t->type)) { add(problems, "%s must be %s", p, type_name(t->type)); continue; }
        // out of int's range: valueint stops at its end, and no limit below comes near it
        if (t->type == 'n' && v->valuedouble != (double)v->valueint && !(v->valuedouble > 2e9 || v->valuedouble < -2e9))
            add(problems, "%s must be a whole number", p);
        if (t->type == 'o' && t->sub) {
            char deeper[64];
            snprintf(deeper, sizeof deeper, "%.62s.", p);
            check_types(v, t->sub, deeper, problems);
        }
        if (t->type != 'S' && t->type != 'O') continue;
        const cJSON *e;
        int i = 0;
        cJSON_ArrayForEach(e, v) {
            char item[64];
            snprintf(item, sizeof item, "%.40s[%d]", p, i++);
            char want = t->type == 'S' ? 's' : 'o';
            if (!type_ok(e, want)) { add(problems, "%s must be %s", item, type_name(want)); continue; }
            if (!t->sub) continue;
            char deeper[64];
            snprintf(deeper, sizeof deeper, "%.62s.", item);
            check_types(e, t->sub, deeper, problems);
        }
    }
}

// ---------------------------------------------------------------- one rule after the other; the types are right from here on

static const char *ssid_problem(const char *s) {
    if (!*s) return "Network name is empty";
    if (strlen(s) > 32) return "Network name is longer than 32 bytes";
    for (const char *p = s; *p; p++) if ((unsigned char)*p < 32 || *p == 127) return "Network name can't contain control characters";
    return NULL;
}
static const char *password_problem(const char *s) {
    size_t n = sg_runes(s);
    if (n < 8) return "Password must be at least 8 characters";
    if (n > 63) return "Password must be at most 63 characters";
    for (const char *p = s; *p; p++) if (*p < 32 || *p > 126) return "Use plain ASCII characters only";
    if (s[0] == ' ' || s[n - 1] == ' ') return "Password can't start or end with a space";
    return NULL;
}
static bool ready_key(const char *s) { return strlen(s) == 64 && strspn(s, "0123456789abcdefABCDEF") == 64; }

static void check_settings(const cJSON *doc, cJSON *problems, cJSON *later) {
    const cJSON *esp = get(doc, "esp32");
    const char *ssid = str(doc, "ssid", ""), *bad = ssid_problem(ssid), *country = str(esp, "country", "");
    if (bad) add(problems, "%s", bad);
    else if (find(get(esp, "wifi"), "ssid", ssid)) add(problems, "The hotspot can't have the name of a Wi-Fi network the board joins (%s)", ssid);
    int channel = num(doc, "channel", 6), power = num(doc, "txPower", 0), max = num(doc, "maxClients", 10);
    if (channel < 0 || channel > 13) add(problems, "Channel must be 1-13");
    else if (channel > 11 && (!*country || !strcmp(country, "US") || !strcmp(country, "CA")))
        add(problems, "Channel %d needs a country that allows it (esp32.country)", channel);
    if (max < 1 || max > 10) add(problems, "Max devices must be 1-10");
    if (power != 0 && power != 17 && power != 14 && power != 11 && power != 8 && power != 5)
        add(problems, "Transmit power %d dBm isn't one of the choices", power);
    if (flag(doc, "band5", false)) add(later, "This board has 2.4 GHz only");
    const cJSON *bands = get(doc, "bands"), *b;
    if (!bands) return;
    int two = 0, five = 0, other = 0;
    cJSON_ArrayForEach(b, bands) {
        if (!strcmp(elem(b), "2g")) two++;
        else if (!strcmp(elem(b), "5g")) five++;
        else other++;
    }
    if (other || two > 1 || five > 1 || two + five == 0) add(problems, "Bands must be \"2g\", \"5g\" or both");
    else if (five) add(later, "This board has 2.4 GHz only");
}

// How a network or a link is called in a text: its name, else its id, else its place.
typedef struct { char t[64]; } label_t;
static label_t label(const cJSON *o, const char *list, int i) {
    label_t l;
    const char *name = str(o, "name", ""), *id = str(o, "id", "");
    if (!sg_blank(name)) snprintf(l.t, sizeof l.t, NAME, name);
    else if (!sg_blank(id)) snprintf(l.t, sizeof l.t, NAME, id);
    else snprintf(l.t, sizeof l.t, "%s[%d]", list, i);
    return l;
}

// The router's own address and its network's size. False: nothing else about its addresses can be checked.
static bool check_gateway(const cJSON *g, const char *name, cJSON *problems) {
    int prefix = num(g, "prefix", 24);
    bool size_ok = prefix >= 16 && prefix <= 30;
    if (!size_ok) add(problems, "%s: Prefix must be between /16 and /30", name);
    ip_t gw = ipv4(str(g, "gateway", ""));
    if (!gw.ok) { add(problems, "%s: Gateway is not a valid IPv4 address", name); return false; }
    if (!private_ip(gw.ip)) add(problems, "%s: Gateway must be a private address (10.x, 172.16-31.x, 192.168.x)", name);
    if (!size_ok) return false;
    uint32_t net = gw.ip & mask_of(prefix);
    if (gw.ip == net || gw.ip == (net | ~mask_of(prefix))) add(problems, "%s: Gateway can't be the network or broadcast address", name);
    return true;
}

static void check_addresses(const cJSON *g, const char *name, cJSON *problems) {
    if (!check_gateway(g, name, problems)) return;
    int prefix = num(g, "prefix", 24);
    ip_t gw = ipv4(str(g, "gateway", ""));
    uint32_t mask = mask_of(prefix), net = gw.ip & mask, last = net | ~mask;
    ip_t a = ipv4(str(g, "dhcpStart", "")), z = ipv4(str(g, "dhcpEnd", ""));
    if (!a.ok || !z.ok) add(problems, "%s: DHCP range is not valid", name);
    else if ((a.ip & mask) != net || (z.ip & mask) != net)
        add(problems, "%s: DHCP range must be inside %u.%u.%u.%u/%d", name, (unsigned)(net >> 24), (unsigned)(net >> 16 & 255),
            (unsigned)(net >> 8 & 255), (unsigned)(net & 255), prefix);
    else if (a.ip > z.ip) add(problems, "%s: DHCP start must be before DHCP end", name);
    else if (a.ip == net || z.ip == last) add(problems, "%s: DHCP range can't include the network or broadcast address", name);
    else if (gw.ip >= a.ip && gw.ip <= z.ip) add(problems, "%s: Gateway must be outside the DHCP range", name);
}

// Names of uplinks that only a newer version has: "usb:<link>" (also "usb.<link>"), "usbeth", "usbport".
static bool later_uplink(const cJSON *doc, const char *name) {
    if (!strcmp(name, "usbeth") || !strcmp(name, "usbport")) return true;
    return !strncmp(name, "usb", 3) && (name[3] == ':' || name[3] == '.') && find(get(doc, "usbLinks"), "id", name + 4);
}

static void check_group_limits(const cJSON *doc, const cJSON *g, const char *name, cJSON *problems, cJSON *later) {
    if (!flag(g, "devicesSeeEachOther", true))
        add(later, "%s: devices on this board's hotspot can always reach each other - switch \"Devices see each other\" on", name);
    const cJSON *r;
    cJSON_ArrayForEach(r, get(g, "canReach")) {
        const char *id = elem(r);
        if (find(get(doc, "usbLinks"), "id", id)) continue;
        if (strcmp(id, str(g, "id", "")) && find(get(doc, "groups"), "id", id)) add(later, "%s: this board has only one network at a time", name);
        else add(problems, "%s: allowed to reach a network that no longer exists", name);
    }
    if (!sg_blank(str(g, "exitNodeIp", ""))) add(problems, "%s: this board can't use an exit node", name);
    if (flag(g, "shareSubnet", false)) add(later, "%s: this board can't share its network on Tailscale", name);
    const char *uplink = str(g, "uplink", "");
    bool known = !strcmp(uplink, "usb") || !strcmp(uplink, "wifi") || !strcmp(uplink, "eth") || later_uplink(doc, uplink);
    if (*uplink && strcmp(uplink, "auto")) add(known ? later : problems, "%s: this board has one uplink for everything - set the uplink to auto", name);
}

static void check_group(const cJSON *doc, const cJSON *g, const char *name, cJSON *problems, cJSON *later) {
    if (sg_blank(str(g, "name", ""))) add(problems, "%s: Name is empty", name);
    const char *pw = str(g, "password", ""), *bad = strcmp(pw, MASK) ? password_problem(pw) : "type the password";
    if (bad) add(problems, "%s: %s", name, bad);
    check_addresses(g, name, problems);
    int lease = num(g, "leaseHours", 12);
    if (lease < 1 || lease > 168) add(problems, "%s: Lease time must be 1-168 hours", name);
    if (!ipv4(str(g, "dns1", "1.1.1.1")).ok) add(problems, "%s: DNS 1 is not a valid IPv4 address", name);
    const char *dns2 = str(g, "dns2", "");
    if (*dns2 && !ipv4(dns2).ok) add(problems, "%s: DNS 2 is not a valid IPv4 address", name);
    if (!id_ok(str(g, "id", ""))) add(problems, "%s: bad internal id", name);
    if (flag(g, "enabled", true)) check_group_limits(doc, g, name, problems, later);
}

static void check_group_pair(const cJSON *a, const char *an, const cJSON *b, const char *bn, cJSON *problems) {
    const char *id = str(a, "id", ""), *pw = str(a, "password", "");
    if (*id && !strcmp(id, str(b, "id", ""))) add(problems, "Duplicate network id " NAME, id);
    if (*pw && strcmp(pw, MASK) && !strcmp(pw, str(b, "password", ""))) add(problems, "%s & %s use the same password - each network needs its own", an, bn);
    ip_t x = ipv4(str(a, "gateway", "")), y = ipv4(str(b, "gateway", ""));
    int xp = num(a, "prefix", 24), yp = num(b, "prefix", 24);
    if (x.ok && y.ok && !((x.ip ^ y.ip) & mask_of(xp < yp ? xp : yp))) add(problems, "%s and %s have overlapping subnets", an, bn);
}

static void check_groups(const cJSON *doc, cJSON *problems, cJSON *later) {
    const cJSON *groups = get(doc, "groups"), *g, *b;
    int n = cJSON_GetArraySize(groups), on = 0;
    if (!n) { add(problems, "Add at least one network"); return; }
    if (n > 8) { add(problems, "At most 8 networks"); return; }
    cJSON_ArrayForEach(g, groups) on += flag(g, "enabled", true);
    if (!on) add(problems, "All networks are switched off - switch one on (Networks tab)");
    if (on > 1) add(later, "This board has one Wi-Fi network: only one can be switched on (Networks tab)");
    int i = 0;
    cJSON_ArrayForEach(g, groups) {
        label_t name = label(g, "groups", i++);
        check_group(doc, g, name.t, problems, later);
    }
    i = 0;
    cJSON_ArrayForEach(g, groups) {
        label_t name = label(g, "groups", i++);
        int k = i;
        for (b = g->next; b; b = b->next) {
            label_t other = label(b, "groups", k++);
            check_group_pair(g, name.t, b, other.t, problems);
        }
    }
}

static void check_devices(const cJSON *doc, cJSON *problems, cJSON *later) {
    const cJSON *v, *blocked = get(doc, "blockedMacs");
    cJSON_ArrayForEach(v, get(doc, "staticLeases")) add(later, "Fixed IP for " NAME ": this board can't give fixed IPs", str(v, "mac", "?"));
    if (cJSON_GetArraySize(blocked) > 64) { add(problems, "At most 64 blocked devices"); return; }
    cJSON_ArrayForEach(v, blocked) if (!mac_ok(elem(v))) add(problems, "Blocked device '" NAME "' is not a MAC address", elem(v));
}

static bool same_name(const char *a, const char *b) {   // blanks around it and the case of A-Z don't count
    size_t n, m;
    a += strspn(a, " \t"); b += strspn(b, " \t");
    for (n = strlen(a); n && strchr(" \t", a[n - 1]); n--) { }
    for (m = strlen(b); m && strchr(" \t", b[m - 1]); m--) { }
    if (n != m) return false;
    for (size_t i = 0; i < n; i++) {
        char x = a[i] >= 'A' && a[i] <= 'Z' ? a[i] + 32 : a[i], y = b[i] >= 'A' && b[i] <= 'Z' ? b[i] + 32 : b[i];
        if (x != y) return false;
    }
    return true;
}

static void check_profiles(const cJSON *doc, cJSON *problems) {
    const cJSON *profiles = get(doc, "profiles"), *p, *q;
    if (cJSON_GetArraySize(profiles) > 8) { add(problems, "At most 8 profiles"); return; }
    const char *active = str(doc, "activeProfile", "");
    int i = 0;
    cJSON_ArrayForEach(p, profiles) {
        label_t l = label(p, "profiles", i++);
        const char *id = str(p, "id", ""), *name = str(p, "name", "");
        bool id_twice = false, name_twice = false;
        for (q = profiles->child; q != p; q = q->next) {
            id_twice |= !strcmp(id, str(q, "id", ""));
            name_twice |= same_name(name, str(q, "name", ""));
        }
        if (sg_blank(id)) add(problems, "Profile %s: no id", l.t);
        else if (id_twice) add(problems, "Duplicate profile id " NAME, id);
        if (sg_blank(name)) add(problems, "Profile %s: Give the profile a name", l.t);
        else if (sg_runes(name) > 30) add(problems, "Profile %s: At most 30 characters", l.t);
        else if (name_twice) add(problems, "Profile %s: There is already a profile with that name", l.t);
        const char *bad = strcmp(id, active) ? ssid_problem(str(p, "ssid", "")) : NULL;
        if (bad) add(problems, "Profile %s: %s", l.t, bad);
    }
}

#define MAX_BEHIND 8        // networks behind one RC32 (BOARD_BEHIND in segap_usb)

static const char *behind_problem(const char *s, char *out, size_t size) {
    net_t n = cidr(s);
    if (!n.ok) snprintf(out, size, "network behind the RC32 '" NAME "' is not a subnet (like 192.168.150.0/24)", s);
    else if (n.prefix < 16 || n.prefix > 30) snprintf(out, size, "network behind the RC32 " NAME ": prefix must be between /16 and /30", s);
    else if (!private_ip(n.ip)) snprintf(out, size, "network behind the RC32 " NAME " must be private (10.x, 172.16-31.x, 192.168.x)", s);
    else if (n.ip != (n.ip & mask_of(n.prefix))) snprintf(out, size, "network behind the RC32 " NAME ": use its network address (%s)", s, cidr_text(n).t);
    else return NULL;
    return out;
}

// A network behind link l against everything the board routes. What a later link has is reported once, here.
static void check_behind(const cJSON *doc, const cJSON *l, const cJSON *entry, const char *name, cJSON *problems) {
    const cJSON *o, *r;
    const char *s = elem(entry);
    net_t n = cidr(s);
    int i = 0;
    cJSON_ArrayForEach(o, get(doc, "groups")) {
        label_t other = label(o, "groups", i++);
        if (overlap(n, net_of(o))) add(problems, "%s: network behind the RC32 %s overlaps %s", name, s, other.t);
    }
    bool later = false;
    i = 0;
    cJSON_ArrayForEach(o, get(doc, "usbLinks")) {
        label_t other = label(o, "usbLinks", i++);
        if (is_phone(o) && overlap(n, net_of(o))) add(problems, "%s: network behind the RC32 %s overlaps %s", name, s, o == l ? "the link's own subnet" : other.t);
        if (later && is_phone(o)) cJSON_ArrayForEach(r, get(o, "remoteSubnets")) {
            if (overlap(n, cidr(elem(r)))) add(problems, "%s: network behind the RC32 %s overlaps " NAME " behind %s", name, s, elem(r), other.t);
        }
        later |= o == l;
    }
    for (r = entry->next; r; r = r->next) {
        if (!strcmp(s, elem(r))) add(problems, "%s: network behind the RC32 %s is listed twice", name, s);
        else if (overlap(n, cidr(elem(r)))) add(problems, "%s: network behind the RC32 %s overlaps " NAME, name, s, elem(r));
    }
}

static bool rc32_range(net_t n) {       // the networks HaLowRouter boards give out themselves
    for (uint32_t o = 4; o < 250; o++) {
        if ((o == 4 || o == 110 || o == 150 || o >= 170) && overlap(n, (net_t){ 0xC0A80000u | o << 8, 24, true })) return true;
    }
    return false;
}

// This board's own network towards the RC32
static void check_link_net(const cJSON *doc, const cJSON *l, const char *name, cJSON *problems) {
    if (!check_gateway(l, name, problems)) return;
    net_t n = net_of(l);
    uint32_t mask = mask_of(n.prefix), net = n.ip & mask;
    ip_t peer = ipv4(str(l, "peerIp", ""));
    if (peer.ok) {
        if ((peer.ip & mask) != net) add(problems, "%s: RC32 address must be inside %s", name, cidr_text(n).t);
        else if (peer.ip == n.ip) add(problems, "%s: RC32 address can't be the phone's address (the gateway)", name);
        else if (peer.ip == net || peer.ip == (net | ~mask)) add(problems, "%s: RC32 address can't be the network or broadcast address", name);
    }
    const cJSON *o;
    int i = 0;
    cJSON_ArrayForEach(o, get(doc, "groups")) {
        label_t other = label(o, "groups", i++);
        if (overlap(n, net_of(o))) add(problems, "%s: subnet %s overlaps %s", name, cidr_text(n).t, other.t);
    }
    bool later = false;
    i = 0;
    cJSON_ArrayForEach(o, get(doc, "usbLinks")) {
        label_t other = label(o, "usbLinks", i++);
        if (later && is_phone(o) && overlap(n, net_of(o))) add(problems, "%s: subnet %s overlaps %s", name, cidr_text(n).t, other.t);
        later |= o == l;
    }
    if (rc32_range(n))
        add(problems, "%s: %s is in a range RC32 boards use for their own networks (192.168.4, 110, 150 and 170-249) - pick another subnet", name, cidr_text(n).t);
}

// This board is the RC32's router.
static void check_phone_link(const cJSON *doc, const cJSON *l, const char *name, cJSON *problems) {
    if (!ipv4(str(l, "peerIp", "")).ok) add(problems, "%s: RC32 address is not a valid IPv4 address", name);
    check_link_net(doc, l, name, problems);
    const char *dns1 = str(l, "dns1", ""), *dns2 = str(l, "dns2", "");
    if (*dns1 && !ipv4(dns1).ok) add(problems, "%s: DNS 1 is not a valid IPv4 address", name);
    if (*dns2 && !ipv4(dns2).ok) add(problems, "%s: DNS 2 is not a valid IPv4 address", name);
    const cJSON *behind = get(l, "remoteSubnets"), *r;
    if (cJSON_GetArraySize(behind) > MAX_BEHIND) { add(problems, "%s: at most %d networks behind an RC32", name, MAX_BEHIND); return; }
    cJSON_ArrayForEach(r, behind) {
        char t[200];
        const char *bad = behind_problem(elem(r), t, sizeof t);
        if (bad) add(problems, "%s: %s", name, bad);
        else check_behind(doc, l, r, name, problems);
    }
    cJSON_ArrayForEach(r, get(l, "canReach")) {
        const char *id = elem(r);
        if (find(get(doc, "groups"), "id", id)) continue;
        if (strcmp(id, str(l, "id", "")) && find(get(doc, "usbLinks"), "id", id)) add(problems, "%s: devices behind one RC32 can't reach another RC32 through this board", name);
        else add(problems, "%s: allowed to reach a network that no longer exists", name);
    }
}

static void check_link(const cJSON *doc, const cJSON *l, const char *name, cJSON *problems, cJSON *later) {
    const char *id = str(l, "id", ""), *serial = str(l, "serial", "");
    if (!id_ok(id)) add(problems, "%s: bad internal id", name);
    if (sg_blank(str(l, "name", id))) add(problems, "%s: Name is empty", name);
    if (strlen(serial) != 12 || strspn(serial, "0123456789ABCDEF") != 12)
        add(problems, "%s: '" NAME "' is not an RC32 serial number (12 hex digits)", name, serial);
    bool id_twice = *id && find(get(doc, "groups"), "id", id);
    int i = 0;
    for (const cJSON *o = get(doc, "usbLinks")->child; o; o = o->next, i++) {
        if (o == l) continue;
        id_twice |= *id && !strcmp(id, str(o, "id", ""));
    }
    if (id_twice) add(problems, "%s: internal id " NAME " is used twice", name, id);
    if (flag(l, "tailscale", false)) add(later, "%s: devices behind the RC32 can't use this board's Tailscale", name);
    if (is_phone(l)) { check_phone_link(doc, l, name, problems); return; }
    if (strcmp(str(l, "mode", "RC32_ROUTER"), "RC32_ROUTER")) add(problems, "%s: mode must be RC32_ROUTER or PHONE_ROUTER", name);
    if (cJSON_GetArraySize(get(l, "remoteSubnets"))) add(problems, "%s: networks behind the RC32 can only be routed while this board is its router", name);
    if (cJSON_GetArraySize(get(l, "canReach"))) add(problems, "%s: devices behind the RC32 can only be let into this board's network while this board is its router", name);
}

static void check_links(const cJSON *doc, cJSON *problems, cJSON *later) {
    const cJSON *links = get(doc, "usbLinks"), *l;
    if (cJSON_GetArraySize(links) > 4) { add(problems, "At most 4 USB links"); return; }
    int i = 0, sources = 0;
    cJSON_ArrayForEach(l, links) {
        label_t name = label(l, "usbLinks", i++);
        check_link(doc, l, name.t, problems, later);
        int k = i;
        for (const cJSON *o = l->next; o; o = o->next, k++) {
            label_t other = label(o, "usbLinks", k);
            const char *serial = str(l, "serial", "");
            if (*serial && !strcmp(serial, str(o, "serial", "")))
                add(problems, "%s: is the same RC32 as %s - each RC32 has one USB link", name.t, other.t);
        }
        if (!is_phone(l) && flag(l, "internetSource", false) && ++sources > 1) add(later, "%s: only one RC32 can be the internet source", name.t);
    }
}

static void check_wifi(const cJSON *esp, const cJSON *pw, cJSON *problems) {
    const cJSON *wifi = get(esp, "wifi"), *w, *q;
    if (cJSON_GetArraySize(wifi) > 8) { add(problems, "At most 8 Wi-Fi networks to join"); return; }
    cJSON_ArrayForEach(w, wifi) {
        const char *ssid = str(w, "ssid", ""), *bad = ssid_problem(ssid);
        if (bad) { add(problems, "Wi-Fi to join: %s", bad); continue; }
        for (q = wifi->child; q != w; q = q->next) if (!strcmp(ssid, str(q, "ssid", ""))) add(problems, "Wi-Fi to join: %s is named twice", ssid);
        const char *p = str(w, "password", MASK);
        if (!strcmp(p, MASK)) p = str(pw, ssid, NULL);
        bad = !p ? "type the password" : *p && !ready_key(p) ? password_problem(p) : NULL;
        if (bad) add(problems, "Wi-Fi %s: %s", ssid, bad);
    }
}

static void check_esp(const cJSON *doc, const cJSON *pw, cJSON *problems, cJSON *later) {
    const cJSON *esp = get(doc, "esp32"), *uplinks = get(esp, "uplinks"), *u, *q;
    if (uplinks && !uplinks->child) add(problems, "Uplinks: name at least one of usb, wifi, eth");
    cJSON_ArrayForEach(u, uplinks) {
        const char *name = elem(u);
        if (strcmp(name, "usb") && strcmp(name, "wifi") && strcmp(name, "eth")) add(later_uplink(doc, name) ? later : problems, "Uplinks: '" NAME "' is not one of usb, wifi, eth", name);
        else for (q = uplinks->child; q != u; q = q->next) if (!strcmp(elem(q), name)) add(problems, "Uplinks: %s is named twice", name);
    }
    check_wifi(esp, pw, problems);
    const char *c = str(esp, "country", "");
    if (*c && !(strlen(c) == 2 && c[0] >= 'A' && c[0] <= 'Z' && c[1] >= 'A' && c[1] <= 'Z')) add(problems, "Country must be two capital letters, like DE");
    const char *s = str(esp, "security", "wpa2");
    if (strcmp(s, "wpa2") && strcmp(s, "wpa2wpa3") && strcmp(s, "wpa3")) add(problems, "Hotspot security must be wpa2, wpa2wpa3 or wpa3");
}

static void check_kept(const cJSON *doc, cJSON *problems) {
    const cJSON *at = get(doc, "location"), *storage = get(doc, "tailscaleStorage");
    if (at) {
        const cJSON *lat = get(at, "lat"), *lon = get(at, "lon");
        if (!cJSON_IsObject(at) || !cJSON_IsNumber(lat) || !cJSON_IsNumber(lon) || !(lat->valuedouble >= -90 && lat->valuedouble <= 90) ||
            !(lon->valuedouble >= -180 && lon->valuedouble <= 180)) add(problems, "Location must be {lat, lon} in degrees, or null");
    }
    if (storage && !(cJSON_IsString(storage) && sg_blank(elem(storage))))
        add(problems, "Tailscale storage: this board uses its own flash - leave it empty");
}

void cfg_rules_check(const cJSON *doc, const cJSON *pw, cJSON *problems, cJSON *later) {
    if (!cfg_rules_readable(doc, problems)) return;
    check_types(doc, top_keys, "", problems);
    if (cJSON_GetArraySize(problems)) return;       // the rules below rely on the types
    check_settings(doc, problems, later);
    check_groups(doc, problems, later);
    check_devices(doc, problems, later);
    check_profiles(doc, problems);
    check_links(doc, problems, later);
    check_esp(doc, pw, problems, later);
    check_kept(doc, problems);
}

// ---------------------------------------------------------------- the stored text

typedef struct { cJSON *item; int at; } slot_t;
static int by_key(const void *a, const void *b) {
    const slot_t *x = a, *y = b;
    int c = strcmp(x->item->string ? x->item->string : "", y->item->string ? y->item->string : "");
    return c ? c : x->at - y->at;
}

static bool sort_keys(cJSON *v) {
    cJSON *c;
    int n = 0, kept = 0;
    cJSON_ArrayForEach(c, v) {
        if (!sort_keys(c)) return false;
        n++;
    }
    if (!cJSON_IsObject(v) || n < 2) return true;
    slot_t *s = cJSON_malloc(n * sizeof *s);
    if (!s) return false;
    n = 0;
    cJSON_ArrayForEach(c, v) { s[n].item = c; s[n].at = n; n++; }
    qsort(s, n, sizeof *s, by_key);
    cJSON *last = NULL;
    for (int i = 0; i < n; i++) {
        c = s[i].item;
        c->next = c->prev = NULL;
        if (i + 1 < n && !strcmp(c->string ? c->string : "", s[i + 1].item->string ? s[i + 1].item->string : "")) { cJSON_Delete(c); continue; }
        if (last) { last->next = c; c->prev = last; } else v->child = c;
        last = c;
        kept++;
    }
    v->child->prev = kept > 1 ? last : v->child;    // cJSON: the first item points back to the last one
    cJSON_free(s);
    return true;
}

char *cfg_rules_text(const cJSON *doc) {
    cJSON *d = cJSON_Duplicate(doc, true);
    char *t = d && sort_keys(d) ? cJSON_PrintUnformatted(d) : NULL;
    cfg_rules_wipe(d);
    return t;
}

// ---------------------------------------------------------------- what the store changes itself

// The settings of `from` become those of `to`. all: a setting that `from` doesn't have goes from `to` as well.
static bool copy_settings(const cJSON *from, cJSON *to, bool all) {
    for (size_t i = 0; i < SETTINGS; i++) {
        const char *k = setting_keys[i];
        const cJSON *v = get(from, k);
        if (v) { if (!put(to, k, cJSON_Duplicate(v, true))) return false; }
        // a profile without one of these four means "the default", without another one "as it is" (the app and the router)
        else if (all || !strcmp(k, "bands") || !strcmp(k, "width5") || !strcmp(k, "keepWidth24") || !strcmp(k, "engineMode"))
            cJSON_DeleteItemFromObjectCaseSensitive(to, k);
    }
    return true;
}

static bool sync_profiles(cJSON *doc) {
    cJSON *profiles = get(doc, "profiles"), *active = get(doc, "activeProfile");
    if ((profiles && !cJSON_IsArray(profiles)) || (active && !cJSON_IsString(active))) return true;     // refused later
    if (!profiles || !profiles->child) {
        cJSON *p = cJSON_CreateObject(), *list = cJSON_CreateArray();
        bool ok = p && list && put_str(p, "id", "p1") && put_str(p, "name", "Default") && copy_settings(doc, p, true) && cJSON_AddItemToArray(list, p);
        if (!ok) { cJSON_Delete(p); cJSON_Delete(list); return false; }
        return put(doc, "profiles", list) && put_str(doc, "activeProfile", "p1");
    }
    active = find(profiles, "id", str(doc, "activeProfile", ""));
    if (!active) active = profiles->child;
    if (!cJSON_IsObject(active)) return true;
    const char *id = str(active, "id", "");
    if (strcmp(id, str(doc, "activeProfile", "")) && !put_str(doc, "activeProfile", id)) return false;
    return copy_settings(doc, active, true);
}

static bool unmask_groups(cJSON *doc, const cJSON *cur) {
    cJSON *g, *groups = get(doc, "groups");
    if (cJSON_IsArray(groups)) cJSON_ArrayForEach(g, groups) {
        if (!cJSON_IsObject(g) || strcmp(str(g, "password", ""), MASK)) continue;
        const cJSON *old = find(get(cur, "groups"), "id", str(g, "id", ""));
        if (old && !put_str(g, "password", str(old, "password", MASK))) return false;
    }
    return true;
}

// Moves the real passwords out of the document. A mask, or no password at all, means the stored one.
static bool take_wifi_passwords(cJSON *doc, const cJSON *cur, const cJSON *cur_pw, cJSON *pw) {
    cJSON *w, *wifi = get(get(doc, "esp32"), "wifi");
    if (!cJSON_IsArray(wifi)) return true;
    cJSON_ArrayForEach(w, wifi) {
        if (!cJSON_IsObject(w)) continue;
        const char *ssid = str(w, "ssid", "");
        const cJSON *given = get(w, "password");
        if (given && !cJSON_IsString(given)) continue;
        const char *p = given ? elem(given) : MASK;
        if (!*p) continue;
        if (!strcmp(p, MASK)) {
            p = str(cur_pw, ssid, NULL);
            const cJSON *old = p ? NULL : find(get(get(cur, "esp32"), "wifi"), "ssid", ssid);
            if (old && !*str(old, "password", MASK)) {      // an open network stays open
                if (!put_str(w, "password", "")) return false;
                continue;
            }
        }
        if (p && !put_str(pw, ssid, p)) return false;
        if (!put_str(w, "password", MASK)) return false;
    }
    return true;
}

typedef struct { char t[sizeof CFG_PW_HALOW + 20]; } secret_t;
static secret_t halow_secret(const cJSON *link) {
    secret_t s;
    snprintf(s.t, sizeof s.t, CFG_PW_HALOW "%.19s", str(link, "id", ""));
    return s;
}

// The HaLow passwords of a newer version's links, in the same way; and its other secrets, which this one only carries along.
static bool take_other_secrets(cJSON *doc, const cJSON *cur_pw, cJSON *pw) {
    cJSON *l, *links = get(doc, "usbLinks");
    if (cJSON_IsArray(links)) cJSON_ArrayForEach(l, links) {
        cJSON *halow = cJSON_IsObject(l) ? get(l, "halow") : NULL;
        const char *p = str(halow, "password", "");
        if (!cJSON_IsObject(halow) || !*p) continue;
        secret_t key = halow_secret(l);
        if (!strcmp(p, MASK)) p = str(cur_pw, key.t, NULL);
        if (p && !put_str(pw, key.t, p)) return false;
        if (!put_str(halow, "password", MASK)) return false;
    }
    const cJSON *e;
    cJSON_ArrayForEach(e, cur_pw) {
        if (!e->string || strlen(e->string) <= 32 || !strncmp(e->string, CFG_PW_HALOW, sizeof CFG_PW_HALOW - 1)) continue;
        if (!put(pw, e->string, cJSON_Duplicate(e, true))) return false;
    }
    return true;
}

static void tidy_serials(cJSON *doc) {
    cJSON *l, *links = get(doc, "usbLinks");
    if (cJSON_IsArray(links)) cJSON_ArrayForEach(l, links) {
        cJSON *serial = cJSON_IsObject(l) ? get(l, "serial") : NULL;
        if (!cJSON_IsString(serial) || !serial->valuestring) continue;
        char *to = serial->valuestring;
        for (const char *p = to; *p; p++) if (*p != ':' && *p != '-') *to++ = *p >= 'a' && *p <= 'z' ? *p - 32 : *p;
        *to = 0;
    }
}

// A link that makes this board the RC32's router and names no addresses gets the first free 10.48.k.0/24.
static bool subnet_free(const cJSON *doc, net_t n) {
    const cJSON *o, *r;
    cJSON_ArrayForEach(o, get(doc, "groups")) if (overlap(n, net_of(o))) return false;
    cJSON_ArrayForEach(o, get(doc, "usbLinks")) {
        if (!cJSON_IsObject(o) || !is_phone(o)) continue;
        if (overlap(n, net_of(o))) return false;
        cJSON_ArrayForEach(r, get(o, "remoteSubnets")) if (overlap(n, cidr(elem(r)))) return false;
    }
    return true;
}

static bool number_links(cJSON *doc) {
    cJSON *l, *links = get(doc, "usbLinks");
    if (!cJSON_IsArray(links) || !cJSON_IsArray(get(doc, "groups"))) return true;       // refused later
    cJSON_ArrayForEach(l, links) {
        const cJSON *gw = cJSON_IsObject(l) && is_phone(l) ? get(l, "gateway") : NULL, *peer = get(l, "peerIp");
        if (!cJSON_IsObject(l) || !is_phone(l) || (gw && (!cJSON_IsString(gw) || !sg_blank(elem(gw)))) || (peer && (!cJSON_IsString(peer) || !sg_blank(elem(peer))))) continue;
        uint32_t k = 1;
        while (k < 254 && !subnet_free(doc, (net_t){ 0x0A300000u | k << 8, 24, true })) k++;
        char a[16], b[16];
        snprintf(a, sizeof a, "10.48.%u.1", (unsigned)k);
        snprintf(b, sizeof b, "10.48.%u.2", (unsigned)k);
        if (!put_str(l, "gateway", a) || !put_str(l, "peerIp", b) || !put(l, "prefix", cJSON_CreateNumber(24))) return false;
    }
    return true;
}

cJSON *cfg_rules_prepare(const cJSON *doc, const cJSON *cur, const cJSON *cur_pw, cJSON **pw) {
    cJSON *d = cJSON_Duplicate(doc, true);
    *pw = cJSON_CreateObject();
    bool ok = d && *pw && sort_keys(d);         // sorted first: a key named twice counts once from here on
    if (ok && !get(d, "esp32")) {
        const cJSON *mine = get(cur, "esp32");
        cJSON_DeleteItemFromObjectCaseSensitive(d, "esp32");
        if (mine) ok = put(d, "esp32", cJSON_Duplicate(mine, true));
    }
    ok = ok && unmask_groups(d, cur) && take_wifi_passwords(d, cur, cur_pw, *pw) && take_other_secrets(d, cur_pw, *pw);
    if (ok) tidy_serials(d);
    ok = ok && number_links(d) && sync_profiles(d);
    if (ok) return d;
    cfg_rules_wipe(d);
    cfg_rules_wipe(*pw);
    *pw = NULL;
    return NULL;
}

// ---------------------------------------------------------------- what a change touches

// Adds to `out` the value in force of every key that carries `bit`: absent ones as their default.
static void effective(cJSON *out, const cJSON *o, const spec_t *t, uint8_t bit) {
    for (; t->key; t++) {
        if (!(t->bit & bit)) continue;
        const cJSON *v = get(o, t->key), *e;
        if (!t->sub) { cJSON_AddItemToObject(out, t->key, v ? cJSON_Duplicate(v, true) : cJSON_Parse(t->def)); continue; }
        if (t->type == 'o') { effective(cJSON_AddObjectToObject(out, t->key), v, t->sub, bit); continue; }
        cJSON *list = cJSON_AddArrayToObject(out, t->key);
        cJSON_ArrayForEach(e, v) {
            if (t->sub == group_keys && !flag(e, "enabled", true)) continue;    // switched off: nothing on the air changes
            cJSON *x = cJSON_CreateObject();
            effective(x, e, t->sub, bit);
            if (t->sub == link_keys && is_phone(e)) effective(x, e, phone_keys, bit);
            cJSON_AddItemToArray(list, x);
        }
    }
}

// Removes what effective() covers.
static void strip(cJSON *o, const spec_t *t) {
    for (; t->key; t++) {
        if (!t->bit) continue;
        cJSON *v = get(o, t->key), *e;
        if (!t->sub) { cJSON_DeleteItemFromObjectCaseSensitive(o, t->key); continue; }
        if (t->type == 'o') strip(v, t->sub);
        else for (e = v ? v->child : NULL; e; ) {
            cJSON *next = e->next;
            if (t->sub == link_keys && is_phone(e)) strip(e, phone_keys);
            if (t->sub != group_keys || flag(e, "enabled", true)) strip(e, t->sub);
            if (cJSON_IsObject(e) && !e->child) cJSON_Delete(cJSON_DetachItemViaPointer(v, e));     // nothing else in it
            e = next;
        }
    }
}

static bool same_part(const cJSON *a, const cJSON *b, uint8_t bit) {
    cJSON *x = cJSON_CreateObject(), *y = cJSON_CreateObject();
    effective(x, a, top_keys, bit);
    effective(y, b, top_keys, bit);
    bool same = cJSON_Compare(x, y, true);
    cfg_rules_wipe(x);
    cfg_rules_wipe(y);
    return same;
}

static char *rest_text(const cJSON *doc) {
    cJSON *d = cJSON_Duplicate(doc, true);
    cJSON *active = find(get(d, "profiles"), "id", str(d, "activeProfile", ""));
    if (active) for (size_t i = 0; i < SETTINGS; i++) cJSON_DeleteItemFromObjectCaseSensitive(active, setting_keys[i]);
    strip(d, top_keys);
    char *t = cfg_rules_text(d);
    cfg_rules_wipe(d);
    return t;
}

uint32_t cfg_rules_diff(const cJSON *before, const cJSON *after) {
    char *a = cfg_rules_text(before), *b = cfg_rules_text(after);
    bool same = a && b && !strcmp(a, b);
    if (a) sg_wipe(a, strlen(a));
    if (b) sg_wipe(b, strlen(b));
    cJSON_free(a);
    cJSON_free(b);
    if (same) return 0;
    uint32_t bits = 0;
    for (uint8_t bit = CFG_HOTSPOT; bit <= CFG_USB; bit <<= 1) if (!same_part(before, after, bit)) bits |= bit;
    a = rest_text(before);
    b = rest_text(after);
    if (!a || !b || strcmp(a, b) || !bits) bits |= CFG_OTHER;
    cJSON_free(a);
    cJSON_free(b);
    return bits;
}

// ---------------------------------------------------------------- edits, a new board

const char *cfg_rules_select_profile(cJSON *doc, const char *id) {
    if (!id || !sync_profiles(doc)) return id ? "Out of memory" : "That profile no longer exists";
    const cJSON *p = find(get(doc, "profiles"), "id", id);
    if (!p) return "That profile no longer exists";
    return copy_settings(p, doc, false) && put_str(doc, "activeProfile", id) ? NULL : "Out of memory";
}

const char *cfg_rules_enable_network(cJSON *doc, const char *id, bool on, bool alone) {
    cJSON *groups = get(doc, "groups"), *g = id ? find(groups, "id", id) : NULL, *o;
    if (!g) return "That network no longer exists";
    int others = 0;
    cJSON_ArrayForEach(o, groups) others += o != g && flag(o, "enabled", true);
    if (!on && !others && flag(g, "enabled", true)) return "At least one network has to stay on";
    if (on && alone) cJSON_ArrayForEach(o, groups) if (o != g && flag(o, "enabled", true) && !put(o, "enabled", cJSON_CreateFalse())) return "Out of memory";
    if (flag(g, "enabled", true) == on) return NULL;
    return put(g, "enabled", cJSON_CreateBool(on)) ? NULL : "Out of memory";
}

const char *cfg_rules_set_wifi(cJSON *doc, const char *ssid, const char *password) {
    cJSON *esp = get(doc, "esp32"), *wifi = get(esp, "wifi"), *w = ssid ? find(wifi, "ssid", ssid) : NULL;
    if (!password) {
        if (!w) return "That Wi-Fi network isn't in the list";
        cJSON_Delete(cJSON_DetachItemViaPointer(wifi, w));
        return NULL;
    }
    if (!ssid) return "Network name is empty";
    if (w) return put_str(w, "password", password) ? NULL : "Out of memory";
    if (!esp && !put(doc, "esp32", esp = cJSON_CreateObject())) return "Out of memory";
    if (!wifi && !put(esp, "wifi", wifi = cJSON_CreateArray())) return "Out of memory";
    w = cJSON_CreateObject();
    if (w && put_str(w, "ssid", ssid) && put_str(w, "password", password) && cJSON_AddItemToArray(wifi, w)) return NULL;
    cfg_rules_wipe(w);
    return "Out of memory";
}

cJSON *cfg_rules_default(const char *ssid, const char *password) {
    cJSON *d = cJSON_Parse("{\"bands\":[\"2g\"],\"blockedMacs\":[],\"channel\":6,"
        "\"esp32\":{\"country\":\"\",\"hotspotFallback\":false,\"uplinks\":[\"usb\",\"wifi\",\"eth\"],\"wifi\":[]},"
        "\"groups\":[{\"canReach\":[],\"devicesSeeEachOther\":true,\"dhcpEnd\":\"192.168.4.199\",\"dhcpStart\":\"192.168.4.100\","
        "\"dns1\":\"1.1.1.1\",\"dns2\":\"8.8.8.8\",\"enabled\":true,\"exitNodeIp\":\"\",\"exitNodeName\":\"\",\"gateway\":\"192.168.4.1\","
        "\"id\":\"g1\",\"internet\":true,\"leaseHours\":12,\"name\":\"Home\",\"prefix\":24,\"shareSubnet\":false,\"tailscale\":false}],"
        "\"hidden\":false,\"maxClients\":10,\"profiles\":[],\"staticLeases\":[],\"usbLinks\":[]}");
    if (d && put_str(d, "ssid", ssid) && put_str(cJSON_GetArrayItem(get(d, "groups"), 0), "password", password) && sync_profiles(d)) return d;
    cfg_rules_wipe(d);
    return NULL;
}

static void mask_list(cJSON *list) {
    cJSON *v;
    if (cJSON_IsArray(list)) cJSON_ArrayForEach(v, list) if (cJSON_IsObject(v) && *str(v, "password", "")) put_str(v, "password", MASK);
}
void cfg_rules_mask(cJSON *doc) {
    mask_list(get(doc, "groups"));
    mask_list(get(get(doc, "esp32"), "wifi"));
    const cJSON *l;
    cJSON_ArrayForEach(l, get(doc, "usbLinks")) {
        cJSON *halow = cJSON_IsObject(l) ? get(l, "halow") : NULL;
        if (cJSON_IsObject(halow) && *str(halow, "password", "")) put_str(halow, "password", MASK);
    }
}

static uint32_t pw_missing(const cJSON *a, const cJSON *b) {      // in b, or different there
    uint32_t bits = 0;
    const cJSON *e;
    cJSON_ArrayForEach(e, a) if (!cJSON_Compare(e, cJSON_GetObjectItemCaseSensitive(b, e->string), true)) bits |= strlen(e->string) > 32 ? CFG_OTHER : CFG_UPLINKS;
    return bits;
}
uint32_t cfg_rules_diff_pw(const cJSON *before, const cJSON *after) { return pw_missing(before, after) | pw_missing(after, before); }

static void wipe(cJSON *v) {
    for (; v; v = v->next) {
        if (v->type & cJSON_IsReference) continue;
        if (v->valuestring) sg_wipe(v->valuestring, strlen(v->valuestring));
        wipe(v->child);
    }
}
void cfg_rules_wipe(cJSON *item) {
    if (!item) return;
    wipe(item->child);
    cJSON_Delete(item);
}
