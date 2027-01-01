// test/run.sh wifi
#include "wifi_rules.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define IP(a, b, c, d) ((uint32_t)(a) << 24 | (b) << 16 | (c) << 8 | (d))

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
    test_dhcp_range();
    test_dhcp_range_bad();
    test_hotspot();
    test_wifi();
    test_load();
    puts("wifi: all tests passed");
}
