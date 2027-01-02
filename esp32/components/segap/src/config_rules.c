#include "config_rules.h"
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "channels.h"
#include "config_doc.h"
#include "text.h"

#define MAX_PROBLEMS 50
#define NAME "%.48s"            // names come from outside and may be long

// ---------------------------------------------------------------- the known keys

typedef struct key {
    const char *key;
    char type;                  // s text, n whole number, b true or false, o object, m object of objects by name, S list of texts,
                                // T list of texts whose order means nothing, O list of objects
    uint8_t bit;                // which part of the device a change touches; 0 = none
    const char *def;            // default, as JSON
    const struct key *sub;      // keys of the object, or of the list's objects
} spec_t;

static const spec_t group_keys[] = {
    { "enabled", 'b', CFG_HOTSPOT, "true", NULL },
    { "id", 's', CFG_HOTSPOT, "\"\"", NULL },
    { "name", 's', 0, "\"\"", NULL },
    { "ssid", 's', CFG_HOTSPOT, "\"\"", NULL },
    { "on", 'T', CFG_HOTSPOT, "[\"radio0\"]", NULL },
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
    { "canReach", 'T', CFG_HOTSPOT, "[]", NULL },
    { "exitNodeIp", 's', CFG_HOTSPOT, "\"\"", NULL },
    { "shareSubnet", 'b', CFG_HOTSPOT, "false", NULL },
    { "uplink", 's', CFG_HOTSPOT, "\"\"", NULL },
    { "uplinkStrict", 'b', CFG_HOTSPOT, "false", NULL },
    { 0 } };
static const spec_t radio_keys[] = {        // the radio of a HaLow board, in a profile
    { "on", 'b', CFG_USB, "true", NULL },
    { "channel", 'n', CFG_USB, "0", NULL },
    { "txPower", 'n', CFG_USB, "0", NULL },
    { "hidden", 'b', CFG_USB, "null", NULL },           // without it the profile's own
    { "maxClients", 'n', CFG_USB, "null", NULL },
    { 0 } };
static const spec_t profile_keys[] = {
    { "id", 's', 0, NULL, NULL }, { "name", 's', 0, NULL, NULL }, { "ssid", 's', 0, NULL, NULL }, { "radios", 'm', 0, NULL, radio_keys }, { 0 } };
static const spec_t halow_keys[] = {
    { "mode", 's', CFG_USB, "\"\"", NULL },
    { "ssid", 's', CFG_USB, "\"\"", NULL },
    { "password", 's', CFG_USB, "\"\"", NULL },
    { "open", 'b', CFG_USB, "false", NULL },
    { "region", 's', CFG_USB, "\"\"", NULL },
    { "channel", 'n', CFG_USB, "0", NULL },
    { "bw", 'n', CFG_USB, "0", NULL },
    { "txPower", 'n', CFG_USB, "0", NULL },
    { "maxStations", 'n', CFG_USB, "0", NULL },
    { "bases", 'T', CFG_USB, "[]", NULL },
    { 0 } };
static const spec_t link_keys[] = {
    { "id", 's', CFG_USB, "\"\"", NULL },
    { "name", 's', CFG_USB, "\"\"", NULL },
    { "serial", 's', CFG_USB, "\"\"", NULL },
    { "mode", 's', CFG_USB, "\"RC32_ROUTER\"", NULL },
    { "enabled", 'b', CFG_USB, "true", NULL },
    { "internetSource", 'b', CFG_USB, "false", NULL },
    { "remoteSubnets", 'S', CFG_USB, "[]", NULL },
    { "canReach", 'T', CFG_USB, "[]", NULL },
    { "tailscale", 'b', CFG_USB, "false", NULL },
    { "shareBoard", 'b', CFG_USB, "false", NULL },
    { "halow", 'o', CFG_USB, "{}", halow_keys },
    { "gateway", 's', 0, NULL, NULL }, { "prefix", 'n', 0, NULL, NULL }, { "peerIp", 's', 0, NULL, NULL },
    { "dns1", 's', 0, NULL, NULL }, { "dns2", 's', 0, NULL, NULL }, { "internet", 'b', 0, NULL, NULL },
    { 0 } };
// In force only when this device is the RC32's router
static const spec_t phone_keys[] = {
    { "gateway", 's', CFG_USB, "\"\"", NULL },
    { "prefix", 'n', CFG_USB, "24", NULL },
    { "peerIp", 's', CFG_USB, "\"\"", NULL },
    { "dns1", 's', CFG_USB, "\"1.1.1.1\"", NULL },
    { "dns2", 's', CFG_USB, "\"8.8.8.8\"", NULL },
    { "internet", 'b', CFG_USB, "true", NULL },
    { 0 } };
static const spec_t lease_keys[] = {
    { "mac", 's', CFG_HOTSPOT, "\"\"", NULL }, { "groupId", 's', CFG_HOTSPOT, "\"\"", NULL }, { "ip", 's', CFG_HOTSPOT, "\"\"", NULL },
    { "label", 's', 0, NULL, NULL }, { 0 } };
static const spec_t wifi_keys[] = {
    { "ssid", 's', CFG_UPLINKS, "\"\"", NULL }, { "password", 's', CFG_UPLINKS, "\"\"", NULL }, { 0 } };
static const spec_t probe_keys[] = {
    { "hosts", 'S', CFG_UPLINKS, "[\"1.1.1.1\",\"8.8.8.8\"]", NULL },
    { "everyS", 'n', CFG_UPLINKS, "5", NULL }, { "failN", 'n', CFG_UPLINKS, "3", NULL }, { "okN", 'n', CFG_UPLINKS, "2", NULL }, { 0 } };
static const spec_t address_keys[] = {
    { "ip", 's', CFG_PORTS, "\"\"", NULL }, { "prefix", 'n', CFG_PORTS, "24", NULL }, { "gateway", 's', CFG_PORTS, "\"\"", NULL },
    { "dns1", 's', CFG_PORTS, "\"\"", NULL }, { "dns2", 's', CFG_PORTS, "\"\"", NULL }, { 0 } };
static const spec_t pin_keys[] = {
    { "sclk", 'n', CFG_PORTS, "null", NULL }, { "mosi", 'n', CFG_PORTS, "null", NULL }, { "miso", 'n', CFG_PORTS, "null", NULL },
    { "cs", 'n', CFG_PORTS, "null", NULL }, { "int", 'n', CFG_PORTS, "null", NULL }, { "rst", 'n', CFG_PORTS, "null", NULL }, { 0 } };
static const spec_t eth_keys[] = {
    { "module", 's', CFG_PORTS, "null", NULL }, { "pins", 'o', CFG_PORTS, "{}", pin_keys }, { "address", 'o', CFG_PORTS, "{}", address_keys }, { 0 } };
static const spec_t usbeth_keys[] = {
    { "mac", 's', CFG_PORTS, "\"\"", NULL }, { "address", 'o', CFG_PORTS, "{}", address_keys }, { 0 } };
static const spec_t usbport_keys[] = {
    { "use", 's', CFG_PORTS, "\"console\"", NULL }, { "offerGateway", 'b', CFG_PORTS, "true", NULL }, { "address", 'o', CFG_PORTS, "{}", address_keys }, { 0 } };
static const spec_t gps_keys[] = {
    { "mode", 's', CFG_GPS, "\"off\"", NULL },
    { "rx", 'n', CFG_GPS, "-1", NULL }, { "tx", 'n', CFG_GPS, "-1", NULL }, { "baud", 'n', CFG_GPS, "0", NULL },
    { "setClock", 'b', CFG_GPS, "true", NULL }, { "useBoards", 'b', CFG_GPS, "true", NULL }, { "giveBoards", 'b', CFG_GPS, "true", NULL },
    { "share", 'b', CFG_GPS, "true", NULL }, { "precisionM", 'n', CFG_GPS, "0", NULL }, { "prefer", 's', CFG_GPS, "\"gps\"", NULL }, { 0 } };
static const spec_t storage_keys[] = {
    { "enabled", 'b', CFG_STORAGE, "false", NULL },
    { "logs", 'b', CFG_STORAGE, "true", NULL }, { "reports", 'b', CFG_STORAGE, "true", NULL }, { "traffic", 'b', CFG_STORAGE, "true", NULL },
    { "backups", 'b', CFG_STORAGE, "true", NULL }, { "track", 'b', CFG_STORAGE, "false", NULL }, { "logDays", 'n', CFG_STORAGE, "30", NULL }, { 0 } };
static const spec_t mqtt_keys[] = {
    { "enabled", 'b', CFG_MQTT, "false", NULL }, { "host", 's', CFG_MQTT, "\"\"", NULL }, { "port", 'n', CFG_MQTT, "0", NULL },
    { "tls", 'b', CFG_MQTT, "false", NULL }, { "username", 's', CFG_MQTT, "\"\"", NULL }, { "password", 's', CFG_MQTT, "\"\"", NULL },
    { "clientId", 's', CFG_MQTT, "\"\"", NULL }, { "topic", 's', CFG_MQTT, "\"segap\"", NULL }, { "discovery", 'b', CFG_MQTT, "true", NULL },
    { "discoveryPrefix", 's', CFG_MQTT, "\"homeassistant\"", NULL }, { "location", 'b', CFG_MQTT, "false", NULL }, { "commands", 'b', CFG_MQTT, "false", NULL }, { 0 } };
static const spec_t rtl433_mqtt_keys[] = {
    { "events", 'b', CFG_MQTT, "true", NULL }, { "undecoded", 'b', CFG_MQTT, "false", NULL }, { "discovery", 'b', CFG_MQTT, "true", NULL },
    { "minSeen", 'n', CFG_MQTT, "2", NULL }, { "maxDevices", 'n', CFG_MQTT, "50", NULL }, { 0 } };
static const spec_t rtl433_keys[] = { { "mqtt", 'o', CFG_MQTT, "{}", rtl433_mqtt_keys }, { 0 } };
// Who installs releases by itself: nothing on the device's air or wires changes, so no trial (OTHER)
static const spec_t window_keys[] = { { "from", 's', 0, NULL, NULL }, { "to", 's', 0, NULL, NULL }, { 0 } };
static const spec_t update_keys[] = {
    { "auto", 's', 0, NULL, NULL }, { "checkH", 'n', 0, NULL, NULL }, { "window", 'o', 0, NULL, window_keys }, { "pre", 'b', 0, NULL, NULL }, { 0 } };
static const spec_t esp_keys[] = {
    { "uplinks", 'S', CFG_UPLINKS, "[\"usb\",\"wifi\",\"eth\"]", NULL },
    { "uplinkFailbackS", 'n', CFG_UPLINKS, "60", NULL },
    { "uplinkCheck", 'o', CFG_UPLINKS, "{}", NULL },
    { "uplinkProbe", 'o', CFG_UPLINKS, "{}", probe_keys },
    { "wifi", 'O', CFG_UPLINKS, "[]", wifi_keys },
    { "hotspotFallback", 'b', CFG_HOTSPOT, "false", NULL },
    { "country", 's', CFG_UPLINKS, "\"\"", NULL },
    { "security", 's', CFG_HOTSPOT, "\"wpa2\"", NULL },
    { "halowRegion", 's', CFG_USB, "\"\"", NULL },
    { "eth", 'o', CFG_PORTS, "{}", eth_keys },
    { "usbeth", 'o', CFG_PORTS, "{}", usbeth_keys },
    { "usbPort", 'o', CFG_PORTS, "{}", usbport_keys },
    { "gps", 'o', CFG_GPS, "{}", gps_keys },
    { "storage", 'o', CFG_STORAGE, "{}", storage_keys },
    { "mqtt", 'o', CFG_MQTT, "{}", mqtt_keys },
    { "rtl433", 'o', CFG_MQTT, "{}", rtl433_keys },
    { "update", 'o', 0, NULL, update_keys },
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
    { "channel5", 'n', 0, NULL, NULL },                 // these two count with 5 GHz only: effective()
    { "width5", 'n', 0, NULL, NULL },
    { "bands", 'S', CFG_HOTSPOT, "[\"2g\"]", NULL },
    { "groups", 'O', CFG_HOTSPOT, "[]", group_keys },
    { "staticLeases", 'O', CFG_HOTSPOT, "[]", lease_keys },
    { "blockedMacs", 'T', CFG_HOTSPOT, "[]", NULL },
    { "profiles", 'O', 0, NULL, profile_keys },
    { "activeProfile", 's', CFG_HOTSPOT, "\"\"", NULL },
    { "usbLinks", 'O', CFG_USB, "[]", link_keys },
    { "esp32", 'o', CFG_TRIAL, "{}", esp_keys },
    { 0 } };

// The hotspot settings that every profile has a copy of (the server's HotspotSettings)
static const char *const setting_keys[] = { "ssid", "channel", "hidden", "maxClients", "bssid", "iface", "wifiMode", "strictIsolation",
    "band5", "channel5", "txPower", "bandwidth40", "macMode", "engineMode", "bands", "width5", "keepWidth24" };
#define SETTINGS (sizeof setting_keys / sizeof *setting_keys)

// ---------------------------------------------------------------- writing, texts of addresses

// Sets a key, replacing it if it is there. Takes the value over; false: no memory.
static bool put(cJSON *o, const char *key, cJSON *v) {
    if (!v) return false;
    bool ok = cJSON_GetObjectItemCaseSensitive(o, key) ? cJSON_ReplaceItemInObjectCaseSensitive(o, key, v) : cJSON_AddItemToObject(o, key, v);
    if (!ok) cJSON_Delete(v);
    return ok;
}
static bool put_str(cJSON *o, const char *key, const char *v) { return put(o, key, cJSON_CreateString(v)); }

static bool private_ip(uint32_t ip) { return ip >> 24 == 10 || ip >> 20 == 0xAC1 || ip >> 16 == 0xC0A8; }
static bool public_ip(uint32_t ip) {        // one that a ping can be sent to
    return !private_ip(ip) && ip >> 24 && ip >> 24 != 127 && ip >> 22 != 0x191 && ip >> 16 != 0xA9FE && ip >> 28 < 14;     // 100.64/10, 169.254/16
}
typedef struct { char t[20]; } cidr_t;
static cidr_t cidr_text(net_t n) {
    cidr_t c;
    uint32_t a = n.ip & mask_of(n.prefix);
    snprintf(c.t, sizeof c.t, "%u.%u.%u.%u/%d", (unsigned)(a >> 24), (unsigned)(a >> 16 & 255), (unsigned)(a >> 8 & 255), (unsigned)(a & 255), n.prefix);
    return c;
}

// ---------------------------------------------------------------- problems

typedef struct {
    const cJSON *doc, *pw;
    const cfg_ability_t *a;     // never NULL
    cJSON *problems, *later;
} check_t;

static void add_text(cJSON *list, const char *kind, const char *format, va_list a) {
    char t[320];
    vsnprintf(t, sizeof t, format, a);
    sg_utf8_trim(t);
    sg_one_line(t);
    const cJSON *p;
    int n = 0;
    cJSON_ArrayForEach(p, list) {
        if (!strcmp(elem(p), t)) return;
        n++;
    }
    if (n >= MAX_PROBLEMS) return;
    if (kind) cJSON_AddItemToObject(list, kind, cJSON_CreateString(t));     // a kind may stand there several times
    else cJSON_AddItemToArray(list, cJSON_CreateString(t));
}
static void add(cJSON *problems, const char *format, ...) __attribute__((format(printf, 2, 3)));
static void add(cJSON *problems, const char *format, ...) {
    va_list a;
    va_start(a, format);
    add_text(problems, NULL, format, a);
    va_end(a);
}
// What is right, but not with this device or this version
static void later(const check_t *c, const char *kind, const char *format, ...) __attribute__((format(printf, 3, 4)));
static void later(const check_t *c, const char *kind, const char *format, ...) {
    va_list a;
    va_start(a, format);
    add_text(c->later, kind, format, a);
    va_end(a);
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
    case 'o': case 'm': return cJSON_IsObject(v);
    default:  return cJSON_IsArray(v);
    }
}
static const char *type_name(char type) {
    return type == 's' ? "a text" : type == 'n' ? "a number" : type == 'b' ? "true or false" : type == 'o' || type == 'm' ? "an object" : "a list";
}

static void check_types(const cJSON *o, const spec_t *t, const char *path, cJSON *problems) {
    for (; t->key; t++) {
        const cJSON *v = get(o, t->key);
        if (!v) continue;
        char p[64], deeper[64];
        snprintf(p, sizeof p, "%s%s", path, t->key);
        if (!type_ok(v, t->type)) { add(problems, "%s must be %s", p, type_name(t->type)); continue; }
        // out of int's range: valueint stops at its end, and no limit below comes near it
        if (t->type == 'n' && v->valuedouble != (double)v->valueint && !(v->valuedouble > 2e9 || v->valuedouble < -2e9))
            add(problems, "%s must be a whole number", p);
        if (t->type == 'o' && t->sub) {
            snprintf(deeper, sizeof deeper, "%.62s.", p);
            check_types(v, t->sub, deeper, problems);
        }
        if (!strchr("STOm", t->type)) continue;
        const cJSON *e;
        int i = 0;
        cJSON_ArrayForEach(e, v) {
            char item[64];
            if (t->type == 'm' && cJSON_IsNull(e)) continue;
            if (t->type == 'm') snprintf(item, sizeof item, "%.36s.%.24s", p, e->string);
            else snprintf(item, sizeof item, "%.40s[%d]", p, i++);
            char want = t->type == 'S' || t->type == 'T' ? 's' : 'o';
            if (!type_ok(e, want)) { add(problems, "%s must be %s", item, type_name(want)); continue; }
            if (!t->sub) continue;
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
static bool two_capitals(const char *s) { return strlen(s) == 2 && s[0] >= 'A' && s[0] <= 'Z' && s[1] >= 'A' && s[1] <= 'Z'; }
static bool power_ok(int dbm) { return dbm == 0 || dbm == 17 || dbm == 14 || dbm == 11 || dbm == 8 || dbm == 5; }
static bool one_of(const char *s, const char *const *list) {
    while (*list && strcmp(s, *list)) list++;
    return *list != NULL;
}

// How a network or a link is called in a text: its name, else its id, else its place.
typedef struct { char t[80]; } label_t;
static label_t label(const cJSON *o, const char *list, int i) {
    label_t l;
    const char *name = str(o, "name", ""), *id = str(o, "id", "");
    if (!sg_blank(name)) snprintf(l.t, sizeof l.t, NAME, name);
    else if (!sg_blank(id)) snprintf(l.t, sizeof l.t, NAME, id);
    else snprintf(l.t, sizeof l.t, "%s[%d]", list, i);
    return l;
}
// How a radio or port is called in a text
static label_t where(const cJSON *doc, int rank) {
    static const char *const own[] = { "this device's own radio", "Ethernet", "the USB Ethernet adapter", "the main USB port" };
    label_t l, link = label(rank_link(doc, rank), "usbLinks", (rank - ON_BOARDS) / 2);
    if (rank < ON_BOARDS) snprintf(l.t, sizeof l.t, "%s", own[rank]);
    else snprintf(l.t, sizeof l.t, "%s of %.60s", (rank - ON_BOARDS) % 2 ? "HaLow" : "Wi-Fi", link.t);
    return l;
}

static void check_5ghz(const check_t *c) {
    const char *country = str(get(c->doc, "esp32"), "country", "");
    uint8_t list[16];
    size_t n = segap_channel_list(true, country, list, sizeof list);
    int channel = num(c->doc, "channel5", 0), width = num(c->doc, "width5", 0);
    if (!c->a->band5) later(c, "5ghz", c->a->chip[0] ? "The own radio (%s) has 2.4 GHz only" : "The own radio%s has 2.4 GHz only", c->a->chip);
    if (width != 0 && width != 20 && width != 40) add(c->problems, "5 GHz width must be 20 or 40");
    if (!n) add(c->problems, "5 GHz is not allowed for a hotspot in %s", country);
    else if (channel && !memchr(list, channel >= 0 && channel < 256 ? channel : 0, n)) {
        if (channel >= 52 && channel <= 144) add(c->problems, "Channel %d is reserved for radar: this device may not open a hotspot on it", channel);
        else if (*country) add(c->problems, "Channel %d is not allowed in %s", channel, country);
        else if (channel >= 149 && channel <= 165) add(c->problems, "Channels 149 to 165 (5.8 GHz) need a country: choose it first");
        else add(c->problems, "Channel %d is not a 5 GHz channel", channel);
    }
}

static void check_settings(const check_t *c) {
    const cJSON *doc = c->doc, *esp = get(doc, "esp32"), *bands = get(doc, "bands"), *b;
    cJSON *problems = c->problems;
    const char *ssid = str(doc, "ssid", ""), *bad = ssid_problem(ssid), *country = str(esp, "country", "");
    if (bad) add(problems, "%s", bad);
    else if (find(get(esp, "wifi"), "ssid", ssid)) add(problems, "The hotspot can't have the name of a Wi-Fi network this device joins (%s)", ssid);
    int channel = num(doc, "channel", 6), power = num(doc, "txPower", 0), max = num(doc, "maxClients", 10);
    if (channel < 0 || channel > 13) add(problems, "Channel must be 1-13");
    else if (channel > 11 && (!*country || !strcmp(country, "US") || !strcmp(country, "CA")))
        add(problems, "Channel %d needs a country that allows it (esp32.country)", channel);
    if (max < 1 || max > 10) add(problems, "Max devices must be 1-10");
    if (!power_ok(power)) add(problems, "Transmit power %d dBm isn't one of the choices", power);
    int two = 0, five = 0, other = 0;
    cJSON_ArrayForEach(b, bands) {
        if (!strcmp(elem(b), "2g")) two++;
        else if (!strcmp(elem(b), "5g")) five++;
        else other++;
    }
    if (bands && (other || two > 1 || five > 1 || two + five == 0)) add(problems, "Bands must be \"2g\" or \"5g\"");
    else if (two && five) add(problems, "The own radio serves one band at a time");
    else if (on_5ghz(doc)) check_5ghz(c);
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
    else if ((a.ip & mask) != net || (z.ip & mask) != net) add(problems, "%s: DHCP range must be inside %s", name, cidr_text((net_t){ net, prefix, true }).t);
    else if (a.ip > z.ip) add(problems, "%s: DHCP start must be before DHCP end", name);
    else if (a.ip == net || z.ip == last) add(problems, "%s: DHCP range can't include the network or broadcast address", name);
    else if (gw.ip >= a.ip && gw.ip <= z.ip) add(problems, "%s: Gateway must be outside the DHCP range", name);
}

// ---------------------------------------------------------------- uplinks' names

static const char *const ports[] = { "eth", "usbeth", "usbport" };      // rank ON_ETH + i
static bool in_uplinks(const cJSON *doc, const char *port) {
    const cJSON *uplinks = get(get(doc, "esp32"), "uplinks"), *u;
    if (!uplinks) return !strcmp(port, "eth");      // the default
    cJSON_ArrayForEach(u, uplinks) if (!strcmp(elem(u), port)) return true;
    return false;
}
static const cJSON *on_port(const cJSON *doc, int rank) {       // the network on this port
    const cJSON *g;
    cJSON_ArrayForEach(g, get(doc, "groups")) if (flag(g, "enabled", true) && on_bits(doc, g) >> rank & 1) return g;
    return NULL;
}

typedef enum { UP_OK, UP_UNKNOWN, UP_NO_SOURCE } up_t;
static up_t uplink_name(const cJSON *doc, const char *name) {
    const char *id = uplink_link(name);
    const cJSON *l = id ? find(get(doc, "usbLinks"), "id", id) : NULL;
    if (id) return !l ? UP_UNKNOWN : is_source(l) ? UP_OK : UP_NO_SOURCE;
    static const char *const names[] = { "usb", "wifi", "eth", "usbeth", "usbport", NULL };
    return one_of(name, names) ? UP_OK : UP_UNKNOWN;
}

// ---------------------------------------------------------------- networks

static const cfg_board_t *known_board(const check_t *c, const cJSON *link) {
    const char *serial = str(link, "serial", "");
    for (size_t i = 0; *serial && i < sizeof c->a->board / sizeof *c->a->board; i++) if (!strcmp(c->a->board[i].serial, serial)) return &c->a->board[i];
    return NULL;
}

// The radios and ports the network is on
static void check_on(const check_t *c, const cJSON *g, const char *name) {
    const cJSON *on = get(g, "on"), *v;
    cJSON *problems = c->problems;
    uint32_t seen = 0;
    cJSON_ArrayForEach(v, on) {
        int r = on_rank(c->doc, elem(v));
        if (r == ON_UNKNOWN) add(problems, "%s: '" NAME "' is not a radio or port of this device", name, elem(v));
        if (r < 0) continue;            // a link that is gone: left out, an old server doesn't know that somebody names it
        label_t x = where(c->doc, r);
        if (seen >> r & 1) add(problems, "%s: %s is named twice", name, x.t);
        seen |= 1u << r;
        if (r >= ON_ETH && r <= ON_USBPORT && in_uplinks(c->doc, ports[r - ON_ETH])) add(problems, "%s: %s is an uplink: take it out of the uplinks first", name, x.t);
        if (r < ON_BOARDS) continue;
        const cJSON *l = rank_link(c->doc, r), *halow = get(l, "halow");
        label_t link = label(l, "usbLinks", (r - ON_BOARDS) / 2);
        if (!is_phone(l)) { add(problems, "%s: %s needs the USB link %s to get its internet from this device", name, x.t, link.t); continue; }
        if ((r - ON_BOARDS) % 2 == 0) continue;
        const cfg_board_t *b = known_board(c, l);
        if (b && b->halow_client) later(c, link.t, "%s: %s can't be an access point: %s has HaLow client only", name, link.t, b->kind[0] ? b->kind : "this board");
        if (halow && !strcmp(str(halow, "mode", ""), "off")) add(problems, "%s: %s is switched off: choose \"Access point\" or \"Mesh gateway\" for it, or take it out", name, x.t);
    }
}

static void check_routes(const check_t *c, const cJSON *o, const char *key, const char *name) {
    if (c->a->no_routes && flag(o, key, false)) later(c, "share", "%s: this firmware can't share networks with the tailnet: switch \"Share with tailnet\" off", name);
}

static void check_group_limits(const check_t *c, const cJSON *g, const char *name) {
    const cJSON *doc = c->doc, *r;
    cJSON *problems = c->problems;
    check_on(c, g, name);
    check_routes(c, g, "shareSubnet", name);
    uint32_t on = on_bits(doc, g);
    if (!flag(g, "devicesSeeEachOther", true)) for (int i = 0; i < ON_RANKS; i++) {
        if (!(on & ON_RADIOS & 1u << i) || (i == ON_RADIO0 && c->a->isolate)) continue;
        static const char *const text = "%s: devices on %s can always reach each other - switch \"Devices see each other\" on";
        if (i == ON_RADIO0) later(c, "isolate", text, name, where(doc, i).t);
        else add(problems, text, name, where(doc, i).t);
    }
    if (!strcmp(str(get(doc, "esp32"), "security", ""), "wpa3")) for (int i = ON_BOARDS; i < ON_RANKS; i += 2) {
        if (on >> i & 1) add(problems, "%s: RC32 boards can do WPA2 only: set security to WPA2 + WPA3, or take %s out", name, where(doc, i).t);
    }
    cJSON_ArrayForEach(r, get(g, "canReach")) {
        const char *id = elem(r);
        if (find(get(doc, "usbLinks"), "id", id) || (strcmp(id, str(g, "id", "")) && find(get(doc, "groups"), "id", id))) continue;
        add(problems, "%s: allowed to reach a network that no longer exists", name);
    }
    if (!sg_blank(str(g, "exitNodeIp", ""))) add(problems, "%s: this device can't use an exit node", name);
    const char *uplink = str(g, "uplink", "");
    if (*uplink && strcmp(uplink, "auto")) switch (uplink_name(doc, uplink)) {
        case UP_UNKNOWN: add(problems, "%s: '" NAME "' is not an uplink of this device", name, uplink); break;
        case UP_NO_SOURCE: add(problems, "%s: the USB link %s is not an internet source", name, label(find(get(doc, "usbLinks"), "id", uplink_link(uplink)), "", 0).t); break;
        default: for (int i = 0; i < 3; i++) if (!strcmp(uplink, ports[i]) && on_port(doc, ON_ETH + i)) add(problems, "%s: '%s' is not an uplink of this device: a network is on it", name, uplink);
    }
}

static void check_group(const check_t *c, const cJSON *g, const char *name) {
    cJSON *problems = c->problems;
    if (sg_blank(str(g, "name", ""))) add(problems, "%s: Name is empty", name);
    const char *ssid = str(g, "ssid", ""), *pw = str(g, "password", ""), *bad = *ssid ? ssid_problem(ssid) : NULL;
    if (bad) add(problems, "%s: %s", name, bad);
    else if (*ssid && find(get(get(c->doc, "esp32"), "wifi"), "ssid", ssid)) add(problems, "The hotspot can't have the name of a Wi-Fi network this device joins (%s)", ssid);
    bad = strcmp(pw, MASK) ? password_problem(pw) : "type the password";
    if (bad) add(problems, "%s: %s", name, bad);
    check_addresses(g, name, problems);
    int lease = num(g, "leaseHours", 12);
    if (lease < 1 || lease > 168) add(problems, "%s: Lease time must be 1-168 hours", name);
    if (!ipv4(str(g, "dns1", "1.1.1.1")).ok) add(problems, "%s: DNS 1 is not a valid IPv4 address", name);
    const char *dns2 = str(g, "dns2", "");
    if (*dns2 && !ipv4(dns2).ok) add(problems, "%s: DNS 2 is not a valid IPv4 address", name);
    if (!id_ok(str(g, "id", ""))) add(problems, "%s: bad internal id", name);
    if (flag(g, "enabled", true)) check_group_limits(c, g, name);
}

// Two networks that are both switched on
static void check_share(const check_t *c, const cJSON *a, const char *an, const cJSON *b, const char *bn) {
    uint32_t x = on_bits(c->doc, a), y = on_bits(c->doc, b);
    for (int i = ON_ETH; i < ON_RANKS; i++) {
        if (x & y & 1u << i) add(c->problems, "%s and %s are both on %s: one radio or port carries one network", an, bn, where(c->doc, i).t);
    }
    if (x & y & 1) {
        if (c->a->radio_nets < 2) later(c, "radio0", "%s and %s are both on this device's own radio: it carries one network (several come with version 0.3.1)", an, bn);
        if (strcmp(str(get(c->doc, "esp32"), "security", "wpa2"), "wpa2")) add(c->problems, "Several networks on the own radio need WPA2");
    }
    if (two_radios(x, y) && !strcmp(net_ssid(c->doc, a), net_ssid(c->doc, b)))
        add(c->problems, "%s and %s have the same Wi-Fi name on different radios: give one of them its own", an, bn);
}

static void check_group_pair(const check_t *c, const cJSON *a, const char *an, const cJSON *b, const char *bn) {
    const char *id = str(a, "id", ""), *pw = str(a, "password", "");
    if (*id && !strcmp(id, str(b, "id", ""))) add(c->problems, "Duplicate network id " NAME, id);
    if (*pw && strcmp(pw, MASK) && !strcmp(pw, str(b, "password", ""))) add(c->problems, "%s & %s use the same password - each network needs its own", an, bn);
    ip_t x = ipv4(str(a, "gateway", "")), y = ipv4(str(b, "gateway", ""));
    int xp = num(a, "prefix", 24), yp = num(b, "prefix", 24);
    if (x.ok && y.ok && !((x.ip ^ y.ip) & mask_of(xp < yp ? xp : yp))) add(c->problems, "%s and %s have overlapping subnets", an, bn);
    if (flag(a, "enabled", true) && flag(b, "enabled", true)) check_share(c, a, an, b, bn);
}

static void check_groups(const check_t *c) {
    const cJSON *groups = get(c->doc, "groups"), *g, *b;
    int n = cJSON_GetArraySize(groups), on = 0;
    if (!n) { add(c->problems, "Add at least one network"); return; }
    if (n > 8) { add(c->problems, "At most 8 networks"); return; }
    cJSON_ArrayForEach(g, groups) on += flag(g, "enabled", true);
    if (!on) add(c->problems, "All networks are switched off - switch one on (Networks tab)");
    int i = 0;
    cJSON_ArrayForEach(g, groups) check_group(c, g, label(g, "groups", i++).t);
    i = 0;
    cJSON_ArrayForEach(g, groups) {
        label_t name = label(g, "groups", i++);
        int k = i;
        for (b = g->next; b; b = b->next) check_group_pair(c, g, name.t, b, label(b, "groups", k++).t);
    }
}

// ---------------------------------------------------------------- devices

static bool same_mac(const char *a, const char *b) {
    for (; *a && *b; a++, b++) if ((*a | 0x20) != (*b | 0x20) && !(strchr(":-", *a) && strchr(":-", *b))) return false;
    return *a == *b;
}

static void check_lease(const cJSON *doc, const cJSON *l, cJSON *problems) {
    const char *mac = str(l, "mac", "?"), *text = str(l, "ip", "");
    const cJSON *groups = get(doc, "groups"), *g = find(groups, "id", str(l, "groupId", "")), *o;
    if (!mac_ok(mac)) { add(problems, "Fixed IP: '" NAME "' is not a MAC address", mac); return; }
    bool before = true, mac_twice = false, ip_twice = false;
    cJSON_ArrayForEach(o, get(doc, "staticLeases")) {
        before &= o != l;
        if (o == l || before) continue;
        mac_twice |= same_mac(mac, str(o, "mac", ""));
        ip_twice |= !strcmp(text, str(o, "ip", ""));
    }
    if (mac_twice) add(problems, "Device %s has more than one fixed IP", mac);
    if (!g) { add(problems, "Fixed IP for %s: its network no longer exists", mac); return; }
    label_t n = label(g, "groups", 0);
    ip_t ip = ipv4(text);
    net_t net = net_of(g);
    if (!ip.ok) { add(problems, "Fixed IP for %s: '" NAME "' is not valid", mac, text); return; }
    if (ip_twice) add(problems, "Fixed IP %s is used twice", text);
    uint32_t first = net.ip & mask_of(net.prefix);
    if (net.ok && (!overlap(net, (net_t){ ip.ip, 32, true }) || ip.ip == first || ip.ip == (first | ~mask_of(net.prefix)))) add(problems, "Fixed IP %s is outside %s (%s)", text, n.t, cidr_text(net).t);
    else if (ip.ip == net.ip) add(problems, "Fixed IP %s is the gateway of %s", text, n.t);
    uint32_t on = on_bits(doc, g);
    if (flag(g, "enabled", true) && on && !(on & ((1u << ON_BOARDS) - 1))) add(problems, "Fixed IP for %s: %s is only on HaLow boards now, which can't give fixed IPs", mac, n.t);
}

static void check_devices(const cJSON *doc, cJSON *problems) {
    const cJSON *v, *blocked = get(doc, "blockedMacs"), *fixed = get(doc, "staticLeases");
    if (cJSON_GetArraySize(fixed) > 64) add(problems, "At most 64 fixed IPs");
    else cJSON_ArrayForEach(v, fixed) check_lease(doc, v, problems);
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

// The radios of HaLow boards in a profile
static void check_radios(const cJSON *doc, const cJSON *radios, const char *name, cJSON *problems) {
    const cJSON *r;
    cJSON_ArrayForEach(r, radios) {
        int rank = on_rank(doc, r->string);
        if (rank == ON_UNKNOWN || strncmp(r->string, "wifi:", 5)) { add(problems, "Profile %s: '" NAME "' is not a HaLow board's radio", name, r->string); continue; }
        if (rank == ON_NO_LINK) continue;
        label_t x = where(doc, rank);
        int channel = num(r, "channel", 0), power = num(r, "txPower", 0), max = num(r, "maxClients", 10);
        if (channel < 0 || channel > 11) add(problems, "Profile %s: channel of %s must be 1-11, or 0 for automatic", name, x.t);
        if (!power_ok(power)) add(problems, "Profile %s: Transmit power %d dBm isn't one of the choices", name, power);
        if (max < 1 || max > 10) add(problems, "Profile %s: Max devices must be 1-10", name);
    }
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
        check_radios(doc, get(p, "radios"), l.t, problems);
    }
}

// ---------------------------------------------------------------- links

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

// A network behind link l against everything this device routes. What a later link has is reported once, here.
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

// This device's own network towards the RC32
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

// This device is the RC32's router.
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
        if (strcmp(id, str(l, "id", "")) && find(get(doc, "usbLinks"), "id", id)) add(problems, "%s: devices behind one RC32 can't reach another RC32 through this device", name);
        else add(problems, "%s: allowed to reach a network that no longer exists", name);
    }
}

static bool no_ap(const char *mode) { return strcmp(mode, "ap") && strcmp(mode, "mesh_gw"); }

// What the HaLow side of the board is for
static void check_halow(const check_t *c, const cJSON *l, int i, const char *name) {
    static const char *const modes[] = { "off", "ap", "sta", "mesh_gw", "mesh_point", NULL };
    const cJSON *halow = get(l, "halow"), *o, *v;
    cJSON *problems = c->problems;
    if (!halow) return;
    const char *mode = str(halow, "mode", ""), *ssid = str(halow, "ssid", ""), *password = str(halow, "password", ""), *region = str(halow, "region", ""), *bad;
    if (!one_of(mode, modes)) { add(problems, "%s: HaLow mode must be off, ap, sta, mesh_gw or mesh_point", name); return; }
    bool off = !strcmp(mode, "off"), ours = !no_ap(mode);
    if (!off && is_phone(l) && !ours)
        add(problems, "%s: as a HaLow %s the board gives internet to this device: change the direction first", name, !strcmp(mode, "sta") ? "client" : "mesh point");
    if (!off && !is_phone(l) && ours)
        add(problems, "%s: as a HaLow %s the board gets its internet from this device: change the direction first", name, !strcmp(mode, "ap") ? "access point" : "mesh gateway");
    if (!off) {
        // ours: name and password can come from the network that is there. Is there none (any more), the plan switches HaLow off: a network
        // must be able to go without the link being in the way
        if ((*ssid || !ours) && (bad = ssid_problem(ssid))) add(problems, "%s: HaLow name: %s", name, bad);
        char key[sizeof CFG_PW_HALOW + 20];
        snprintf(key, sizeof key, CFG_PW_HALOW "%.19s", str(l, "id", ""));
        if (!strcmp(password, MASK)) password = str(c->pw, key, "");
        if (flag(halow, "open", false)) { }
        else if (*password) { if ((bad = password_problem(password))) add(problems, "%s: HaLow password: %s", name, bad); }
        else if (!ours || !strcmp(str(halow, "password", ""), MASK)) add(problems, "%s: HaLow password is missing: type it, or switch \"open network\" on", name);
    }
    if (*region && !two_capitals(region)) add(problems, "%s: HaLow region must be two capital letters", name);
    int bw = num(halow, "bw", 0), channel = num(halow, "channel", 0), power = num(halow, "txPower", 0), max = num(halow, "maxStations", 0);
    if (bw != 0 && bw != 1 && bw != 2 && bw != 4 && bw != 8) add(problems, "%s: HaLow width must be 1, 2, 4 or 8 MHz", name);
    if (channel < 0 || channel > 255) add(problems, "%s: HaLow channel must be 1-255, or 0 for automatic", name);
    if (power < 0 || power > 30) add(problems, "%s: HaLow power must be 1-30 dBm, or 0 to leave it", name);
    if (max < 0 || max > 8) add(problems, "%s: HaLow devices must be 1-8, or 0 to leave it", name);
    if (cJSON_GetArraySize(get(halow, "bases")) > 4) add(problems, "%s: at most 4 HaLow addresses (BSSID)", name);
    else cJSON_ArrayForEach(v, get(halow, "bases")) if (!mac_ok(elem(v))) add(problems, "%s: '" NAME "' is not a HaLow address (BSSID)", name, elem(v));
    // two boards of this device in one mesh
    if (strncmp(mode, "mesh_", 5) || !flag(l, "enabled", true)) return;
    int k = i + 1;
    for (o = l->next; o; o = o->next, k++) {
        const cJSON *h = get(o, "halow");
        const char *m = str(h, "mode", "");
        if (strncmp(m, "mesh_", 5) || !*ssid || strcmp(ssid, str(h, "ssid", "")) || !flag(o, "enabled", true)) continue;
        label_t other = label(o, "usbLinks", k);
        if (strcmp(m, mode)) add(problems, "%s and %s are gateway and point of the same mesh: that is a loop, use another mesh name", name, other.t);
        else if (!strcmp(mode, "mesh_gw")) add(problems, "%s and %s are gateways of the same mesh: give them different mesh names", name, other.t);
    }
}

static void check_link(const check_t *c, const cJSON *l, int i, const char *name) {
    const cJSON *doc = c->doc;
    cJSON *problems = c->problems;
    const char *id = str(l, "id", ""), *serial = str(l, "serial", "");
    if (!id_ok(id)) add(problems, "%s: bad internal id", name);
    if (sg_blank(str(l, "name", id))) add(problems, "%s: Name is empty", name);
    if (strlen(serial) != 12 || strspn(serial, "0123456789ABCDEF") != 12)
        add(problems, "%s: '" NAME "' is not an RC32 serial number (12 hex digits)", name, serial);
    bool id_twice = *id && find(get(doc, "groups"), "id", id);
    for (const cJSON *o = get(doc, "usbLinks")->child; o; o = o->next) id_twice |= o != l && *id && !strcmp(id, str(o, "id", ""));
    if (id_twice) add(problems, "%s: internal id " NAME " is used twice", name, id);
    check_halow(c, l, i, name);
    check_routes(c, l, "shareBoard", name);
    if (is_phone(l)) { check_phone_link(doc, l, name, problems); return; }
    if (strcmp(str(l, "mode", "RC32_ROUTER"), "RC32_ROUTER")) add(problems, "%s: mode must be RC32_ROUTER or PHONE_ROUTER", name);
    if (flag(l, "tailscale", false)) add(problems, "%s: devices behind the RC32 can only use this device's Tailscale while this device is its router", name);
    if (cJSON_GetArraySize(get(l, "remoteSubnets"))) add(problems, "%s: networks behind the RC32 can only be routed while this device is its router", name);
    if (cJSON_GetArraySize(get(l, "canReach"))) add(problems, "%s: devices behind the RC32 can only be let into this device's networks while this device is its router", name);
}

static void check_links(const check_t *c) {
    const cJSON *links = get(c->doc, "usbLinks"), *l;
    if (cJSON_GetArraySize(links) > MAX_LINKS) { add(c->problems, "At most 4 USB links"); return; }
    int i = 0;
    cJSON_ArrayForEach(l, links) {
        label_t name = label(l, "usbLinks", i);
        check_link(c, l, i++, name.t);
        int k = i;
        for (const cJSON *o = l->next; o; o = o->next, k++) {
            const char *serial = str(l, "serial", "");
            if (*serial && !strcmp(serial, str(o, "serial", "")))
                add(c->problems, "%s: is the same RC32 as %s - each RC32 has one USB link", name.t, label(o, "usbLinks", k).t);
        }
    }
}

// ---------------------------------------------------------------- esp32: uplinks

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

static void check_uplinks(const cJSON *doc, cJSON *problems) {
    const cJSON *esp = get(doc, "esp32"), *uplinks = get(esp, "uplinks"), *probe = get(esp, "uplinkProbe"), *u, *q;
    if (uplinks && !uplinks->child) add(problems, "Uplinks: name at least one");
    cJSON_ArrayForEach(u, uplinks) {
        const char *name = elem(u), *id = uplink_link(name);
        up_t k = uplink_name(doc, name);
        if (k == UP_UNKNOWN) { add(problems, "Uplinks: '" NAME "' is not an uplink of this device", name); continue; }
        if (k == UP_NO_SOURCE) add(problems, "Uplinks: the USB link %s is not an internet source", label(find(get(doc, "usbLinks"), "id", id), "", 0).t);
        for (q = uplinks->child; q != u; q = q->next) {
            const char *other = uplink_link(elem(q));
            if (id ? other && !strcmp(id, other) : !strcmp(elem(q), name)) add(problems, "Uplinks: %s is named twice", name);
        }
    }
    int back = num(esp, "uplinkFailbackS", 60);
    if (back < 0 || back > 3600) add(problems, "Uplinks: the time before going back must be 0-3600 seconds");
    cJSON_ArrayForEach(u, get(esp, "uplinkCheck")) {
        if (cJSON_IsNull(u)) continue;
        if (!uplink_link(u->string) && uplink_name(doc, u->string) == UP_UNKNOWN) add(problems, "Uplinks: '" NAME "' is not an uplink of this device", u->string);
        else if (strcmp(elem(u), "internet") && strcmp(elem(u), "gateway")) add(problems, "Uplinks: the check for " NAME " must be internet or gateway", u->string);
    }
    if (cJSON_GetArraySize(get(probe, "hosts")) > 2) add(problems, "Uplinks: at most 2 addresses for the internet check");
    cJSON_ArrayForEach(u, get(probe, "hosts")) {
        ip_t ip = ipv4(elem(u));
        if (!ip.ok || !public_ip(ip.ip)) add(problems, "Uplinks: '" NAME "' is not a public address", elem(u));
    }
    static const struct { const char *key; int def, min, max; } limits[] = { { "everyS", 5, 2, 10 }, { "failN", 3, 1, 10 }, { "okN", 2, 1, 10 } };
    for (int i = 0; i < 3; i++) {
        int v = num(probe, limits[i].key, limits[i].def);
        if (v < limits[i].min || v > limits[i].max) add(problems, "Uplinks: %s must be %d-%d", limits[i].key, limits[i].min, limits[i].max);
    }
}

// ---------------------------------------------------------------- esp32: ports

// A port's fixed address. It counts only while the port is an uplink.
static void check_address(const check_t *c, const cJSON *port, const char *key, const char *name) {
    const cJSON *a = get(port, "address"), *o;
    if (!a || !in_uplinks(c->doc, key)) return;
    cJSON *problems = c->problems;
    ip_t ip = ipv4(str(a, "ip", "")), gw = ipv4(str(a, "gateway", ""));
    int prefix = num(a, "prefix", 24);
    bool size_ok = prefix >= 8 && prefix <= 30;
    if (!size_ok) add(problems, "%s: Prefix must be between /8 and /30", name);
    if (!ip.ok) add(problems, "%s: IP address is not a valid IPv4 address", name);
    if (!gw.ok) add(problems, "%s: Gateway is not a valid IPv4 address", name);
    const char *dns1 = str(a, "dns1", ""), *dns2 = str(a, "dns2", "");
    if (*dns1 && !ipv4(dns1).ok) add(problems, "%s: DNS 1 is not a valid IPv4 address", name);
    if (*dns2 && !ipv4(dns2).ok) add(problems, "%s: DNS 2 is not a valid IPv4 address", name);
    if (!size_ok || !ip.ok || !gw.ok) return;
    net_t net = { ip.ip, prefix, true };
    uint32_t first = ip.ip & mask_of(prefix);
    if (ip.ip == first || ip.ip == (first | ~mask_of(prefix))) add(problems, "%s: IP address can't be the network or broadcast address", name);
    if (!overlap(net, (net_t){ gw.ip, 32, true })) add(problems, "%s: Gateway must be inside %s", name, cidr_text(net).t);
    else if (gw.ip == ip.ip) add(problems, "%s: Gateway can't be this device's own address", name);
    int i = 0;
    cJSON_ArrayForEach(o, get(c->doc, "groups")) {
        label_t other = label(o, "groups", i++);
        if (overlap(net, net_of(o))) add(problems, "%s: subnet %s overlaps %s", name, cidr_text(net).t, other.t);
    }
}

typedef struct { int n; struct { int gpio; const char *by; } p[24]; } pins_t;
static void use_pin(const check_t *c, pins_t *used, int gpio, const char *by, bool typed, bool output) {
    if (gpio == -1) return;
    const char *why = gpio < 0 || gpio > 54 ? "there is no such pin" : typed && c->a->pin ? c->a->pin(gpio, output) : NULL;
    if (why) { add(c->problems, "%s: GPIO%d can't be used: %s", by, gpio, why); return; }
    for (int i = 0; i < used->n; i++) if (used->p[i].gpio == gpio) { add(c->problems, "GPIO%d is used by %s and %s", gpio, used->p[i].by, by); return; }
    if (used->n < 24) { used->p[used->n].gpio = gpio; used->p[used->n++].by = by; }
}

static void check_eth(const check_t *c, pins_t *used) {
    static const char *const modules[] = { "none", "auto", "w5500", "w6100", "ch390", "dm9051", "ksz8851snl", "rmii", NULL };
    static const char *const keys[] = { "sclk", "mosi", "miso", "cs", "int", "rst" };
    const cJSON *eth = get(get(c->doc, "esp32"), "eth"), *pins = get(eth, "pins");
    const char *module = str(eth, "module", "");
    check_address(c, eth, "eth", "Ethernet");
    if (get(eth, "module") && !one_of(module, modules)) { add(c->problems, "Ethernet: '" NAME "' is not a module this device knows", module); return; }
    if (!*module || !strcmp(module, "none") || !strcmp(module, "rmii")) return;
    const int8_t own[] = { c->a->eth.sclk, c->a->eth.mosi, c->a->eth.miso, c->a->eth.cs, c->a->eth.irq, c->a->eth.rst };
    for (int i = 0; i < 6; i++) {
        bool typed = get(pins, keys[i]) != NULL;
        int gpio = num(pins, keys[i], own[i]);
        if (gpio == -1 && i < 4 && typed) add(c->problems, "Ethernet: the module needs a pin for %s", keys[i]);
        use_pin(c, used, gpio, "Ethernet", typed, i != 2 && i != 4);
    }
}

static void check_ports(const check_t *c, pins_t *used) {
    static const char *const uses[] = { "console", "boards", "network", NULL };
    const cJSON *esp = get(c->doc, "esp32"), *usbeth = get(esp, "usbeth"), *port = get(esp, "usbPort"), *g = on_port(c->doc, ON_USBPORT);
    check_eth(c, used);
    const char *mac = str(usbeth, "mac", ""), *use = str(port, "use", "console");
    if (*mac && !mac_ok(mac)) add(c->problems, "USB Ethernet: '" NAME "' is not a MAC address", mac);
    check_address(c, usbeth, "usbeth", "USB Ethernet");
    check_address(c, port, "usbport", "USB port");
    if (!one_of(use, uses)) { add(c->problems, "USB port: use must be console, boards or network"); return; }
    if (strcmp(use, "console") && !c->a->usb_main) later(c, "usbport", "USB port: this device's connector can't do that");
    if (!strcmp(use, "network")) return;
    if (g) add(c->problems, "USB port: %s needs it as a network port", label(g, "groups", 0).t);
    if (in_uplinks(c->doc, "usbport")) add(c->problems, "USB port: the uplinks need it as a network port");
}

// ---------------------------------------------------------------- esp32: the rest

static void check_gps(const check_t *c, pins_t *used) {
    static const int bauds[] = { 0, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600 };
    static const char *const modes[] = { "off", "auto", "uart", NULL };
    const cJSON *gps = get(get(c->doc, "esp32"), "gps");
    const char *mode = str(gps, "mode", "off"), *prefer = str(gps, "prefer", "gps");
    int rx = num(gps, "rx", -1), tx = num(gps, "tx", -1), baud = num(gps, "baud", 0), m = num(gps, "precisionM", 0);
    if (!one_of(mode, modes)) add(c->problems, "GPS: mode must be off, auto or uart");
    if (!strcmp(mode, "uart")) {
        if (rx == -1) add(c->problems, "GPS: choose the pin that the receiver's TX line is on (rx)");
        use_pin(c, used, rx, "GPS", true, false);
        use_pin(c, used, tx, "GPS", true, true);
    }
    bool known = false;
    for (size_t i = 0; i < sizeof bauds / sizeof *bauds; i++) known |= baud == bauds[i];
    if (!known) add(c->problems, "GPS: %d is not a bit rate a receiver uses", baud);
    if (m != 0 && m != 100 && m != 1000) add(c->problems, "GPS: precision must be 0, 100 or 1000 m");
    if (strcmp(prefer, "gps") && strcmp(prefer, "fixed")) add(c->problems, "GPS: prefer must be gps or fixed");
}

// Topics: letters, digits, - _ /, not at the ends. max: bytes
static bool topic_ok(const char *s, size_t max) {
    size_t n = strlen(s);
    return n >= 1 && n <= max && strspn(s, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_/") == n && s[0] != '/' && s[n - 1] != '/';
}
static bool host_ok(const char *s) {
    size_t n = strlen(s);
    return strspn(s, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.") == n && s[0] != '.' && s[0] != '-' && s[n - 1] != '.' && !strstr(s, "..");
}

static void check_mqtt(const check_t *c) {
    const cJSON *esp = get(c->doc, "esp32"), *m = get(esp, "mqtt"), *r = get(get(esp, "rtl433"), "mqtt");
    cJSON *problems = c->problems;
    const char *host = str(m, "host", ""), *password = str(m, "password", "");
    int port = num(m, "port", 0), seen = num(r, "minSeen", 2), most = num(r, "maxDevices", 50);
    if (!*host) { if (flag(m, "enabled", false)) add(problems, "MQTT: type the broker's name or address"); }
    else if (strlen(host) > 64) add(problems, "MQTT: the broker's name is longer than 64 characters");
    else if (!host_ok(host)) add(problems, "MQTT: '" NAME "' is not a name or an address", host);
    if (port < 0 || port > 65535) add(problems, "MQTT: port must be 0-65535");
    if (sg_runes(str(m, "username", "")) > 64) add(problems, "MQTT: the user name is longer than 64 characters");
    if (!strcmp(password, MASK)) password = str(c->pw, CFG_PW_MQTT, NULL);
    if (!password) add(problems, "MQTT: type the password");
    else if (sg_runes(password) > 64) add(problems, "MQTT: the password is longer than 64 characters");
    if (sg_runes(str(m, "clientId", "")) > 64) add(problems, "MQTT: the client id is longer than 64 characters");
    if (!topic_ok(str(m, "topic", "segap"), 64)) add(problems, "MQTT: the topic must be 1-64 letters, digits, - _ or /, and can't begin or end with /");
    if (!topic_ok(str(m, "discoveryPrefix", "homeassistant"), 32))
        add(problems, "MQTT: the discovery prefix must be 1-32 letters, digits, - _ or /, and can't begin or end with /");
    if (seen < 1 || seen > 10) add(problems, "MQTT: minSeen must be 1-10");
    if (most < 1 || most > 200) add(problems, "MQTT: maxDevices must be 1-200");
}

// "HH:MM", 00:00 to 23:59: minutes since midnight, -1 = not a time
int cfg_rules_clock(const char *s) {
    if (!s || strlen(s) != 5 || s[2] != ':' || strspn(s, "0123456789:") != 5 || strchr(s + 3, ':') || strchr(s, ':') != s + 2) return -1;
    int h = (s[0] - '0') * 10 + s[1] - '0', m = (s[3] - '0') * 10 + s[4] - '0';
    return h < 24 && m < 60 ? h * 60 + m : -1;
}

static void check_update(const check_t *c) {
    static const char *const autos[] = { "off", "github", "server", NULL };
    const cJSON *u = get(get(c->doc, "esp32"), "update"), *w = get(u, "window");
    const char *a = str(u, "auto", "off");
    int every = num(u, "checkH", 24);
    if (!one_of(a, autos)) add(c->problems, "Updates: auto must be off, github or server");
    else if (!strcmp(a, "github") && c->a->no_releases) later(c, "releases", "Updates: this firmware has no releases to install by itself");
    if (every < 1 || every > 168) add(c->problems, "Updates: checkH must be 1-168 hours");
    if (!w) return;
    int from = cfg_rules_clock(str(w, "from", "")), to = cfg_rules_clock(str(w, "to", ""));
    if (from < 0 || to < 0) add(c->problems, "Updates: the window needs from and to as times like 02:00");
    else if (from == to) add(c->problems, "Updates: the window's from and to can't be the same");
}

static void check_esp(const check_t *c) {
    const cJSON *doc = c->doc, *esp = get(doc, "esp32"), *storage = get(esp, "storage");
    cJSON *problems = c->problems;
    check_uplinks(doc, problems);
    check_wifi(esp, c->pw, problems);
    const char *country = str(esp, "country", ""), *s = str(esp, "security", "wpa2"), *region = str(esp, "halowRegion", "");
    if (*country && !two_capitals(country)) add(problems, "Country must be two capital letters, like DE");
    if (strcmp(s, "wpa2") && strcmp(s, "wpa2wpa3") && strcmp(s, "wpa3")) add(problems, "Hotspot security must be wpa2, wpa2wpa3 or wpa3");
    if (*region && !two_capitals(region)) add(problems, "HaLow region must be two capital letters");
    pins_t used = { 0 };
    if (flag(storage, "enabled", false)) for (size_t i = 0; i < sizeof c->a->card; i++) use_pin(c, &used, c->a->card[i], "SD card", false, true);
    check_ports(c, &used);
    check_gps(c, &used);
    int days = num(storage, "logDays", 30);
    if (days < 1 || days > 365) add(problems, "SD card: days must be 1-365");
    check_mqtt(c);
    check_update(c);
}

static void check_kept(const cJSON *doc, cJSON *problems) {
    const cJSON *at = get(doc, "location"), *storage = get(doc, "tailscaleStorage");
    if (at) {
        const cJSON *lat = get(at, "lat"), *lon = get(at, "lon");
        if (!cJSON_IsObject(at) || !cJSON_IsNumber(lat) || !cJSON_IsNumber(lon) || !(lat->valuedouble >= -90 && lat->valuedouble <= 90) ||
            !(lon->valuedouble >= -180 && lon->valuedouble <= 180)) add(problems, "Location must be {lat, lon} in degrees, or null");
    }
    if (storage && !(cJSON_IsString(storage) && sg_blank(elem(storage))))
        add(problems, "Tailscale storage: this device uses its own flash - leave it empty");
}

static const cfg_ability_t nothing_known = { .radio_nets = 1, .usb_main = true, .eth = { -1, -1, -1, -1, -1, -1 }, .card = { -1, -1, -1, -1, -1, -1, -1, -1 } };

void cfg_rules_check(const cJSON *doc, const cJSON *pw, const cfg_ability_t *a, cJSON *problems, cJSON *later) {
    if (!cfg_rules_readable(doc, problems)) return;
    int before = cJSON_GetArraySize(problems);
    check_types(doc, top_keys, "", problems);
    if (cJSON_GetArraySize(problems) > before) return;      // the rules below rely on the types
    const check_t c = { doc, pw, a ? a : &nothing_known, problems, later };
    check_settings(&c);
    check_groups(&c);
    check_devices(doc, problems);
    check_profiles(doc, problems);
    check_links(&c);
    check_esp(&c);
    check_kept(doc, problems);
}

void cfg_rules_warn(const cJSON *doc, cJSON *warnings) {
    const cJSON *g, *v;
    int i = 0;
    for (int r = ON_BOARDS + 1; r < ON_RANKS; r += 2) {
        const cJSON *halow = get(rank_link(doc, r), "halow");
        if (!halow || no_ap(str(halow, "mode", "")) || on_port(doc, r) || (*str(halow, "ssid", "") && (*str(halow, "password", "") || flag(halow, "open", false)))) continue;
        add(warnings, "%s is off: no network is on it, and it has no name and password of its own", where(doc, r).t);
    }
    cJSON_ArrayForEach(g, get(doc, "groups")) {
        label_t name = label(g, "groups", i++);
        if (!cJSON_IsObject(g) || !flag(g, "enabled", true)) continue;
        cJSON_ArrayForEach(v, get(g, "on")) if (on_rank(doc, elem(v)) == ON_NO_LINK) add(warnings, "%s: the USB link of '" NAME "' no longer exists, so the network isn't on that board", name.t, elem(v));
        if (!on_bits(doc, g)) add(warnings, "%s is on no radio or port: choose one under \"Radios and ports\"", name.t);
    }
    const cJSON *esp = get(doc, "esp32"), *m = get(esp, "mqtt");
    if (flag(m, "enabled", false) && flag(m, "location", false) && !flag(get(esp, "gps"), "share", true))
        add(warnings, "MQTT: the position isn't published while \"Share my position\" is off");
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

// The HaLow passwords of the links, in the same way.
static bool take_halow_passwords(cJSON *doc, const cJSON *cur_pw, cJSON *pw) {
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
    return true;
}
// The broker's password, in the same way; none (or "") means none. The mask keeps the stored one only for the same broker: a new host
// needs its password typed (as a renamed Wi-Fi network does), else the check says "type the password".
static bool take_mqtt_password(cJSON *doc, const cJSON *cur, const cJSON *cur_pw, cJSON *pw) {
    cJSON *m = get(get(doc, "esp32"), "mqtt");
    const char *p = cJSON_IsObject(m) ? str(m, "password", "") : "";
    if (!*p) return true;
    bool same_broker = !strcmp(str(m, "host", ""), str(get(get(cur, "esp32"), "mqtt"), "host", ""));
    if (!strcmp(p, MASK)) p = same_broker ? str(cur_pw, CFG_PW_MQTT, NULL) : NULL;
    if (p && !put_str(pw, CFG_PW_MQTT, p)) return false;
    return put_str(m, "password", MASK);
}

bool cfg_rules_hide(cJSON *doc, cJSON *pw) {
    for (cJSON *e = pw->child, *next; e; e = next) {        // of links that are gone
        next = e->next;
        size_t n = sizeof CFG_PW_HALOW - 1;
        if (e->string && !strncmp(e->string, CFG_PW_HALOW, n) && !find(get(doc, "usbLinks"), "id", e->string + n)) cfg_rules_wipe(cJSON_DetachItemViaPointer(pw, e));
    }
    return take_halow_passwords(doc, pw, pw);
}

// What another version keeps in the private part is only carried along.
static bool carry_secrets(const cJSON *cur_pw, cJSON *pw) {
    const cJSON *e;
    cJSON_ArrayForEach(e, cur_pw) {
        if (!e->string || strlen(e->string) <= 32 || !strncmp(e->string, CFG_PW_HALOW, sizeof CFG_PW_HALOW - 1) || !strcmp(e->string, CFG_PW_MQTT)) continue;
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

// A link that makes this device the RC32's router and names no addresses gets a free 10.48.k.0/24, k from the board's serial number on: a
// board that is shared with the tailnet needs an address that no board on another device has. The same rule as the server's suggestUsbLink().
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
        const char *serial = str(l, "serial", "");
        size_t n = strlen(serial);
        uint32_t first = n >= 2 ? (uint32_t)strtoul(serial + n - 2, NULL, 16) % 254 : 1, k;
        for (uint32_t i = 0; i < 254; i++) if (subnet_free(doc, (net_t){ 0x0A300000u | (k = (first + i + 253) % 254 + 1) << 8, 24, true })) break;
        char a[16], b[16];
        snprintf(a, sizeof a, "10.48.%u.1", (unsigned)k);
        snprintf(b, sizeof b, "10.48.%u.2", (unsigned)k);
        if (!put_str(l, "gateway", a) || !put_str(l, "peerIp", b) || !put(l, "prefix", cJSON_CreateNumber(24))) return false;
    }
    return true;
}

// A network that names its radios, has no Wi-Fi name of its own, and shares the profile's with an earlier one on another radio, gets one:
// devices would else try the wrong password there. It stays, whatever happens to the other network later.
static bool name_networks(cJSON *doc) {
    const char *plain = str(doc, "ssid", "");
    cJSON *g, *groups = get(doc, "groups");
    if (!cJSON_IsArray(groups) || !*plain || strlen(plain) > 32) return true;
    cJSON_ArrayForEach(g, groups) {
        const cJSON *own = get(g, "ssid"), *name = get(g, "name");
        if (!cJSON_IsObject(g) || !cJSON_IsArray(get(g, "on")) || (own && !cJSON_IsString(own)) || *str(g, "ssid", "") || !cJSON_IsString(name) || sg_blank(elem(name))) continue;
        bool taken = false;
        for (const cJSON *o = groups->child; o != g; o = o->next) taken |= cJSON_IsObject(o) && !strcmp(net_ssid(doc, o), plain) && two_radios(on_bits(doc, o), on_bits(doc, g));
        char t[33];
        snprintf(t, sizeof t, "%s %s", plain, elem(name));
        sg_utf8_trim(t);
        if (taken && !put_str(g, "ssid", t)) return false;
    }
    return true;
}

// Who removes a link may not know that an uplink is named after it: its name goes too.
static bool forget_links(cJSON *doc, const cJSON *cur) {
    const cJSON *l, *links = get(doc, "usbLinks");
    cJSON *uplinks = get(get(doc, "esp32"), "uplinks"), *u, *g;
    if (links && !cJSON_IsArray(links)) return true;
    cJSON_ArrayForEach(l, get(cur, "usbLinks")) {
        const char *id = str(l, "id", "");
        if (!*id || find(links, "id", id)) continue;
        bool any = false;
        for (u = cJSON_IsArray(uplinks) ? uplinks->child : NULL; u; ) {
            cJSON *next = u->next;
            const char *named = uplink_link(elem(u));
            if (named && !strcmp(named, id)) { cJSON_Delete(cJSON_DetachItemViaPointer(uplinks, u)); any = true; }
            u = next;
        }
        if (any && !uplinks->child && !cJSON_AddItemToArray(uplinks, cJSON_CreateString("usb"))) return false;
        cJSON_ArrayForEach(g, get(doc, "groups")) {
            const char *named = uplink_link(str(g, "uplink", ""));
            if (named && !strcmp(named, id) && !put_str(g, "uplink", "auto")) return false;
        }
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
    ok = ok && unmask_groups(d, cur) && take_wifi_passwords(d, cur, cur_pw, *pw) && take_halow_passwords(d, cur_pw, *pw) && take_mqtt_password(d, cur, cur_pw, *pw) && carry_secrets(cur_pw, *pw);
    if (ok) tidy_serials(d);
    ok = ok && forget_links(d, cur) && number_links(d) && sync_profiles(d) && name_networks(d);
    if (ok) return d;
    cfg_rules_wipe(d);
    cfg_rules_wipe(*pw);
    *pw = NULL;
    return NULL;
}

// ---------------------------------------------------------------- what a change touches

static int by_text(const void *a, const void *b) { return strcmp(elem(*(cJSON *const *)a), elem(*(cJSON *const *)b)); }
static void sort_texts(cJSON *list) {
    cJSON *v[64];
    int n = cJSON_GetArraySize(list);
    if (n < 2 || n > 64) return;
    for (int i = 0; i < n; i++) v[i] = cJSON_DetachItemFromArray(list, 0);
    qsort(v, n, sizeof *v, by_text);
    for (int i = 0; i < n; i++) cJSON_AddItemToArray(list, v[i]);
}

// Adds to `out` the value in force of every key that carries `bit`: absent ones as their default.
static void effective(cJSON *out, const cJSON *o, const spec_t *t, uint8_t bit) {
    for (; t->key; t++) {
        if (!(t->bit & bit)) continue;
        const cJSON *v = get(o, t->key), *e;
        if (!t->sub) {
            cJSON *x = v ? cJSON_Duplicate(v, true) : cJSON_Parse(t->def);
            if (t->type == 'T') sort_texts(x);
            cJSON_AddItemToObject(out, t->key, x);
            continue;
        }
        if (t->type == 'o') { effective(cJSON_AddObjectToObject(out, t->key), v, t->sub, bit); continue; }
        cJSON *list = cJSON_AddArrayToObject(out, t->key);
        cJSON_ArrayForEach(e, v) {
            if (t->sub == group_keys && !flag(e, "enabled", true)) continue;    // switched off: nothing on the air changes
            cJSON *x = cJSON_CreateObject();
            effective(x, e, t->sub, bit);
            if (t->sub == group_keys && !strcmp(str(x, "uplink", ""), "auto")) put_str(x, "uplink", "");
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
        if (t->type == 'o') {
            strip(v, t->sub);
            if (!v || !v->child) cJSON_DeleteItemFromObjectCaseSensitive(o, t->key);
        }
        else for (e = v ? v->child : NULL; e; ) {
            cJSON *next = e->next;
            if (t->sub == link_keys && is_phone(e)) strip(e, phone_keys);
            if (t->sub != group_keys || flag(e, "enabled", true)) strip(e, t->sub);
            if (cJSON_IsObject(e) && !e->child) cJSON_Delete(cJSON_DetachItemViaPointer(v, e));     // nothing else in it
            e = next;
        }
    }
}

static cJSON *part(const cJSON *doc, uint8_t bit) {
    cJSON *x = cJSON_CreateObject();
    effective(x, doc, top_keys, bit);
    if (bit == CFG_HOTSPOT && on_5ghz(doc)) {
        cJSON_AddNumberToObject(x, "channel5", num(doc, "channel5", 0));
        cJSON_AddNumberToObject(x, "width5", num(doc, "width5", 0) ? num(doc, "width5", 0) : 20);
    }
    if (bit == CFG_USB) {           // the boards' radios of the profile in use
        const cJSON *r;
        cJSON_ArrayForEach(r, get(find(get(doc, "profiles"), "id", str(doc, "activeProfile", "")), "radios")) effective(cJSON_AddObjectToObject(x, r->string), r, radio_keys, bit);
    }
    return x;
}

static bool same_part(const cJSON *a, const cJSON *b, uint8_t bit) {
    cJSON *x = part(a, bit), *y = part(b, bit);
    bool same = cJSON_Compare(x, y, true);
    cfg_rules_wipe(x);
    cfg_rules_wipe(y);
    return same;
}

static char *rest_text(const cJSON *doc) {
    cJSON *d = cJSON_Duplicate(doc, true);
    cJSON *active = find(get(d, "profiles"), "id", str(d, "activeProfile", ""));
    if (active) for (size_t i = 0; i < SETTINGS; i++) cJSON_DeleteItemFromObjectCaseSensitive(active, setting_keys[i]);
    if (active) cJSON_DeleteItemFromObjectCaseSensitive(active, "radios");
    if (on_5ghz(doc)) { cJSON_DeleteItemFromObjectCaseSensitive(d, "channel5"); cJSON_DeleteItemFromObjectCaseSensitive(d, "width5"); }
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
    for (uint32_t bit = CFG_HOTSPOT; bit <= CFG_MQTT; bit <<= 1) if (bit != CFG_OTHER && !same_part(before, after, bit)) bits |= bit;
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

const char *cfg_rules_enable_network(cJSON *doc, const char *id, bool on, bool alone, const cfg_ability_t *a) {
    cJSON *groups = get(doc, "groups"), *g = id ? find(groups, "id", id) : NULL, *o;
    if (!g) return "That network no longer exists";
    int others = 0;
    cJSON_ArrayForEach(o, groups) others += o != g && flag(o, "enabled", true);
    if (!on && !others && flag(g, "enabled", true)) return "At least one network has to stay on";
    uint32_t mine = on_bits(doc, g);
    if (a && a->radio_nets > 1) mine &= ~(1u << ON_RADIO0);
    if (on && alone) cJSON_ArrayForEach(o, groups) {
        if (o != g && flag(o, "enabled", true) && on_bits(doc, o) & mine && !put(o, "enabled", cJSON_CreateFalse())) return "Out of memory";
    }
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
    cJSON *m = get(get(doc, "esp32"), "mqtt");
    if (cJSON_IsObject(m) && *str(m, "password", "")) put_str(m, "password", MASK);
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
    cJSON_ArrayForEach(e, a) if (!cJSON_Compare(e, cJSON_GetObjectItemCaseSensitive(b, e->string), true))
        bits |= strlen(e->string) <= 32 ? CFG_UPLINKS : !strncmp(e->string, CFG_PW_HALOW, sizeof CFG_PW_HALOW - 1) ? CFG_USB : !strcmp(e->string, CFG_PW_MQTT) ? CFG_MQTT : CFG_OTHER;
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
