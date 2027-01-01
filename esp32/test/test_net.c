// J=<cJSON's folder>; gcc -g -fsanitize=address,undefined -Wall -Wextra -I components/segap_net/src -I $J test/test_net.c
//   components/segap_net/src/net_rules.c $J/cJSON.c -lm -o /tmp/test_net && /tmp/test_net
#include "net_rules.h"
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

static void range(uint32_t ip, int prefix, uint32_t s, uint32_t e, uint32_t f, uint32_t l) {
    uint32_t a = 0, b = 0;
    assert(net_dhcp_range(ip, net_mask(prefix), s, e, &a, &b));
    if (a != f || b != l) { printf("range %08x-%08x, expected %08x-%08x\n", a, b, f, l); assert(0); }
}

static void test_dhcp_range(void) {
    range(IP(192,168,4,1), 24, IP(192,168,4,100), IP(192,168,4,199), IP(192,168,4,100), IP(192,168,4,199));
    range(IP(192,168,4,1), 24, IP(192,168,4,2), IP(192,168,4,254), IP(192,168,4,2), IP(192,168,4,101));
    range(IP(10,0,0,1), 16, IP(10,0,0,200), IP(10,0,3,9), IP(10,0,0,200), IP(10,0,0,254));     // stays in one block
    range(IP(10,0,0,1), 16, IP(10,0,0,250), IP(10,0,3,9), IP(10,0,1,1), IP(10,0,1,100));       // too small a rest: the next
    range(IP(10,0,0,1), 16, IP(10,0,0,255), IP(10,0,1,1), IP(10,0,1,1), IP(10,0,1,2));         // one left: made two
    uint32_t a, b;
    assert(!net_dhcp_range(IP(10,0,0,1), net_mask(16), IP(10,0,0,255), IP(10,0,1,0), &a, &b));
}

static void test_dhcp_range_bad(void) {
    uint32_t a, b, ip = IP(192,168,4,1), m = net_mask(24);
    assert(!net_dhcp_range(ip, m, 0, 0, &a, &b));
    assert(!net_dhcp_range(ip, m, IP(192,168,4,50), IP(192,168,4,40), &a, &b));
    assert(!net_dhcp_range(ip, m, IP(192,168,4,0), IP(192,168,4,40), &a, &b));
    assert(!net_dhcp_range(ip, m, IP(192,168,4,100), IP(192,168,4,255), &a, &b));
    assert(!net_dhcp_range(ip, m, IP(192,168,5,10), IP(192,168,5,40), &a, &b));
    assert(!net_dhcp_range(IP(192,168,4,20), m, IP(192,168,4,10), IP(192,168,4,40), &a, &b));
    assert(!net_dhcp_range(ip, net_mask(30), IP(192,168,4,2), IP(192,168,4,2), &a, &b));     // one address: lwIP's own choice
    assert(net_dhcp_range(ip, m, IP(192,168,4,9), IP(192,168,4,9), &a, &b) && a == IP(192,168,4,9) && b == a + 1);
    assert(net_dhcp_range(ip, m, IP(192,168,4,254), IP(192,168,4,254), &a, &b) && b == IP(192,168,4,254) && a == b - 1);
    // whatever comes out satisfies lwIP and esp_netif
    srand(1);
    int ok = 0;
    for (int i = 0; i < 2000000; i++) {
        int p = 16 + rand() % 15;
        uint32_t mask = net_mask(p), net = IP(10, 7, 0, 0), h = ~mask;
        uint32_t gw = net | ((uint32_t)rand() & h), s = net | ((uint32_t)rand() & h), e = rand() % 2 ? s + (uint32_t)rand() % 300 : net | ((uint32_t)rand() & h);
        if (!net_dhcp_range(gw, mask, s, e, &a, &b)) continue;
        ok++;
        assert(a < b && b - a < 100 && (a >> 8) == (b >> 8) && !((a ^ gw) & mask) && !((b ^ gw) & mask));
        assert((a & h) && (b & h) != h && !(gw >= a && gw <= b));
    }
    assert(ok > 100000);
}

static void test_links(void) {
    net_link_t l = { 0 };
    net_link_result(&l, true, 0);
    assert(l.internet == 0 && !l.up);          // a zeroed link is down; results are ignored
    net_link_up(&l, true);
    assert(l.internet == -1 && l.need == 2 && net_check_delay(&l) == 3000);
    net_link_result(&l, false, 1000);
    assert(l.internet == -1);
    net_link_result(&l, true, 2000);
    assert(l.internet == 1 && net_check_delay(&l) == 10000);
    net_link_result(&l, false, 400000);
    assert(l.internet == 1 && net_check_delay(&l) == 3000);     // one failure changes nothing
    net_link_result(&l, true, 401000);
    net_link_result(&l, false, 402000);
    assert(l.internet == 1);
    net_link_result(&l, false, 403000);
    assert(l.internet == 0 && l.need == 2);    // it had been good for long
    net_link_result(&l, true, 410000);
    assert(l.internet == 0);
    net_link_result(&l, true, 420000);
    assert(l.internet == 1);
    for (int k = 0, need = 4; k < 6; k++) {    // quick relapses: more answers wanted each time, at most 16
        net_link_result(&l, false, 430000);
        net_link_result(&l, false, 430001);
        assert(l.internet == 0 && l.need == need);
        for (int i = 1; i < need; i++) { net_link_result(&l, true, 430002); assert(l.internet == 0); }
        net_link_result(&l, true, 430003);
        assert(l.internet == 1);
        if (need < 16) need *= 2;
    }
    net_link_result(&l, true, 430003 + 300001);
    assert(l.need == 2);
    net_link_up(&l, false);
    net_link_up(&l, true);
    assert(l.internet == -1 && !l.good && !l.bad);
    for (int i = 0; i < 1000; i++) net_link_result(&l, true, i);
    assert(l.good == 255);
    for (int i = 0; i < 1000; i++) net_link_result(&l, false, i);
    assert(l.bad == 255 && l.internet == 0);
}

static void test_pick(void) {
    net_link_t l[3] = { 0 };
    assert(net_pick_uplink(l, 3, -1) == -1 && net_pick_uplink(l, 0, -1) == -1 && net_pick_uplink(l, 3, 2) == -1 && net_pick_uplink(l, 3, 9) == -1);
    net_link_up(&l[1], true);
    assert(net_pick_uplink(l, 3, -1) == 1);    // unchecked is better than nothing
    net_link_result(&l[1], true, 0);
    net_link_up(&l[0], true);
    assert(net_pick_uplink(l, 3, 1) == 1);     // the better one first has to answer, twice
    net_link_result(&l[0], true, 1);
    assert(l[0].internet == 1 && net_pick_uplink(l, 3, 1) == 1);
    net_link_result(&l[0], true, 2);
    assert(net_pick_uplink(l, 3, 1) == 0);
    net_link_result(&l[0], false, 3);
    assert(net_pick_uplink(l, 3, 0) == 0);
    net_link_result(&l[0], false, 4);
    assert(net_pick_uplink(l, 3, 0) == 1);     // away at once
    net_link_result(&l[1], false, 5);
    net_link_result(&l[1], false, 6);
    assert(net_pick_uplink(l, 3, 1) == 1);     // none good: stay
    assert(net_pick_uplink(l, 3, -1) == 0);
    net_link_up(&l[2], true);
    assert(net_pick_uplink(l, 3, -1) == 2);    // unchecked before known bad
    net_link_up(&l[1], false);
    assert(net_pick_uplink(l, 3, 1) == 2);     // the current one is gone
    net_link_result(&l[2], true, 7);
    assert(net_pick_uplink(l, 3, 0) == 2);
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

static void test_hotspot(void) {
    const char *w;
    net_ap_in_t i = { .enabled = true, .forced = -1 };
    assert(net_hotspot_wanted(&i, &w) && !*w);
    i.forced = 0;
    assert(!net_hotspot_wanted(&i, &w) && *w);
    i.forced = -1; i.clash = true;
    assert(!net_hotspot_wanted(&i, &w) && !w);
    i.forced = 1;
    assert(!net_hotspot_wanted(&i, &w));
    i.clash = false; i.enabled = false;
    assert(!net_hotspot_wanted(&i, &w) && *w);
    i = (net_ap_in_t){ .enabled = true, .forced = -1, .fallback = true, .offline_ms = 119999 };
    assert(!net_hotspot_wanted(&i, &w) && *w);
    i.offline_ms = 120000;
    assert(net_hotspot_wanted(&i, &w));
    i.was_on = true; i.offline_ms = 0; i.online_ms = 299999;
    assert(net_hotspot_wanted(&i, &w));
    i.online_ms = 300000; i.clients = 1;
    assert(net_hotspot_wanted(&i, &w));
    i.clients = 0;
    assert(!net_hotspot_wanted(&i, &w));
    i.forced = 1;
    assert(net_hotspot_wanted(&i, &w));
}

static net_ap_t ap(const char *s, int rssi, int ch, bool open) {
    net_ap_t a = { .rssi = (int8_t)rssi, .channel = (uint8_t)ch, .open = open };
    strcpy(a.ssid, s);
    return a;
}

static void test_wifi(void) {
    net_ap_t l[4], x;
    size_t n = 0;
    x = ap("", -30, 1, true); n = net_scan_add(l, n, 4, &x); assert(n == 0);
    x = ap("Home", -70, 1, false); n = net_scan_add(l, n, 4, &x);
    x = ap("Home", -50, 6, false); n = net_scan_add(l, n, 4, &x);
    x = ap("Home", -60, 11, false); n = net_scan_add(l, n, 4, &x);
    assert(n == 1 && l[0].channel == 6);
    x = ap("Office", -80, 1, false); n = net_scan_add(l, n, 4, &x);
    x = ap("Far", -90, 1, false); n = net_scan_add(l, n, 4, &x);
    x = ap("Cafe", -40, 1, true); n = net_scan_add(l, n, 4, &x);
    x = ap("Near", -45, 1, true); n = net_scan_add(l, n, 4, &x);      // full: the weakest goes
    x = ap("Weak", -99, 1, true); n = net_scan_add(l, n, 4, &x);
    net_scan_sort(l, n);
    assert(n == 4 && !strcmp(l[0].ssid, "Cafe") && !strcmp(l[1].ssid, "Near") && !strcmp(l[3].ssid, "Office"));
    net_scan_sort(NULL, 0);
    assert(net_scan_add(l, 0, 0, &x) == 0);

    net_uplink_cfg_t c = { .n_wifi = 4, .wifi = { { "Far", "12345678" }, { "Office", "12345678" }, { "Home", "12345678" }, { "Cafe", "12345678" } } };
    net_try_t t[NET_WIFI_MAX] = { 0 };
    net_ap_t f[] = { ap("Cafe", -30, 1, true), ap("Home", -40, 6, false), ap("Office", -84, 1, false), ap("Far", -90, 1, false) };
    int a;
    assert(net_pick_wifi(&c, t, f, 4, 0, 0, &a) == 1 && a == 2);        // the config's order, not the signal
    net_try_failed(&t[1], true, 0);
    assert(t[1].not_before == 10000 && t[1].blind_before == 0 && net_pick_wifi(&c, t, f, 4, 0, 0, &a) == 2 && a == 1);
    net_try_failed(&t[2], true, 0);
    assert(net_pick_wifi(&c, t, f, 4, 0, 0, &a) == 0 && a == 3);        // the weak one last
    net_try_failed(&t[0], true, 0);
    assert(net_pick_wifi(&c, t, f, 4, 0, 0, &a) == -1 && a == -1);      // Cafe is an open network: not ours
    assert(net_pick_wifi(&c, t, f, 4, 10000, 0, &a) == 1);
    c.wifi[3].password[0] = 0;
    assert(net_pick_wifi(&c, t, f, 4, 0, 0, &a) == 3 && a == 0);
    for (int i = 0; i < 3; i++) net_try_failed(&t[i], false, 0);
    assert(net_pick_wifi(&c, t, f, 0, 0, 5, &a) == 3 && a == -1);       // nothing seen, one is due: blind
    assert(net_pick_wifi(&c, t, f, 0, 99999, 5, &a) == 1 && net_pick_wifi(&c, t, f, 0, 99999, 6, &a) == 2);
    for (int i = 0; i < 9; i++) net_try_failed(&t[1], false, 99999);    // long missed, then back: joined at once
    assert(net_pick_wifi(&c, t, f, 0, 99999, 1, &a) == 2 && net_pick_wifi(&c, t, f, 4, 99999, 0, &a) == 1 && a == 2);
    c.n_wifi = 0;
    assert(net_pick_wifi(&c, t, f, 4, 0, 1, &a) == -1);
    for (int i = 0; i < 400; i++) net_try_failed(&t[0], true, 0);
    assert(t[0].fails == 255 && t[0].not_before == 300000);
    assert(net_search_delay(0, false) == 1000 && net_search_delay(4000000000u, false) == 120000 && net_search_delay(0, true) == 60000);

    assert(net_auto_channel(NULL, 0) == 6);
    net_ap_t q[] = { ap("a", -40, 6, false), ap("b", -40, 1, false), ap("c", -80, 11, false) };
    assert(net_auto_channel(q, 3) == 11 && net_auto_channel(q, 1) == 1);
    char s[96];
    for (int r = -1; r < 260; r++) {
        net_join_problem(r, "12345678901234567890123456789012", s, sizeof s);
        assert(strstr(s, "12345678901234567890123456789012") && strlen(s) < 95);
        net_join_problem(r, "%s%n%d", s, 12);
        assert(strlen(s) == 11);
    }
    net_join_problem(15, "Office", s, sizeof s);
    assert(!strcmp(s, "The password for \"Office\" is probably wrong"));
}

static void test_ping(void) {
    uint8_t r[60] = { 0x45, 0, 0, 60, 0, 0, 0, 0, 64, 1, 0, 0, 1, 1, 1, 1, 192, 168, 4, 1 }, *p = r + 20;
    assert(net_ping_build(p, 0x1234, 0xFFFE) == 40);
    uint32_t sum = 0;
    for (int i = 0; i < 40; i += 2) sum += (uint32_t)p[i] << 8 | p[i + 1];
    while (sum >> 16) sum = (sum & 0xFFFF) + (sum >> 16);
    assert(sum == 0xFFFF && p[0] == 8);
    assert(!net_ping_answer(r, 60, IP(1,1,1,1), 0x1234, 0xFFFE));       // the request itself
    p[0] = 0;
    assert(net_ping_answer(r, 60, IP(1,1,1,1), 0x1234, 0xFFFE));
    assert(!net_ping_answer(r, 60, IP(1,1,1,2), 0x1234, 0xFFFE) && !net_ping_answer(r, 60, IP(1,1,1,1), 0x1235, 0xFFFE) && !net_ping_answer(r, 60, IP(1,1,1,1), 0x1234, 1));
    for (size_t n = 0; n < 28; n++) {
        uint8_t *c = malloc(n ? n : 1);
        memcpy(c, r, n);
        assert(!net_ping_answer(c, n, IP(1,1,1,1), 0x1234, 0xFFFE));
        free(c);
    }
    r[0] = 0x4F;                                                        // a header longer than the packet
    uint8_t *c = malloc(40);
    memcpy(c, r, 40);
    assert(!net_ping_answer(c, 40, IP(1,1,1,1), 0x1234, 0xFFFE));
    free(c);
    r[0] = 0x41;
    assert(!net_ping_answer(r, 60, IP(1,1,1,1), 0x1234, 0xFFFE));
    r[0] = 0x65;
    assert(!net_ping_answer(r, 60, IP(1,1,1,1), 0x1234, 0xFFFE));
}

static bool dhcp(const uint8_t *opt, size_t n, char name[33]) {
    uint8_t *m = calloc(1, 240 + n), mac[6];
    m[0] = 1; m[1] = 1; m[2] = 6;
    memcpy(m + 28, "\x0e\x5e\xa1\0\0\x07", 6);
    memcpy(m + 236, "\x63\x82\x53\x63", 4);
    memcpy(m + 240, opt, n);
    bool ok = net_dhcp_name(m, 240 + n, mac, name);
    if (ok) assert(mac[5] == 7);
    uint8_t mac2[6]; char x[33];
    for (size_t k = 0; k < 240; k += 7) assert(!net_dhcp_name(m, k, mac2, x));
    m[236] = 0;
    assert(!net_dhcp_name(m, 240 + n, mac2, x));
    free(m);
    return ok;
}

static void test_dhcp_name(void) {
    char n[33];
    assert(dhcp((const uint8_t *)"\x35\x01\x03\x0c\x05phone\xff", 11, n) && !strcmp(n, "phone"));
    assert(dhcp((const uint8_t *)"\0\0\x0c\x06phone\0\xff", 11, n) && !strcmp(n, "phone"));
    assert(dhcp((const uint8_t *)"\x0c\x05phone", 7, n) && !strcmp(n, "phone"));        // no end mark
    assert(dhcp((const uint8_t *)"\x0c\x06" "a<b\"\x01\xc3", 8, n) && !strcmp(n, "a?b???"));
    assert(!dhcp((const uint8_t *)"\x0c\x06phone", 7, n) && !dhcp((const uint8_t *)"\x0c", 1, n) && !dhcp((const uint8_t *)"\x0c\0\xff", 3, n));
    assert(!dhcp((const uint8_t *)"\xff\x0c\x05phone", 8, n) && !dhcp((const uint8_t *)"\x0c\x02\0\0", 4, n) && !dhcp((const uint8_t *)"\x35\xff\x03", 3, n));
    uint8_t o[70] = { 12, 60 };
    memset(o + 2, 'x', 60);
    assert(dhcp(o, 62, n) && strlen(n) == 32);
    srand(2);
    for (int i = 0; i < 200000; i++) {
        size_t k = (size_t)rand() % 70;
        for (size_t j = 0; j < k; j++) o[j] = (uint8_t)(rand() % 3 ? rand() % 20 : rand());
        dhcp(o, k, n);
    }
}

// ---------------------------------------------------------------- DNS on the hotspot

// Runs in an allocation of exactly `size` bytes. Returns the length; out (if given) gets the answer.
static size_t dns(const uint8_t *q, size_t n, size_t size, uint32_t ip, uint8_t *out) {
    uint8_t *p = malloc(size ? size : 1);
    memcpy(p, q, n);
    size_t k = net_dns_answer(p, n, size, ip);
    assert(k <= size);
    if (out) memcpy(out, p, k);
    free(p);
    return k;
}

static void test_dns(void) {
    // "a.example", type A, with recursion wanted, and an EDNS record behind it that is left out of the answer
    static const uint8_t q[] = { 0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 1, 'a', 7, 'e', 'x', 'a', 'm', 'p', 'l', 'e', 0, 0, 1, 0, 1,
        0, 0, 41, 4, 208, 0, 0, 0, 0, 0, 0 };
    const size_t name_end = 27;
    uint8_t a[600];
    assert(dns(q, sizeof q, 512, IP(192, 168, 4, 1), a) == name_end + 16);
    static const uint8_t head[12] = { 0x12, 0x34, 0x85, 0x80, 0, 1, 0, 1, 0, 0, 0, 0 };
    static const uint8_t tail[16] = { 0xC0, 12, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4, 192, 168, 4, 1 };
    assert(!memcmp(a, head, 12) && !memcmp(a + 12, q + 12, name_end - 12) && !memcmp(a + name_end, tail, 16));
    // no address now: server failure; another type: an empty answer; no room for the record: an empty answer
    assert(dns(q, sizeof q, 512, 0, a) == name_end && a[3] == 0x82 && !a[7] && !a[11]);
    uint8_t w[600];
    memcpy(w, q, sizeof q); w[24] = 28;
    assert(dns(w, sizeof q, 512, IP(192, 168, 4, 1), a) == name_end && a[3] == 0x80 && !a[7]);
    assert(dns(q, name_end, name_end, IP(192, 168, 4, 1), a) == name_end && !a[7]);
    // refused: an answer, another kind of request, two questions, a compressed name, a name without an end
    memcpy(w, q, sizeof q); w[2] = 0x81; assert(!dns(w, sizeof q, 512, 1, NULL));
    memcpy(w, q, sizeof q); w[2] = 0x28; assert(!dns(w, sizeof q, 512, 1, NULL));
    memcpy(w, q, sizeof q); w[5] = 2; assert(!dns(w, sizeof q, 512, 1, NULL));
    memcpy(w, q, sizeof q); w[12] = 0xC0; assert(!dns(w, sizeof q, 512, 1, NULL));
    memcpy(w, q, sizeof q); w[14] = 63; assert(!dns(w, sizeof q, 512, 1, NULL));
    for (size_t n = 0; n < name_end; n++) assert(!dns(q, n, n, 1, NULL));
    for (int i = 0; i < 300000; i++) {
        size_t n = (size_t)rand() % 80;
        for (size_t k = 0; k < n; k++) w[k] = (uint8_t)(rand() % 3 ? rand() % 6 : rand());
        if (n > 5) { w[2] &= 1; w[4] = 0; w[5] = 1; }
        dns(w, n, n + (size_t)rand() % 20, 0xC0A80401, NULL);
    }
}

// ---------------------------------------------------------------- load

static void test_load(void) {
    net_load_t l = { 0 };
    int64_t t = 5000;
    uint32_t f = 0xFFFFFF00u;                   // the counter may run over
    int said = 0;
#define RUN(seconds, frames, low) do { for (int k = 0; k < (seconds) * 4; k++) { t += 250; f += (frames) / 4; said += net_load_step(&l, t, f, low); } } while (0)
    RUN(100, 100, 90000);                       // light traffic
    RUN(1, 1000, 50000); RUN(20, 0, 50000);     // too short
    assert(said == 0);
    RUN(10, 1000, 50000); assert(said == 0);    // heavy: written down when it is over
    RUN(4, 0, 50000); assert(said == 0);
    RUN(4, 0, 50000); assert(said == 1);
    RUN(10, 1000, 49000); RUN(10, 0, 49000); assert(said == 1);     // soon after, and nothing new
    RUN(10, 1000, 40000); RUN(10, 0, 40000); assert(said == 2);     // it fell
    RUN(700, 0, 40000); assert(said == 2);
    RUN(200, 1000, 40000); assert(said == 3);   // goes on for minutes
    RUN(60, 1000, 10000); RUN(3, 1000, 10000); assert(said == 4);
    RUN(1300, 1000, 10000); assert(said == 6);  // every 10 minutes
    net_load_t late = { 0 };                    // the first look sees all frames since the start: no load
    assert(!net_load_step(&late, 100000, 5000000, 1) && !late.busy);
#undef RUN
}

int main(void) {
    test_load();
    test_config();
    test_changes();
    test_parse();
    test_dhcp_range();
    test_dhcp_range_bad();
    test_links();
    test_pick();
    test_subnets();
    test_hotspot();
    test_wifi();
    test_ping();
    test_dhcp_name();
    test_dns();
    puts("net: all tests passed");
}
