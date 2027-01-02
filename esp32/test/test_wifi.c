// test/run.sh wifi
#include "wifi_rules.h"
#include "net_rules.h"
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

    net_known_t c[NET_KNOWN] = { { "Far", "12345678" }, { "Office", "12345678" }, { "Home", "12345678" }, { "Cafe", "12345678" } };
    int known = 4;
    net_try_t t[NET_KNOWN] = { 0 };
    net_ap_t f[] = { ap("Cafe", -30, 1, true), ap("Home", -40, 6, false), ap("Office", -84, 1, false), ap("Far", -90, 1, false) };
    int a;
    assert(net_pick_wifi(c, known, t, f, 4, 0, 0, false, &a) == 1 && a == 2);        // the config's order, not the signal
    net_try_failed(&t[1], true, 0);
    assert(t[1].not_before == 10000 && t[1].blind_before == 0 && net_pick_wifi(c, known, t, f, 4, 0, 0, false, &a) == 2 && a == 1);
    net_try_failed(&t[2], true, 0);
    assert(net_pick_wifi(c, known, t, f, 4, 0, 0, false, &a) == 0 && a == 3);        // the weak one last
    net_try_failed(&t[0], true, 0);
    assert(net_pick_wifi(c, known, t, f, 4, 0, 0, false, &a) == -1 && a == -1);      // Cafe is an open network: not ours
    assert(net_pick_wifi(c, known, t, f, 4, 10000, 0, false, &a) == 1);
    c[3].password[0] = 0;
    assert(net_pick_wifi(c, known, t, f, 4, 0, 0, false, &a) == 3 && a == 0);
    for (int i = 0; i < 3; i++) net_try_failed(&t[i], false, 0);
    assert(net_pick_wifi(c, known, t, f, 0, 0, 5, false, &a) == 3 && a == -1);       // nothing seen, one is due: blind
    assert(net_pick_wifi(c, known, t, f, 0, 99999, 5, false, &a) == 1 && net_pick_wifi(c, known, t, f, 0, 99999, 6, false, &a) == 2);
    for (int i = 0; i < 9; i++) net_try_failed(&t[1], false, 99999);    // long missed, then back: joined at once
    assert(net_pick_wifi(c, known, t, f, 0, 99999, 1, false, &a) == 2 && net_pick_wifi(c, known, t, f, 4, 99999, 0, false, &a) == 1 && a == 2);
    known = 0;
    assert(net_pick_wifi(c, known, t, f, 4, 0, 1, false, &a) == -1);
    for (int i = 0; i < 400; i++) net_try_failed(&t[0], true, 0);
    assert(t[0].fails == 255 && t[0].not_before == 300000);
    assert(net_search_due(0, 1000, true) && net_search_due(1000, 2000, false) && !net_search_due(1000, 600999, true) && net_search_due(1000, 601000, true));
    assert(net_search_delay(0, false) == 1000 && net_search_delay(4000000000u, false) == 120000 && net_search_delay(0, true) == 60000);

    // One name on both bands: the hotspot's band first, unless it is weak there; an open one of the same name is never taken
    net_known_t both = { "Both", "12345678" };
    net_try_t none = { 0 };
    net_ap_t g[] = { ap("Both", -40, 6, false), ap("Both", -60, 44, false), ap("Both", -30, 1, true) };
    assert(net_pick_wifi(&both, 1, &none, g, 3, 0, 0, false, &a) == 0 && a == 0);
    assert(net_pick_wifi(&both, 1, &none, g, 3, 0, 0, true, &a) == 0 && a == 1);
    g[1].rssi = -88;
    assert(net_pick_wifi(&both, 1, &none, g, 3, 0, 0, true, &a) == 0 && a == 0);
    assert(net_pick_wifi(&both, 1, &none, g + 2, 1, 0, 0, true, &a) == -1);         // seen, but somebody else's: not tried blind either
    n = 0;
    for (int i = 0; i < 3; i++) n = net_scan_add(l, n, 4, &g[i]);
    assert(n == 2);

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

// ---------------------------------------------------------------- channels

static void test_channels(void) {
    net_channel_t t[NET_CHANNELS];
    size_t n = 0;
    assert(net_auto_channel(NULL, 0, false, false, NULL, 0, NULL, 0) == 6);
    n = net_channel_add(t, n, NET_CHANNELS, 6, -40);
    assert(net_auto_channel(t, n, false, false, NULL, 0, NULL, 0) == 1);
    n = net_channel_add(t, n, NET_CHANNELS, 1, -40);
    n = net_channel_add(t, n, NET_CHANNELS, 11, -80);
    n = net_channel_add(t, n, NET_CHANNELS, 11, -120);
    assert(n == 3 && t[2].networks == 2 && t[2].strongest == -80 && t[2].load == 15);
    assert(net_auto_channel(t, n, false, false, NULL, 0, NULL, 0) == 11);
    assert(net_channel_add(t, n, NET_CHANNELS, 0, -40) == n && net_channel_add(t, 3, 3, 9, -40) == 3);
    uint8_t own[] = { 11 };                                     // a radio of ours counts more than a full house
    for (int i = 0; i < 200; i++) n = net_channel_add(t, n, NET_CHANNELS, (uint8_t)(1 + i % 8), -40);
    assert(net_auto_channel(t, n, false, false, NULL, 0, own, 1) != 11);
    for (int i = 0; i < 400; i++) n = net_channel_add(t, n, NET_CHANNELS, 200, -30);
    assert(t[n - 1].networks == 255);

    const uint8_t us[] = { 36, 40, 44, 48, 149, 153, 157, 161, 165 }, jp[] = { 36, 40, 44, 48 };
    assert(net_auto_channel(NULL, 0, true, false, us, 9, NULL, 0) == 36 && net_auto_channel(NULL, 0, true, true, us, 9, NULL, 0) == 36);
    assert(net_auto_channel(NULL, 0, true, false, NULL, 0, NULL, 0) == 0);
    n = net_channel_add(t, 0, NET_CHANNELS, 40, -50);
    assert(net_auto_channel(t, n, true, false, jp, 4, NULL, 0) == 36 && net_auto_channel(t, n, true, true, jp, 4, NULL, 0) == 44);
    for (int c = 36; c < 49; c += 4) n = net_channel_add(t, n, NET_CHANNELS, (uint8_t)c, -50);
    assert(net_auto_channel(t, n, true, true, us, 9, NULL, 0) == 149 && net_auto_channel(t, n, true, false, us, 9, NULL, 0) == 149);
    n = net_channel_add(t, n, NET_CHANNELS, 149, -30);
    n = net_channel_add(t, n, NET_CHANNELS, 161, -30);
    assert(net_auto_channel(t, n, true, false, us, 9, NULL, 0) == 153);
    for (int i = 1; i < 9; i++) assert(net_auto_channel(t, n, true, true, us, (size_t)i, NULL, 0) != 165);     // 165 has no partner
}

static void test_spread(void) {
    net_board_t b[NET_BOARDS] = { { "wifi:a", 0, 0 }, { "wifi:b", 0, 0 }, { "wifi:c", 0, 0 } }, had[NET_BOARDS];
    assert(net_spread(b, 2, NULL, 0, 6, NULL, 0) && b[0].chosen == 1 && b[1].chosen == 11);     // beside our own radio on 6
    memcpy(had, b, sizeof b);
    assert(!net_spread(b, 2, had, 2, 6, NULL, 0) && b[0].chosen == 1 && b[1].chosen == 11);     // stays
    b[2] = (net_board_t){ "wifi:c", 9, 0 };                                                     // one set by hand in the way of the second
    assert(net_spread(b, 3, had, 2, 6, NULL, 0) && b[0].chosen == 1 && b[2].chosen == 9 && b[1].chosen == 11);     // 11 is still the least bad
    memcpy(had, b, sizeof b);
    had[1].chosen = 11;
    b[2].channel = 6;
    assert(net_spread(b, 3, had, 3, 0, NULL, 0) && b[0].chosen == 1 && b[1].chosen == 11 && b[2].chosen == 6);
    net_board_t four[NET_BOARDS] = { { "wifi:a", 3, 0 }, { "wifi:b", 9, 0 }, { "wifi:c", 0, 0 }, { "wifi:d", 0, 0 } };
    assert(net_spread(four, 4, NULL, 0, 0, NULL, 0) && four[0].chosen == 3 && four[1].chosen == 9 && four[2].chosen && four[3].chosen);
    assert(four[2].chosen != four[3].chosen && !net_spread(b, 0, NULL, 0, 6, NULL, 0));
}

// ---------------------------------------------------------------- another DHCP server

static void test_now(void) {
    net_now_in_t i = { .wanted = true, .two_bands = true };
    // joined on 5 GHz: it leaves, and only then the bands change; what the radio is at comes to its end first
    i.joined = 48; assert(net_now_band(&i) == NET_NOW_LEAVE && !net_now_channel(&i));
    i.busy = true; assert(net_now_band(&i) == NET_NOW_FINE); i.joined = 0; assert(net_now_band(&i) == NET_NOW_FINE && !net_now_channel(&i));
    i.busy = false; assert(net_now_band(&i) == NET_NOW_BAND);
    i.only_24 = true; assert(net_now_band(&i) == NET_NOW_FINE);
    i.only_24 = false; i.joined = 6; assert(net_now_band(&i) == NET_NOW_BAND);          // joined where it may stay
    i.only_24 = true; i.wanted = false; assert(net_now_band(&i) == NET_NOW_BAND && !net_now_channel(&i));       // switched off: both again, and the uplink stays
    i.only_24 = false; i.joined = 48; assert(net_now_band(&i) == NET_NOW_FINE);
    i = (net_now_in_t){ .wanted = true }; assert(net_now_band(&i) == NET_NOW_FINE && net_now_channel(&i) == 1);      // one band: nothing to switch
    i.channel = 11; assert(net_now_channel(&i) == 11); i.hotspot = 6; assert(!net_now_channel(&i)); i.hotspot = 0; i.joined = 3; assert(!net_now_channel(&i));
}

static void test_discover(void) {
    const uint8_t mac[6] = { 2, 0, 0, 0, 0, 1 };
    uint8_t f[NET_DISCOVER_SIZE], g[sizeof f];
    assert(net_discover(f, mac, 0x12345678) == sizeof f && f[0] == 0xFF && !memcmp(f + 6, mac, 6) && f[12] == 8 && !f[13]);
    uint32_t sum = 0;
    for (int i = 14; i < 34; i += 2) sum += (uint32_t)(f[i] << 8 | f[i + 1]);
    assert((sum & 0xFFFF) + (sum >> 16) == 0xFFFF && (f[16] << 8 | f[17]) == NET_DISCOVER_SIZE - 14);
    assert(!net_dhcp_answer(f, sizeof f, 0x12345678) && !net_dhcp_answer(f, sizeof f, 0));      // ours isn't an answer
    memcpy(g, f, sizeof g);
    g[34] = 0; g[35] = 67; g[36] = 0; g[37] = 68; g[42] = 2;
    assert(net_dhcp_answer(g, sizeof g, 0x12345678) && net_dhcp_answer(g, sizeof g, 0) && !net_dhcp_answer(g, sizeof g, 0x12345679));
    for (size_t n = 0; n < 14 + 20 + 8 + 236; n++) assert(!net_dhcp_answer(g, n, 0));
    g[14] = 0x4F;                       // options in the IP header: the rest lies further back
    assert(!net_dhcp_answer(g, sizeof g, 0));
    g[14] = 0x45; g[20] = 1;            // a later fragment
    assert(!net_dhcp_answer(g, sizeof g, 0));
    srand(2);
    for (int i = 0; i < 200000; i++) {
        memcpy(f, g, sizeof f);
        for (int k = 0; k < 4; k++) f[12 + rand() % 60] = (uint8_t)rand();
        net_dhcp_answer(f, (size_t)rand() % (sizeof f + 1), (uint32_t)rand());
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
    test_dhcp_range();
    test_dhcp_range_bad();
    test_hotspot();
    test_wifi();
    test_channels();
    test_spread();
    test_now();
    test_discover();
    for (int i = -1; i < 300; i++) assert(net_leave_reason(i) && strlen(net_leave_reason(i)) < 60);
    test_load();
    puts("wifi: all tests passed");
}
