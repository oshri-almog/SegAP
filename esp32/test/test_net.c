// test/run.sh net: addresses and subnets (net_rules), and what is left of 0.2 (net_old)
#include "net_old.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define IP(a, b, c, d) ((uint32_t)(a) << 24 | (b) << 16 | (c) << 8 | (d))

static net_cfg_t cfg(const char *json) {
    cJSON *d = cJSON_Parse(json);
    assert(d);
    net_cfg_t c;
    assert(net_cfg_parse(d, &c));
    cJSON_Delete(d);
    return c;
}

static void test_config(void) {
    net_cfg_t c = cfg("{\"ssid\":\"SegAP-0001\",\"channel\":11,\"hidden\":true,\"maxClients\":4,\"txPower\":14,\"bandwidth40\":true,\"activeProfile\":\"p1\","
        "\"groups\":[{\"id\":\"g0\",\"enabled\":false,\"password\":\"other-pass\"},{\"id\":\"g1\",\"password\":\"abcdefgh\",\"gateway\":\"192.168.20.1\",\"prefix\":23,"
        "\"dhcpStart\":\"192.168.20.100\",\"dhcpEnd\":\"192.168.21.50\",\"leaseHours\":2,\"dns1\":\"9.9.9.9\",\"dns2\":\"\",\"internet\":false,\"tailscale\":true,\"canReach\":[\"u1\",5,\"u2\"]}],"
        "\"blockedMacs\":[\"0E:5E:A1:00:00:01\",\"nonsense\",\"0e5ea1000002\",7],"
        "\"esp32\":{\"uplinks\":[\"wifi\",\"usb\",\"wifi\",\"x\"],\"wifi\":[{\"ssid\":\"Office\"},{\"ssid\":\"\"},{},7,{\"ssid\":\"Home\"}],\"hotspotFallback\":true,\"country\":\"DE\",\"security\":\"wpa3\"}}");
    assert(c.ap.enabled && !strcmp(c.ap.ssid, "SegAP-0001") && c.ap.channel == 11 && c.ap.hidden && c.ap.max_clients == 4 && c.ap.tx_dbm == 14 && c.ap.ht40);
    assert(!strcmp(c.ap.group_id, "g1") && !strcmp(c.ap.profile_id, "p1") && !strcmp(c.ap.password, "abcdefgh"));
    assert(c.ap.ip == IP(192, 168, 20, 1) && c.ap.mask == 0xFFFFFE00u && c.ap.lease_min == 120 && c.ap.dns1 == IP(9, 9, 9, 9) && c.ap.dns2 == 0);
    assert(!c.ap.internet && c.ap.tailscale && c.ap.n_reach == 2 && !strcmp(c.ap.reach[1], "u2") && c.ap.security == NET_WPA3);
    assert(c.ap.n_blocked == 2 && c.ap.blocked[1][5] == 2);
    assert(c.up.n_order == 2 && c.up.order[0] == NET_WIFI && c.up.order[1] == NET_USB && c.up.fallback && !strcmp(c.up.country, "DE"));
    assert(c.up.n_wifi == 2 && !strcmp(c.up.wifi[1].ssid, "Home"));

    c = cfg("{}");
    assert(!c.ap.enabled && c.ap.channel == 6 && c.ap.max_clients == 10 && c.up.n_order == 3 && c.up.order[2] == NET_ETH && c.ap.security == NET_WPA2);
    // a newer version's document: the first network that is on, its boards as "usb", the rest left out
    c = cfg("{\"ssid\":\"A\",\"groups\":[{\"id\":\"g1\",\"on\":[\"radio0\",\"wifi:u2\"],\"canReach\":[\"g2\"]},{\"id\":\"g2\",\"on\":[\"halow:u4\"]}],"
            "\"esp32\":{\"uplinks\":[\"usbeth\",\"usb:u2\",\"wifi\",\"usb.u1\",\"usbport\",\"eth\"]}}");
    assert(c.ap.enabled && !strcmp(c.ap.group_id, "g1") && c.up.n_order == 3 && c.up.order[0] == NET_USB && c.up.order[1] == NET_WIFI && c.up.order[2] == NET_ETH);
    // wrong types and values everywhere: defaults, no crash
    c = cfg("{\"ssid\":7,\"channel\":\"6\",\"maxClients\":-3,\"txPower\":1e300,\"groups\":{\"a\":1},\"blockedMacs\":\"x\",\"esp32\":[1,2],\"bandwidth40\":1}");
    assert(!c.ap.enabled && c.ap.channel == 6 && c.ap.max_clients == 10 && c.ap.tx_dbm == 0 && !c.ap.ht40);
    c = cfg("{\"ssid\":\"A\",\"bandwidth40\":true,\"keepWidth24\":true,\"channel\":99,\"groups\":[null,3,{\"gateway\":\"1.2.3\",\"prefix\":64,\"leaseHours\":1000000,"
            "\"canReach\":[\"1\",\"2\",\"3\",\"4\",\"5\",\"6\"],\"id\":\"a-very-long-id-that-does-not-fit\"}]}");
    assert(c.ap.enabled && !c.ap.ht40 && c.ap.channel == 6 && c.ap.ip == IP(192, 168, 4, 1) && c.ap.mask == 0xFFFFFF00u && c.ap.lease_min == 720 && c.ap.n_reach == 4);
    assert(strlen(c.ap.group_id) == 16);
    char big[8192] = "{\"blockedMacs\":[";
    for (int i = 0; i < 90; i++) strcat(big, "\"0e5ea1000003\",");
    strcat(big, "1],\"esp32\":{\"wifi\":[");
    for (int i = 0; i < 20; i++) sprintf(big + strlen(big), "{\"ssid\":\"n%d\"},", i);
    strcat(big, "{\"ssid\":\"123456789012345678901234567890123\"}]}}");
    c = cfg(big);
    assert(c.ap.n_blocked == NET_BLOCK_MAX && c.up.n_wifi == NET_WIFI_MAX);
    net_cfg_t d;
    assert(!net_cfg_parse(NULL, &d));
    cJSON *arr = cJSON_Parse("[]");
    assert(!net_cfg_parse(arr, &d));
    cJSON_Delete(arr);
}

static void test_changes(void) {
    const char *j = "{\"ssid\":\"A\",\"channel\":%d,\"groups\":[{\"id\":\"g\",\"password\":\"abcdefgh\",\"dns1\":\"9.9.9.%d\",\"canReach\":[\"u%d\"]}],\"blockedMacs\":[\"0e5ea10000%02x\"]}";
    const struct { int v[4]; unsigned d; } t[] = { { { 6, 1, 1, 1 }, 0 }, { { 1, 1, 1, 1 }, NET_AP_AIR }, { { 6, 2, 1, 1 }, NET_AP_ADDRESSES }, { { 6, 1, 2, 1 }, NET_AP_RULES },
        { { 6, 1, 1, 2 }, NET_AP_RULES }, { { 0, 3, 3, 3 }, NET_AP_AIR | NET_AP_ADDRESSES | NET_AP_RULES } };
    net_cfg_t a[6];
    for (int i = 0; i < 6; i++) {
        char s[400];
#pragma GCC diagnostic ignored "-Wformat-nonliteral"
        snprintf(s, sizeof s, j, t[i].v[0], t[i].v[1], t[i].v[2], t[i].v[3]);
        a[i] = cfg(s);
        assert(net_ap_changes(&a[0].ap, &a[i].ap) == t[i].d && net_ap_changes(&a[i].ap, &a[0].ap) == t[i].d);
    }
}

static void test_parse(void) {
    uint32_t ip = 7;
    uint8_t m[6];
    assert(net_ip_parse("192.168.4.1", &ip) && ip == IP(192, 168, 4, 1));
    assert(net_ip_parse("0.0.0.0", &ip) && ip == 0);
    const char *bad[] = { "", "1.2.3", "1.2.3.4.5", "256.1.1.1", "1.2.3.4 ", " 1.2.3.4", "1..2.3", "1.2.3.", "0001.2.3.4", "a.b.c.d", "1,2,3,4", "-1.2.3.4" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) assert(!net_ip_parse(bad[i], &ip));
    assert(!net_ip_parse(NULL, &ip) && ip == 0);
    assert(net_mac_parse("0e-5E-a1-00-00-0f", m) && m[0] == 14 && m[5] == 15);
    const char *badmac[] = { "", "0e", "0e:5e:a1:00:00", "0e:5e:a1:00:00:1", "0e:5e:a1:00:00:01:", "0e:5e:a1:00:00:0g", "0e::5ea1000001" };
    for (size_t i = 0; i < sizeof badmac / sizeof *badmac; i++) assert(!net_mac_parse(badmac[i], m));
    assert(!net_mac_parse(NULL, m));
    assert(net_mask(24) == 0xFFFFFF00u && net_mask(0) == 0 && net_mask(32) == 0xFFFFFFFFu && net_mask(99) == 0xFFFFFFFFu);
    for (int i = 0; i <= 32; i++) assert(net_prefix(net_mask(i)) == i);
}

static void test_subnets(void) {
    assert(net_overlap(IP(192,168,4,1), net_mask(24), IP(192,168,4,77), net_mask(24)));
    assert(net_overlap(IP(192,168,0,1), net_mask(16), IP(192,168,4,77), net_mask(24)));
    assert(net_overlap(IP(192,168,4,77), net_mask(24), IP(192,168,0,1), net_mask(16)));
    assert(!net_overlap(IP(192,168,4,1), net_mask(24), IP(192,168,5,1), net_mask(24)));
    assert(!net_overlap(0, net_mask(24), 0, net_mask(24)));
    int a, b;
    net_subnet_t s[] = { { IP(192,168,4,9), net_mask(24), &a, "A" }, { IP(192,168,4,3), net_mask(24), &b, "B" }, { NET_TAILNET, NET_TAILNET_MASK, NULL, "T" } };
    assert(net_clash(IP(192,168,4,1), net_mask(24), NULL, s, 3) == &s[0]);
    assert(net_clash(IP(192,168,4,1), net_mask(24), &a, s, 3) == &s[1]);
    assert(net_clash(IP(100,100,1,1), net_mask(24), &a, s, 3) == &s[2]);
    assert(!net_clash(IP(10,0,0,1), net_mask(24), NULL, s, 3) && !net_clash(IP(192,168,4,1), net_mask(24), NULL, s, 0));

    net_filter_t f = { .hotspot_if = 3, .ip = IP(192,168,4,1), .mask = net_mask(24), .internet = true, .n = 2,
        .board = { { IP(192,168,7,2), net_mask(24), true }, { IP(192,168,8,2), net_mask(24), false } } };
    assert(!net_filter_forward(&f, 3, IP(1,1,1,1)) && !net_filter_drop_in(&f, 1, 0, IP(192,168,4,5)));  // off: nothing goes
    f.on = true;
    assert(net_filter_forward(&f, 3, IP(1,1,1,1)) && net_filter_forward(&f, 3, IP(192,168,7,9)));
    assert(!net_filter_forward(&f, 3, IP(192,168,8,9)) && !net_filter_forward(&f, 3, IP(100,64,0,1)));
    f.tailscale = true;
    f.internet = false;
    assert(net_filter_forward(&f, 3, IP(100,127,255,254)) && !net_filter_forward(&f, 3, IP(100,128,0,1)) && !net_filter_forward(&f, 3, IP(1,1,1,1)));
    assert(net_filter_forward(&f, 3, IP(192,168,7,9)));
    assert(net_filter_forward(&f, 1, IP(192,168,4,5)) && !net_filter_forward(&f, 1, IP(1,1,1,1)) && !net_filter_forward(&f, 0, IP(100,64,0,1)));
    assert(net_filter_drop_in(&f, 1, IP(10,0,0,5), IP(192,168,4,5)) && net_filter_drop_in(&f, 0, 0, IP(192,168,4,5)));
    assert(!net_filter_drop_in(&f, 3, IP(192,168,4,1), IP(192,168,4,5)) && !net_filter_drop_in(&f, 1, IP(10,0,0,5), IP(10,0,0,5)));
    assert(!net_filter_drop_in(&f, 1, IP(192,168,4,5), IP(192,168,4,5)) && !net_filter_drop_in(&f, 1, IP(10,0,0,5), IP(192,168,4,1)));
}

int main(void) {
    test_config();
    test_changes();
    test_parse();
    test_subnets();
    puts("net: all tests passed");
}
