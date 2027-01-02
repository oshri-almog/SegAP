// S=components/segap/src; J=<esp-idf>/components/json/cJSON
// gcc -g -std=gnu11 -fsanitize=address,undefined -Wall -Wextra -I $S -I $J test/test_config.c $S/config_rules.c $S/config_store.c $S/channels.c $S/text.c $J/cJSON.c -lm
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "config_store.h"
#include "text.h"

#define MASK "\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2"
#define PW "test-pass-1"

// ---------------------------------------------------------------- SHA-256, as the board's
static void sha(const void *data, size_t len, char out[65]) {
    static uint32_t start[8], k[64];
    static int n;
    uint32_t h[8];
    for (uint32_t c = 2; n < 64; c++) {
        bool prime = true;
        for (uint32_t d = 2; d * d <= c; d++) if (c % d == 0) prime = false;
        if (!prime) continue;
        long double r = cbrtl(c), q = sqrtl(c);
        k[n] = (uint32_t)((r - floorl(r)) * 4294967296.0L);
        if (n < 8) start[n] = (uint32_t)((q - floorl(q)) * 4294967296.0L);
        n++;
    }
    memcpy(h, start, sizeof h);
    size_t total = (len + 9 + 63) / 64 * 64;
    uint8_t *m = calloc(1, total);
    memcpy(m, data, len);
    m[len] = 0x80;
    for (int i = 0; i < 8; i++) m[total - 1 - i] = (uint64_t)len * 8 >> (8 * i);
#define R(x, s) ((x) >> (s) | (x) << (32 - (s)))
    for (size_t b = 0; b < total; b += 64) {
        uint32_t w[64], v[8];
        for (int i = 0; i < 16; i++) w[i] = (uint32_t)m[b + 4 * i] << 24 | m[b + 4 * i + 1] << 16 | m[b + 4 * i + 2] << 8 | m[b + 4 * i + 3];
        for (int i = 16; i < 64; i++) w[i] = w[i - 16] + w[i - 7] + (R(w[i - 15], 7) ^ R(w[i - 15], 18) ^ w[i - 15] >> 3) + (R(w[i - 2], 17) ^ R(w[i - 2], 19) ^ w[i - 2] >> 10);
        memcpy(v, h, sizeof v);
        for (int i = 0; i < 64; i++) {
            uint32_t t = v[7] + (R(v[4], 6) ^ R(v[4], 11) ^ R(v[4], 25)) + ((v[4] & v[5]) ^ (~v[4] & v[6])) + k[i] + w[i];
            uint32_t u = (R(v[0], 2) ^ R(v[0], 13) ^ R(v[0], 22)) + ((v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2]));
            memmove(v + 1, v, 28);
            v[4] += t;
            v[0] = t + u;
        }
        for (int i = 0; i < 8; i++) h[i] += v[i];
    }
    free(m);
    for (int i = 0; i < 8; i++) sprintf(out + 8 * i, "%08x", h[i]);
}

// ---------------------------------------------------------------- two files in memory, with failures on demand
static struct { uint8_t *d; size_t n; } file[2];
static int saves, fail_save;            // fail_save: refuse this many
static bool load(int slot, uint8_t **d, size_t *n) {
    if (!file[slot].d) return false;
    *d = malloc(file[slot].n ? file[slot].n : 1);
    memcpy(*d, file[slot].d, file[slot].n);
    *n = file[slot].n;
    return true;
}
static void set_file(int slot, const uint8_t *d, size_t n) {
    free(file[slot].d);
    file[slot].d = NULL;
    if (!d) return;
    file[slot].d = malloc(n ? n : 1);
    memcpy(file[slot].d, d, n);
    file[slot].n = n;
}
static bool save(int slot, const uint8_t *d, size_t n) {
    if (fail_save) { fail_save--; return false; }
    set_file(slot, d, n);
    saves++;
    return true;
}
static int guarded;
static void guard(bool on) { guarded += on ? 1 : -1; assert(guarded == 0 || guarded == 1); }
static const cfg_io_t io = { load, save, guard, sha };
static void close_store(cfg_store_t *s) {
    cfg_rules_wipe(s->doc); cfg_rules_wipe(s->pw); cfg_rules_wipe(s->back); cfg_rules_wipe(s->back_pw); cJSON_Delete(s->later);
    cfg_rules_wipe(s->next.doc); cfg_rules_wipe(s->next.pw); cJSON_Delete(s->next.later);
    memset(s, 0, sizeof *s);
}

// ---------------------------------------------------------------- helpers
// The device of the tests: a radio whose chip has 2.4 GHz only and carries one network, as in 0.3.0
static const char *pin_problem(int gpio, bool output) { (void)output; return gpio == 24 ? "it belongs to the main USB port" : NULL; }
static cfg_ability_t able = { .chip = "ESP32-C6", .radio_nets = 1, .usb_main = true, .pin = pin_problem, .eth = { 20, 21, 22, 23, 51, -1 }, .card = { 43, 44, 39, 42, 40, 41, 45, -1 } };
static const cfg_ability_t c6 = { .chip = "ESP32-C6", .radio_nets = 1, .usb_main = true, .pin = pin_problem, .eth = { 20, 21, 22, 23, 51, -1 }, .card = { 43, 44, 39, 42, 40, 41, 45, -1 } };
static cJSON *J(const char *t) { cJSON *v = cJSON_Parse(t); if (!v) { printf("not JSON: %s\n", t); abort(); } return v; }
static cJSON *base(void) { return cfg_rules_default("SegAP-0001", PW); }
// Sets the value at a path like "groups.0.prefix" (NULL = remove)
static void set(cJSON *d, const char *path, const char *json) {
    char p[100];
    strcpy(p, path);
    char *last = strrchr(p, '.');
    const char *key = last ? last + 1 : p;
    cJSON *o = d;
    if (last) {
        *last = 0;
        for (char *k = strtok(p, "."); k; k = strtok(NULL, ".")) { o = cJSON_IsArray(o) ? cJSON_GetArrayItem(o, atoi(k)) : cJSON_GetObjectItemCaseSensitive(o, k); assert(o); }
    }
    if (cJSON_IsArray(o)) { cJSON_InsertItemInArray(o, atoi(key), J(json)); return; }
    cJSON_DeleteItemFromObjectCaseSensitive(o, key);
    if (json) cJSON_AddItemToObject(o, key, J(json));
}
static const char *txt(const cJSON *o, const char *k) { const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k); return cJSON_IsString(v) ? v->valuestring : "(none)"; }
static cJSON *at(const cJSON *d, const char *list, int i) { return cJSON_GetArrayItem(cJSON_GetObjectItemCaseSensitive(d, list), i); }
static bool has(const cJSON *list, const char *t) { const cJSON *v; cJSON_ArrayForEach(v, list) if (!strcmp(v->valuestring, t)) return true; return false; }

// Prepares and checks a changed default document. want NULL: no problem at all; else this text must be among them.
static void check_doc(cJSON *d, const char *want, const char *what) {
    cJSON *problems = cJSON_CreateArray(), *later = cJSON_CreateObject(), *pw = NULL, *cur = base(), *none = cJSON_CreateObject(), *t;
    if (cfg_rules_readable(d, problems)) {
        cJSON *n = cfg_rules_prepare(d, cur, none, &pw);
        assert(n && pw);
        cfg_rules_check(n, pw, &able, problems, later);
        cJSON_ArrayForEach(t, later) cJSON_AddItemToArray(problems, cJSON_CreateString(t->valuestring));   // refused too: nothing of the kind is in force
        cJSON_Delete(n);
        cJSON_Delete(pw);
    }
    bool ok = want ? has(problems, want) : !cJSON_GetArraySize(problems);
    if (!ok) { char *t = cJSON_Print(problems); printf("%s\n  wanted: %s\n  got: %s\n", what, want ? want : "nothing", t); abort(); }
    cJSON_Delete(problems); cJSON_Delete(later); cJSON_Delete(cur); cJSON_Delete(none);
}
static void one(const char *path, const char *json, const char *want) {
    cJSON *d = base();
    set(d, path, json);
    char what[300];
    snprintf(what, sizeof what, "%s = %.200s", path, json ? json : "(removed)");
    check_doc(d, want, what);
    cJSON_Delete(d);
}
static void two(const char *p1, const char *j1, const char *p2, const char *j2, const char *want) {
    cJSON *d = base();
    set(d, p1, j1);
    set(d, p2, j2);
    check_doc(d, want, p2);
    cJSON_Delete(d);
}
#define G2 "{\"id\":\"g2\",\"name\":\"Guest\",\"password\":\"other-pass-2\",\"gateway\":\"192.168.20.1\",\"dhcpStart\":\"192.168.20.100\",\"dhcpEnd\":\"192.168.20.200\",\"enabled\":false}"
#define L1 "{\"id\":\"u1\",\"name\":\"RC32\",\"serial\":\"0E5EA1000001\"}"
#define P2 "{\"id\":\"p2\",\"name\":\"Road\",\"ssid\":\"Road\",\"channel\":1}"

// ---------------------------------------------------------------- the rules
#define W1 "{\"id\":\"u1\",\"name\":\"RC32\",\"serial\":\"0E5EA1000001\",\"mode\":\"PHONE_ROUTER\",\"gateway\":\"10.48.1.1\",\"peerIp\":\"10.48.1.2\"}"
#define W2 "{\"id\":\"u2\",\"name\":\"Two\",\"serial\":\"0E5EA1000002\",\"mode\":\"PHONE_ROUTER\",\"gateway\":\"10.48.2.1\",\"peerIp\":\"10.48.2.2\"}"
static void phone(const char *key, const char *json, const char *want) {
    char path[60];
    snprintf(path, sizeof path, "usbLinks.0.%s", key);
    two("usbLinks", "[" W1 "," W2 "]", path, json, want);
}
// This board is the RC32's router
static void test_phone_links(void) {
    phone("enabled", "true", NULL); phone("internet", "false", NULL); phone("internetSource", "true", NULL);
    phone("gateway", "\"x\"", "RC32: Gateway is not a valid IPv4 address"); phone("gateway", "\"\"", "RC32: Gateway is not a valid IPv4 address");
    phone("gateway", "\"8.8.8.1\"", "RC32: Gateway must be a private address (10.x, 172.16-31.x, 192.168.x)"); phone("gateway", "\"10.48.1.0\"", "RC32: Gateway can't be the network or broadcast address");
    phone("gateway", "7", "usbLinks[0].gateway must be a text"); phone("internet", "\"yes\"", "usbLinks[0].internet must be true or false");
    phone("prefix", "31", "RC32: Prefix must be between /16 and /30"); phone("prefix", "\"24\"", "usbLinks[0].prefix must be a number"); phone("prefix", "16", "RC32: subnet 10.48.0.0/16 overlaps Two");
    phone("peerIp", "\"\"", "RC32: RC32 address is not a valid IPv4 address"); phone("peerIp", "\"10.48.3.2\"", "RC32: RC32 address must be inside 10.48.1.0/24");
    phone("peerIp", "\"10.48.1.1\"", "RC32: RC32 address can't be the phone's address (the gateway)"); phone("peerIp", "\"10.48.1.255\"", "RC32: RC32 address can't be the network or broadcast address");
    phone("dns1", "\"\"", NULL); phone("dns1", "\"dns\"", "RC32: DNS 1 is not a valid IPv4 address"); phone("dns2", "\"1.1.1\"", "RC32: DNS 2 is not a valid IPv4 address");
    phone("tailscale", "true", NULL); phone("shareBoard", "true", NULL);
    phone("canReach", "[\"g1\"]", NULL); phone("canReach", "[\"u1\"]", "RC32: allowed to reach a network that no longer exists"); phone("canReach", "[\"g9\"]", "RC32: allowed to reach a network that no longer exists");
    phone("canReach", "[\"u2\"]", "RC32: devices behind one RC32 can't reach another RC32 through this device");
    phone("remoteSubnets", "[\"192.168.150.0/24\",\"172.16.0.0/16\"]", NULL);
    phone("remoteSubnets", "[\"192.168.150.0\"]", "RC32: network behind the RC32 '192.168.150.0' is not a subnet (like 192.168.150.0/24)");
    phone("remoteSubnets", "[\"192.168.150.0/\"]", "RC32: network behind the RC32 '192.168.150.0/' is not a subnet (like 192.168.150.0/24)");
    phone("remoteSubnets", "[\"192.168.150.0/024\"]", "RC32: network behind the RC32 '192.168.150.0/024' is not a subnet (like 192.168.150.0/24)");
    phone("remoteSubnets", "[\"11111111111111111111111/24\"]", "RC32: network behind the RC32 '11111111111111111111111/24' is not a subnet (like 192.168.150.0/24)");
    phone("remoteSubnets", "[\"192.168.150.1/24\"]", "RC32: network behind the RC32 192.168.150.1/24: use its network address (192.168.150.0/24)");
    phone("remoteSubnets", "[\"8.8.8.0/24\"]", "RC32: network behind the RC32 8.8.8.0/24 must be private (10.x, 172.16-31.x, 192.168.x)");
    phone("remoteSubnets", "[\"10.0.0.0/8\"]", "RC32: network behind the RC32 10.0.0.0/8: prefix must be between /16 and /30");
    phone("remoteSubnets", "[\"192.168.4.0/25\"]", "RC32: network behind the RC32 192.168.4.0/25 overlaps Home");
    phone("remoteSubnets", "[\"10.48.1.0/25\"]", "RC32: network behind the RC32 10.48.1.0/25 overlaps the link's own subnet"); phone("remoteSubnets", "[\"10.48.2.0/24\"]", "RC32: network behind the RC32 10.48.2.0/24 overlaps Two");
    phone("remoteSubnets", "[\"192.168.9.0/24\",\"192.168.9.0/24\"]", "RC32: network behind the RC32 192.168.9.0/24 is listed twice");
    phone("remoteSubnets", "[\"192.168.9.0/24\",\"192.168.8.0/22\"]", "RC32: network behind the RC32 192.168.9.0/24 overlaps 192.168.8.0/22");
    phone("remoteSubnets", "[\"1\",\"2\",\"3\",\"4\",\"5\",\"6\",\"7\",\"8\",\"9\"]", "RC32: at most 8 networks behind an RC32");
    two("usbLinks", "[" W1 "," W2 "]", "usbLinks.1.remoteSubnets", "[\"10.48.1.0/24\"]", "Two: network behind the RC32 10.48.1.0/24 overlaps RC32");
    two("usbLinks", "[" W1 "]", "groups.0.canReach", "[\"u1\"]", NULL);
    one("usbLinks", "[{\"id\":\"u1\",\"serial\":\"0E5EA1000001\",\"mode\":\"PHONE_ROUTER\",\"gateway\":\"192.168.4.33\",\"peerIp\":\"192.168.4.34\"}]", "u1: subnet 192.168.4.0/24 overlaps Home");
    one("usbLinks", "[{\"id\":\"u1\",\"serial\":\"0E5EA1000001\",\"mode\":\"PHONE_ROUTER\",\"gateway\":\"192.168.200.1\",\"peerIp\":\"192.168.200.2\"}]",
        "u1: 192.168.200.0/24 is in a range RC32 boards use for their own networks (192.168.4, 110, 150 and 170-249) - pick another subnet");
    // the store gives a link without addresses the first free network, and changes nothing else
    cJSON *d = base(), *pw;
    set(d, "groups.0.gateway", "\"10.48.1.9\"");
    set(d, "usbLinks", "[" W2 ",{\"id\":\"u3\",\"mode\":\"PHONE_ROUTER\",\"remoteSubnets\":[\"10.48.3.0/24\"],\"gateway\":\" \",\"prefix\":30},{\"id\":\"u4\",\"mode\":\"PHONE_ROUTER\"},"
        "{\"id\":\"u5\",\"mode\":\"PHONE_ROUTER\",\"peerIp\":\"10.48.9.2\"},{\"id\":\"u6\",\"mode\":\"RC32_ROUTER\"},7,{\"mode\":\"PHONE_ROUTER\",\"gateway\":5}]");
    cJSON *n = cfg_rules_prepare(d, NULL, NULL, &pw);
    assert(!strcmp(txt(at(n, "usbLinks", 0), "gateway"), "10.48.2.1"));
    assert(!strcmp(txt(at(n, "usbLinks", 1), "gateway"), "10.48.4.1") && !strcmp(txt(at(n, "usbLinks", 1), "peerIp"), "10.48.4.2") && cJSON_GetObjectItem(at(n, "usbLinks", 1), "prefix")->valueint == 24);
    assert(!strcmp(txt(at(n, "usbLinks", 2), "gateway"), "10.48.5.1") && !strcmp(txt(at(n, "usbLinks", 3), "gateway"), "(none)") && !strcmp(txt(at(n, "usbLinks", 4), "gateway"), "(none)"));
    cJSON_Delete(d); cJSON_Delete(n); cJSON_Delete(pw);
    // ... from its serial number on: another device gives another board another address
    d = base();
    set(d, "usbLinks", "[{\"id\":\"u1\",\"serial\":\"0e:5e:a1:00:00:c8\",\"mode\":\"PHONE_ROUTER\"},{\"id\":\"u2\",\"serial\":\"0E5EA10001C8\",\"mode\":\"PHONE_ROUTER\"},"
        "{\"id\":\"u3\",\"serial\":\"0E5EA10000FE\",\"mode\":\"PHONE_ROUTER\"},{\"id\":\"u4\",\"serial\":\"0E5EA10002FE\",\"mode\":\"PHONE_ROUTER\"}]");
    n = cfg_rules_prepare(d, NULL, NULL, &pw);
    static const char *const at_first[] = { "10.48.200.2", "10.48.201.2", "10.48.254.2", "10.48.1.2" };
    for (int i = 0; i < 4; i++) assert(!strcmp(txt(at(n, "usbLinks", i), "peerIp"), at_first[i]));
    cJSON_Delete(d); cJSON_Delete(n); cJSON_Delete(pw);
}

static void test_rules(void) {
    one("x", "1", NULL);
    one("acl", "{\"rev\":3,\"rules\":[{\"a\":[1,2]}]}", NULL);
    one("addressing", "{\"managed\":true,\"block\":\"10.192.8.0/21\",\"prefix\":24}", NULL);
    // what the server's editor fills in for every router
    one("iface", "\"swlan0\"", NULL); one("wifiMode", "\"KEEP\"", NULL); one("bssid", "\"\"", NULL); one("channel5", "0", NULL);
    // types
    one("channel", "\"6\"", "channel must be a number"); one("channel", "6.5", "channel must be a whole number");
    one("ssid", "5", "ssid must be a text"); one("hidden", "1", "hidden must be true or false"); one("groups", "{}", "groups must be a list");
    one("groups.0", "5", "groups[0] must be an object"); one("groups.0.prefix", "\"24\"", "groups[0].prefix must be a number");
    one("groups.0.canReach", "[7]", "groups[0].canReach[0] must be a text"); one("blockedMacs", "[null]", "blockedMacs[0] must be a text");
    one("esp32", "[]", "esp32 must be an object"); one("esp32.wifi", "[[]]", "esp32.wifi[0] must be an object");
    one("esp32.wifi", "[{\"ssid\":7}]", "esp32.wifi[0].ssid must be a text"); one("usbLinks", "3", "usbLinks must be a list");
    one("esp32.wifi", "[{\"ssid\":\"a\",\"password\":12345678}]", "esp32.wifi[0].password must be a text");
    one("profiles", "7", "profiles must be a list"); one("profiles", "[3]", "profiles[0] must be an object");
    one("activeProfile", "{}", "activeProfile must be a text");
    // null and absent are the default
    const char *optional[] = { "channel", "hidden", "maxClients", "bands", "groups.0.prefix", "groups.0.enabled", "groups.0.leaseHours", "groups.0.dns1", "groups.0.dns2",
        "groups.0.canReach", "groups.0.exitNodeIp", "blockedMacs", "staticLeases", "usbLinks", "profiles", "activeProfile", "esp32", "esp32.wifi", "esp32.uplinks", "esp32.country" };
    for (size_t i = 0; i < sizeof optional / sizeof *optional; i++) { one(optional[i], NULL, NULL); one(optional[i], "null", NULL); }
    // section 2
    one("ssid", "\"\"", "Network name is empty"); one("ssid", NULL, "Network name is empty");
    one("ssid", "\"123456789012345678901234567890123\"", "Network name is longer than 32 bytes"); one("ssid", "\"12345678901234567890123456789012\"", NULL);
    one("ssid", "\"a\\nb\"", "Network name can't contain control characters"); one("ssid", "\"Caf\xC3\xA9\"", NULL);
    one("ssid", "\"a\xFFz\"", "The configuration has text that isn't UTF-8");
    one("channel", "14", "Channel must be 1-13"); one("channel", "-1", "Channel must be 1-13"); one("channel", "1e30", "Channel must be 1-13"); one("channel", "0", NULL);
    one("channel", "11", NULL); one("channel", "12", "Channel 12 needs a country that allows it (esp32.country)");
    two("esp32.country", "\"DE\"", "channel", "13", NULL); two("esp32.country", "\"US\"", "channel", "13", "Channel 13 needs a country that allows it (esp32.country)");
    one("maxClients", "0", "Max devices must be 1-10"); one("maxClients", "11", "Max devices must be 1-10");
    one("txPower", "17", NULL); one("txPower", "20", "Transmit power 20 dBm isn't one of the choices");
    two("bands", "null", "band5", "true", "The own radio (ESP32-C6) has 2.4 GHz only"); one("bands", "[\"2g\",\"5g\"]", "The own radio serves one band at a time");
    one("bands", "[]", "Bands must be \"2g\" or \"5g\""); one("bands", "[\"2g\",\"2g\"]", "Bands must be \"2g\" or \"5g\""); one("bands", "[\"6g\"]", "Bands must be \"2g\" or \"5g\"");
    two("ssid", "\"Office\"", "esp32.wifi", "[{\"ssid\":\"Office\",\"password\":\"\"}]", "The hotspot can't have the name of a Wi-Fi network this device joins (Office)");
    // section 3
    one("groups", "[]", "Add at least one network"); one("groups", NULL, "Add at least one network");
    one("groups.0.enabled", "false", "All networks are switched off - switch one on (Networks tab)");
    one("groups.1", G2, NULL);
    two("groups.1", G2, "groups.1.enabled", "true", "Home and Guest are both on this device's own radio: it carries one network (several come with version 0.3.1)");
    two("groups.1", G2, "groups.1.enabled", NULL, "Home and Guest are both on this device's own radio: it carries one network (several come with version 0.3.1)");
    two("groups.1", G2, "groups.1.id", "\"g1\"", "Duplicate network id g1"); two("groups.1", G2, "groups.1.password", "\"" PW "\"", "Home & Guest use the same password - each network needs its own");
    two("groups.1", G2, "groups.1.gateway", "\"192.168.4.9\"", "Home and Guest have overlapping subnets");
    two("groups.1", G2, "groups.1.exitNodeIp", "\"100.64.0.9\"", NULL);     // switched off: its limits don't count
    two("groups.1", G2, "groups.1.password", "\"short\"", "Guest: Password must be at least 8 characters");
    one("groups.0.id", "\"G 1\"", "Home: bad internal id"); one("groups.0.id", "\"12345678901234567\"", "Home: bad internal id");
    one("groups.0.name", "\"  \"", "g1: Name is empty");
    one("groups.0.password", "\"1234567\"", "Home: Password must be at least 8 characters");
    one("groups.0.password", "\"1234567890123456789012345678901234567890123456789012345678901234\"", "Home: Password must be at most 63 characters");
    one("groups.0.password", "\"pass\xC3\xA9word\"", "Home: Use plain ASCII characters only"); one("groups.0.password", "\"password \"", "Home: Password can't start or end with a space");
    one("groups.0.prefix", "15", "Home: Prefix must be between /16 and /30"); one("groups.0.prefix", "31", "Home: Prefix must be between /16 and /30");
    one("groups.0.prefix", "-2147483648", "Home: Prefix must be between /16 and /30");
    const char *no_ip[] = { "\"\"", "\"192.168.4\"", "\"192.168.4.1.1\"", "\"192.168.4.256\"", "\"192.168.04.1\"", "\"192.168.4.1 \"", "\"a.b.c.d\"", "\"1111.1.1.1\"", "\"192.168.4.\"" };
    for (size_t i = 0; i < sizeof no_ip / sizeof *no_ip; i++) one("groups.0.gateway", no_ip[i], "Home: Gateway is not a valid IPv4 address");
    one("groups.0.gateway", "\"8.8.8.8\"", "Home: Gateway must be a private address (10.x, 172.16-31.x, 192.168.x)");
    one("groups.0.gateway", "\"172.32.0.1\"", "Home: Gateway must be a private address (10.x, 172.16-31.x, 192.168.x)");
    one("groups.0.gateway", "\"192.168.4.0\"", "Home: Gateway can't be the network or broadcast address"); one("groups.0.gateway", "\"192.168.4.255\"", "Home: Gateway can't be the network or broadcast address");
    one("groups.0.gateway", "\"192.168.4.150\"", "Home: Gateway must be outside the DHCP range");
    one("groups.0.dhcpStart", "\"x\"", "Home: DHCP range is not valid"); one("groups.0.dhcpEnd", "\"192.168.5.9\"", "Home: DHCP range must be inside 192.168.4.0/24");
    one("groups.0.dhcpStart", "\"192.168.4.200\"", "Home: DHCP start must be before DHCP end"); one("groups.0.dhcpEnd", "\"192.168.4.255\"", "Home: DHCP range can't include the network or broadcast address");
    one("groups.0.leaseHours", "0", "Home: Lease time must be 1-168 hours"); one("groups.0.leaseHours", "169", "Home: Lease time must be 1-168 hours");
    one("groups.0.dns1", "\"\"", "Home: DNS 1 is not a valid IPv4 address"); one("groups.0.dns2", "\"x\"", "Home: DNS 2 is not a valid IPv4 address"); one("groups.0.dns2", "\"\"", NULL);
    one("groups.0.devicesSeeEachOther", "false", "Home: devices on this device's own radio can always reach each other - switch \"Devices see each other\" on");
    one("groups.0.canReach", "[\"u9\"]", "Home: allowed to reach a network that no longer exists"); one("groups.0.canReach", "[\"g1\"]", "Home: allowed to reach a network that no longer exists");
    two("groups.1", G2, "groups.0.canReach", "[\"g2\"]", NULL); two("usbLinks", "[" L1 "]", "groups.0.canReach", "[\"u1\"]", NULL);
    one("groups.0.exitNodeIp", "\"100.64.0.9\"", "Home: this device can't use an exit node"); one("groups.0.shareSubnet", "true", NULL);
    one("groups.0.uplink", "\"usb:u1\"", "Home: 'usb:u1' is not an uplink of this device"); one("groups.0.uplink", "\"auto\"", NULL);
    one("staticLeases", "[{\"mac\":\"0e:5e:a1:00:00:02\"}]", "Fixed IP for 0e:5e:a1:00:00:02: its network no longer exists"); one("staticLeases", "[{}]", "Fixed IP: '?' is not a MAC address");
    one("blockedMacs", "[\"0E-5E-A1-00-00-02\"]", NULL); one("blockedMacs", "[\"0e:5e:a1:00:00\"]", "Blocked device '0e:5e:a1:00:00' is not a MAC address");
    one("blockedMacs", "[\"0e:5e:a1:00:00:02:\"]", "Blocked device '0e:5e:a1:00:00:02:' is not a MAC address");
    // profiles
    one("profiles.1", P2, NULL); one("profiles.1", "{\"id\":\"p1\",\"name\":\"B\",\"ssid\":\"b\"}", "Duplicate profile id p1");
    one("profiles.1", "{\"name\":\"B\",\"ssid\":\"b\"}", "Profile B: no id"); one("profiles.1", "{\"id\":\"p2\",\"ssid\":\"b\"}", "Profile p2: Give the profile a name");
    one("profiles.1", "{\"id\":\"p2\",\"name\":\"DEFAULT \",\"ssid\":\"b\"}", "Profile DEFAULT : There is already a profile with that name");
    one("profiles.1", "{\"id\":\"p2\",\"name\":\"1234567890123456789012345678901\",\"ssid\":\"b\"}", "Profile 1234567890123456789012345678901: At most 30 characters");
    one("profiles.1", "{\"id\":\"p2\",\"name\":\"B\"}", "Profile B: Network name is empty");
    // section 4
    one("usbLinks", "[" L1 "]", NULL); one("usbLinks", "[{\"id\":\"u1\",\"serial\":\"0e:5e:a1:00-00:01\"}]", NULL);
    one("usbLinks", "[{\"id\":\"u1\",\"serial\":\"0E5E\"}]", "u1: '0E5E' is not an RC32 serial number (12 hex digits)"); one("usbLinks", "[{}]", "usbLinks[0]: bad internal id");
    one("usbLinks", "[" L1 "," L1 "]", "RC32: is the same RC32 as RC32 - each RC32 has one USB link"); one("usbLinks", "[" L1 "," L1 "]", "RC32: internal id u1 is used twice");
    one("usbLinks", "[" L1 "," L1 "," L1 "," L1 "," L1 "]", "At most 4 USB links");
    one("usbLinks", "[{\"id\":\"g1\",\"serial\":\"0E5EA1000001\"}]", "g1: internal id g1 is used twice");
    one("usbLinks", "[{\"id\":\"u1\",\"name\":\"\",\"serial\":\"0E5EA1000001\"}]", "u1: Name is empty");
    two("usbLinks", "[" L1 "]", "usbLinks.0.mode", "\"PHONE_ROUTER\"", NULL);
    two("usbLinks", "[" L1 "]", "usbLinks.0.mode", "\"BRIDGE\"", "RC32: mode must be RC32_ROUTER or PHONE_ROUTER");
    two("usbLinks", "[" L1 "]", "usbLinks.0.remoteSubnets", "[\"192.168.150.0/24\"]", "RC32: networks behind the RC32 can only be routed while this device is its router");
    two("usbLinks", "[" L1 "]", "usbLinks.0.canReach", "[\"g1\"]", "RC32: devices behind the RC32 can only be let into this device's networks while this device is its router");
    two("usbLinks", "[" L1 "]", "usbLinks.0.tailscale", "true", "RC32: devices behind the RC32 can only use this device's Tailscale while this device is its router");
    one("usbLinks", "[{\"id\":\"u1\",\"serial\":\"0E5EA1000001\",\"internetSource\":true},{\"id\":\"u2\",\"serial\":\"0E5EA1000002\",\"internetSource\":true}]", NULL);
    test_phone_links();
    // section 5
    one("esp32.uplinks", "[]", "Uplinks: name at least one"); one("esp32.uplinks", "[\"lte\"]", "Uplinks: 'lte' is not an uplink of this device");
    one("esp32.uplinks", "[\"usb\",\"usb\"]", "Uplinks: usb is named twice"); one("esp32.country", "\"de\"", "Country must be two capital letters, like DE");
    one("esp32.security", "\"wpa2\"", NULL); one("esp32.security", "\"wpa2wpa3\"", NULL); one("esp32.security", "\"wpa3\"", NULL); one("esp32.security", "null", NULL);
    one("esp32.security", "\"\"", "Hotspot security must be wpa2, wpa2wpa3 or wpa3"); one("esp32.security", "\"WPA3\"", "Hotspot security must be wpa2, wpa2wpa3 or wpa3");
    one("esp32.security", "3", "esp32.security must be a text");
    one("esp32.wifi", "[{\"ssid\":\"\"}]", "Wi-Fi to join: Network name is empty"); one("esp32.wifi", "[{\"ssid\":\"A\",\"password\":\"\"},{\"ssid\":\"A\",\"password\":\"\"}]", "Wi-Fi to join: A is named twice");
    one("esp32.wifi", "[{\"ssid\":\"A\",\"password\":\"short\"}]", "Wi-Fi A: Password must be at least 8 characters"); one("esp32.wifi", "[{\"ssid\":\"A\"}]", "Wi-Fi A: type the password");
    one("esp32.wifi", "[{\"ssid\":\"A\",\"password\":\"" MASK "\"}]", "Wi-Fi A: type the password");
    one("esp32.wifi", "[{\"ssid\":\"A\",\"password\":\"1234567890123456789012345678901234567890123456789012345678901234\"}]", NULL);
    one("esp32.wifi", "[{\"ssid\":\"A\",\"password\":\"z234567890123456789012345678901234567890123456789012345678901234\"}]", "Wi-Fi A: Password must be at most 63 characters");
    one("esp32.wifi", "[{},{},{},{},{},{},{},{},{}]", "At most 8 Wi-Fi networks to join"); one("esp32.new", "{\"a\":1}", NULL);
    // section 6
    one("location", "{\"lat\":32.1,\"lon\":34.8}", NULL); one("location", "{\"lat\":91,\"lon\":0}", "Location must be {lat, lon} in degrees, or null"); one("location", "[]", "Location must be {lat, lon} in degrees, or null");
    one("tailscaleStorage", "\"\"", NULL); one("tailscaleStorage", "\"/mnt/sda1\"", "Tailscale storage: this device uses its own flash - leave it empty");
    // masks without anything stored
    { cJSON *d = base(); set(d, "groups.0.id", "\"new\""); set(d, "groups.0.password", "\"" MASK "\""); check_doc(d, "Home: type the password", "mask of an unknown network"); cJSON_Delete(d); }
}

// Things that are no configuration at all
static void test_outside(void) {
    cJSON *p = cJSON_CreateArray();
    const char *no[] = { "null", "5", "[]", "\"x\"" };
    for (int i = 0; i < 4; i++) { cJSON *v = J(no[i]); assert(!cfg_rules_readable(v, p)); cJSON_Delete(v); }
    assert(!cfg_rules_readable(NULL, p) && cJSON_GetArraySize(p) == 1 && has(p, "config must be a JSON object"));
    char deep[2100] = "{\"x\":";
    memset(deep + 5, '[', 900); memset(deep + 905, ']', 900); strcpy(deep + 1805, "}");
    cJSON *d = J(deep);
    assert(!cfg_rules_readable(d, p) && has(p, "The configuration is too large (at most 64 KB)"));
    cJSON_Delete(d); cJSON_Delete(p);
    d = base();
    set(d, "x", "[[[[[[[[[[[[[[1]]]]]]]]]]]]]]"); check_doc(d, NULL, "15 levels"); cJSON_Delete(d);
    // hostile names: long, cut in the middle of a character, line ends; at most 50 problems, no password in any
    d = base();
    cJSON *list = cJSON_CreateArray();
    for (int i = 0; i < 64; i++) { char t[200]; sprintf(t, "%d", i); for (int k = 0; k < 40; k++) strcat(t, "\xE2\x82\xAC"); strcat(t, "\n"); cJSON_AddItemToArray(list, cJSON_CreateString(t)); }
    cJSON_ReplaceItemInObjectCaseSensitive(d, "blockedMacs", list);
    set(d, "groups.0.password", "\"geheim\"");
    p = cJSON_CreateArray();
    cJSON *later = cJSON_CreateObject();
    cfg_rules_check(d, NULL, NULL, p, later);
    cJSON_Delete(later);
    assert(cJSON_GetArraySize(p) == 50);
    const cJSON *v;
    cJSON_ArrayForEach(v, p) assert(sg_utf8_ok(v->valuestring) && !strpbrk(v->valuestring, "\r\n") && !strstr(v->valuestring, "geheim"));
    cJSON_Delete(p); cJSON_Delete(d);
}

// ---------------------------------------------------------------- text, preparation, differences
static void test_text(void) {
    cJSON *a = J("{\"b\":1,\"a\":{\"z\":[3,{\"y\":1,\"x\":2}],\"c\":null},\"b\":2}"), *b = J("{\"a\":{\"c\":null,\"z\":[3,{\"x\":2,\"y\":1}]},\"b\":2}");
    char *x = cfg_rules_text(a), *y = cfg_rules_text(b);
    assert(!strcmp(x, "{\"a\":{\"c\":null,\"z\":[3,{\"x\":2,\"y\":1}]},\"b\":2}") && !strcmp(x, y));
    assert(cfg_rules_diff(a, b) == 0);
    cJSON_free(x); cJSON_free(y); cJSON_Delete(a); cJSON_Delete(b);
    const char *odd[] = { "{}", "{\"a\":1798500000000,\"b\":0.1,\"c\":-7.25e-9,\"d\":1e300,\"e\":\"\\u20ac\\n\\\"\",\"f\":true}", "{\"\":{\"\":[]}}" };
    for (int i = 0; i < 3; i++) {       // reading and writing again changes nothing
        a = J(odd[i]); x = cfg_rules_text(a); b = J(x); y = cfg_rules_text(b);
        assert(!strcmp(x, y) && cfg_rules_diff(a, b) == 0);
        cJSON_free(x); cJSON_free(y); cJSON_Delete(a); cJSON_Delete(b);
    }
}

static uint32_t diff(const char *p1, const char *j1, const char *path, const char *json) {
    cJSON *a = base(), *b, *pw, *pw2, *none = cJSON_CreateObject();
    if (p1) set(a, p1, j1);
    b = cJSON_Duplicate(a, true);
    set(b, path, json);
    cJSON *x = cfg_rules_prepare(a, NULL, NULL, &pw), *y = cfg_rules_prepare(b, x, pw, &pw2);
    uint32_t d = cfg_rules_diff(x, y);
    assert(d == cfg_rules_diff(y, x));
    cJSON_Delete(a); cJSON_Delete(b); cJSON_Delete(x); cJSON_Delete(y); cJSON_Delete(pw); cJSON_Delete(pw2); cJSON_Delete(none);
    return d;
}
static void test_diff(void) {
    assert(diff(NULL, NULL, "ssid", "\"New\"") == CFG_HOTSPOT);
    assert(diff(NULL, NULL, "channel", "11") == CFG_HOTSPOT);
    assert(diff(NULL, NULL, "groups.0.password", "\"another-pass\"") == CFG_HOTSPOT);
    assert(diff(NULL, NULL, "groups.0.password", "\"" MASK "\"") == 0);
    assert(diff(NULL, NULL, "blockedMacs", "[\"0e:5e:a1:00:00:02\"]") == CFG_HOTSPOT);
    assert(diff(NULL, NULL, "groups.0.name", "\"House\"") == CFG_OTHER);
    assert(diff(NULL, NULL, "txPower", "0") == CFG_OTHER);              // the default written out: nothing on the air changes
    assert(diff(NULL, NULL, "groups.0.uplink", "\"\"") == CFG_OTHER);
    assert(diff(NULL, NULL, "location", "{\"lat\":1,\"lon\":2}") == CFG_OTHER);
    assert(diff("groups.1", G2, "groups.1.gateway", "\"192.168.30.1\"") == CFG_OTHER);
    assert(diff("groups.1", G2, "groups.0.enabled", "false") & CFG_HOTSPOT);
    assert(diff(NULL, NULL, "usbLinks", "[" L1 "]") == CFG_USB);
    assert(diff("usbLinks", "[" L1 "]", "usbLinks.0.peerIp", "\"10.48.1.2\"") == CFG_OTHER);
    assert(diff("usbLinks", "[" W1 "]", "usbLinks.0.peerIp", "\"10.48.1.3\"") == CFG_USB && diff("usbLinks", "[" W1 "]", "usbLinks.0.internet", "false") == CFG_USB);
    assert(diff("usbLinks", "[" W1 "]", "usbLinks.0.internet", "true") == CFG_OTHER && diff("usbLinks", "[" W1 "]", "usbLinks.0.otherAppsMayReach", "true") == CFG_OTHER);
    assert(diff("usbLinks", "[" L1 "]", "usbLinks.0.mode", "\"PHONE_ROUTER\"") & CFG_USB);
    assert(diff("usbLinks", "[" L1 "]", "usbLinks.0.serial", "\"0e:5e:a1:00:00:01\"") == 0);
    assert(diff(NULL, NULL, "esp32.uplinks", "[\"wifi\",\"usb\"]") == CFG_UPLINKS);
    assert(diff(NULL, NULL, "esp32.wifi", "[{\"ssid\":\"A\",\"password\":\"\"}]") == CFG_UPLINKS);
    assert(diff(NULL, NULL, "esp32.hotspotFallback", "true") == CFG_HOTSPOT);
    assert(diff(NULL, NULL, "esp32.security", "\"wpa3\"") == CFG_HOTSPOT && diff(NULL, NULL, "esp32.security", "\"wpa2\"") == CFG_OTHER);
    assert(diff(NULL, NULL, "esp32", NULL) == 0);                       // an old revision without it keeps the board's own
    assert(diff("profiles.1", P2, "profiles.1.ssid", "\"Street\"") == CFG_OTHER);
}

static void test_edits(void) {
    cJSON *d = base(), *pw;
    set(d, "profiles.1", P2); set(d, "groups.1", G2); set(d, "bandwidth40", "true");
    assert(!strcmp(cfg_rules_select_profile(d, "p9"), "That profile no longer exists") && !strcmp(cfg_rules_select_profile(d, NULL), "That profile no longer exists"));
    assert(!cfg_rules_select_profile(d, "p2") && !strcmp(txt(d, "ssid"), "Road") && !strcmp(txt(d, "activeProfile"), "p2"));
    assert(cJSON_GetObjectItem(d, "channel")->valueint == 1 && !cJSON_GetObjectItem(d, "bands"));
    assert(!strcmp(txt(at(d, "profiles", 0), "ssid"), "SegAP-0001"));
    assert(!cfg_rules_select_profile(d, "p1") && !strcmp(txt(d, "ssid"), "SegAP-0001"));
    assert(!strcmp(cfg_rules_enable_network(d, "zz", true, true, &able), "That network no longer exists"));
    assert(!strcmp(cfg_rules_enable_network(d, "g1", false, false, &able), "At least one network has to stay on"));
    assert(!cfg_rules_enable_network(d, "g2", false, false, &able));
    assert(!cfg_rules_enable_network(d, "g2", true, true, &able) && cJSON_IsFalse(cJSON_GetObjectItem(at(d, "groups", 0), "enabled")) && cJSON_IsTrue(cJSON_GetObjectItem(at(d, "groups", 1), "enabled")));
    check_doc(d, NULL, "the other network");
    assert(!cfg_rules_enable_network(d, "g1", true, false, &able));
    check_doc(d, "Home and Guest are both on this device's own radio: it carries one network (several come with version 0.3.1)", "two on");
    cJSON_Delete(d);
    d = J("{}");
    assert(!cfg_rules_set_wifi(d, "A \"b\"", "secret-1") && !cfg_rules_set_wifi(d, "B", "") && !cfg_rules_set_wifi(d, "A \"b\"", "secret-2"));
    assert(!strcmp(cfg_rules_set_wifi(d, "C", NULL), "That Wi-Fi network isn't in the list"));
    cJSON *n = cfg_rules_prepare(d, NULL, NULL, &pw);
    char *t = cJSON_PrintUnformatted(n);
    assert(!strstr(t, "secret") && !strcmp(txt(pw, "A \"b\""), "secret-2") && cJSON_GetArraySize(pw) == 1);
    // the document goes out with masks and comes back: the same; an open network stays open without its key
    cJSON *pw2, *w = at(cJSON_GetObjectItem(n, "esp32"), "wifi", 1);
    assert(!strcmp(txt(w, "password"), ""));
    cJSON *back = cJSON_Duplicate(n, true);
    cJSON_DeleteItemFromObject(at(cJSON_GetObjectItem(back, "esp32"), "wifi", 1), "password");
    cJSON *n2 = cfg_rules_prepare(back, n, pw, &pw2);
    assert(cfg_rules_diff(n, n2) == 0 && cJSON_Compare(pw, pw2, true));
    assert(!cfg_rules_set_wifi(n2, "A \"b\"", NULL) && !cfg_rules_set_wifi(n2, "B", NULL));
    cJSON_free(t); cJSON_Delete(n); cJSON_Delete(n2); cJSON_Delete(back); cJSON_Delete(pw); cJSON_Delete(pw2); cJSON_Delete(d);
    d = base();
    set(d, "esp32.wifi", "[{\"ssid\":\"A\",\"password\":\"secret-1\"},{\"ssid\":\"B\",\"password\":\"\"},7]");
    cfg_rules_mask(d);
    t = cJSON_PrintUnformatted(d);
    assert(!strstr(t, PW) && !strstr(t, "secret-1") && strstr(t, "\"password\":\"\""));
    cJSON_free(t); cJSON_Delete(d);
}

// ---------------------------------------------------------------- the store
static cfg_result_t change(cfg_store_t *s, const char *path, const char *json, bool server, uint32_t *bits) {
    uint32_t b;
    cJSON *d = cJSON_Duplicate(s->doc, true), *problems = cJSON_CreateArray();
    set(d, path, json);
    cfg_result_t r = cfg_store_put(s, d, server ? CFG_BY_SERVER : CFG_BY_CONSOLE, problems, bits ? bits : &b);
    cJSON_Delete(d); cJSON_Delete(problems);
    return r;
}
static cfg_loaded_t restart(cfg_store_t *s) { close_store(s); return cfg_store_load(s, &io, &able); }
static void fresh(cfg_store_t *s) {
    set_file(0, NULL, 0); set_file(1, NULL, 0);
    assert(cfg_store_load(s, &io, &able) == CFG_EMPTY && cfg_store_first(s, base()) == CFG_OK);
}
#define SSID(s) txt((s).doc, "ssid")

static void test_store(void) {
    cfg_store_t s;
    uint32_t bits;
    char h[65], first[65];
    sha("abc", 3, h);
    assert(!strcmp(h, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
    fresh(&s);
    strcpy(first, s.rev);
    char *t = cfg_rules_text(s.doc);
    sha(t, strlen(t), h);
    assert(!strcmp(h, s.rev));                          // the revision is the hash of the text
    cJSON_free(t);
    assert(restart(&s) == CFG_LOADED && !strcmp(s.rev, first));
    // the same content writes nothing
    saves = 0;
    assert(change(&s, "channel", "6", true, &bits) == CFG_SAME && !bits && !saves && !s.trial);
    // local changes: at once, no trial, alternating files
    assert(change(&s, "ssid", "\"A\"", false, &bits) == CFG_OK && bits == CFG_HOTSPOT && !s.trial && saves == 1);
    assert(change(&s, "ssid", "\"B\"", false, NULL) == CFG_OK && restart(&s) == CFG_LOADED && !strcmp(SSID(s), "B"));
    // a new password alone: written, reported, the revision stays
    assert(change(&s, "esp32.wifi", "[{\"ssid\":\"W\",\"password\":\"secret-1\"}]", false, &bits) == CFG_OK && bits == CFG_UPLINKS);
    strcpy(h, s.rev);
    assert(change(&s, "esp32.wifi", "[{\"ssid\":\"W\",\"password\":\"secret-2\"}]", false, &bits) == CFG_OK && bits == CFG_UPLINKS && !strcmp(h, s.rev));
    assert(restart(&s) == CFG_LOADED && !strcmp(txt(s.pw, "W"), "secret-2") && !strcmp(h, s.rev));
    // refused, and not written: nothing changes
    assert(change(&s, "ssid", "\"\"", true, NULL) == CFG_REFUSED && !strcmp(h, s.rev));
    fail_save = 1;
    assert(change(&s, "ssid", "\"C\"", true, &bits) == CFG_NOT_WRITTEN && !bits && !s.trial && !strcmp(SSID(s), "B") && restart(&s) == CFG_LOADED && !strcmp(SSID(s), "B"));
    // the server's harmless change: no trial
    assert(change(&s, "location", "{\"lat\":1,\"lon\":2}", true, &bits) == CFG_OK && bits == CFG_OTHER && !s.trial);
    // trial, confirmed
    assert(change(&s, "ssid", "\"C\"", true, NULL) == CFG_OK && s.trial);
    fail_save = 1;
    assert(cfg_store_confirm(&s) == CFG_NOT_WRITTEN && s.trial && cfg_store_confirm(&s) == CFG_OK && !s.trial && cfg_store_confirm(&s) == CFG_SAME);
    assert(restart(&s) == CFG_LOADED && !strcmp(SSID(s), "C") && !s.trial);
    // trial, two changes, then undone: the state before the first one, passwords included
    strcpy(h, s.rev);
    assert(change(&s, "esp32.wifi", "[{\"ssid\":\"W\",\"password\":\"secret-3\"}]", true, NULL) == CFG_OK && s.trial);
    assert(change(&s, "ssid", "\"D\"", true, NULL) == CFG_OK && s.trial && change(&s, "location", "null", true, NULL) == CFG_OK && s.trial);
    assert(cfg_store_undo(&s, &bits) == CFG_OK && bits == (CFG_HOTSPOT | CFG_UPLINKS | CFG_OTHER) && !strcmp(SSID(s), "C") && !strcmp(txt(s.pw, "W"), "secret-2") && !strcmp(h, s.rev));
    assert(restart(&s) == CFG_LOADED && !strcmp(h, s.rev) && !strcmp(txt(s.pw, "W"), "secret-2"));
    // a restart in the trial undoes it
    assert(change(&s, "ssid", "\"D\"", true, NULL) == CFG_OK && restart(&s) == CFG_WENT_BACK && !strcmp(h, s.rev) && !s.trial && restart(&s) == CFG_LOADED && !strcmp(h, s.rev));
    // also when that can't be written
    assert(change(&s, "ssid", "\"D\"", true, NULL) == CFG_OK);
    fail_save = 1;
    assert(restart(&s) == CFG_WENT_BACK && !strcmp(h, s.rev));
    assert(change(&s, "ssid", "\"E\"", true, NULL) == CFG_OK && s.trial && restart(&s) == CFG_WENT_BACK && !strcmp(h, s.rev));     // the way back survived
    assert(change(&s, "ssid", "\"D\"", true, NULL) == CFG_OK);
    fail_save = 1;
    assert(cfg_store_undo(&s, &bits) == CFG_NOT_WRITTEN && !strcmp(h, s.rev) && change(&s, "ssid", "\"E\"", true, NULL) == CFG_OK && restart(&s) == CFG_WENT_BACK && !strcmp(h, s.rev));
    // a local change ends the trial and keeps what is there
    assert(change(&s, "ssid", "\"F\"", true, NULL) == CFG_OK && change(&s, "channel", "1", false, NULL) == CFG_OK && !s.trial && restart(&s) == CFG_LOADED && !strcmp(SSID(s), "F"));
    assert(cfg_store_undo(&s, &bits) == CFG_SAME);
    // over 64 KB
    char *big = malloc(70000);
    memset(big, 'x', 69999); big[0] = big[69998] = '"'; big[69999] = 0;
    cJSON *d = cJSON_Duplicate(s.doc, true), *p = cJSON_CreateArray();
    set(d, "x", big);
    assert(cfg_store_put(&s, d, CFG_BY_CONSOLE, p, &bits) == CFG_REFUSED && has(p, "The configuration is too large (at most 64 KB)") && restart(&s) == CFG_LOADED && !strcmp(SSID(s), "F"));
    free(big); cJSON_Delete(d); cJSON_Delete(p);
    // the counter runs over
    s.count = UINT32_MAX - 1;
    for (int i = 0; i < 5; i++) { char v[8]; sprintf(v, "%d", 2 + i); assert(change(&s, "channel", v, false, NULL) == CFG_OK); if (i > 1) assert(restart(&s) == CFG_LOADED); assert(cJSON_GetObjectItem(s.doc, "channel")->valueint == 2 + i); }
    close_store(&s);
    // a new board whose flash doesn't work still runs
    set_file(0, NULL, 0); set_file(1, NULL, 0);
    fail_save = 1;
    assert(cfg_store_load(&s, &io, &able) == CFG_EMPTY && cfg_store_first(&s, base()) == CFG_NOT_WRITTEN && !strcmp(SSID(s), "SegAP-0001") && strlen(s.rev) == 64);
    close_store(&s);
}

// Every kind of damage to the newest file: the other one counts, and never something else.
static void test_damage(void) {
    cfg_store_t s;
    fresh(&s);
    assert(change(&s, "ssid", "\"OLD\"", false, NULL) == CFG_OK && change(&s, "ssid", "\"NEW\"", false, NULL) == CFG_OK);
    int at = s.slot;
    size_t n = file[at].n;
    uint8_t *good = malloc(n);
    memcpy(good, file[at].d, n);
    for (size_t i = 0; i < n; i++) {                    // one bit somewhere, then cut there
        uint8_t *x = malloc(n);
        memcpy(x, good, n);
        x[i] ^= 1 << (i % 8);
        set_file(at, x, n);
        assert(restart(&s) == CFG_LOADED && !strcmp(SSID(s), "OLD"));
        set_file(at, good, i);
        assert(restart(&s) == CFG_LOADED && !strcmp(SSID(s), "OLD"));
        free(x);
    }
    set_file(at, good, n);
    set_file(!at, good, 10);
    assert(restart(&s) == CFG_LOADED && !strcmp(SSID(s), "NEW"));
    // on trial, and the way back is gone: keep what is there
    close_store(&s);
    fresh(&s);
    assert(change(&s, "ssid", "\"T\"", true, NULL) == CFG_OK);
    set_file(!s.slot, good, 5);
    assert(restart(&s) == CFG_LOADED && !strcmp(SSID(s), "T") && restart(&s) == CFG_LOADED && !strcmp(SSID(s), "T"));
    // both gone
    set_file(0, good, 5); set_file(1, good, 0);
    assert(restart(&s) == CFG_EMPTY);
    // a right CRC around something else
    cfg_file_t f = { .count = 9, .doc = "[1]", .pw = "{}", .doc_len = 3, .pw_len = 2 };
    uint8_t *e = cfg_file_encode(&f, &n);
    set_file(0, e, n);
    assert(cfg_store_load(&s, &io, &able) == CFG_EMPTY);
    free(e); free(good);
    set_file(0, NULL, 0); set_file(1, NULL, 0);
}

// ---------------------------------------------------------------- 0.3: several networks, boards with a job, ports, GPS, card
#define ON1(radios) "{\"id\":\"g2\",\"name\":\"Guest\",\"password\":\"other-pass-2\",\"gateway\":\"192.168.20.1\",\"dhcpStart\":\"192.168.20.100\",\"dhcpEnd\":\"192.168.20.200\",\"on\":" radios "}"
// A device with the boards u1 (gives internet), u2 and u3 (this device is their router), and a second network
static void rig(const char *path, const char *json, const char *path2, const char *json2, const char *want) {
    cJSON *d = base();
    set(d, "usbLinks", "[{\"id\":\"u1\",\"name\":\"XIAO\",\"serial\":\"0E5EA1000001\",\"internetSource\":true},"
        "{\"id\":\"u2\",\"name\":\"A\",\"serial\":\"0E5EA1000002\",\"mode\":\"PHONE_ROUTER\",\"gateway\":\"10.48.1.1\",\"peerIp\":\"10.48.1.2\"},"
        "{\"id\":\"u3\",\"name\":\"B\",\"serial\":\"0E5EA1000003\",\"mode\":\"PHONE_ROUTER\",\"gateway\":\"10.48.2.1\",\"peerIp\":\"10.48.2.2\"}]");
    set(d, "groups.1", ON1("[\"wifi:u2\"]"));
    if (path) set(d, path, json);
    if (path2) set(d, path2, json2);
    check_doc(d, want, path ? path : "the rig");
    cJSON_Delete(d);
}
static void on(const char *home, const char *guest, const char *want) { rig("groups.0.on", home, "groups.1.on", guest, want); }

static void test_on(void) {
    rig(NULL, NULL, NULL, NULL, NULL);
    on("[\"radio0\",\"wifi:u3\",\"halow:u3\",\"usbeth\"]", "[\"wifi:u2\",\"halow:u2\"]", NULL);
    on("[]", "[]", NULL);                                               // kept, on no radio
    on("[\"wifi:u9\",\"radio0\"]", "[\"halow:gone\"]", NULL);          // an old server has removed the link
    on("[\"wlan0\"]", "[]", "Home: 'wlan0' is not a radio or port of this device"); on("[\"wifi:\"]", "[]", "Home: 'wifi:' is not a radio or port of this device");
    on("[\"usb:u2\"]", "[]", "Home: 'usb:u2' is not a radio or port of this device"); on("[\"wifi:U2\"]", "[]", "Home: 'wifi:U2' is not a radio or port of this device");
    on("[\"wifi:u3\",\"wifi:u3\"]", "[]", "Home: Wi-Fi of B is named twice");
    on("[\"wifi:u2\"]", "[\"wifi:u2\"]", "Home and Guest are both on Wi-Fi of A: one radio or port carries one network");
    on("[\"usbeth\"]", "[\"usbeth\"]", "Home and Guest are both on the USB Ethernet adapter: one radio or port carries one network");
    on("[\"wifi:u1\"]", "[]", "Home: Wi-Fi of XIAO needs the USB link XIAO to get its internet from this device");
    on("[\"eth\"]", "[]", "Home: Ethernet is an uplink: take it out of the uplinks first");         // also by default
    rig("esp32.uplinks", "[\"wifi\"]", "groups.0.on", "[\"eth\"]", NULL);
    rig("groups.1.enabled", "false", "groups.0.on", "[\"wifi:u2\",\"radio0\"]", NULL);
    rig("groups.0.on", "[\"halow:u2\"]", "usbLinks.1.halow", "{\"mode\":\"off\"}", "Home: HaLow of A is switched off: choose \"Access point\" or \"Mesh gateway\" for it, or take it out");
    // names on the air
    rig("groups.1.ssid", "\"SegAP-0001\"", NULL, NULL, "Home and Guest have the same Wi-Fi name on different radios: give one of them its own");
    rig("groups.1.ssid", "\"SegAP-0001\"", "groups.1.on", "[\"usbeth\"]", NULL);
    rig("groups.1.ssid", "\"123456789012345678901234567890123\"", NULL, NULL, "Guest: Network name is longer than 32 bytes");
    rig("groups.1.ssid", "\"Office\"", "esp32.wifi", "[{\"ssid\":\"Office\",\"password\":\"\"}]", "The hotspot can't have the name of a Wi-Fi network this device joins (Office)");
    // who may what
    rig("groups.0.canReach", "[\"g2\",\"u2\"]", "groups.1.canReach", "[\"g1\"]", NULL); rig("groups.0.canReach", "[\"g3\"]", NULL, NULL, "Home: allowed to reach a network that no longer exists");
    rig("groups.0.uplink", "\"usb:u1\"", "groups.0.uplinkStrict", "true", NULL); rig("groups.0.uplink", "\"usb.u1\"", NULL, NULL, NULL); rig("groups.0.uplink", "\"wifi\"", NULL, NULL, NULL);
    rig("groups.0.uplink", "\"usb:u2\"", NULL, NULL, "Home: the USB link A is not an internet source"); rig("groups.0.uplink", "\"lte\"", NULL, NULL, "Home: 'lte' is not an uplink of this device");
    rig("groups.0.uplink", "\"usbeth\"", "groups.1.on", "[\"usbeth\"]", "Home: 'usbeth' is not an uplink of this device: a network is on it");
    rig("groups.1.devicesSeeEachOther", "false", NULL, NULL, "Guest: devices on Wi-Fi of A can always reach each other - switch \"Devices see each other\" on");
    rig("groups.1.devicesSeeEachOther", "false", "groups.1.on", "[\"usbeth\"]", NULL);
    rig("esp32.security", "\"wpa3\"", NULL, NULL, "Guest: RC32 boards can do WPA2 only: set security to WPA2 + WPA3, or take Wi-Fi of A out");
    rig("esp32.security", "\"wpa2wpa3\"", NULL, NULL, NULL);
    // what depends on the device
    able.isolate = true; one("groups.0.devicesSeeEachOther", "false", NULL); able = c6;
    able.radio_nets = 8; on("[\"radio0\"]", "[\"radio0\"]", NULL);
    rig("groups.1.on", "[\"radio0\"]", "esp32.security", "\"wpa2wpa3\"", "Several networks on the own radio need WPA2"); able = c6;
    able.board[3] = (cfg_board_t){ "0E5EA1000002", "XIAO", true };
    on("[]", "[\"halow:u2\"]", "Guest: A can't be an access point: XIAO has HaLow client only"); on("[]", "[\"wifi:u2\"]", NULL); able = c6;
    // what is allowed, but nobody would want
    cJSON *d = base(), *w = cJSON_CreateArray();
    set(d, "groups.0.on", "[\"wifi:u9\"]");
    cfg_rules_warn(d, w);
    assert(cJSON_GetArraySize(w) == 2 && has(w, "Home: the USB link of 'wifi:u9' no longer exists, so the network isn't on that board") && has(w, "Home is on no radio or port: choose one under \"Radios and ports\""));
    cJSON_Delete(d); cJSON_Delete(w);
}

static void test_5ghz(void) {
    two("bands", "[\"5g\"]", "channel5", "36", "The own radio (ESP32-C6) has 2.4 GHz only");
    able.chip[0] = 0; one("bands", "[\"5g\"]", "The own radio has 2.4 GHz only"); able = c6;
    one("channel5", "52", NULL); one("width5", "80", NULL);             // without effect, as in 0.2
    able = (cfg_ability_t){ .chip = "ESP32-C5", .band5 = true, .radio_nets = 1, .usb_main = true };
    one("bands", "[\"5g\"]", NULL); one("bands", "[\"2g\"]", NULL); one("band5", "true", NULL); one("bands", "[\"5g\",\"2g\"]", "The own radio serves one band at a time");
    two("bands", "[\"5g\"]", "channel5", "44", NULL); two("bands", "[\"5g\"]", "channel5", "100", "Channel 100 is reserved for radar: this device may not open a hotspot on it");
    two("bands", "[\"5g\"]", "channel5", "149", "Channels 149 to 165 (5.8 GHz) need a country: choose it first"); two("bands", "[\"5g\"]", "channel5", "37", "Channel 37 is not a 5 GHz channel");
    two("bands", "[\"5g\"]", "width5", "80", "5 GHz width must be 20 or 40"); two("bands", "[\"5g\"]", "width5", "40", NULL);
    cJSON *d = base();
    set(d, "bands", "[\"5g\"]"); set(d, "channel5", "149"); set(d, "esp32.country", "\"US\""); check_doc(d, NULL, "149 in the US");
    set(d, "esp32.country", "\"JP\""); check_doc(d, "Channel 149 is not allowed in JP", "149 in Japan"); set(d, "esp32.country", "\"AM\""); check_doc(d, "5 GHz is not allowed for a hotspot in AM", "Armenia");
    cJSON_Delete(d);
    able = c6;
    one("groups.0.shareSubnet", "true", NULL);
    able.no_routes = true;
    one("groups.0.shareSubnet", "true", "Home: this firmware can't share networks with the tailnet: switch \"Share with tailnet\" off");
    able = c6;
}

static void radio(const char *json, const char *want) { rig("profiles.0.radios", json, NULL, NULL, want); }
static void halow(int link, const char *json, const char *want) { char p[40]; snprintf(p, sizeof p, "usbLinks.%d.halow", link); rig(p, json, NULL, NULL, want); }
static void halow_on(const char *json, const char *want) { rig("groups.0.on", "[\"radio0\",\"halow:u2\"]", "usbLinks.1.halow", json, want); }

static void test_boards(void) {
    radio("{\"wifi:u2\":{\"channel\":3,\"txPower\":11,\"hidden\":true,\"maxClients\":4,\"on\":false},\"wifi:u9\":{\"channel\":99}}", NULL); radio("{\"wifi:u2\":null}", NULL); radio("null", NULL);
    radio("{\"halow:u2\":{}}", "Profile Default: 'halow:u2' is not a HaLow board's radio"); radio("{\"radio0\":{}}", "Profile Default: 'radio0' is not a HaLow board's radio");
    radio("{\"wifi:u2\":{\"channel\":12}}", "Profile Default: channel of Wi-Fi of A must be 1-11, or 0 for automatic"); radio("{\"wifi:u2\":{\"txPower\":12}}", "Profile Default: Transmit power 12 dBm isn't one of the choices");
    radio("{\"wifi:u2\":{\"maxClients\":11}}", "Profile Default: Max devices must be 1-10"); radio("{\"wifi:u2\":3}", "profiles[0].radios.wifi:u2 must be an object");
    radio("{\"wifi:u2\":{\"on\":1}}", "profiles[0].radios.wifi:u2.on must be true or false"); radio("[]", "profiles[0].radios must be an object");

    halow(0, "{\"mode\":\"sta\",\"ssid\":\"Field\",\"password\":\"field-pass\",\"bases\":[\"0E:5E:A1:00:00:77\"],\"region\":\"US\",\"channel\":12,\"bw\":8,\"txPower\":20,\"maxStations\":8}", NULL);
    halow(0, "{\"mode\":\"off\"}", NULL); halow(1, "{\"mode\":\"off\"}", NULL); halow(0, "{\"mode\":\"sta\",\"ssid\":\"Field\",\"open\":true}", NULL);
    halow(0, "{}", "XIAO: HaLow mode must be off, ap, sta, mesh_gw or mesh_point"); halow(0, "[]", "usbLinks[0].halow must be an object");
    halow(0, "{\"mode\":\"ap\",\"ssid\":\"F\",\"password\":\"field-pass\"}", "XIAO: as a HaLow access point the board gets its internet from this device: change the direction first");
    halow(1, "{\"mode\":\"sta\",\"ssid\":\"F\",\"password\":\"field-pass\"}", "A: as a HaLow client the board gives internet to this device: change the direction first");
    halow(1, "{\"mode\":\"mesh_point\",\"ssid\":\"F\",\"password\":\"field-pass\"}", "A: as a HaLow mesh point the board gives internet to this device: change the direction first");
    halow(0, "{\"mode\":\"sta\",\"password\":\"field-pass\"}", "XIAO: HaLow name: Network name is empty"); halow(0, "{\"mode\":\"sta\",\"ssid\":\"F\",\"password\":\"short\"}", "XIAO: HaLow password: Password must be at least 8 characters");
    halow(0, "{\"mode\":\"sta\",\"ssid\":\"F\"}", "XIAO: HaLow password is missing: type it, or switch \"open network\" on"); halow(0, "{\"mode\":\"sta\",\"ssid\":\"F\",\"password\":\"" MASK "\"}", "XIAO: HaLow password is missing: type it, or switch \"open network\" on");
    halow(0, "{\"mode\":\"off\",\"region\":\"us\"}", "XIAO: HaLow region must be two capital letters"); halow(0, "{\"mode\":\"off\",\"bw\":3}", "XIAO: HaLow width must be 1, 2, 4 or 8 MHz");
    halow(0, "{\"mode\":\"off\",\"channel\":256}", "XIAO: HaLow channel must be 1-255, or 0 for automatic"); halow(0, "{\"mode\":\"off\",\"txPower\":31}", "XIAO: HaLow power must be 1-30 dBm, or 0 to leave it");
    halow(0, "{\"mode\":\"off\",\"maxStations\":9}", "XIAO: HaLow devices must be 1-8, or 0 to leave it"); halow(0, "{\"mode\":\"off\",\"bases\":[\"x\"]}", "XIAO: 'x' is not a HaLow address (BSSID)");
    halow(0, "{\"mode\":\"off\",\"bases\":[\"1\",\"2\",\"3\",\"4\",\"5\"]}", "XIAO: at most 4 HaLow addresses (BSSID)");
    // name and password come from the network that is there
    halow_on("{\"mode\":\"ap\"}", NULL); halow_on("{\"mode\":\"mesh_gw\",\"ssid\":\"M\"}", NULL); halow(1, "{\"mode\":\"ap\"}", NULL);
    halow(1, "{\"mode\":\"ap\",\"ssid\":\"Alone\",\"password\":\"alone-pass\"}", NULL);
#define MESH(mode, name) "{\"mode\":\"" mode "\",\"ssid\":\"" name "\",\"password\":\"mesh-pass\"}"
    rig("usbLinks.1.halow", MESH("mesh_gw", "M"), "usbLinks.2.halow", MESH("mesh_gw", "M"), "A and B are gateways of the same mesh: give them different mesh names");
    rig("usbLinks.1.halow", MESH("mesh_gw", "M"), "usbLinks.2.halow", MESH("mesh_gw", "N"), NULL);
    rig("usbLinks.0.halow", MESH("mesh_point", "M"), "usbLinks.2.halow", MESH("mesh_gw", "M"), "XIAO and B are gateway and point of the same mesh: that is a loop, use another mesh name");
    one("esp32.halowRegion", "\"US\"", NULL); one("esp32.halowRegion", "\"USA\"", "HaLow region must be two capital letters");

    // fixed addresses
#define LEASE(ip) "[{\"mac\":\"0e:5e:a1:00:00:02\",\"groupId\":\"g1\",\"ip\":\"" ip "\",\"label\":\"Printer\"}]"
    one("staticLeases", LEASE("192.168.4.20"), NULL); one("staticLeases", LEASE("192.168.4.120"), NULL); one("staticLeases", LEASE("192.168.4"), "Fixed IP for 0e:5e:a1:00:00:02: '192.168.4' is not valid");
    one("staticLeases", LEASE("192.168.5.20"), "Fixed IP 192.168.5.20 is outside Home (192.168.4.0/24)"); one("staticLeases", LEASE("192.168.4.1"), "Fixed IP 192.168.4.1 is the gateway of Home");
    one("staticLeases", LEASE("192.168.4.255"), "Fixed IP 192.168.4.255 is outside Home (192.168.4.0/24)");
    one("staticLeases", "[{\"mac\":\"0e:5e:a1:00:00:02\",\"groupId\":\"g1\",\"ip\":\"192.168.4.20\"},{\"mac\":\"0E-5E-A1-00-00-02\",\"groupId\":\"g1\",\"ip\":\"192.168.4.20\"}]", "Fixed IP 192.168.4.20 is used twice");
    one("staticLeases", "[{\"mac\":\"0e:5e:a1:00:00:02\",\"groupId\":\"g1\",\"ip\":\"192.168.4.20\"},{\"mac\":\"0E-5E-A1-00-00-02\",\"groupId\":\"g1\",\"ip\":\"192.168.4.21\"}]", "Device 0e:5e:a1:00:00:02 has more than one fixed IP");
    rig("staticLeases", LEASE("192.168.4.20"), "groups.0.on", "[\"wifi:u3\"]", "Fixed IP for 0e:5e:a1:00:00:02: Home is only on HaLow boards now, which can't give fixed IPs");
    rig("staticLeases", LEASE("192.168.4.20"), "groups.0.on", "[\"wifi:u3\",\"usbeth\"]", NULL); rig("staticLeases", LEASE("192.168.4.20"), "groups.0.on", "[]", NULL);
}

static void test_esp(void) {
    rig("esp32.uplinks", "[\"usb:u1\",\"wifi\",\"usbeth\",\"usb\"]", NULL, NULL, NULL); rig("esp32.uplinks", "[\"usb:u1\",\"usb.u1\"]", NULL, NULL, "Uplinks: usb.u1 is named twice");
    rig("esp32.uplinks", "[\"usb:u2\"]", NULL, NULL, "Uplinks: the USB link A is not an internet source"); rig("esp32.uplinks", "[\"usb:u9\"]", NULL, NULL, "Uplinks: 'usb:u9' is not an uplink of this device");
    one("esp32.uplinkFailbackS", "0", NULL); one("esp32.uplinkFailbackS", "3601", "Uplinks: the time before going back must be 0-3600 seconds");
    one("esp32.uplinkCheck", "{\"wifi\":\"gateway\",\"usb:gone\":\"internet\"}", NULL); one("esp32.uplinkCheck", "{\"wifi\":\"ping\"}", "Uplinks: the check for wifi must be internet or gateway");
    one("esp32.uplinkCheck", "{\"lte\":\"gateway\"}", "Uplinks: 'lte' is not an uplink of this device");
    one("esp32.uplinkProbe", "{\"hosts\":[\"9.9.9.9\"],\"everyS\":2,\"failN\":10,\"okN\":1}", NULL); one("esp32.uplinkProbe", "{\"hosts\":[\"192.168.1.1\"]}", "Uplinks: '192.168.1.1' is not a public address");
    const char *no[] = { "100.64.1.1", "127.0.0.1", "169.254.1.1", "224.0.0.1", "0.1.1.1", "dns.example" };
    for (size_t i = 0; i < sizeof no / sizeof *no; i++) { char v[60], w[80]; snprintf(v, sizeof v, "{\"hosts\":[\"%s\"]}", no[i]); snprintf(w, sizeof w, "Uplinks: '%s' is not a public address", no[i]); one("esp32.uplinkProbe", v, w); }
    one("esp32.uplinkProbe", "{\"hosts\":[\"1.1.1.1\",\"9.9.9.9\",\"8.8.8.8\"]}", "Uplinks: at most 2 addresses for the internet check"); one("esp32.uplinkProbe", "{\"everyS\":1}", "Uplinks: everyS must be 2-10");
    one("esp32.uplinkProbe", "{\"failN\":11}", "Uplinks: failN must be 1-10"); one("esp32.uplinkProbe", "{\"okN\":0}", "Uplinks: okN must be 1-10");

    one("esp32.eth", "{\"module\":\"w5500\"}", NULL); one("esp32.eth", "{\"module\":\"auto\",\"pins\":{\"sclk\":4,\"int\":-1}}", NULL); one("esp32.eth", "{\"module\":\"enc28j60\"}", "Ethernet: 'enc28j60' is not a module this device knows");
    one("esp32.eth", "{\"module\":\"w5500\",\"pins\":{\"cs\":24}}", "Ethernet: GPIO24 can't be used: it belongs to the main USB port"); one("esp32.eth", "{\"module\":\"w5500\",\"pins\":{\"cs\":99}}", "Ethernet: GPIO99 can't be used: there is no such pin");
    one("esp32.eth", "{\"module\":\"w5500\",\"pins\":{\"cs\":20}}", "GPIO20 is used by Ethernet and Ethernet"); one("esp32.eth", "{\"module\":\"w5500\",\"pins\":{\"cs\":-1}}", "Ethernet: the module needs a pin for cs");
    one("esp32.eth", "{\"module\":\"none\",\"pins\":{\"cs\":24}}", NULL);
    two("esp32.eth", "{\"module\":\"w5500\"}", "esp32.gps", "{\"mode\":\"uart\",\"rx\":22}", "GPIO22 is used by Ethernet and GPS"); two("esp32.storage", "{\"enabled\":true}", "esp32.gps", "{\"mode\":\"uart\",\"rx\":32,\"tx\":44}", "GPIO44 is used by SD card and GPS");
#define FIXED "{\"ip\":\"192.168.1.9\",\"prefix\":24,\"gateway\":\"192.168.1.1\",\"dns1\":\"9.9.9.9\"}"
    one("esp32.eth", "{\"address\":" FIXED "}", NULL); one("esp32.eth", "{\"address\":null}", NULL); one("esp32.eth", "{\"address\":{\"ip\":\"x\",\"gateway\":\"192.168.1.1\"}}", "Ethernet: IP address is not a valid IPv4 address");
    one("esp32.eth", "{\"address\":{\"ip\":\"192.168.1.9\",\"gateway\":\"192.168.2.1\"}}", "Ethernet: Gateway must be inside 192.168.1.0/24"); one("esp32.eth", "{\"address\":{\"ip\":\"192.168.4.9\",\"gateway\":\"192.168.4.1\"}}", "Ethernet: subnet 192.168.4.0/24 overlaps Home");
    one("esp32.eth", "{\"address\":{\"ip\":\"192.168.1.9\",\"prefix\":31,\"gateway\":\"192.168.1.1\"}}", "Ethernet: Prefix must be between /8 and /30"); one("esp32.eth", "{\"address\":{\"ip\":\"192.168.1.1\",\"gateway\":\"192.168.1.1\"}}", "Ethernet: Gateway can't be this device's own address");
    one("esp32.eth", "{\"address\":{\"ip\":\"192.168.1.0\",\"gateway\":\"192.168.1.1\"}}", "Ethernet: IP address can't be the network or broadcast address"); one("esp32.eth", "{\"address\":{\"ip\":\"192.168.1.9\",\"gateway\":\"x\",\"dns2\":\"y\"}}", "Ethernet: DNS 2 is not a valid IPv4 address");
    two("esp32.uplinks", "[\"wifi\"]", "esp32.eth", "{\"address\":{\"ip\":\"x\"}}", NULL);      // counts only as WAN
    one("esp32.usbeth", "{\"mac\":\"0e:5e:a1:00:00:10\"}", NULL); one("esp32.usbeth", "{\"mac\":\"x\"}", "USB Ethernet: 'x' is not a MAC address");
    one("esp32.usbPort", "{\"use\":\"boards\"}", NULL); one("esp32.usbPort", "{\"use\":\"host\"}", "USB port: use must be console, boards or network");
    one("esp32.uplinks", "[\"usbport\"]", "USB port: the uplinks need it as a network port"); one("groups.0.on", "[\"usbport\"]", "USB port: Home needs it as a network port");
    two("esp32.usbPort", "{\"use\":\"network\"}", "groups.0.on", "[\"radio0\",\"usbport\"]", NULL);
    able.usb_main = false; one("esp32.usbPort", "{\"use\":\"boards\"}", "USB port: this device's connector can't do that"); one("esp32.usbPort", "{\"use\":\"console\"}", NULL); able = c6;

    one("esp32.gps", "{\"mode\":\"auto\",\"baud\":9600,\"precisionM\":100,\"prefer\":\"fixed\"}", NULL); one("esp32.gps", "{\"mode\":\"usb\"}", "GPS: mode must be off, auto or uart");
    one("esp32.gps", "{\"mode\":\"uart\"}", "GPS: choose the pin that the receiver's TX line is on (rx)"); one("esp32.gps", "{\"mode\":\"uart\",\"rx\":24}", "GPS: GPIO24 can't be used: it belongs to the main USB port");
    one("esp32.gps", "{\"baud\":1234}", "GPS: 1234 is not a bit rate a receiver uses"); one("esp32.gps", "{\"precisionM\":50}", "GPS: precision must be 0, 100 or 1000 m"); one("esp32.gps", "{\"prefer\":\"x\"}", "GPS: prefer must be gps or fixed");
    one("esp32.storage", "{\"enabled\":true,\"logDays\":365}", NULL); one("esp32.storage", "{\"logDays\":0}", "SD card: days must be 1-365"); one("esp32.storage", "{\"track\":\"x\"}", "esp32.storage.track must be true or false");
}

// MQTT, Home Assistant, the rtl433 app's part (CONFIG.md 5)
static void test_mqtt(void) {
    one("esp32.mqtt", "{\"enabled\":true,\"host\":\"broker.example\",\"port\":8883,\"tls\":true,\"username\":\"ha\",\"password\":\"pw\",\"clientId\":\"p4\","
        "\"topic\":\"home/segap\",\"discovery\":false,\"discoveryPrefix\":\"ha\",\"location\":true,\"commands\":true}", NULL);
    one("esp32.mqtt", "{\"commands\":\"on\"}", "esp32.mqtt.commands must be true or false");
    one("esp32.mqtt", "{\"enabled\":false}", NULL); one("esp32.mqtt", "{\"enabled\":true}", "MQTT: type the broker's name or address");
    one("esp32.mqtt", "{\"host\":\"10.0.0.5\"}", NULL); one("esp32.mqtt", "{\"host\":\"mqtt_1.lan\"}", NULL);
    one("esp32.mqtt", "{\"host\":\"bad name\"}", "MQTT: 'bad name' is not a name or an address"); one("esp32.mqtt", "{\"host\":\"a..b\"}", "MQTT: 'a..b' is not a name or an address");
    one("esp32.mqtt", "{\"host\":\"" "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" "\"}", "MQTT: the broker's name is longer than 64 characters");
    one("esp32.mqtt", "{\"port\":65536}", "MQTT: port must be 0-65535"); one("esp32.mqtt", "{\"port\":-1}", "MQTT: port must be 0-65535");
    one("esp32.mqtt", "{\"port\":1.5}", "esp32.mqtt.port must be a whole number"); one("esp32.mqtt", "{\"tls\":1}", "esp32.mqtt.tls must be true or false");
    one("esp32.mqtt", "{\"username\":\"" "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" "\"}", "MQTT: the user name is longer than 64 characters");
    one("esp32.mqtt", "{\"password\":\"" "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" "\"}", "MQTT: the password is longer than 64 characters");
    one("esp32.mqtt", "{\"password\":\"" MASK "\"}", "MQTT: type the password");
    one("esp32.mqtt", "{\"clientId\":\"" "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" "\"}", "MQTT: the client id is longer than 64 characters");
    const char *topics[] = { "\"\"", "\"/segap\"", "\"segap/\"", "\"a/#\"", "\"a+b\"", "\"a b\"" };
    for (size_t i = 0; i < sizeof topics / sizeof *topics; i++) {
        char v[80];
        snprintf(v, sizeof v, "{\"topic\":%s}", topics[i]);
        one("esp32.mqtt", v, "MQTT: the topic must be 1-64 letters, digits, - _ or /, and can't begin or end with /");
        snprintf(v, sizeof v, "{\"discoveryPrefix\":%s}", topics[i]);
        one("esp32.mqtt", v, "MQTT: the discovery prefix must be 1-32 letters, digits, - _ or /, and can't begin or end with /");
    }
    one("esp32.mqtt", "{\"topic\":\"a/b-c_D9\"}", NULL);
    one("esp32.rtl433", "{\"mqtt\":{\"events\":false,\"undecoded\":true,\"discovery\":false,\"minSeen\":10,\"maxDevices\":200}}", NULL);
    one("esp32.rtl433", "{\"mqtt\":{\"minSeen\":0}}", "MQTT: minSeen must be 1-10"); one("esp32.rtl433", "{\"mqtt\":{\"maxDevices\":201}}", "MQTT: maxDevices must be 1-200");
    one("esp32.rtl433", "{\"mqtt\":{\"events\":\"yes\"}}", "esp32.rtl433.mqtt.events must be true or false"); one("esp32.rtl433", "{\"other\":1}", NULL);    // kept

    // what a change touches: MQTT goes on trial
    assert(diff(NULL, NULL, "esp32.mqtt", "{\"enabled\":true,\"host\":\"b\"}") == CFG_MQTT && diff(NULL, NULL, "esp32.mqtt", "{\"enabled\":false}") == CFG_OTHER);
    assert(diff(NULL, NULL, "esp32.mqtt", "{\"commands\":true}") == CFG_MQTT && diff(NULL, NULL, "esp32.mqtt", "{\"commands\":false}") == CFG_OTHER);
    assert(diff(NULL, NULL, "esp32.rtl433", "{\"mqtt\":{\"minSeen\":3}}") == CFG_MQTT && diff(NULL, NULL, "esp32.rtl433", "{\"mqtt\":{\"minSeen\":2}}") == CFG_OTHER);
    assert((CFG_TRIAL & CFG_MQTT) && !(CFG_TRIAL & CFG_OTHER));

    // the broker's password lives in the private part, the document keeps the mask; the mask or nothing keeps it
    cJSON *d = base(), *pw, *pw2, *pw3;
    set(d, "esp32.mqtt", "{\"enabled\":true,\"host\":\"b\",\"password\":\"broker-secret\"}");
    cJSON *x = cfg_rules_prepare(d, NULL, NULL, &pw);
    assert(!strcmp(txt(cJSON_GetObjectItem(cJSON_GetObjectItem(x, "esp32"), "mqtt"), "password"), MASK) && !strcmp(txt(pw, CFG_PW_MQTT), "broker-secret"));
    char *t = cfg_rules_text(x);
    assert(!strstr(t, "broker-secret"));
    cJSON_free(t);
    cJSON *y = cfg_rules_prepare(x, x, pw, &pw2);          // sent back with the mask
    assert(!strcmp(txt(pw2, CFG_PW_MQTT), "broker-secret") && !cfg_rules_diff(x, y) && !cfg_rules_diff_pw(pw, pw2));
    set(y, "esp32.mqtt.password", "\"new-secret\"");
    cJSON *z = cfg_rules_prepare(y, x, pw, &pw3);
    assert(!strcmp(txt(pw3, CFG_PW_MQTT), "new-secret") && cfg_rules_diff_pw(pw, pw3) == CFG_MQTT && !cfg_rules_diff(x, z));
    cJSON_Delete(z); cJSON_Delete(pw3);
    set(y, "esp32.mqtt.host", "\"other.broker\"");        // another broker with the mask: its password must be typed
    set(y, "esp32.mqtt.password", "\"" MASK "\"");
    z = cfg_rules_prepare(y, x, pw, &pw3);
    cJSON *problems = cJSON_CreateArray(), *later = cJSON_CreateObject();
    cfg_rules_check(z, pw3, &able, problems, later);
    assert(!cJSON_GetObjectItem(pw3, CFG_PW_MQTT) && has(problems, "MQTT: type the password"));
    cJSON_Delete(problems); cJSON_Delete(later); cJSON_Delete(z); cJSON_Delete(pw3);
    set(y, "esp32.mqtt.password", "\"other-secret\"");      // typed: fine
    z = cfg_rules_prepare(y, x, pw, &pw3);
    assert(!strcmp(txt(pw3, CFG_PW_MQTT), "other-secret"));
    cJSON_Delete(z); cJSON_Delete(pw3);
    set(y, "esp32.mqtt.host", "\"b\"");
    set(y, "esp32.mqtt.password", "\"\"");                // none
    z = cfg_rules_prepare(y, x, pw, &pw3);
    assert(!cJSON_GetObjectItem(pw3, CFG_PW_MQTT) && !strcmp(txt(cJSON_GetObjectItem(cJSON_GetObjectItem(z, "esp32"), "mqtt"), "password"), ""));
    cJSON *shown = cJSON_Duplicate(d, true);
    cfg_rules_mask(shown);
    assert(!strcmp(txt(cJSON_GetObjectItem(cJSON_GetObjectItem(shown, "esp32"), "mqtt"), "password"), MASK));
    cJSON_Delete(shown); cJSON_Delete(z); cJSON_Delete(pw3); cJSON_Delete(y); cJSON_Delete(pw2); cJSON_Delete(x); cJSON_Delete(pw); cJSON_Delete(d);

    // a warning: a position that can't be shared
    cJSON *w = cJSON_CreateArray();
    d = base();
    set(d, "esp32.mqtt", "{\"enabled\":true,\"host\":\"b\",\"location\":true}");
    set(d, "esp32.gps", "{\"share\":false}");
    cfg_rules_warn(d, w);
    assert(has(w, "MQTT: the position isn't published while \"Share my position\" is off"));
    cJSON_Delete(w); cJSON_Delete(d);
}

// Updates (CONFIG.md 5, esp32.update): no trial, they change nothing on the air
static void test_update(void) {
    one("esp32.update", "{\"auto\":\"github\",\"checkH\":168,\"window\":{\"from\":\"23:30\",\"to\":\"05:00\"},\"pre\":true}", NULL);
    one("esp32.update", "{\"auto\":\"server\",\"window\":null}", NULL); one("esp32.update", "{\"auto\":\"always\"}", "Updates: auto must be off, github or server");
    one("esp32.update", "{\"checkH\":0}", "Updates: checkH must be 1-168 hours"); one("esp32.update", "{\"window\":{\"from\":\"2:00\",\"to\":\"04:00\"}}", "Updates: the window needs from and to as times like 02:00");
    one("esp32.update", "{\"window\":{\"from\":\"24:00\",\"to\":\"04:00\"}}", "Updates: the window needs from and to as times like 02:00");
    one("esp32.update", "{\"window\":{\"from\":\"04:00\"}}", "Updates: the window needs from and to as times like 02:00");
    one("esp32.update", "{\"window\":{\"from\":\"04:00\",\"to\":\"04:00\"}}", "Updates: the window's from and to can't be the same");
    one("esp32.update", "{\"window\":\"night\"}", "esp32.update.window must be an object");
    able.no_releases = true; one("esp32.update", "{\"auto\":\"github\"}", "Updates: this firmware has no releases to install by itself"); one("esp32.update", "{\"auto\":\"server\"}", NULL); able = c6;
    assert(cfg_rules_clock("00:00") == 0 && cfg_rules_clock("23:59") == 1439 && cfg_rules_clock("12:60") == -1 && cfg_rules_clock("1:00") == -1 && cfg_rules_clock("12:3a") == -1 && cfg_rules_clock(NULL) == -1);
    assert(diff(NULL, NULL, "esp32.update", "{\"auto\":\"github\"}") == CFG_OTHER);
}

// The example of the design (2.6) in full: one network everywhere, one on a camera board only
#define NEW_LINK(id, name, serial, net, halow) "{\"id\":\"" id "\",\"name\":\"" name "\",\"serial\":\"" serial "\",\"mode\":\"PHONE_ROUTER\",\"gateway\":\"10.48." net ".1\"," \
    "\"peerIp\":\"10.48." net ".2\",\"prefix\":24,\"shareBoard\":true,\"tailscale\":true,\"halow\":" halow "}"
static const char example[] = "{\"ssid\":\"SegAP\",\"activeProfile\":\"p1\",\"channel\":1,"
    "\"groups\":[{\"id\":\"g1\",\"name\":\"Home\",\"password\":\"" PW "\",\"enabled\":true,\"gateway\":\"10.192.8.1\",\"prefix\":24,\"dhcpStart\":\"10.192.8.100\",\"dhcpEnd\":\"10.192.8.199\","
    "\"on\":[\"radio0\",\"wifi:u2\",\"wifi:u3\",\"halow:u2\",\"halow:u3\"],\"tailscale\":true,\"shareSubnet\":true,\"canReach\":[\"g2\"],\"uplink\":\"usb:u1\",\"uplinkStrict\":true},"
    "{\"id\":\"g2\",\"name\":\"Cameras\",\"password\":\"test-pass-2\",\"enabled\":true,\"gateway\":\"10.192.9.1\",\"prefix\":24,\"dhcpStart\":\"10.192.9.100\",\"dhcpEnd\":\"10.192.9.199\","
    "\"on\":[\"halow:u4\"],\"internet\":false,\"canReach\":[]}],"
    "\"staticLeases\":[{\"mac\":\"0e:5e:a1:00:00:09\",\"groupId\":\"g1\",\"ip\":\"10.192.8.20\"}],"
    "\"profiles\":[{\"id\":\"p1\",\"name\":\"Default\",\"ssid\":\"SegAP\",\"channel\":1,\"radios\":{\"wifi:u2\":{\"channel\":3},\"wifi:u3\":{\"channel\":9}}},"
    "{\"id\":\"p2\",\"name\":\"Travel\",\"ssid\":\"Road\",\"channel\":11}],"
    "\"usbLinks\":[{\"id\":\"u1\",\"name\":\"XIAO\",\"serial\":\"0E5EA1000001\",\"mode\":\"RC32_ROUTER\",\"internetSource\":true,"
    "\"halow\":{\"mode\":\"sta\",\"ssid\":\"Field\",\"password\":\"field-pass\",\"bases\":[\"0E:5E:A1:00:00:77\"]}},"
    NEW_LINK("u2", "RC32 A", "0E5EA1000002", "1", "{\"mode\":\"ap\"}") "," NEW_LINK("u3", "RC32 B", "0E5EA1000003", "2", "{\"mode\":\"ap\"}") ","
    NEW_LINK("u4", "RC32 C", "0E5EA1000004", "3", "{\"mode\":\"mesh_gw\",\"password\":\"mesh-pass-1\"}") "],"
    "\"esp32\":{\"halowRegion\":\"US\",\"uplinks\":[\"usb:u1\",\"wifi\",\"usbeth\"],\"wifi\":[{\"ssid\":\"Office\",\"password\":\"secret-1\"}],"
    "\"usbPort\":{\"use\":\"boards\"},\"gps\":{\"mode\":\"off\"},\"storage\":{\"enabled\":true}}}";
#define HALOW(id) CFG_PW_HALOW id
static cfg_result_t put_doc(cfg_store_t *s, const cJSON *d, cfg_by_t by, cJSON *problems) { uint32_t bits; return cfg_store_put(s, d, by, problems, &bits); }

static void test_example(void) {
    cfg_store_t s;
    uint32_t bits;
    cJSON *d = J(example), *p = cJSON_CreateArray();
    fresh(&s);
    assert(cfg_store_put(&s, d, CFG_BY_SERVER, p, &bits) == CFG_OK && bits == (CFG_HOTSPOT | CFG_UPLINKS | CFG_USB | CFG_PORTS | CFG_STORAGE | CFG_OTHER) && s.trial && cfg_store_confirm(&s) == CFG_OK);
    strcpy(s.running, "boards");                        // as after the restart
    assert(!cJSON_GetArraySize(s.later) && !strcmp(txt(at(s.doc, "groups", 1), "ssid"), "SegAP Cameras") && !strcmp(txt(at(s.doc, "groups", 0), "ssid"), "(none)"));
    // passwords of boards are kept apart and masked
    char *t = cfg_rules_text(s.doc);
    assert(!strstr(t, "field-pass") && !strstr(t, "mesh-pass") && !strstr(t, "secret-1") && !strcmp(txt(s.pw, HALOW("u1")), "field-pass") && !strcmp(txt(s.pw, HALOW("u4")), "mesh-pass-1"));
    cJSON_free(t);
    assert(change(&s, "usbLinks.0.halow.password", "\"field-pass-2\"", true, &bits) == CFG_OK && bits == CFG_USB && s.trial && !strcmp(txt(s.pw, HALOW("u1")), "field-pass-2"));
    assert(cfg_store_undo(&s, &bits) == CFG_OK && bits == CFG_USB && !strcmp(txt(s.pw, HALOW("u1")), "field-pass"));
    assert(change(&s, "location", "null", false, NULL) == CFG_OK && !strcmp(txt(s.pw, HALOW("u1")), "field-pass"));       // the mask means "as it is"
    cJSON *shown = cJSON_Duplicate(s.doc, true);
    set(shown, "usbLinks.0.halow.password", "\"typed-pass\"");
    cfg_rules_mask(shown);
    assert(!strcmp(txt(cJSON_GetObjectItem(at(shown, "usbLinks", 0), "halow"), "password"), MASK));
    cJSON_Delete(shown);
    // which part a change touches
    const struct { const char *path, *json; uint32_t bits; } diffs[] = { { "groups.0.on", "[\"halow:u3\",\"halow:u2\",\"wifi:u3\",\"wifi:u2\",\"radio0\"]", CFG_OTHER }, { "groups.0.on", "[\"radio0\"]", CFG_HOTSPOT },
        { "groups.1.ssid", "\"Cams\"", CFG_HOTSPOT }, { "groups.0.uplinkStrict", "false", CFG_HOTSPOT }, { "groups.0.shareSubnet", "false", CFG_HOTSPOT }, { "staticLeases", "[]", CFG_HOTSPOT },
        { "staticLeases.0.label", "\"Printer\"", CFG_OTHER }, { "profiles.0.radios.wifi:u2.channel", "5", CFG_USB }, { "profiles.0.radios.wifi:u2.on", "true", CFG_OTHER }, { "profiles.1.radios", "{\"wifi:u2\":{\"channel\":5}}", CFG_OTHER },
        { "usbLinks.1.halow", "null", CFG_USB }, { "usbLinks.1.shareBoard", "false", CFG_USB }, { "usbLinks.1.halow.channel", "0", CFG_OTHER }, { "esp32.halowRegion", "\"EU\"", CFG_USB }, { "esp32.uplinkFailbackS", "10", CFG_UPLINKS },
        { "esp32.uplinkCheck", "{\"wifi\":\"gateway\"}", CFG_UPLINKS }, { "esp32.uplinkProbe", "{\"everyS\":4}", CFG_UPLINKS }, { "esp32.uplinkProbe", "{\"everyS\":5}", CFG_OTHER }, { "esp32.eth", "{\"module\":\"auto\"}", CFG_PORTS },
        { "esp32.usbeth", "{\"mac\":\"0e:5e:a1:00:00:10\"}", CFG_PORTS }, { "esp32.usbPort.offerGateway", "false", CFG_PORTS }, { "esp32.gps.share", "false", CFG_GPS }, { "esp32.storage.logDays", "31", CFG_STORAGE }, { "channel5", "44", CFG_OTHER } };
    for (size_t i = 0; i < sizeof diffs / sizeof *diffs; i++) {
        cJSON *x = cJSON_Duplicate(s.doc, true);
        set(x, diffs[i].path, diffs[i].json);
        uint32_t got = cfg_rules_diff(s.doc, x);
        if (got != diffs[i].bits) { printf("%s = %s: %x\n", diffs[i].path, diffs[i].json, got); abort(); }
        cJSON_Delete(x);
    }
    // a link goes: uplinks named after it go too, networks keep the name of its radio
    cJSON *x = cJSON_Duplicate(s.doc, true);
    cJSON_DeleteItemFromArray(cJSON_GetObjectItem(x, "usbLinks"), 0);
    cJSON_DeleteItemFromArray(cJSON_GetObjectItem(x, "usbLinks"), 0);
    cJSON_Delete(p);
    p = cJSON_CreateArray();
    assert(put_doc(&s, x, CFG_BY_SERVER, p) == CFG_OK && !cJSON_GetArraySize(p) && cJSON_GetArraySize(cJSON_GetObjectItem(at(s.doc, "groups", 0), "on")) == 5);
    const cJSON *up = cJSON_GetObjectItem(cJSON_GetObjectItem(s.doc, "esp32"), "uplinks");
    assert(cJSON_GetArraySize(up) == 2 && !strcmp(cJSON_GetArrayItem(up, 0)->valuestring, "wifi") && !strcmp(txt(at(s.doc, "groups", 0), "uplink"), "auto") && !cJSON_GetObjectItemCaseSensitive(s.pw, HALOW("u1")));
    cJSON_Delete(x);
    close_store(&s);
    fresh(&s);
    set(d, "esp32.uplinks", "[\"usb:u1\"]");
    assert(put_doc(&s, d, CFG_BY_CONSOLE, p) == CFG_OK && change(&s, "usbLinks", "[]", false, NULL) == CFG_OK);
    up = cJSON_GetObjectItem(cJSON_GetObjectItem(s.doc, "esp32"), "uplinks");
    assert(cJSON_GetArraySize(up) == 1 && !strcmp(cJSON_GetArrayItem(up, 0)->valuestring, "usb"));
    cJSON_Delete(d); cJSON_Delete(p);
    close_store(&s);
}

// Names are filled in once and stay
static void test_names(void) {
    cfg_store_t s;
    fresh(&s);
    assert(change(&s, "usbLinks", "[" W1 "," W2 "]", false, NULL) == CFG_OK);
    assert(change(&s, "groups.1", ON1("[\"wifi:u1\"]"), false, NULL) == CFG_OK && !strcmp(txt(at(s.doc, "groups", 1), "ssid"), "SegAP-0001 Guest") && !cJSON_GetObjectItem(at(s.doc, "groups", 0), "ssid"));
    // the other one is off, on, moved, deleted
    assert(change(&s, "groups.0.enabled", "false", false, NULL) == CFG_OK && change(&s, "groups.0.enabled", "true", false, NULL) == CFG_OK && change(&s, "groups.1.on", "[\"wifi:u2\"]", false, NULL) == CFG_OK);
    cJSON *d = cJSON_Duplicate(s.doc, true), *p = cJSON_CreateArray();
    cJSON_DeleteItemFromArray(cJSON_GetObjectItem(d, "groups"), 0);
    assert(put_doc(&s, d, CFG_BY_PAGE, p) == CFG_OK && !strcmp(txt(at(s.doc, "groups", 0), "ssid"), "SegAP-0001 Guest"));
    close_store(&s);
    // also beside one that is switched off; not on a port, not on the same radio, not without "on"
    fresh(&s);
    assert(change(&s, "usbLinks", "[" W1 "," W2 "]", false, NULL) == CFG_OK);
    assert(change(&s, "groups.1", ON1("[\"usbeth\"]"), false, NULL) == CFG_OK && !strcmp(txt(at(s.doc, "groups", 1), "ssid"), "(none)"));
    assert(change(&s, "groups.1.enabled", "false", false, NULL) == CFG_OK && change(&s, "groups.1.on", "[\"radio0\"]", false, NULL) == CFG_OK && !strcmp(txt(at(s.doc, "groups", 1), "ssid"), "(none)"));
    assert(change(&s, "groups.1.on", "[\"halow:u1\"]", false, NULL) == CFG_OK && !strcmp(txt(at(s.doc, "groups", 1), "ssid"), "SegAP-0001 Guest"));
    assert(change(&s, "groups.1.on", NULL, false, NULL) == CFG_OK && change(&s, "groups.1.ssid", NULL, false, NULL) == CFG_OK && !strcmp(txt(at(s.doc, "groups", 1), "ssid"), "(none)"));
    // cut at 32 bytes, never in the middle of a character
    assert(change(&s, "groups.1.name", "\"\xE2\x82\xAC\xE2\x82\xAC\xE2\x82\xAC\xE2\x82\xAC\xE2\x82\xAC\xE2\x82\xAC\xE2\x82\xAC\xE2\x82\xAC\"", false, NULL) == CFG_OK && change(&s, "groups.1.on", "[\"wifi:u1\"]", false, NULL) == CFG_OK);
    assert(strlen(txt(at(s.doc, "groups", 1), "ssid")) == 32 && sg_utf8_ok(txt(at(s.doc, "groups", 1), "ssid")));
    // switching a network on: only who holds one of its radios goes off
    d = (cJSON_Delete(d), cJSON_Duplicate(s.doc, true));
    assert(!cfg_rules_enable_network(d, "g2", true, true, &able) && cJSON_IsTrue(cJSON_GetObjectItem(at(d, "groups", 0), "enabled")));
    set(d, "groups.1.on", "[\"wifi:u1\",\"radio0\"]"); set(d, "groups.1.enabled", "false");
    cJSON *e = cJSON_Duplicate(d, true);
    assert(!cfg_rules_enable_network(d, "g2", true, true, &able) && cJSON_IsFalse(cJSON_GetObjectItem(at(d, "groups", 0), "enabled")));
    able.radio_nets = 8;
    assert(!cfg_rules_enable_network(e, "g2", true, true, &able) && cJSON_IsTrue(cJSON_GetObjectItem(at(e, "groups", 0), "enabled")));
    able = c6;
    cJSON_Delete(d); cJSON_Delete(e); cJSON_Delete(p);
    close_store(&s);
}

// What this device can't do: refused, unless the document in force asks for the same kind already
static void test_later(void) {
    cfg_store_t s;
    fresh(&s);
    assert(change(&s, "bands", "[\"5g\"]", true, NULL) == CFG_REFUSED);
    able.chip[0] = 'X'; able.band5 = true; able.radio_nets = 8;         // it had another radio, and a newer version
    assert(change(&s, "bands", "[\"5g\"]", false, NULL) == CFG_OK && change(&s, "groups.1", ON1("[\"radio0\"]"), false, NULL) == CFG_OK);
    able = c6;
    assert(restart(&s) == CFG_LOADED && cJSON_GetArraySize(s.later) == 2);
    assert(change(&s, "groups.1.name", "\"Visitors\"", true, NULL) == CFG_OK && change(&s, "channel5", "40", true, NULL) == CFG_OK && cfg_store_confirm(&s) == CFG_OK);
    assert(change(&s, "groups.0.devicesSeeEachOther", "false", true, NULL) == CFG_REFUSED);     // another kind
    assert(change(&s, "channel5", "60", true, NULL) == CFG_REFUSED);    // wrong is wrong
    assert(change(&s, "bands", "[\"2g\"]", true, NULL) == CFG_OK && cJSON_GetArraySize(s.later) == 1 && change(&s, "bands", "[\"5g\"]", true, NULL) == CFG_REFUSED);
    assert(change(&s, "groups.1.enabled", "false", true, NULL) == CFG_OK && !cJSON_GetArraySize(s.later));
    able.radio_nets = 8; cfg_store_recheck(&s); able = c6;
    close_store(&s);
}

// A document that another version wrote into the flash: HaLow passwords in clear text, secrets this one doesn't know
static void test_other_versions(void) {
    cfg_store_t s;
    cJSON *d = J(example);
    set(d, "esp32.wifi.0.password", "\"" MASK "\"");
    set(d, "usbLinks.3.halow.password", "\"" MASK "\"");
    set(d, "groups.1.ssid", "\"SegAP Cameras\"");
    char *text = cfg_rules_text(d);
    const char *pw = "{\"Office\":\"secret-1\",\"" HALOW("u4") "\":\"mesh-pass-1\",\"" HALOW("u9") "\":\"old-pass-1\",\"something a later version keeps here, whatever it is\":{\"x\":[1,2]}}";
    cfg_file_t f = { .count = 9, .doc = text, .pw = pw, .doc_len = strlen(text), .pw_len = strlen(pw) };
    size_t n;
    uint8_t *e = cfg_file_encode(&f, &n);
    set_file(0, e, n); set_file(1, NULL, 0);
    free(e);
    saves = 0;
    assert(cfg_store_load(&s, &io, &able) == CFG_LOADED && !saves && !strcmp(txt(s.pw, HALOW("u1")), "field-pass") && !strcmp(txt(s.pw, HALOW("u4")), "mesh-pass-1"));
    char *t = cfg_rules_text(s.doc), rev[65];
    assert(!strstr(t, "field-pass"));
    strcpy(rev, s.rev);
    assert(restart(&s) == CFG_LOADED && !strcmp(rev, s.rev));           // the same revision at every start, without a write
    assert(change(&s, "groups.1.name", "\"Cams\"", true, NULL) == CFG_OK && !s.trial && restart(&s) == CFG_LOADED && !strcmp(txt(s.pw, HALOW("u1")), "field-pass"));
    assert(!cJSON_GetObjectItemCaseSensitive(s.pw, HALOW("u9")) && cJSON_GetObjectItemCaseSensitive(s.pw, "something a later version keeps here, whatever it is"));
    cJSON_free(t); cJSON_free(text); cJSON_Delete(d);
    close_store(&s);
}

// Safe mode 2: what was there before the last change, until somebody changes something
static void test_previous(void) {
    cfg_store_t s;
    fresh(&s);
    assert(!cfg_store_previous(&s));
    assert(change(&s, "ssid", "\"OLD\"", false, NULL) == CFG_OK && change(&s, "ssid", "\"NEW\"", false, NULL) == CFG_OK && restart(&s) == CFG_LOADED);
    saves = 0;
    assert(cfg_store_previous(&s) && !strcmp(SSID(s), "OLD") && !saves && !s.trial);
    assert(restart(&s) == CFG_LOADED && !strcmp(SSID(s), "NEW"));       // in memory only
    // a change meanwhile is one of the last configuration, runs from the next start on, and the older one stays however often that happens
    for (int i = 1; i <= 3; i++) {
        assert(cfg_store_previous(&s) && !strcmp(txt(s.next.doc, "ssid"), i == 1 ? "NEW" : "BY SERVER"));
        cJSON *d = cJSON_Duplicate(s.next.doc, true), *p = cJSON_CreateArray();
        uint32_t bits;
        assert(cfg_store_put(&s, d, true, p, &bits) == CFG_SAME);           // the server repeats what it has
        cJSON_ReplaceItemInObject(d, "channel", cJSON_CreateNumber(i));
        cJSON_ReplaceItemInObject(d, "ssid", cJSON_CreateString("BY SERVER"));
        assert(cfg_store_put(&s, d, true, p, &bits) == CFG_OK && bits & CFG_HOTSPOT && !s.trial && !strcmp(SSID(s), "OLD"));
        assert(cfg_store_confirm(&s) == CFG_SAME && cfg_store_undo(&s, &bits) == CFG_SAME);
        assert(restart(&s) == CFG_LOADED && !strcmp(SSID(s), "BY SERVER") && cJSON_GetObjectItem(s.doc, "channel")->valueint == i);
        cJSON_Delete(d); cJSON_Delete(p);
    }
    assert(cfg_store_previous(&s) && !strcmp(SSID(s), "OLD") && restart(&s) == CFG_LOADED);
    // a change of the server's that was kept
    assert(change(&s, "ssid", "\"SRV\"", true, NULL) == CFG_OK && cfg_store_confirm(&s) == CFG_OK && restart(&s) == CFG_LOADED && cfg_store_previous(&s) && !strcmp(SSID(s), "BY SERVER"));
    // one that was undone leaves the same in both files: there is no older one, and nobody is told so
    uint32_t bits;
    assert(restart(&s) == CFG_LOADED && change(&s, "ssid", "\"BAD\"", true, NULL) == CFG_OK && cfg_store_undo(&s, &bits) == CFG_OK && !cfg_store_previous(&s) && !s.next.doc && !strcmp(SSID(s), "SRV"));
    close_store(&s);
}

// Random damage to a good document: no crash, no leak, and what passes the check is stored and read back the same.
static void test_noise(void) {
    const char *values[] = { "null", "0", "-1", "1e99", "\"\"", "\"x\"", "true", "[]", "{}", "[null]", "[[]]", "[{}]", "{\"id\":\"g1\"}", "\"g1\"", "\"" MASK "\"", "12", "[\"2g\"]", "\"192.168.4.7\"" };
    int passed = 0;
    for (int it = 0; it < 4000; it++) {
        cJSON *d = base();
        set(d, "groups.1", G2); set(d, "usbLinks", "[" L1 "]"); set(d, "profiles.1", P2); set(d, "esp32.wifi", "[{\"ssid\":\"A\",\"password\":\"secret-1\"}]");
        if (it % 4 == 0) { cJSON_Delete(d); d = J(example); set(d, "esp32.usbPort", "{}"); }      // another job for the port would go on trial
        for (int k = rand() % 3; k >= 0; k--) {
            cJSON *o = d;
            for (int depth = rand() % 6; depth > 0 && cJSON_GetArraySize(o); depth--) { cJSON *c = cJSON_GetArrayItem(o, rand() % cJSON_GetArraySize(o)); if (cJSON_IsObject(c) || cJSON_IsArray(c)) o = c; }
            if (!cJSON_GetArraySize(o)) continue;
            cJSON *victim = cJSON_GetArrayItem(o, rand() % cJSON_GetArraySize(o)), *v = J(values[rand() % (sizeof values / sizeof *values)]);
            if (rand() % 4 == 0) { cJSON_Delete(cJSON_DetachItemViaPointer(o, victim)); cJSON_Delete(v); }
            else if (cJSON_IsObject(o)) { char *key = strdup(victim->string); if (rand() % 5 == 0) cJSON_AddItemToObject(o, key, v); else cJSON_ReplaceItemInObjectCaseSensitive(o, key, v); free(key); }
            else cJSON_ReplaceItemViaPointer(o, victim, v);
        }
        cfg_store_t s;
        set_file(0, NULL, 0); set_file(1, NULL, 0);
        assert(cfg_store_load(&s, &io, &able) == CFG_EMPTY && cfg_store_first(&s, base()) == CFG_OK);
        cJSON *problems = cJSON_CreateArray();
        uint32_t bits;
        cfg_result_t r = cfg_store_put(&s, d, CFG_BY_CONSOLE, problems, &bits);
        assert(r == CFG_REFUSED ? cJSON_GetArraySize(problems) > 0 : (r == CFG_OK || r == CFG_SAME) && !cJSON_GetArraySize(problems));
        if (r == CFG_OK) {
            passed++;
            char rev[65];
            strcpy(rev, s.rev);
            cJSON *again = cJSON_Duplicate(s.doc, true);
            assert(cfg_store_put(&s, again, CFG_BY_CONSOLE, problems, &bits) == CFG_SAME);
            cJSON_Delete(again);
            close_store(&s);
            assert(cfg_store_load(&s, &io, &able) == CFG_LOADED && !strcmp(rev, s.rev));
        }
        close_store(&s); cJSON_Delete(problems); cJSON_Delete(d);
    }
    printf("noise: %d of 4000 accepted\n", passed);
    assert(passed > 100 && passed < 3800);
}

int main(void) {
    setbuf(stdout, NULL);
    srand(1);
    test_rules(); test_outside(); test_text(); test_diff(); test_edits(); test_store(); test_damage(); test_previous();
    test_on(); test_5ghz(); test_boards(); test_esp(); test_mqtt(); test_update(); test_example(); test_names(); test_later(); test_other_versions(); test_noise();
    set_file(0, NULL, 0); set_file(1, NULL, 0);
    puts("config: all good");
}
