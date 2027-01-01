// S=components/segap/src; J=<esp-idf>/components/json/cJSON
// gcc -g -std=gnu11 -fsanitize=address,undefined -Wall -Wextra -I $S -I $J test/test_config.c $S/config_rules.c $S/config_store.c $S/text.c $J/cJSON.c -lm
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
    cJSON *problems = cJSON_CreateArray(), *pw = NULL, *cur = base(), *none = cJSON_CreateObject();
    if (cfg_rules_readable(d, problems)) {
        cJSON *n = cfg_rules_prepare(d, cur, none, &pw);
        assert(n && pw);
        cfg_rules_check(n, pw, problems, problems);         // both lists: on a board whose document is this version's own
        cJSON_Delete(n);
        cJSON_Delete(pw);
    }
    bool ok = want ? has(problems, want) : !cJSON_GetArraySize(problems);
    if (!ok) { char *t = cJSON_Print(problems); printf("%s\n  wanted: %s\n  got: %s\n", what, want ? want : "nothing", t); abort(); }
    cJSON_Delete(problems); cJSON_Delete(cur); cJSON_Delete(none);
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
    phone("tailscale", "true", "RC32: devices behind the RC32 can't use this board's Tailscale");
    phone("canReach", "[\"g1\"]", NULL); phone("canReach", "[\"u1\"]", "RC32: allowed to reach a network that no longer exists"); phone("canReach", "[\"g9\"]", "RC32: allowed to reach a network that no longer exists");
    phone("canReach", "[\"u2\"]", "RC32: devices behind one RC32 can't reach another RC32 through this board");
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
    one("band5", "true", "This board has 2.4 GHz only"); one("bands", "[\"2g\",\"5g\"]", "This board has 2.4 GHz only");
    one("bands", "[]", "Bands must be \"2g\", \"5g\" or both"); one("bands", "[\"2g\",\"2g\"]", "Bands must be \"2g\", \"5g\" or both"); one("bands", "[\"6g\"]", "Bands must be \"2g\", \"5g\" or both");
    two("ssid", "\"Office\"", "esp32.wifi", "[{\"ssid\":\"Office\",\"password\":\"\"}]", "The hotspot can't have the name of a Wi-Fi network the board joins (Office)");
    // section 3
    one("groups", "[]", "Add at least one network"); one("groups", NULL, "Add at least one network");
    one("groups.0.enabled", "false", "All networks are switched off - switch one on (Networks tab)");
    one("groups.1", G2, NULL);
    two("groups.1", G2, "groups.1.enabled", "true", "This board has one Wi-Fi network: only one can be switched on (Networks tab)");
    two("groups.1", G2, "groups.1.enabled", NULL, "This board has one Wi-Fi network: only one can be switched on (Networks tab)");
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
    one("groups.0.devicesSeeEachOther", "false", "Home: devices on this board's hotspot can always reach each other - switch \"Devices see each other\" on");
    one("groups.0.canReach", "[\"u9\"]", "Home: allowed to reach a network that no longer exists"); one("groups.0.canReach", "[\"g1\"]", "Home: allowed to reach a network that no longer exists");
    two("groups.1", G2, "groups.0.canReach", "[\"g2\"]", "Home: this board has only one network at a time"); two("usbLinks", "[" L1 "]", "groups.0.canReach", "[\"u1\"]", NULL);
    one("groups.0.exitNodeIp", "\"100.64.0.9\"", "Home: this board can't use an exit node"); one("groups.0.shareSubnet", "true", "Home: this board can't share its network on Tailscale");
    one("groups.0.uplink", "\"usb:u1\"", "Home: this board has one uplink for everything - set the uplink to auto"); one("groups.0.uplink", "\"auto\"", NULL);
    one("staticLeases", "[{\"mac\":\"0e:5e:a1:00:00:02\"}]", "Fixed IP for 0e:5e:a1:00:00:02: this board can't give fixed IPs"); one("staticLeases", "[{}]", "Fixed IP for ?: this board can't give fixed IPs");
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
    two("usbLinks", "[" L1 "]", "usbLinks.0.remoteSubnets", "[\"192.168.150.0/24\"]", "RC32: networks behind the RC32 can only be routed while this board is its router");
    two("usbLinks", "[" L1 "]", "usbLinks.0.canReach", "[\"g1\"]", "RC32: devices behind the RC32 can only be let into this board's network while this board is its router");
    two("usbLinks", "[" L1 "]", "usbLinks.0.tailscale", "true", "RC32: devices behind the RC32 can't use this board's Tailscale");
    one("usbLinks", "[{\"id\":\"u1\",\"serial\":\"0E5EA1000001\",\"internetSource\":true},{\"id\":\"u2\",\"serial\":\"0E5EA1000002\",\"internetSource\":true}]", "u2: only one RC32 can be the internet source");
    test_phone_links();
    // section 5
    one("esp32.uplinks", "[]", "Uplinks: name at least one of usb, wifi, eth"); one("esp32.uplinks", "[\"lte\"]", "Uplinks: 'lte' is not one of usb, wifi, eth");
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
    one("tailscaleStorage", "\"\"", NULL); one("tailscaleStorage", "\"/mnt/sda1\"", "Tailscale storage: this board uses its own flash - leave it empty");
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
    cfg_rules_check(d, NULL, p, p);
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
    assert(!strcmp(cfg_rules_enable_network(d, "zz", true, true), "That network no longer exists"));
    assert(!strcmp(cfg_rules_enable_network(d, "g1", false, false), "At least one network has to stay on"));
    assert(!cfg_rules_enable_network(d, "g2", false, false));
    assert(!cfg_rules_enable_network(d, "g2", true, true) && cJSON_IsFalse(cJSON_GetObjectItem(at(d, "groups", 0), "enabled")) && cJSON_IsTrue(cJSON_GetObjectItem(at(d, "groups", 1), "enabled")));
    check_doc(d, NULL, "the other network");
    assert(!cfg_rules_enable_network(d, "g1", true, false));
    check_doc(d, "This board has one Wi-Fi network: only one can be switched on (Networks tab)", "two on");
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

// Random damage to a good document: no crash, no leak, and what passes the check is stored and read back the same.
static void test_noise(void) {
    const char *values[] = { "null", "0", "-1", "1e99", "\"\"", "\"x\"", "true", "[]", "{}", "[null]", "[[]]", "[{}]", "{\"id\":\"g1\"}", "\"g1\"", "\"" MASK "\"", "12", "[\"2g\"]", "\"192.168.4.7\"" };
    int passed = 0;
    for (int it = 0; it < 10000; it++) {
        cJSON *d = base();
        set(d, "groups.1", G2); set(d, "usbLinks", "[" L1 "]"); set(d, "profiles.1", P2); set(d, "esp32.wifi", "[{\"ssid\":\"A\",\"password\":\"secret-1\"}]");
        for (int k = rand() % 3; k >= 0; k--) {
            cJSON *o = d;
            for (int depth = rand() % 4; depth > 0 && cJSON_GetArraySize(o); depth--) { cJSON *c = cJSON_GetArrayItem(o, rand() % cJSON_GetArraySize(o)); if (cJSON_IsObject(c) || cJSON_IsArray(c)) o = c; }
            if (!cJSON_GetArraySize(o)) continue;
            cJSON *victim = cJSON_GetArrayItem(o, rand() % cJSON_GetArraySize(o)), *v = J(values[rand() % (sizeof values / sizeof *values)]);
            if (rand() % 4 == 0) { cJSON_Delete(cJSON_DetachItemViaPointer(o, victim)); cJSON_Delete(v); }
            else if (cJSON_IsObject(o)) { char *key = strdup(victim->string); if (rand() % 5 == 0) cJSON_AddItemToObject(o, key, v); else cJSON_ReplaceItemInObjectCaseSensitive(o, key, v); free(key); }
            else cJSON_ReplaceItemViaPointer(o, victim, v);
        }
        cfg_store_t s;
        set_file(0, NULL, 0); set_file(1, NULL, 0);
        assert(cfg_store_load(&s, &io) == CFG_EMPTY && cfg_store_first(&s, base()) == CFG_OK);
        cJSON *problems = cJSON_CreateArray();
        uint32_t bits;
        cfg_result_t r = cfg_store_put(&s, d, false, problems, &bits);
        assert(r == CFG_REFUSED ? cJSON_GetArraySize(problems) > 0 : (r == CFG_OK || r == CFG_SAME) && !cJSON_GetArraySize(problems));
        if (r == CFG_OK) {
            passed++;
            char rev[65];
            strcpy(rev, s.rev);
            cJSON *again = cJSON_Duplicate(s.doc, true);
            assert(cfg_store_put(&s, again, false, problems, &bits) == CFG_SAME);
            cJSON_Delete(again);
            close_store(&s);
            assert(cfg_store_load(&s, &io) == CFG_LOADED && !strcmp(rev, s.rev));
        }
        close_store(&s); cJSON_Delete(problems); cJSON_Delete(d);
    }
    printf("noise: %d of 10000 accepted\n", passed);
    assert(passed > 200 && passed < 9500);
}

// ---------------------------------------------------------------- the store
static cfg_result_t change(cfg_store_t *s, const char *path, const char *json, bool server, uint32_t *bits) {
    uint32_t b;
    cJSON *d = cJSON_Duplicate(s->doc, true), *problems = cJSON_CreateArray();
    set(d, path, json);
    cfg_result_t r = cfg_store_put(s, d, server, problems, bits ? bits : &b);
    cJSON_Delete(d); cJSON_Delete(problems);
    return r;
}
static cfg_loaded_t restart(cfg_store_t *s) { close_store(s); return cfg_store_load(s, &io); }
static void fresh(cfg_store_t *s) {
    set_file(0, NULL, 0); set_file(1, NULL, 0);
    assert(cfg_store_load(s, &io) == CFG_EMPTY && cfg_store_first(s, base()) == CFG_OK);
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
    assert(cfg_store_put(&s, d, false, p, &bits) == CFG_REFUSED && has(p, "The configuration is too large (at most 64 KB)") && restart(&s) == CFG_LOADED && !strcmp(SSID(s), "F"));
    free(big); cJSON_Delete(d); cJSON_Delete(p);
    // the counter runs over
    s.count = UINT32_MAX - 1;
    for (int i = 0; i < 5; i++) { char v[8]; sprintf(v, "%d", 2 + i); assert(change(&s, "channel", v, false, NULL) == CFG_OK); if (i > 1) assert(restart(&s) == CFG_LOADED); assert(cJSON_GetObjectItem(s.doc, "channel")->valueint == 2 + i); }
    close_store(&s);
    // a new board whose flash doesn't work still runs
    set_file(0, NULL, 0); set_file(1, NULL, 0);
    fail_save = 1;
    assert(cfg_store_load(&s, &io) == CFG_EMPTY && cfg_store_first(&s, base()) == CFG_NOT_WRITTEN && !strcmp(SSID(s), "SegAP-0001") && strlen(s.rev) == 64);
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
    assert(cfg_store_load(&s, &io) == CFG_EMPTY);
    free(e); free(good);
    set_file(0, NULL, 0); set_file(1, NULL, 0);
}

// ---------------------------------------------------------------- a document that a newer version wrote

#define NEW_LINK(id, name, serial, net, halow) "{\"id\":\"" id "\",\"name\":\"" name "\",\"serial\":\"" serial "\",\"mode\":\"PHONE_ROUTER\",\"gateway\":\"10.48." net ".1\"," \
    "\"peerIp\":\"10.48." net ".2\",\"prefix\":24,\"shareBoard\":true,\"tailscale\":true,\"halow\":" halow "}"
static const char newer[] = "{\"ssid\":\"SegAP\",\"activeProfile\":\"p1\",\"channel\":1,"
    "\"groups\":[{\"id\":\"g1\",\"name\":\"Home\",\"password\":\"" PW "\",\"enabled\":true,\"gateway\":\"10.192.8.1\",\"prefix\":24,\"dhcpStart\":\"10.192.8.100\",\"dhcpEnd\":\"10.192.8.199\","
    "\"on\":[\"radio0\",\"wifi:u2\",\"wifi:u3\",\"halow:u2\",\"halow:u3\"],\"tailscale\":true,\"shareSubnet\":true,\"canReach\":[\"g2\"],\"uplink\":\"usb:u1\",\"uplinkStrict\":true},"
    "{\"id\":\"g2\",\"name\":\"Cameras\",\"password\":\"test-pass-2\",\"enabled\":true,\"gateway\":\"10.192.9.1\",\"prefix\":24,\"dhcpStart\":\"10.192.9.100\",\"dhcpEnd\":\"10.192.9.199\","
    "\"on\":[\"halow:u4\"],\"ssid\":\"SegAP Cameras\",\"internet\":false,\"canReach\":[]}],"
    "\"staticLeases\":[{\"mac\":\"0e:5e:a1:00:00:09\",\"groupId\":\"g1\",\"ip\":\"10.192.8.20\"}],"
    "\"profiles\":[{\"id\":\"p1\",\"name\":\"Default\",\"ssid\":\"SegAP\",\"channel\":1,\"radios\":{\"wifi:u2\":{\"channel\":3},\"wifi:u3\":{\"channel\":9}}},"
    "{\"id\":\"p2\",\"name\":\"Travel\",\"ssid\":\"Road\",\"channel\":11}],"
    "\"usbLinks\":[{\"id\":\"u1\",\"name\":\"XIAO\",\"serial\":\"0E5EA1000001\",\"mode\":\"RC32_ROUTER\",\"internetSource\":true,"
    "\"halow\":{\"mode\":\"sta\",\"ssid\":\"Field\",\"password\":\"" MASK "\",\"bases\":[\"0E:5E:A1:00:00:77\"]}},"
    NEW_LINK("u2", "RC32 A", "0E5EA1000002", "1", "{\"mode\":\"ap\"}") "," NEW_LINK("u3", "RC32 B", "0E5EA1000003", "2", "{\"mode\":\"ap\"}") ","
    NEW_LINK("u4", "RC32 C", "0E5EA1000004", "3", "{\"mode\":\"mesh_gw\",\"password\":\"" MASK "\"}") "],"
    "\"esp32\":{\"halowRegion\":\"US\",\"uplinks\":[\"usb:u1\",\"wifi\",\"usbeth\"],\"wifi\":[{\"ssid\":\"Office\",\"password\":\"" MASK "\"}],"
    "\"usbPort\":{\"use\":\"boards\"},\"gps\":{\"mode\":\"off\"},\"storage\":{\"enabled\":true}}}";
#define HALOW(id) CFG_PW_HALOW id
static const char newer_pw[] = "{\"Office\":\"secret-1\",\"" HALOW("u1") "\":\"field-pass\",\"" HALOW("u4") "\":\"mesh-pass-1\",\"" HALOW("u9") "\":\"old-pass-1\","
    "\"something a later version keeps here, whatever it is\":{\"x\":[1,2]}}";

static cfg_result_t put_doc(cfg_store_t *s, const cJSON *d, bool server, cJSON *problems) { uint32_t bits; return cfg_store_put(s, d, server, problems, &bits); }

static void test_newer(void) {
    cfg_store_t s;
    uint32_t bits;
    cJSON *d = J(newer), *pw = J(newer_pw), *p = cJSON_CreateArray();
    char *text = cfg_rules_text(d), *pw_text = cfg_rules_text(pw);
    // this version's own board doesn't take it: as ever, with all the reasons
    fresh(&s);
    assert(!s.later || !cJSON_GetArraySize(s.later));
    assert(put_doc(&s, d, true, p) == CFG_REFUSED && has(p, "Home: this board can't share its network on Tailscale") && has(p, "Home: this board has only one network at a time") &&
           has(p, "This board has one Wi-Fi network: only one can be switched on (Networks tab)") && has(p, "Uplinks: 'usb:u1' is not one of usb, wifi, eth") &&
           has(p, "Uplinks: 'usbeth' is not one of usb, wifi, eth") && has(p, "RC32 A: devices behind the RC32 can't use this board's Tailscale") &&
           has(p, "Home: this board has one uplink for everything - set the uplink to auto") && has(p, "Fixed IP for 0e:5e:a1:00:00:09: this board can't give fixed IPs"));
    close_store(&s);
    // but it lies in the flash: the newer version wrote it there
    cfg_file_t f = { .count = 9, .doc = text, .pw = pw_text, .doc_len = strlen(text), .pw_len = strlen(pw_text) };
    size_t n;
    uint8_t *e = cfg_file_encode(&f, &n);
    e[4] |= 2;                                          // a mark this version doesn't know in the trial's field
    for (int i = 4; i < 5; i++) { uint32_t c = sg_crc32(sg_crc32(0, e, 20), e + CFG_FILE_HEAD, n - CFG_FILE_HEAD); for (int k = 0; k < 4; k++) e[20 + k] = (uint8_t)(c >> 8 * k); }
    set_file(0, e, n); set_file(1, NULL, 0);
    free(e);
    assert(cfg_store_load(&s, &io) == CFG_LOADED && !s.trial && cJSON_GetArraySize(s.later) >= 8);
    // a new Wi-Fi network, by the board's own ways
    cJSON *x = cJSON_Duplicate(s.doc, true);
    assert(!cfg_rules_set_wifi(x, "Cafe", "secret-2") && put_doc(&s, x, false, p = (cJSON_Delete(p), cJSON_CreateArray())) == CFG_OK && !cJSON_GetArraySize(p));
    cJSON_Delete(x);
    assert(!strcmp(txt(s.pw, "Cafe"), "secret-2") && !strcmp(txt(s.pw, "Office"), "secret-1") && !strcmp(txt(s.pw, HALOW("u1")), "field-pass") && !strcmp(txt(s.pw, HALOW("u4")), "mesh-pass-1"));
    assert(!cJSON_GetObjectItemCaseSensitive(s.pw, HALOW("u9")));       // its link is gone
    assert(cJSON_GetArraySize(cJSON_GetObjectItemCaseSensitive(cJSON_GetObjectItemCaseSensitive(s.pw, "something a later version keeps here, whatever it is"), "x")) == 2);
    assert(restart(&s) == CFG_LOADED && !strcmp(txt(s.pw, HALOW("u1")), "field-pass") && !strcmp(txt(s.pw, "Cafe"), "secret-2"));
    // another profile, and back
    x = cJSON_Duplicate(s.doc, true);
    assert(!cfg_rules_select_profile(x, "p2") && put_doc(&s, x, true, p) == CFG_OK && s.trial && !strcmp(SSID(s), "Road") && cfg_store_confirm(&s) == CFG_OK && cJSON_GetArraySize(s.later) >= 8);
    assert(!cfg_rules_select_profile(x, "p1") && put_doc(&s, x, false, p) == CFG_OK && !strcmp(SSID(s), "SegAP"));
    cJSON_Delete(x);
    const cJSON *radios = cJSON_GetObjectItem(at(s.doc, "profiles", 0), "radios");
    assert(cJSON_GetObjectItem(cJSON_GetObjectItem(radios, "wifi:u3"), "channel")->valueint == 9);     // what this version doesn't know is still there
    assert(cJSON_GetArraySize(cJSON_GetObjectItem(at(s.doc, "groups", 0), "on")) == 5 && cJSON_IsTrue(cJSON_GetObjectItem(at(s.doc, "groups", 1), "enabled")));
    // the server changes one name, or a HaLow password
    assert(change(&s, "groups.1.name", "\"Cams\"", true, &bits) == CFG_OK && bits == CFG_OTHER && !s.trial);
    assert(change(&s, "usbLinks.0.halow.password", "\"field-pass-2\"", true, &bits) == CFG_OK && bits == CFG_OTHER && !strcmp(txt(s.pw, HALOW("u1")), "field-pass-2"));
    char *t = cfg_rules_text(s.doc);
    assert(!strstr(t, "field-pass") && !strstr(t, "mesh-pass"));
    cJSON_free(t);
    // what is wrong is refused as ever
    assert(change(&s, "ssid", "\"\"", true, NULL) == CFG_REFUSED && change(&s, "groups.0.gateway", "\"10.192.9.7\"", true, NULL) == CFG_REFUSED);
    assert(change(&s, "groups.0.uplink", "\"usb:u7\"", true, NULL) == CFG_REFUSED && change(&s, "esp32.uplinks", "[\"usb:u7\"]", true, NULL) == CFG_REFUSED);
    assert(change(&s, "groups.0.canReach", "[\"g7\"]", true, NULL) == CFG_REFUSED);
    // the server takes it all out: this version's own document again, and from then on the limits count
    x = base();
    assert(put_doc(&s, x, true, p) == CFG_OK && s.trial && !cJSON_GetArraySize(s.later) && cfg_store_undo(&s, &bits) == CFG_OK && cJSON_GetArraySize(s.later) >= 8);
    assert(put_doc(&s, x, false, p) == CFG_OK && !cJSON_GetArraySize(s.later) && put_doc(&s, d, false, p) == CFG_REFUSED);
    cJSON_Delete(x);
    close_store(&s);
    cJSON_free(text); cJSON_free(pw_text); cJSON_Delete(d); cJSON_Delete(pw); cJSON_Delete(p);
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

int main(void) {
    setbuf(stdout, NULL);
    srand(1);
    test_rules(); test_outside(); test_text(); test_diff(); test_edits(); test_store(); test_damage(); test_newer(); test_previous(); test_noise();
    set_file(0, NULL, 0); set_file(1, NULL, 0);
    puts("config: all good");
}
