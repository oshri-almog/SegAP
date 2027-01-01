// Which settings boards get (board_plan.c) and their HaLow channels (halow_plan.c), against what HaLowRouter's own model of its firmware
// answers (fake_boards/*.json). "./t plan <config> <status> <case>" prints one change: fake_boards/against.mjs gives it to that model.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "board_plan.h"
#include "halow_plan.h"
#include "fake_boards/plans.h"

typedef struct { const char *name, *xiao; } job_t;      // xiao: why a XIAO can't
static const job_t jobs[] = {
    { "internet", NULL }, { "internet-bases", NULL }, { "internet-clash", NULL }, { "unused", NULL }, { "halow-off", NULL },
    { "route", "can't take its internet" }, { "wifi", "no access point|can't be an access point" }, { "halow", "can't be an access point" }, { "both", "can't be an access point" },
    { "two-nets", "can't be an access point" }, { "mesh-gw", "can't be an access point" }, { "mesh-point", "mesh" }, { "halow-alone", "can't be an access point" }, { "keep-halow", "can't be an access point" },
};
#define JOBS ((int)(sizeof jobs / sizeof jobs[0]))

static void make(const char *job, segap_plan_t *p, board_ask_t *a) {
    memset(p, 0, sizeof *p);
    memset(a, 0, sizeof *a);
    a->plan = p;
    a->hotspots = true;
    a->wifi_channel = 6;
    const bool out = !strncmp(job, "internet", 8) || !strcmp(job, "unused") || !strcmp(job, "halow-off") || !strcmp(job, "mesh-point");
    const int home = add_net(p, "g1", "Home", "home-pass \"1\\"), cams = add_net(p, "g2", "Cameras", "cams-pass");
    p->net[cams].dns1 = ip4(9, 9, 9, 10);
    segap_plan_link_t *l = add_link(p, "0E5EA1000001", "RC32 A", out, out && strcmp(job, "unused"));
    strcpy(l->halow.region, "US");
    if (!strcmp(job, "internet-bases")) { l->halow.n_bases = 1; memcpy(l->halow.bases[0], "\x0E\x5E\xA1\0\0\x77", 6); }
    if (!strncmp(job, "internet", 8) && strcmp(job, "internet-clash")) halow(l, SEGAP_HALOW_STA, "Field", "field-pass");
    if (!strcmp(job, "internet-clash")) a->usb_third = 201;
    if (!strcmp(job, "halow-off")) l->halow.mode = SEGAP_HALOW_OFF;
    if (!strcmp(job, "route")) { l->n_behind = 1; l->behind[0].ip = ip4(192, 168, 9, 0); l->behind[0].mask = ip4(255, 255, 255, 0); }
    if (!strcmp(job, "wifi") || !strcmp(job, "both") || !strcmp(job, "two-nets")) { segap_plan_seg_t *s = add_seg(p, home, 0, false, "SegAP"); s->channel = 3; s->tx_dbm = 14; }
    if (!strcmp(job, "halow") || !strcmp(job, "both") || !strcmp(job, "keep-halow")) add_seg(p, home, 0, true, "SegAP-HaLow");
    if (!strcmp(job, "two-nets")) add_seg(p, cams, 0, true, "SegAP Cameras-HaLow");
    if (!strcmp(job, "mesh-gw")) add_seg(p, home, 0, true, "Mesh");
    if (!strcmp(job, "halow") || !strcmp(job, "both") || !strcmp(job, "two-nets") || !strcmp(job, "halow-alone")) halow(l, SEGAP_HALOW_AP, "SegAP-HaLow", "home-pass \"1\\");
    if (!strcmp(job, "mesh-gw")) halow(l, SEGAP_HALOW_MESH_GW, "Mesh", "mesh-pass");
    if (!strcmp(job, "mesh-point")) { halow(l, SEGAP_HALOW_MESH_POINT, "Mesh", "mesh-pass"); l->halow.channel = 8; l->halow.bw = 4; }
    a->halow_channel = 24;
    a->halow_bw = 4;
}

static bool one_of(const char *text, const char *parts) {
    char t[120];
    strcpy(t, parts);
    for (char *p = strtok(t, "|"); p; p = strtok(NULL, "|")) if (strstr(text, p)) return true;
    return false;
}

static void nothing_twice(board_ask_t *a, const board_status_t *st, cJSON *config, const board_want_t *w) {
    cJSON *d = board_diff(w->set, config, true);
    if (d) merge(config, d);
    cJSON_Delete(d);
    board_want_t again;
    a->ours = w->ours;
    board_want(a, st, config, &again);
    assert(again.set && !again.problem[0]);
    d = board_diff(again.set, config, false);
    if (d) { puts(cJSON_Print(d)); abort(); }
    cJSON_Delete(again.set);
}

static void test_jobs(const char *board, const char *version) {
    cJSON *f = fixture(board, version);
    board_status_t st;
    assert(board_status_read(at(f, "status"), &st) && st.can_confirm && st.rev[0] && st.can_client && st.factory_login);
    assert(st.can_isolate == !strcmp(version, "1.11") && st.can_wifi == !strcmp(board, "rc32") && st.can_ap == st.can_wifi && st.can_wan == st.can_wifi);
    for (int i = 0; i < JOBS; i++) {
        segap_plan_t *p = calloc(1, sizeof *p);
        board_ask_t a;
        board_want_t w, blind;
        cJSON *config = cJSON_Duplicate(at(f, "config"), true);
        make(jobs[i].name, p, &a);
        board_want(&a, &st, config, &w);
        board_want(&a, &st, NULL, &blind);
        assert(w.hash == blind.hash && w.ours == blind.ours);
        cJSON_Delete(blind.set);
        if (!st.can_wan && jobs[i].xiao) { if (!one_of(w.problem, jobs[i].xiao) || w.set) { printf("%s: \"%s\"\n", jobs[i].name, w.problem); abort(); } }
        else {
            if (w.problem[0] || !w.set) { printf("%s %s %s: \"%s\"\n", board, version, jobs[i].name, w.problem); abort(); }
            nothing_twice(&a, &st, config, &w);
            // and with passwords left out, as GET /api/config and the console tell them
            cJSON *masked = cJSON_Duplicate(config, true), *d;
            cJSON_ReplaceItemInObject(cJSON_GetObjectItem(masked, "wifi"), "ap_pass", cJSON_CreateString("")); cJSON_AddTrueToObject(cJSON_GetObjectItem(masked, "wifi"), "ap_pass_set");
            cJSON_ReplaceItemInObject(cJSON_GetObjectItem(masked, "halow"), "pass", cJSON_CreateString("")); cJSON_AddTrueToObject(cJSON_GetObjectItem(masked, "halow"), "pass_set");
            board_want_t m;
            board_want(&a, &st, masked, &m);
            d = board_diff(m.set, masked, false); assert(!d);
            d = board_diff(m.set, masked, true); assert((d != NULL) == (m.secrets)); cJSON_Delete(d);
            cJSON_Delete(m.set); cJSON_Delete(masked);
        }
        cJSON_Delete(w.set); cJSON_Delete(config); free(p);
    }
    cJSON_Delete(f);
}

static void test_details(void) {
    cJSON *f = fixture("rc32", "1.11"), *config = cJSON_Duplicate(at(f, "config"), true), *d;
    board_status_t st;
    board_status_read(at(f, "status"), &st);
    st.eth_link = false;
    segap_plan_t *p = calloc(1, sizeof *p);
    board_ask_t a;
    board_want_t w;
    // what 0.2 writes, and nothing else: a board that only leads to somebody's networks
    make("route", p, &a);
    board_want(&a, &st, config, &w);
    d = board_diff(w.set, config, true);
    char *t = cJSON_PrintUnformatted(d);
    assert(!strcmp(t, "{\"usb\":{\"mode\":\"wan\"},\"wan\":{\"ifs\":{\"usb\":{\"dhcp\":false,\"ip\":\"10.48.1.2\",\"mask\":\"255.255.255.0\",\"gw\":\"10.48.1.1\",\"dns1\":\"9.9.9.9\",\"dns2\":\"1.0.0.1\"}}}}"));
    free(t); cJSON_Delete(d); cJSON_Delete(w.set);
    assert(!w.managed && !w.secrets && !w.factory && w.ours == OURS_CLIENT);
    make("unused", p, &a);
    board_want(&a, &st, config, &w);
    t = cJSON_PrintUnformatted(w.set); assert(!strcmp(t, "{\"usb\":{\"mode\":\"lan\"}}")); free(t); cJSON_Delete(w.set);

    // a board that was an access point: the address from then doesn't stay on its HaLow side; one that somebody typed in does
    cJSON *old = cJSON_Duplicate(config, true), *ifs = cJSON_GetObjectItem(cJSON_GetObjectItem(old, "wan"), "ifs");
    cJSON_DeleteItemFromObject(ifs, "usb"); cJSON_DeleteItemFromObject(ifs, "halow");
    cJSON_AddItemToObject(ifs, "usb", cJSON_Parse("{\"dhcp\":false,\"ip\":\"10.48.1.2\",\"gw\":\"10.48.1.1\"}"));
    cJSON_AddItemToObject(ifs, "halow", cJSON_Parse("{\"dhcp\":false,\"ip\":\"10.48.1.2\",\"gw\":\"10.48.1.1\"}"));
    for (int i = 0; i < 2; i++) {
        make(i ? "internet" : "unused", p, &a);
        board_want(&a, &st, old, &w);
        assert(cJSON_IsTrue(at(w.set, "wan.ifs.halow.dhcp")) && !at(w.set, "wan.ifs.usb"));
        nothing_twice(&a, &st, old, &w);
        cJSON_Delete(w.set);
        cJSON_ReplaceItemInObject(cJSON_GetObjectItem(ifs, "halow"), "dhcp", cJSON_CreateFalse());
    }
    cJSON_ReplaceItemInObject(cJSON_GetObjectItem(ifs, "halow"), "ip", cJSON_CreateString("192.168.9.7"));
    board_want(&a, &st, old, &w); assert(!at(w.set, "wan")); cJSON_Delete(w.set);
    cJSON_Delete(old);

    // both radios
    make("both", p, &a);
    p->net[0].reach_nets = 0;
    board_want(&a, &st, config, &w);
    assert(w.managed && w.secrets && w.factory && w.client && w.seg[0] == 0 && w.seg[1] == 1 && w.ours == (OURS_CLIENT | OURS_WIFI | OURS_HALOW_AP | OURS_HALOW_LAN) && !w.note[0]);
    assert(!strcmp(text(w.set, "wifi.ap_pass"), "home-pass \"1\\") && at(w.set, "wifi.ap_channel")->valueint == 3 && at(w.set, "wifi.tx_power_qdbm")->valueint == 56);
    assert(!strcmp(text(w.set, "wifi.lan.ip"), "10.192.15.129") && !strcmp(text(w.set, "wifi.lan.dhcp_end"), "10.192.15.188") && cJSON_IsFalse(at(w.set, "wifi.lan.nat")));
    assert(!strcmp(text(w.set, "wan.ifs.usb.dns1"), "1.1.1.1") && !strcmp(text(w.set, "eth.mode"), "off") && cJSON_IsFalse(at(w.set, "sys.dns_proxy")) && cJSON_IsFalse(at(w.set, "wifi.lan.isolate")));
    assert(at(w.set, "halow.channel")->valueint == 24 && at(w.set, "halow.bw")->valueint == 4);
    cJSON_Delete(w.set);
    a.halow_channel = 0;                        // not chosen yet
    board_want(&a, &st, config, &w); assert(w.choose); cJSON_Delete(w.set);
    // devices that are blocked; a network's own channel is left to SegAP
    make("both", p, &a);
    p->seg[0].channel = 0; p->n_blocked = 4;    // one twice, and an address that the board would refuse
    memcpy(p->blocked[1], "\x0E\x5E\xA1\1\2\3", 6); memcpy(p->blocked[2], p->blocked[1], 6); memcpy(p->blocked[3], "\x0E\x5E\xA1\1\2\4", 6);
    board_want(&a, &st, config, &w);
    assert(at(w.set, "wifi.ap_channel")->valueint == 6 && !strcmp(cJSON_GetArrayItem(at(w.set, "wifi.blocked"), 0)->valuestring, "0E:5E:A1:01:02:03") && cJSON_GetArraySize(at(w.set, "wifi.blocked")) == 2);
    const uint64_t hash = w.hash;
    cJSON_Delete(w.set);
    // "Stop": the 2.4 GHz hotspot goes, once; HaLow stays
    a.hotspots = false; a.ours = w.ours;
    board_want(&a, &st, config, &w);
    assert(w.hash != hash && !strcmp(text(w.set, "wifi.mode"), "off") && !at(w.set, "wifi.ap_ssid") && !strcmp(text(w.set, "halow.mode"), "ap") && w.ours == (OURS_CLIENT | OURS_HALOW_AP | OURS_HALOW_LAN));
    a.ours = w.ours; cJSON_Delete(w.set);
    d = cJSON_Duplicate(config, true); cJSON_ReplaceItemInObject(cJSON_GetObjectItem(d, "wifi"), "mode", cJSON_CreateString("off"));
    board_want(&a, &st, d, &w); assert(!at(w.set, "wifi")); cJSON_Delete(w.set); cJSON_Delete(d);

    // an access point without a network for its Wi-Fi: HaLowRouter's own hotspot goes off, and stays our business
    char own[4][16];
    for (int i = 0; i < 2; i++) {
        make(i ? "halow-off" : "halow", p, &a);
        p->link[0].source = false;
        board_want(&a, &st, config, &w); assert(!strcmp(text(w.set, "wifi.mode"), "off")); cJSON_Delete(w.set);
        board_owns(p, 0, own); assert(!strcmp(own[i ? 1 : 2], "wifi"));
    }
    make("internet", p, &a);            // not on one that gives internet: that is as it was set up
    board_want(&a, &st, config, &w); assert(!at(w.set, "wifi")); cJSON_Delete(w.set);
    // its network leaves an access point that has a name of its own: HaLowRouter's addresses again, with NAT
    make("halow-alone", p, &a);
    a.ours = OURS_CLIENT | OURS_HALOW_AP | OURS_HALOW_LAN;
    board_want(&a, &st, config, &w);
    assert(!strcmp(text(w.set, "halow.lan.ip"), "192.168.150.1") && cJSON_IsTrue(at(w.set, "halow.lan.nat")) && !strcmp(text(w.set, "halow.mode"), "ap") && w.ours == (OURS_CLIENT | OURS_HALOW_AP));
    cJSON_Delete(w.set);
    // a password that got lost never opens a network
    make("both", p, &a); p->net[0].password[0] = 0;
    board_want(&a, &st, config, &w); assert(!w.set && strstr(w.problem, "password is missing"));
    make("internet", p, &a); p->link[0].halow.password[0] = 0;
    board_want(&a, &st, config, &w); assert(!w.set && strstr(w.problem, "password is missing"));
    p->link[0].halow.open = true;
    board_want(&a, &st, config, &w); assert(cJSON_IsTrue(at(w.set, "halow.open"))); cJSON_Delete(w.set);

    // networks kept apart
    make("two-nets", p, &a);
    board_want(&a, &st, config, &w); assert(cJSON_IsTrue(at(w.set, "wifi.lan.isolate")) && cJSON_IsTrue(at(w.set, "halow.lan.isolate")) && !w.note[0]); cJSON_Delete(w.set);
    p->net[0].reach_nets = 2;
    board_want(&a, &st, config, &w); assert(cJSON_IsTrue(at(w.set, "wifi.lan.isolate")) && strstr(w.note, "don't reach each other")); cJSON_Delete(w.set);
    p->net[1].reach_nets = 1;
    board_want(&a, &st, config, &w); assert(cJSON_IsFalse(at(w.set, "wifi.lan.isolate")) && !w.note[0]); cJSON_Delete(w.set);
    st.can_isolate = false; p->net[1].reach_nets = 0;
    board_want(&a, &st, config, &w); assert(!at(w.set, "wifi.lan.isolate") && strstr(w.note, "RC32 A can't keep Home and Cameras apart: update its firmware")); cJSON_Delete(w.set);
    st.can_isolate = true;

    // its link is gone, or off: our radios go off, a hand-made one stays
    make("both", p, &a);
    a.link = -1; a.ours = OURS_WIFI | OURS_CLIENT;
    board_want(&a, &st, config, &w); t = cJSON_PrintUnformatted(w.set); assert(!strcmp(t, "{\"wifi\":{\"mode\":\"off\"}}") && !w.ours); free(t); cJSON_Delete(w.set);
    a.link = 0; p->link[0].enabled = false; a.ours = OURS_WIFI | OURS_HALOW_AP;
    board_want(&a, &st, config, &w); t = cJSON_PrintUnformatted(w.set); assert(!strcmp(t, "{\"wifi\":{\"mode\":\"off\"},\"halow\":{\"mode\":\"off\"}}")); free(t); cJSON_Delete(w.set);
    a.ours = 0;
    board_want(&a, &st, config, &w); assert(!w.set && !w.problem[0]);
    // from access point to internet, without a word about HaLow: both radios off, the DNS proxy back
    make("unused", p, &a);
    a.ours = OURS_WIFI | OURS_HALOW_AP | OURS_CLIENT;
    board_want(&a, &st, config, &w); assert(!strcmp(text(w.set, "wifi.mode"), "off") && !strcmp(text(w.set, "halow.mode"), "off") && cJSON_IsTrue(at(w.set, "sys.dns_proxy")) && !w.ours); cJSON_Delete(w.set);
    a.ours = OURS_HALOW_UP;                     // the settings of a HaLow client are left to the user now: it stays connected
    board_want(&a, &st, config, &w); assert(!at(w.set, "halow")); cJSON_Delete(w.set);

    make("unused", p, &a);                      // it only had our addresses: HaLowRouter's own again
    a.ours = OURS_HALOW_LAN | OURS_CLIENT;
    board_want(&a, &st, config, &w); assert(!strcmp(text(w.set, "halow.lan.ip"), "192.168.150.1") && !at(w.set, "halow.mode") && !w.ours); cJSON_Delete(w.set);

    // a second way to the internet: the board would refuse to switch its DNS proxy off
    make("wifi", p, &a);
    st.eth_link = true;
    board_want(&a, &st, config, &w); assert(!at(w.set, "eth") && cJSON_IsTrue(at(w.set, "sys.dns_proxy")) && strstr(w.note, "second way")); cJSON_Delete(w.set);
    st.eth_link = false;
    cJSON_ReplaceItemInObject(cJSON_GetObjectItem(config, "halow"), "mode", cJSON_CreateString("sta"));
    board_want(&a, &st, config, &w); assert(!strcmp(text(w.set, "eth.mode"), "off") && cJSON_IsTrue(at(w.set, "sys.dns_proxy"))); cJSON_Delete(w.set);
    make("keep-halow", p, &a);
    board_want(&a, &st, config, &w); assert(!w.set && strstr(w.problem, "no access point")); cJSON_Delete(w.set);

    // loops: one of our own access points in its list; the same name above and below
    make("internet-bases", p, &a);
    a.n_own = 1; memcpy(a.own[0], "\x0E\x5E\xA1\0\0\x77", 6); strcpy(a.halow_own[0], "SegAP-HaLow");
    board_want(&a, &st, config, &w); assert(!w.set && strstr(w.problem, "loop"));
    make("internet", p, &a);
    a.n_own = 1; memcpy(a.own[0], "\x0E\x5E\xA1\0\0\x55", 6); strcpy(a.halow_own[0], "Field");
    strcpy(st.halow, "sta"); st.halow_up = false;
    board_want(&a, &st, config, &w); assert(!w.set && strstr(w.problem, "pick the one"));
    st.halow_up = true; memcpy(st.halow_bssid, a.own[0], 6);
    board_want(&a, &st, config, &w); assert(!w.set && w.problem[0]);
    st.halow_bssid[5] = 0x66;
    a.own_starts = true;        // that may be ours as well: a moment
    board_want(&a, &st, config, &w); assert(w.wait && !w.problem[0]); cJSON_Delete(w.set);
    a.own_starts = false;
    board_want(&a, &st, config, &w); assert(!strcmp(cJSON_GetArrayItem(at(w.set, "halow.bases"), 0)->valuestring, "0E:5E:A1:00:00:66") && cJSON_IsTrue(at(w.set, "halow.bases_only")));
    nothing_twice(&a, &st, config, &w); cJSON_Delete(w.set);
    st.halow_up = false;                        // once pinned it stays so, also while it isn't connected
    board_want(&a, &st, config, &w); d = board_diff(w.set, config, false); assert(w.set && !d); cJSON_Delete(w.set);

    // a pool that HaLowRouter takes: at most 100, in its /24
    make("wifi", p, &a);
    p->seg[0].ip = ip4(10, 192, 8, 1); p->seg[0].mask = ip4(255, 255, 252, 0); p->seg[0].dhcp_first = ip4(10, 192, 8, 2); p->seg[0].dhcp_last = ip4(10, 192, 11, 254);
    board_want(&a, &st, config, &w); assert(!strcmp(text(w.set, "wifi.lan.dhcp_start"), "10.192.8.2") && !strcmp(text(w.set, "wifi.lan.dhcp_end"), "10.192.8.101")); cJSON_Delete(w.set);
    board_net_t n[2];
    board_nets(config, n); assert(n[0].ip == 0xC0A80401 && !n[1].ip);

    // what the pages may not change
    char owns[4][16];
    make("both", p, &a);
    board_owns(p, 0, owns); assert(!strcmp(owns[0], "usb") && !strcmp(owns[1], "wan.ifs.usb") && !strcmp(owns[2], "wifi") && !strcmp(owns[3], "halow"));
    static const struct { const char *json, *own; } tries[] = { { "{\"sys\":{\"hostname\":\"x\"}}", NULL }, { "{\"wan\":{\"ifs\":{\"eth\":{}}}}", NULL }, { "{\"wan\":{\"ifs\":{\"usb\":{}}}}", "wan.ifs.usb" },
        { "{\"wan\":5}", "wan.ifs.usb" }, { "{\"wifi\":{\"ap_channel\":1}}", "wifi" }, { "{\"usb\":null}", "usb" } };
    for (int i = 0; i < 6; i++) { d = cJSON_Parse(tries[i].json); const char *o = board_owned(d, owns); assert(tries[i].own ? o && !strcmp(o, tries[i].own) : !o); cJSON_Delete(d); }
    make("keep-halow", p, &a); board_owns(p, 0, owns); assert(!strcmp(owns[2], "wifi") && !strcmp(owns[3], "halow.lan"));
    make("unused", p, &a); board_owns(p, 0, owns); assert(!strcmp(owns[0], "usb") && !owns[1][0]);
    board_owns(p, -1, owns); assert(!owns[0][0]);
    cJSON_Delete(config); cJSON_Delete(f); free(p);
}

// ---------------------------------------------------------------- HaLow channels

static int apart(const halow_channel_t *l, int n, const halow_ap_t *a, const halow_ap_t *b) {       // kHz between them
    int f[2] = { 0, 0 };
    for (int i = 0; i < n; i++) { if (l[i].ch == a->channel && l[i].bw == a->bw) f[0] = (int)l[i].khz; if (l[i].ch == b->channel && l[i].bw == b->bw) f[1] = (int)l[i].khz; }
    assert(f[0] && f[1]);
    return abs(f[0] - f[1]) - 500 * (a->bw + b->bw);
}

static void test_channels(void) {
    cJSON *f = fixture("rc32", "1.11");
    static const char *const regions[] = { "US", "EU", "AU" };
    for (int r = 0; r < 3; r++) {
        halow_channel_t l[HALOW_CHANNELS];
        const int n = halow_channels_read(at(at(f, "channels"), regions[r]), l, HALOW_CHANNELS);
        assert(n > 5);
        for (int boards = 1; boards <= 4; boards++) for (int above = 0; above < 2; above++) {
            halow_ap_t ap[4] = { 0 };
            for (int i = 0; i < boards; i++) ap[i] = (halow_ap_t){ .list = l, .n = n };
            const halow_air_t air = { .khz = r == 1 ? 863500 : 926000, .bw = r == 1 ? 1 : 4 };
            int bad, shared = halow_choose(ap, boards, &air, above, &bad), close = 0;
            assert(bad == -1);
            for (int i = 0; i < boards; i++) for (int k = 0; k < i; k++) { const int gap = apart(l, n, &ap[i], &ap[k]); assert((gap >= 0) || shared); close += gap < 1000 * ap[i].bw; }
            printf("%s, %d access points%s: ", regions[r], boards, above ? " and one above" : "");
            for (int i = 0; i < boards; i++) printf("%d/%d ", ap[i].channel, ap[i].bw);
            printf("shared %d close %d\n", shared, close);
            assert(!shared);
            if (r == 0) assert(ap[0].bw == (boards + above <= 3 ? 8 : 4));        // three channels of 8 MHz, six of 4
            if (r == 0 && boards == 3) assert(!close || !above);
        }
        // one that is fixed stays; its width follows from the region
        halow_ap_t ap[3] = { { .list = l, .n = n, .channel = l[0].ch }, { .list = l, .n = n }, { .list = l, .n = n, .bw = 2 } };
        int bad;
        assert(!halow_choose(ap, 3, NULL, 0, &bad) && ap[0].channel == l[0].ch && ap[0].bw == l[0].bw && ap[2].bw == 2);
        ap[1].channel = 200; assert(halow_choose(ap, 3, NULL, 0, &bad) == -1 && bad == 1);
    }
    // too few: they share, and it says so
    halow_channel_t two[] = { { 1, 1, 863500 }, { 3, 1, 864500 } };
    halow_ap_t ap[3] = { { two, 2, 0, 0 }, { two, 2, 0, 0 }, { two, 2, 0, 0 } };
    int bad;
    assert(halow_choose(ap, 3, NULL, 0, &bad) == 1);
    // the worst case for the time it takes: nobody finds room
    halow_channel_t l[HALOW_CHANNELS];
    const int n = halow_channels_read(at(at(f, "channels"), "US"), l, HALOW_CHANNELS);
    halow_ap_t four[4];
    for (int i = 0; i < 4; i++) four[i] = (halow_ap_t){ .list = l, .n = n, .bw = 1 };
    const halow_air_t all[3] = { { 908000, 8 }, { 916000, 8 }, { 924000, 8 } };
    assert(halow_choose(four, 4, all, 3, &bad) == 2);        // only 1 and 3 are free
    assert(halow_channels_read(NULL, l, HALOW_CHANNELS) == 0);
    cJSON_Delete(f);
}

static void test_loops(void) {
    const char own[2][13] = { "0E5EA1000002", "0E5EA1000003" };
    char name[33];
    cJSON *j = cJSON_Parse("{\"units\":[{\"name\":\"wan\",\"self\":true,\"parent\":\"top\",\"fm\":\"0E5EA1000001\"},{\"name\":\"top\",\"parent\":\"b\",\"fm\":\"0E5EA1000008\"},{\"name\":\"b\",\"parent\":\"\",\"fm\":\"0E:5E:A1:00:00:03\"}]}");
    assert(board_loop(j, own, 2, name) && !strcmp(name, "b") && !board_loop(j, own, 1, name) && !board_loop(NULL, own, 2, name));
    cJSON_Delete(j);
    j = cJSON_Parse("{\"units\":[{\"name\":\"a\",\"self\":true,\"parent\":\"b\"},{\"name\":\"b\",\"parent\":\"a\"}]}");      // nonsense ends, too
    assert(!board_loop(j, own, 2, name));
    cJSON *cl = cJSON_Parse("{\"devices\":[{\"mac\":\"0e:5e:a1:00:00:01\",\"ip\":\"10.48.1.7\"},{\"mac\":\"0e:5e:a1:00:00:02\",\"ip\":\"10.48.1.8\"},{\"mac\":\"x\",\"ip\":\"1.2.3.4\"},"
                            "{\"mac\":\"0e:5e:a1:00:00:03\",\"ip\":\"\"},7,{\"mac\":\"0e:5e:a1:00:00:01\",\"ip\":\"10.48.1.9\"}]}");
    static const uint8_t bad[2][6] = { { 0x0E, 0x5E, 0xA1, 0, 0, 3 }, { 0x0E, 0x5E, 0xA1, 0, 0, 1 } };
    uint32_t ip[3] = { 0 };
    assert(board_blocked(cl, bad, 2, ip, 3) == 2 && ip[0] == 0x0A300107 && ip[1] == 0x0A300109 && board_blocked(cl, bad, 2, ip, 1) == 1 && !board_blocked(NULL, bad, 2, ip, 3));
    cJSON_Delete(cl);
    cJSON_Delete(j);
}

static int print_plan(char **v) {       // for against.mjs
    cJSON *in[2];
    for (int i = 0; i < 2; i++) {
        FILE *f = fopen(v[2 + i], "rb");
        char *t = calloc(1, 200000);
        if (!f || !fread(t, 1, 199999, f)) return 2;
        fclose(f);
        in[i] = cJSON_Parse(t);
        free(t);
    }
    segap_plan_t *p = calloc(1, sizeof *p);
    board_ask_t a;
    board_want_t w;
    board_status_t st;
    if (!board_status_read(in[1], &st)) return 2;
    make(v[4], p, &a);
    a.ours = (uint8_t)atoi(v[5]);
    board_want(&a, &st, in[0], &w);
    cJSON *d = board_diff(w.set, in[0], false);
    char *t = cJSON_PrintUnformatted(d);
    if (w.problem[0]) printf("PROBLEM %s\n", w.problem);
    else printf("%d %s\n", w.ours, d ? t : "NONE");
    free(t); cJSON_Delete(d); cJSON_Delete(w.set); cJSON_Delete(in[0]); cJSON_Delete(in[1]); free(p);
    return 0;
}

int main(int n, char **v) {
    if (n == 2) { for (int i = 0; i < JOBS; i++) puts(jobs[i].name); return 0; }
    if (n > 5) return print_plan(v);
    static const char *const boards[] = { "rc32", "xiao" }, *const versions[] = { "1.10", "1.11" };
    for (int i = 0; i < 4; i++) test_jobs(boards[i / 2], versions[i % 2]);
    test_details();
    test_channels();
    test_loops();
    printf("board_plan: %d jobs on 4 boards, details, channels, loops passed\n", JOBS);
}
