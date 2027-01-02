// The boards' code as a whole (usb_boards.c, board_poll.c, board_change.c, board_http.c) against pretended HaLow boards: what they get, when
// it counts, and the way back when something goes wrong. No board may stay out of reach, none is restarted for nothing, and none ever
// locks this device out. SHOW=1 prints the log.
#include "fake_boards/world.h"

#define A "0E5EA1000001"        // RC32
#define B "0E5EA1000002"        // RC32
#define D "0E5EA1000003"        // RC32
#define X "0E5EA1000009"        // XIAO

static segap_usb_board_t see(const char *serial) { segap_usb_board_t b; assert(segap_usb_board(serial, &b) == ESP_OK); return b; }
static rc_t *rc(const char *serial) { for (int i = 0; i < n_rc; i++) if (!strcmp(rcs[i].serial, serial)) return &rcs[i]; abort(); }
static int note_of(const char *on) { for (int i = 0; i < SEGAP_SEGS; i++) if (!strcmp(notes[i].on, on)) return i; abort(); }
static bool uplink(const char *name) { for (int i = 0; i < USB_NIFS; i++) if (!strcmp(ups[i].name, name)) return ups[i].up; return false; }
static const char *problem(const char *name) { for (int i = 0; i < USB_NIFS; i++) if (!strcmp(ups[i].name, name)) return ups[i].problem; return "no such uplink"; }
static int writes(const rc_t *r) { return r->posts + r->sets; }
static bool done(void) { return step_done == cur.number; }
static uint32_t until(bool (*f)(void), uint32_t ms) { uint32_t t0 = now_ms; while (!f() && now_ms - t0 < ms) run(200); return now_ms - t0; }

static void restart_device(void) {     // what is only in memory is gone
    for (int i = 0; i < BOARDS; i++) { assert(!boards[i].id && !boards[i].talk->taken); forget(&boards[i]); }
    linked_flash((void *)1);
    choice_flash((void *)1);
    atomic_store(&cfg_changed, false);
}

// As after a start of this device; keep: what is in its flash stays.
static void fresh(bool keep) {
    for (int i = 0; i < n_rc; i++) if (rcs[i].plugged) unplug(&rcs[i]);
    run(12000);
    if (!keep) {
        for (int i = 0; i < n_rc; i++) { cJSON_Delete(rcs[i].saved); cJSON_Delete(rcs[i].runs); cJSON_Delete(rcs[i].before); cJSON_Delete(rcs[i].status); cJSON_Delete(rcs[i].channels); free(rcs[i].say); }
        n_rc = 0;
        memset(nvs, 0, sizeof nvs);
        memset(secrets, 0, sizeof secrets);
        cur = (segap_plan_t){ .number = cur.number, .gps.give_boards = true };
    }
    trial_fw = cfg_trial = clash_link = clash_behind = have_here = port_full = false;
    hotspot_on = wifi_up = true;
    safe_mode = SEGAP_SAFE_NO;
    segap_usb_server(false, false);
    safe = false;
    restart_device();
    cur.number++;
    atomic_store(&cfg_new, true);
    run(1000);
}

// ---------------------------------------------------------------- new boards, and both directions

static void test_new(void) {
    fresh(false);
    wifi_up = false;
    plug(new_rc("rc32", "1.11", A));
    run(60000);
    segap_usb_board_t b = see(A);
    assert(b.state == SEGAP_BOARD_READY && !b.error[0] && !strcmp(b.link_id, "u1") && b.up && !strcmp(b.board, "rc32") && b.can_ap && b.can_position && b.login == SEGAP_LOGIN_OK && b.factory_login && !strcmp(b.where, "hub 1"));
    assert(cur.n_link == 1 && cur.link[0].source && uplink("usb:u1") && !strcmp(ups[0].label, "RC32 0001") && done());      // nothing else was online
    plug(new_rc("xiao", "1.10", X));
    run(60000);
    assert(cur.n_link == 2 && !cur.link[1].source && see(X).state == SEGAP_BOARD_READY && !uplink("usb:u2") && !strcmp(problem("usb:u2"), "no such uplink"));
    assert(!writes(rc(A)) && !writes(rc(X)) && !rc(A)->sets && !see(X).can_ap);
    assert(n_sides == 2 && !sides[0].client && sides[0].link == 0 && !sides[0].segs && sides_number == cur.number);
    // five boards: the fifth finds no place
    plug(new_rc("rc32", "1.11", B)); plug(new_rc("rc32", "1.11", D)); plug(new_rc("rc32", "1.11", "0E5EA1000005"));
    run(60000);
    segap_usb_board_t all[6];
    assert(segap_usb_boards(all, 6) == 4 && cur.n_link == 4);
}

static void rig(void) {     // A: both radios; X: internet over "Field"
    const int home = add_net(&cur, "g1", "Home", "home-pass-1");
    segap_plan_link_t *x = add_link(&cur, X, "XIAO", true, true), *a = add_link(&cur, A, "RC32 A", false, false);
    halow(x, SEGAP_HALOW_STA, "Field", "field-pass");
    strcpy(x->halow.region, "US");
    add_seg(&cur, home, 1, false, "SegAP")->channel = 3;
    add_seg(&cur, home, 1, true, "SegAP-HaLow");
    halow(a, SEGAP_HALOW_AP, "SegAP-HaLow", "home-pass-1");
}

static void check_rig(void) {
    const rc_t *a = rc(A), *x = rc(X);
    assert(done() && uplink("usb:u1") && see(X).halow_up && !see(X).failed[0] && !see(X).pending);
    segap_usb_board_t b = see(A);
    assert(b.state == SEGAP_BOARD_READY && !b.error[0] && !b.failed[0] && !b.pending && !strcmp(b.mode, "wan") && !strcmp(b.halow, "ap") && !b.factory_login && b.login == SEGAP_LOGIN_OK);
    assert(!strcmp(b.owns[0], "usb") && !strcmp(b.owns[1], "wan.ifs.usb") && !strcmp(b.owns[2], "wifi") && !strcmp(b.owns[3], "halow"));
    assert(!strcmp(text(a->runs, "wifi.ap_ssid"), "SegAP") && !strcmp(text(a->runs, "wifi.ap_pass"), "home-pass-1") && !strcmp(text(x->runs, "halow.ssid"), "Field"));
    int s = -1;
    for (size_t i = 0; i < n_sides; i++) if (sides[i].client) s = (int)i;
    assert(n_sides >= 2 && s >= 0 && sides[s].link == 1 && sides[s].segs == 3 && sides[s].peer.addr == cur.link[1].peer.addr);
    assert(notes[note_of("wifi:u2")].up && notes[note_of("wifi:u2")].ch == 3 && notes[note_of("wifi:u2")].clients == 2 && notes[note_of("halow:u2")].up && notes[note_of("halow:u2")].ch);
    esp_netif_t *n;
    assert(segap_usb_way(ip4(10, 192, 15, 200), &b, &n) && !strcmp(b.serial, A) && n == segap_usb_netif(A) && !segap_usb_way(ip4(10, 192, 1, 1), &b, NULL));
}

static void test_rig(void) {
    fresh(false);
    rig();
    plug(new_rc("rc32", "1.11", A)); plug(new_rc("xiao", "1.11", X));
    rc_t *a = rc(A), *x = rc(X);
    changed();
    run(4000);
    assert(!done());
    const uint32_t t = until(done, 300000);
    printf("rig from factory settings: %lu s\n", (unsigned long)t / 1000);
    run(20000);
    check_rig();
    assert(writes(a) == 1 && writes(x) == 1 && !a->sets && !x->sets && !a->confirm_ms && !x->confirm_ms && a->restarts == 1 && x->restarts == 1);       // one request each
    assert(see(A).passwords == 1 && strcmp(text(a->runs, "sys.admin_pass"), "admin") && !strcmp(text(x->runs, "sys.admin_pass"), "admin") && !see(X).passwords && a->wrong_most <= 1);
    assert(a->channels_asked == 1 && at(a->runs, "halow.bw")->valueint == 8);
    segap_login_t l;
    assert(segap_usb_login_get(A, &l) == ESP_OK && !strcmp(l.pass, text(a->runs, "sys.admin_pass")) && !a->exports);
    const int w = nvs_writes;
    run(1800000);                               // nothing to do = nothing sent, nothing written to flash
    check_rig();
    assert(writes(a) == 1 && writes(x) == 1 && nvs_writes == w);
    for (int i = 0; i < 3; i++) {               // this device, or a board, restarts
        fresh(true);
        plug(a); run(i * 7000); plug(x);
        run(60000);
        check_rig();
    }
    for (int i = 0; i < 5; i++) { restart(i & 1 ? a : x, 1); run(50000); check_rig(); }
    assert(writes(a) == 1 && writes(x) == 1 && !a->sets);

    // a new password of the network, on the page; another channel: one restart each, and the HaLow access point follows its network
    strcpy(cur.net[0].password, "home-pass-2"); strcpy(cur.link[1].halow.password, "home-pass-2");
    changed(); run(60000); assert(done() && !strcmp(text(a->runs, "wifi.ap_pass"), "home-pass-2") && !strcmp(text(a->runs, "halow.pass"), "home-pass-2") && writes(a) == 2);
    strcpy(cur.net[0].password, "home-pass-1"); strcpy(cur.link[1].halow.password, "home-pass-1"); cur.seg[0].channel = 9;
    changed(); run(60000); assert(done() && at(a->runs, "wifi.ap_channel")->valueint == 9 && writes(a) == 3);
    // somebody changes it at the board: SegAP decides
    set_at(a->saved, "wifi.ap_channel", cJSON_CreateNumber(1)); a->rev++; restart(a, 1);
    run(90000); assert(at(a->runs, "wifi.ap_channel")->valueint == 9 && writes(a) == 4);
    for (int i = 0; i < 6; i++) { set_at(a->saved, "wifi.ap_channel", cJSON_CreateNumber(1)); a->rev += 50; restart(a, 1); run(90000); }     // and again and again
    assert(writes(a) <= 4 + 3 && strstr(see(A).failed, "Something else") && done());
    run(3700000);
    assert(at(a->runs, "wifi.ap_channel")->valueint == 9);
    // a blocked device on the board: its address, but not one of the same device somewhere else
    a->clients = "{\"devices\":[{\"mac\":\"0e:5e:a1:00:00:77\",\"ip\":\"10.192.15.200\"},{\"mac\":\"0e:5e:a1:00:00:77\",\"ip\":\"192.168.44.2\"},{\"mac\":\"0e:5e:a1:00:00:78\",\"ip\":\"10.192.15.201\"}]}";
    memcpy(cur.blocked[0], (uint8_t[]){ 0x0E, 0x5E, 0xA1, 0, 0, 0x77 }, 6);
    cur.n_blocked = 1;
    changed(); run(40000);
    assert(n_blocked_ip == 1 && blocked_ip[0] == ip4(10, 192, 15, 200).addr);
    cur.n_blocked = 0;
    changed(); run(40000);
    assert(!n_blocked_ip);
}

// "Stop", a network that is switched off, moved, a link that is deleted: the radio goes off once, and then it is left alone
static void test_take_back(void) {
    fresh(false);
    rig();
    plug(new_rc("rc32", "1.11", A)); plug(new_rc("xiao", "1.11", X));
    cur.seg[0].channel = 0; no_channel = true;      // the channel isn't decided yet: nothing is written by halves
    changed(); run(30000); assert(!writes(rc(A)) && !done());
    no_channel = false; run(60000); assert(writes(rc(A)) == 1 && at(rc(A)->runs, "wifi.ap_channel")->valueint == 6);
    cur.seg[0].channel = 3;
    changed(); run(200000); check_rig();
    rc_t *a = rc(A);
    int w = writes(a);
    hotspot_on = false;
    run(60000);
    assert(!strcmp(text(a->runs, "wifi.mode"), "off") && !strcmp(text(a->runs, "halow.mode"), "ap") && writes(a) == w + 1 && !notes[note_of("wifi:u2")].up);
    hotspot_on = true;
    run(60000); check_rig();
    w = writes(a);
    cur.n_seg = 1; cur.link[1].halow.mode = SEGAP_HALOW_KEEP;       // the HaLow network is gone
    changed(); run(60000);
    assert(!strcmp(text(a->runs, "halow.mode"), "off") && !strcmp(text(a->runs, "wifi.mode"), "ap") && writes(a) == w + 1 && done());
    set_text(a->saved, "halow.mode", "ap"); a->rev++; restart(a, 1);            // the user switches it on by hand: his business
    run(60000); assert(!strcmp(text(a->runs, "halow.mode"), "ap") && writes(a) == w + 1);
    // from access point to internet: the network leaves, the board is the router again
    cur.n_seg = 0; cur.link[1] = (segap_plan_link_t){ .id = "u2", .name = "RC32 A", .serial = A, .enabled = true, .router = true };
    changed(); run(80000);
    assert(!strcmp(text(a->runs, "usb.mode"), "lan") && !strcmp(text(a->runs, "wifi.mode"), "off") && writes(a) == w + 2 && see(A).state == SEGAP_BOARD_READY && done());
    // the link is deleted while it carries a network
    cur.n_link = 1; cur.n_net = 0; add_net(&cur, "g1", "Home", "home-pass-1"); add_link(&cur, A, "RC32 A", false, false); add_seg(&cur, 0, 1, false, "SegAP")->channel = 3;
    changed(); run(80000); assert(!strcmp(text(a->runs, "wifi.mode"), "ap") && done());
    w = writes(a);
    cur.n_link = 1; cur.n_seg = 0;
    changed(); run(80000);
    assert(!strcmp(text(a->runs, "wifi.mode"), "off") && writes(a) == w + 1 && done() && see(A).state == SEGAP_BOARD_OFF && !see(A).link_id[0]);
    run(600000); assert(writes(a) == w + 1 && cur.n_link == 1);                 // once deleted it stays deleted
}

// ---------------------------------------------------------------- what goes wrong

static void test_wrong_password(void) {     // on the only way to the internet
    fresh(false);
    wifi_up = false;
    segap_plan_link_t *x = add_link(&cur, X, "XIAO", true, true);
    halow(x, SEGAP_HALOW_STA, "Field", "field-pass");
    plug(new_rc("xiao", "1.11", X));
    rc_t *r = rc(X);
    changed(); run(100000);
    assert(done() && uplink("usb:u1") && joined(r) && writes(r) == 1);
    strcpy(cur.link[0].halow.password, "field-pass-wrong");
    changed(); run(100000);
    assert(!done() && !joined(r) && uplink("usb:u1") && writes(r) == 2);        // it waits, and nothing may confirm the change meanwhile
    const uint32_t t = until(done, 900000);
    printf("wrong HaLow password: back after %lu s\n", (unsigned long)(t + 100000) / 1000);
    run(30000);
    assert(joined(r) && uplink("usb:u1") && strstr(see(X).failed, "HaLow didn't connect") && !r->confirm_ms);
    run(7200000);
    assert(writes(r) == 2 && joined(r));
    fresh(true); wifi_up = false; plug(r); run(60000);                          // remembered over a restart
    assert(writes(r) == 2 && see(X).failed[0] && done());
    segap_usb_try_again(X);
    run(400000);
    assert(writes(r) == 3 && joined(r) && see(X).failed[0] && done());
    strcpy(cur.link[0].halow.password, "field-pass");                           // put right: nothing has to be sent
    changed(); run(60000);
    assert(writes(r) == 3 && !see(X).failed[0] && done());
}

static void test_no_client(void) {
    // it takes the settings and never shows up as our client: it goes back by itself, and the configuration is not changed
    fresh(false);
    rig();
    plug(new_rc("rc32", "1.11", A)); plug(new_rc("xiao", "1.11", X));
    rc_t *a = rc(A);
    a->no_show = true;
    changed();
    printf("no client: given up after %lu s\n", (unsigned long)until(done, 900000) / 1000);
    run(60000);
    assert(done() && !strcmp(text(a->runs, "usb.mode"), "lan") && !cur.link[1].router && writes(a) == 1 && strstr(see(A).failed, "RC32 A didn't come back as an access point") && !see(A).passwords);
    assert(!notes[note_of("wifi:u2")].up && strstr(notes[note_of("wifi:u2")].problem, "didn't come back") && see(A).state == SEGAP_BOARD_READY && see(A).login == SEGAP_LOGIN_OK && uplink("usb:u1"));
    for (size_t i = 0; i < n_sides; i++) assert(!sides[i].client && (sides[i].link == 0 || sides[i].link == -1));
    run(3600000); assert(writes(a) == 1);
    a->no_show = false; segap_usb_try_again(NULL); run(100000);
    assert(writes(a) == 2); check_rig();

    // the same without a login: over the console, where nothing goes back by itself
    fresh(false);
    rig();
    plug(new_rc("rc32", "1.11", A)); plug(new_rc("xiao", "1.11", X));
    a = rc(A);
    set_text(a->saved, "sys.admin_pass", "somebody's"); set_text(a->runs, "sys.admin_pass", "somebody's");
    a->no_show = true;
    strcpy(cur.link[1].halow.region, "US"); cur.link[1].halow.channel = 8; cur.link[1].halow.bw = 4;
    changed(); run(600000);
    assert(!strcmp(text(a->runs, "usb.mode"), "lan") && a->sets == 2 && !a->posts && strstr(see(A).failed, "didn't come back") && see(A).login == SEGAP_LOGIN_REFUSED && a->wrong_most == 1 && done());
    a->no_show = false; segap_usb_try_again(A); run(200000);
    assert(!strcmp(text(a->runs, "usb.mode"), "wan") && !strcmp(text(a->runs, "wifi.ap_pass"), "home-pass-1") && a->sets == 3 && done() && !see(A).failed[0] && see(A).state == SEGAP_BOARD_READY);
    run(600000); assert(a->sets == 3);
    assert(notes[note_of("wifi:u2")].up);

    // it says no: shown, and not sent again
    fresh(false);
    rig();
    plug(new_rc("rc32", "1.11", A));
    a = rc(A);
    strcpy(cur.net[0].password, "short"); changed(); run(120000);
    assert(a->refused == 1 && strstr(see(A).failed, "must be 8-63") && done() && !a->restarts);
    run(600000); assert(a->refused == 1);
    // its answer is lost, but it took the change
    strcpy(cur.net[0].password, "home-pass-1"); a->lost = true; changed(); run(120000);
    assert(writes(a) == 2 && done() && !a->confirm_ms && !see(A).failed[0] && see(A).passwords == 1);
    // the change is taken back while it is under way: the board goes back at once
    cur.seg[0].channel = 11; changed(); run(3000);
    const segap_plan_t was = cur;
    until(done, 20000);
    (void)was;
    assert(writes(a) == 3);
    run(30000);
    a->no_show = false;
}

static void test_taken_back(void) {     // a trial that is over: the board is given its old settings again
    fresh(false);
    wifi_up = false;
    halow(add_link(&cur, X, "XIAO", true, true), SEGAP_HALOW_STA, "Field", "field-pass");
    plug(new_rc("xiao", "1.11", X));
    rc_t *r = rc(X);
    changed(); run(100000); assert(done() && writes(r) == 1);
    strcpy(cur.link[0].halow.ssid, "Elsewhere"); changed(); run(60000);
    assert(!done() && writes(r) == 2 && r->confirm_ms);
    strcpy(cur.link[0].halow.ssid, "Field"); changed(); run(60000);
    assert(done() && joined(r) && writes(r) == 2 && !r->confirm_ms && !see(X).failed[0]);      // reverted, not written once more
    // this device restarts while the board waits for its word
    strcpy(cur.link[0].halow.ssid, "Field"); cur.link[0].halow.tx_dbm = 20; changed();
    while (!r->confirm_ms) run(200);
    unplug(r); fresh(true); wifi_up = false; plug(r);
    run(60000);
    assert(!r->confirm_ms && writes(r) == 3 && done() && at(r->runs, "halow.tx_power_dbm")->valueint == 20);
}

static void test_hand_made(void) {      // usbLinks with remoteSubnets, as 0.2 left it: nothing new for the board, none of its radios touched
    fresh(false);
    plug(new_rc("rc32", "1.10", B));
    rc_t *b = rc(B);
    segap_plan_link_t *l = add_link(&cur, B, "Farm", false, false);
    l->n_behind = 1; l->behind[0].ip = ip4(192, 168, 9, 0); l->behind[0].mask = ip4(255, 255, 255, 0);
    cJSON *s = cJSON_Parse("{\"usb\":{\"mode\":\"wan\"},\"wan\":{\"ifs\":{\"usb\":{\"dhcp\":false,\"ip\":\"10.48.1.2\",\"mask\":\"255.255.255.0\",\"gw\":\"10.48.1.1\",\"dns1\":\"9.9.9.9\",\"dns2\":\"1.0.0.1\"}}}}");
    unplug(b); merge(b->saved, s); merge(b->runs, s); cJSON_Delete(s);
    fresh(true);
    plug(b); run(60000);
    assert(done() && !writes(b) && see(B).state == SEGAP_BOARD_READY && see(B).factory_login && n_sides == 1 && sides[0].client && !sides[0].segs && sides[0].link == 0);
    segap_usb_board_t o;
    assert(segap_usb_way(ip4(192, 168, 9, 4), &o, NULL) && !strcmp(o.serial, B));
    strcpy(cur.link[0].name, "X"); changed(); run(30000); assert(!writes(b));
    // other addresses for the link: the board has to get them over the old ones
    cur.link[0].ip = ip4(10, 48, 7, 1); cur.link[0].peer = ip4(10, 48, 7, 2);
    changed(); run(80000);
    assert(done() && writes(b) == 1 && !strcmp(text(b->runs, "wan.ifs.usb.ip"), "10.48.7.2") && see(B).state == SEGAP_BOARD_READY && !b->sets);
    // the link's network is somewhere else, too: the link stops, nothing happens to the board
    clash_link = true; run(400000); assert(!n_sides && writes(b) == 1 && strstr(see(B).error, "Wi-Fi uplink"));
    clash_link = false; run(40000); assert(see(B).state == SEGAP_BOARD_READY && writes(b) == 1 && n_sides == 1);
    // the network behind it is: that one isn't routed, the board stays
    assert(!sides[0].not_behind && sides[0].own[0].addr && sides[0].own[0].addr != sides[0].peer.addr);
    clash_behind = true; run(10000); assert(n_sides == 1 && sides[0].not_behind == 1 && strstr(see(B).error, "Not routed"));
    clash_behind = false; run(10000); assert(!sides[0].not_behind && !see(B).error[0]);
}

// ---------------------------------------------------------------- logins

static void test_logins(void) {
    char s[13], tried[8];
    // a server that knows the feature: asked before anything is tried
    fresh(false);
    segap_usb_server(true, true);
    plug(new_rc("rc32", "1.11", A));
    rc_t *a = rc(A);
    set_text(a->saved, "sys.admin_pass", "N3wpass one"); set_text(a->runs, "sys.admin_pass", "N3wpass one");
    run(12000);
    assert(segap_usb_login_wanted(s, tried) && !strcmp(s, A) && !strcmp(tried, "none") && !segap_usb_login_wanted(s, tried) && see(A).login == SEGAP_LOGIN_ASKED && !a->wrong_most);
    segap_login_t l;
    assert(segap_usb_login_get(A, &l) == ESP_ERR_NOT_ALLOWED);
    assert(segap_usb_login_set(A, "admin", "N3wpass one", NULL) == ESP_OK);
    run(10000);
    assert(see(A).login == SEGAP_LOGIN_OK && !a->wrong_most);
    // it says no: then the factory login, which is right here
    fresh(false);
    segap_usb_server(true, true);
    plug(new_rc("rc32", "1.11", A)); a = rc(A);
    run(10000); assert(segap_usb_login_wanted(s, tried));
    segap_usb_login_none(A, "approval", "Approve this device on the server"); run(5000);
    assert(see(A).login == SEGAP_LOGIN_OK && !a->wrong_most && !strcmp(see(A).login_why, "Approve this device on the server"));
    // it doesn't answer at all: after 20 s the factory login, once; the question stays open and the server's word still counts
    fresh(false);
    segap_usb_server(true, true);
    plug(new_rc("rc32", "1.11", A)); a = rc(A);
    set_text(a->saved, "sys.admin_pass", "N3wpass one"); set_text(a->runs, "sys.admin_pass", "N3wpass one");
    run(10000); assert(segap_usb_login_wanted(s, tried) && !a->wrong); run(30000);
    assert(a->wrong_most == 1 && see(A).login == SEGAP_LOGIN_ASKED && strstr(see(A).error, "wrong RC32 password"));
    run(3600000); assert(a->wrong_most == 1 && !segap_usb_login_wanted(s, tried));
    uint32_t age = 1u << 30;                    // the server still sees the unit: its status comes over the console meanwhile
    cJSON *j = segap_usb_board_json(A, SEGAP_BOARD_STATUS, &age); assert(j && age <= 70000); cJSON_Delete(j);
    segap_usb_server(false, false); segap_usb_server(true, true);               // a new connection: asked again, once
    assert(segap_usb_login_wanted(s, tried) && !strcmp(tried, "default") && !segap_usb_login_wanted(s, tried));
    assert(segap_usb_login_ask(A) == ESP_OK && segap_usb_login_wanted(s, tried) && a->wrong_most == 1);
    segap_why_t why;                            // over the cable
    assert(segap_usb_login_read(A, &why) == ESP_OK && a->exports == 1); run(10000);
    assert(see(A).login == SEGAP_LOGIN_OK && !see(A).error[0]);
    // an old server: admin/admin at once, as 0.2 did
    fresh(false);
    segap_usb_server(true, false);
    plug(new_rc("rc32", "1.11", A)); run(6000);
    assert(see(A).login == SEGAP_LOGIN_OK && !segap_usb_login_wanted(s, tried) && segap_usb_login_ask(A) == ESP_ERR_INVALID_STATE);
}

static void test_passwords(void) {
    segap_why_t why;
    segap_login_t l;
    fresh(false);
    halow(add_link(&cur, A, "RC32 A", true, true), SEGAP_HALOW_STA, "Field", "field-pass");
    plug(new_rc("rc32", "1.11", A));
    rc_t *a = rc(A);
    changed(); run(100000);
    assert(uplink("usb:u1"));
    assert(segap_usb_set_login(A, "N3wpass word", &why) == ESP_OK && see(A).state == SEGAP_BOARD_BUSY && see(A).passwords == 1);
    run(60000);
    assert(uplink("usb:u1") && !a->wrong_most && segap_usb_login_get(A, &l) == ESP_OK && !strcmp(l.pass, "N3wpass word"));
    // usb.pair: several commands, and nothing else on the board meanwhile; the uplink stays
    char *t = NULL;
    assert(segap_usb_hold(A, &why) == ESP_OK && segap_usb_hold(A, &why) == ESP_ERR_INVALID_STATE);
    assert(segap_usb_set_login(A, "N3wpass three", &why) == ESP_ERR_INVALID_STATE && segap_usb_enable_network(A, &why) == ESP_ERR_INVALID_STATE);
    assert(segap_usb_console(A, "config set {\"sys\":{\"admin_pass\":\"N3wpass two\"}}", SEGAP_ANSWER_OK, 4000, &t, &why) == ESP_OK);
    free(t);
    assert(segap_usb_login_set(A, "admin", "N3wpass two", &why) == ESP_OK);
    const int polls = a->polls;
    segap_usb_release(A, true);
    run(1000); assert(uplink("usb:u1") && a->polls == polls);
    run(60000); assert(uplink("usb:u1") && !a->wrong_most && a->polls > polls && segap_usb_hold(A, &why) == ESP_OK);
    link_restarts = 0;
    run(100000); assert(!link_restarts && uplink("usb:u1"));                    // whoever held it forgot to let go
    // somebody changes it at the board: one wrong try, then none until there is another login; its settings can't be changed then, it is the uplink
    set_text(a->runs, "sys.admin_pass", "else"); set_text(a->saved, "sys.admin_pass", "else");
    run(3600000);
    assert(a->wrong == 1 && strstr(see(A).error, "wrong RC32 password") && uplink("usb:u1") && segap_usb_login_get(A, &l) == ESP_ERR_NOT_ALLOWED);
    cur.link[0].halow.tx_dbm = 10; changed(); run(200000);
    assert(a->sets == 2 && strstr(see(A).failed, "needs the board's login") && done());
    for (int i = 0; i < 20; i++) { segap_usb_login_set(A, "admin", "N3wpass no", &why); run(20000); }
    assert(a->wrong_most == 4 && see(A).login == SEGAP_LOGIN_LOCKED);
    segap_usb_login_set(A, "admin", "else", &why);
    run(17 * 60000);
    assert(!a->wrong && !see(A).error[0] && at(a->runs, "halow.tx_power_dbm")->valueint == 10);      // and now it gets what was waiting
    port_full = true;
    assert(segap_usb_console(A, "status", SEGAP_ANSWER_JSON, 4000, &t, &why) == ESP_ERR_INVALID_STATE && strstr(why.text, "Too many devices"));
}

// ---------------------------------------------------------------- several at once

static void test_silent(void) {     // one board hangs: the others notice nothing
    fresh(false);
    rig();
    plug(new_rc("rc32", "1.11", A)); plug(new_rc("xiao", "1.11", X));
    add_link(&cur, B, "RC32 B", true, false);
    plug(new_rc("rc32", "1.11", B));
    changed(); run(250000); check_rig();
    rc_t *b = rc(B);
    segap_usb_watch(600);
    run(20000);
    rc(A)->gap_ms = rc(X)->gap_ms = b->gap_ms = 0;
    b->deaf = b->mute = true;
    run(300000);
    printf("one board hangs: the others' status at least every %lu ms\n", (unsigned long)(rc(A)->gap_ms > rc(X)->gap_ms ? rc(A)->gap_ms : rc(X)->gap_ms));
    assert(rc(A)->gap_ms < 6000 && rc(X)->gap_ms < 6000 && !see(B).up && see(B).error[0] && replugs);
    assert(uplink("usb:u1"));
    b->mute = false; const int n = b->restarts;
    run(900000); assert(b->restarts > n);       // and in the end it is restarted over its console
    b->deaf = false; run(120000); assert(see(B).up && !see(B).error[0]);
}

// Commands that take longer than somebody waits: their answer is never taken for that of the next one
static esp_err_t ask(const char *line, segap_answer_t kind, uint32_t ms, char **a) { segap_why_t why = { "" }; return segap_usb_console(A, line, kind, ms, a, &why); }
static void test_late_answer(void) {
    char *a;
    fresh(false);
    plug(new_rc("rc32", "1.11", A));
    run(20000);
    rc_t *r = rc(A);
    uint32_t t0 = now_ms;
    assert(ask("ping 1.1.1.1 4", SEGAP_ANSWER_TEXT, 20000, &a) == ESP_OK && strstr(a, "OK {\"sent\":4") && now_ms - t0 < 1000); free(a);      // over when it is over
    think = 5000;
    assert(ask("ping 1.1.1.1 4", SEGAP_ANSWER_TEXT, 3000, &a) == ESP_OK && !a[0]); free(a);
    think = 60;
    assert(ask("config set {\"sys\":{\"hostname\":\"late\"}}", SEGAP_ANSWER_OK, 4000, &a) == ESP_OK && !strcmp(a, "saved, rebooting")); free(a);
    run(40000);
    assert(!strcmp(text(r->runs, "sys.hostname"), "late"));
    // it never comes: half a minute, then the console is free again
    r->mute = true;
    assert(ask("ping 1.1.1.1 4", SEGAP_ANSWER_TEXT, 1000, &a) == ESP_OK); free(a);
    r->mute = false;
    t0 = now_ms;
    assert(ask("status", SEGAP_ANSWER_JSON, 4000, &a) == ESP_ERR_INVALID_STATE && !a && now_ms - t0 <= 5000);
    run(27000);
    assert(ask("status", SEGAP_ANSWER_JSON, 4000, &a) == ESP_OK); free(a);
    // the log has no last line: nothing is owed
    assert(ask("log", SEGAP_ANSWER_TEXT, 3000, &a) == ESP_OK && !strcmp(a, "[1] one\n[2] two\n")); free(a);
    t0 = now_ms;
    assert(ask("status", SEGAP_ANSWER_JSON, 4000, &a) == ESP_OK && now_ms - t0 < 500); free(a);
    // the board restarts: what it owed is gone with it
    r->mute = true;
    assert(ask("ping 1.1.1.1 4", SEGAP_ANSWER_TEXT, 1000, &a) == ESP_OK); free(a);
    r->mute = false;
    unplug(r); plug(r); run(1000);
    assert(ask("status", SEGAP_ANSWER_JSON, 4000, &a) == ESP_OK); free(a);
}

// As on the bench with 1.11.0 on 2 Jan 2027: "gps" gave nothing, and then no command got an answer any more, until this device restarted
static void test_stuck_console(void) {
    char *a;
    fresh(false);
    plug(new_rc("rc32", "1.11", A));
    run(20000);
    rc_t *r = rc(A);
    // an answer without OK is shown, and after half a minute at most the next command works. The board isn't touched for it
    replugs = 0;
    assert(ask("gps diag", SEGAP_ANSWER_TEXT, 20000, &a) == ESP_OK && !strcmp(a, "pin 4: no data\npin 5: no data\n")); free(a);
    run(30000);
    assert(ask("status", SEGAP_ANSWER_JSON, 4000, &a) == ESP_OK && !replugs); free(a);
    // nothing at all: USB of this board starts anew by itself
    for (int i = 0; i < 2; i++) {
        r->sticks = true;
        if (!i) { assert(ask("gps", SEGAP_ANSWER_TEXT, 20000, &a) == ESP_OK && !a[0]); free(a); }
        else assert(ask("status", SEGAP_ANSWER_JSON, 4000, &a) == ESP_ERR_TIMEOUT && !a);
        run(30000);
        assert(ask("status", SEGAP_ANSWER_JSON, 4000, &a) == ESP_OK && replugs == i + 1 && !r->restarts); free(a);
        run(200000);
    }
    assert(see(A).up && see(A).state == SEGAP_BOARD_READY);
    // a command that only takes long is none of that: the board is asked, and left alone when it answers in the end
    replugs = 0;
    think = 15000;
    assert(ask("ping 1.1.1.1 10", SEGAP_ANSWER_TEXT, 1000, &a) == ESP_OK && !a[0]); free(a);
    run(14000);
    think = 60;
    run(16000);
    assert(ask("status", SEGAP_ANSWER_JSON, 4000, &a) == ESP_OK && !replugs); free(a);
    // its network works, and only our own look at a board with a refused login finds the console stuck: no reason to interrupt the network.
    // But when somebody wants something of it
    set_text(r->runs, "sys.admin_pass", "else"); set_text(r->saved, "sys.admin_pass", "else");
    run(200000);
    assert(see(A).login == SEGAP_LOGIN_REFUSED);
    r->sticks = true;
    run(300000);
    assert(r->stuck && !replugs && see(A).up);
    assert(ask("gps", SEGAP_ANSWER_TEXT, 3000, &a) == ESP_OK && !a[0]); free(a);
    run(30000);
    assert(!r->stuck && replugs == 1 && ask("status", SEGAP_ANSWER_JSON, 4000, &a) == ESP_OK); free(a);
    // a console that stays mute doesn't cost the board its network again and again
    r->mute = true;
    for (int i = 0; i < 20; i++) { ask("gps", SEGAP_ANSWER_TEXT, 3000, &a); free(a); run(60000); }
    assert(replugs <= 3);
    r->mute = false;
}

static void test_unplugged(void) {      // in the middle of its change: the others get theirs, and it gets its own when it is back
    fresh(false);
    rig();
    plug(new_rc("rc32", "1.11", A)); plug(new_rc("xiao", "1.11", X));
    rc_t *a = rc(A);
    changed();
    while (!a->confirm_ms) run(200);
    unplug(a);
    const uint32_t t = until(done, 600000);
    assert(t < 100000);
    run(60000);
    assert(done() && uplink("usb:u1") && see(X).halow_up && writes(rc(X)) == 1 && strstr(notes[note_of("wifi:u2")].problem, "isn't plugged in"));
    plug(a); run(60000);
    check_rig();
    assert(writes(a) == 1);
}

static void test_orders(void) {     // any order of plugging in, with the boards' own time to start
    static const char *const serials[] = { A, B, D, X };
    for (int o = 0; o < 24; o++) {
        fresh(false);
        const int home = add_net(&cur, "g1", "Home", "home-pass-1");
        halow(add_link(&cur, X, "XIAO", true, true), SEGAP_HALOW_STA, "Field", "field-pass");
        for (int i = 0; i < 3; i++) { segap_plan_link_t *l = add_link(&cur, serials[i], "RC32", false, false); add_seg(&cur, home, i + 1, false, "SegAP")->channel = (uint8_t)(1 + i * 5); add_seg(&cur, home, i + 1, true, "S-HaLow"); halow(l, SEGAP_HALOW_AP, "S-HaLow", "home-pass-1"); }
        changed();
        int left[4] = { 0, 1, 2, 3 }, k = o;
        for (int i = 4; i; i--) { const int p = k % i; k /= i; const int w = left[p]; memmove(left + p, left + p + 1, (size_t)(3 - p) * sizeof *left); plug(new_rc(w == 3 ? "xiao" : "rc32", o & 1 ? "1.10" : "1.11", serials[w])); run((uint32_t)(o * 1700 % 9000)); }
        const uint32_t t = until(done, 900000);
        if (!o) printf("four boards from factory settings: %lu s\n", (unsigned long)t / 1000);
        run(60000);
        assert(done() && uplink("usb:u1") && n_sides == 4);
        int used[3];
        for (int i = 0; i < 3; i++) {
            const rc_t *r = rc(serials[i]);
            used[i] = at(r->runs, "halow.channel")->valueint;
            if (r->restarts > 3 || see(serials[i]).failed[0] || !r->restarts) { printf("order %d, board %d: %d restarts, \"%s\"\n", o, i, r->restarts, see(serials[i]).failed); abort(); }
            for (int m = 0; m < i; m++) assert(used[m] != used[i]);
            const int ch = used[i], bw = at(r->runs, "halow.bw")->valueint;            // and none on that of "Field": 924 to 928 MHz
            assert(bw == 8 ? ch != 44 : ch != 48);
            char on[SEGAP_NAME]; snprintf(on, sizeof on, "halow:u%d", i + 2); assert(notes[note_of(on)].up);
        }
        assert(rc(X)->restarts == 1);
    }
}

static void test_twins(void) {      // two boards with the same addresses, and a loop
    fresh(false);
    wifi_up = true;
    add_link(&cur, A, "RC32 A", true, true); add_link(&cur, B, "RC32 B", true, true);
    rc_t *a = new_rc("rc32", "1.11", A), *b = new_rc("rc32", "1.11", B);
    for (int i = 0; i < 2; i++) { cJSON *c = i ? b->runs : b->saved; set_at(c, "usb.lan", cJSON_Duplicate(at(a->runs, "usb.lan"), true)); }
    plug(a); plug(b);
    changed(); run(200000);
    assert(!writes(a) && writes(b) == 1 && strcmp(text(a->runs, "usb.lan.ip"), text(b->runs, "usb.lan.ip")) && see(B).state == SEGAP_BOARD_READY && done());
    run(600000); assert(writes(b) == 1);
    // B is an access point now, and A gets its internet from it
    cur.link[1] = (segap_plan_link_t){ 0 }; cur.n_link = 1;
    add_net(&cur, "g1", "Home", "home-pass-1"); add_link(&cur, B, "RC32 B", false, false); add_seg(&cur, 0, 1, false, "SegAP");
    changed(); run(100000); assert(done() && uplink("usb:u1"));
    a->clients = "{\"units\":[{\"name\":\"a\",\"self\":true,\"parent\":\"b\",\"fm\":\"" A "\"},{\"name\":\"b\",\"parent\":\"\",\"fm\":\"" B "\"}]}";
    run(60000); assert(!uplink("usb:u1") && strstr(problem("usb:u1"), "a loop"));
    a->clients = "{}"; run(60000); assert(uplink("usb:u1"));
}

static void test_trials(void) {     // a new firmware on trial: its start changes no board; what somebody changes then is done
    fresh(false);
    rig();
    plug(new_rc("rc32", "1.11", A)); plug(new_rc("xiao", "1.11", X));
    rc_t *a = rc(A), *x = rc(X);
    unplug(a); unplug(x);
    fresh(true); trial_fw = true;
    plug(a); plug(x);
    run(200000);
    assert(!writes(a) && !writes(x) && see(A).pending && done() && strstr(notes[note_of("wifi:u2")].problem, "new firmware"));
    cur.seg[0].channel = 4; changed(); run(200000);
    assert(writes(a) == 1 && !writes(x));
    trial_fw = false; run(100000);
    assert(writes(x) == 1 && done());
    // safe mode: one board is used, none is changed
    fresh(false); rig();
    a = new_rc("rc32", "1.11", A); x = new_rc("xiao", "1.11", X);
    safe = true; safe_mode = SEGAP_SAFE_1;
    plug(a); plug(x); changed(); run(200000);
    assert(!writes(a) && !writes(x) && done() && uplink("usb:u1") && n_sides == 1 && strstr(see(A).error, "Safe mode"));
}

static void test_by_hand(void) {    // the pages: a board's other settings, questions to it, positions
    segap_why_t why;
    esp_err_t e;
    char rev[17];
    fresh(false);
    rig();
    plug(new_rc("rc32", "1.11", A)); plug(new_rc("xiao", "1.11", X));
    changed(); run(200000); check_rig();
    rc_t *a = rc(A), *x = rc(X);
    cJSON *c = segap_usb_config_get(X, rev, &e, &why), *set = cJSON_Parse("{\"sys\":{\"hostname\":\"gate\"}}"), *own = cJSON_Parse("{\"halow\":{\"ssid\":\"x\"}}");
    assert(c && e == ESP_OK && strlen(rev) == 16 && !at(c, "rev") && !text(c, "halow.pass")[0]); cJSON_Delete(c);
    assert(segap_usb_config_state(X, &why) == SEGAP_CHANGE_NONE && segap_usb_config_set(X, own, rev, &why) == ESP_ERR_INVALID_ARG && strstr(why.text, "halow"));
    assert(segap_usb_config_set(X, set, "0000000000000001", &why) == ESP_ERR_INVALID_VERSION && segap_usb_config_set(X, set, "x&y", &why) == ESP_ERR_INVALID_ARG);
    assert(segap_usb_config_set(X, set, rev, &why) == ESP_OK && segap_usb_config_state(X, &why) == SEGAP_CHANGE_RUNNING && segap_usb_config_set(X, set, NULL, &why) == ESP_ERR_INVALID_STATE);
    run(60000);
    assert(segap_usb_config_state(X, &why) == SEGAP_CHANGE_DONE && !strcmp(text(x->runs, "sys.hostname"), "gate") && !x->confirm_ms && writes(x) == 2);
    cJSON *bad = cJSON_Parse("{\"sys\":{\"dns_proxy\":false},\"eth\":{\"mode\":\"wan\"}}");
    assert(segap_usb_config_set(X, bad, NULL, &why) == ESP_ERR_INVALID_ARG && strstr(why.text, "DNS proxy"));
    cJSON_Delete(set); cJSON_Delete(own); cJSON_Delete(bad);
    assert(segap_usb_ask(A, SEGAP_ASK_HALOW_CHANNELS, "EU", &c, &why) == ESP_OK && cJSON_GetArraySize(at(c, "channels")) == 7); cJSON_Delete(c);
    assert(segap_usb_ask(A, SEGAP_ASK_HALOW_CHANNELS, "E&", &c, &why) == ESP_ERR_INVALID_ARG && segap_usb_ask(A, SEGAP_ASK_FW_INSTALL, "1.2&x", &c, &why) == ESP_ERR_INVALID_ARG);
    assert(segap_usb_ask(A, SEGAP_ASK_FW, NULL, &c, &why) == ESP_ERR_NOT_SUPPORTED && segap_usb_ask("0E5EA10000FF", SEGAP_ASK_FW, NULL, &c, &why) == ESP_ERR_NOT_FOUND);
    const int n = a->restarts;
    assert(segap_usb_ask(A, SEGAP_ASK_RESTART, NULL, &c, &why) == ESP_OK && see(A).state == SEGAP_BOARD_BUSY); cJSON_Delete(c);
    run(40000); assert(a->restarts == n + 1); check_rig();

    here = (segap_location_t){ .lat = 52.5, .lon = 13.4, .live = true, .source = "board", .serial = A }; have_here = true;
    run(65000); assert(!a->positions && x->positions >= 2 && x->positions <= 4 && x->lat == 52.5);      // never to the board it came from
    int p = x->positions; here.lat += 0.0003; run(1500); assert(x->positions == p + 1);                 // it moves
    have_here = false; run(5000); p = x->positions; assert(x->lat == 0); run(100000); assert(x->positions == p);        // gone: said once
}

// ---------------------------------------------------------------- findings of the review

static void two_hotspots(void) {
    const int home = add_net(&cur, "g1", "Home", "home-pass-1");
    add_link(&cur, A, "RC32 A", false, false); add_link(&cur, B, "RC32 B", false, false);
    add_seg(&cur, home, 0, false, "SegAP")->channel = 3; add_seg(&cur, home, 1, false, "SegAP")->channel = 9;
}
static void old_fw(rc_t *r, const char *v) { set_text(r->status, "sys.fw", v); cJSON_DeleteItemFromObject((cJSON *)at(r->status, "sys.caps"), "mgmt"); }

static void test_held_up(void) {        // one board can't take its settings: the others get theirs, and the step ends
    fresh(false);
    two_hotspots();
    rc_t *a = new_rc("rc32", "1.11", A), *b = new_rc("rc32", "1.11", B);
    set_text(a->status, "usb.paused", "safe"); set_text(a->saved, "usb.mode", "off");
    plug(a); changed(); run(40000); plug(b);
    run(60000); assert(writes(b) == 1 && !writes(a));
    run(40000); assert(done() && strstr(see(A).failed, "unplug it") && see(B).state == SEGAP_BOARD_READY);
    unplug(a); set_text(a->status, "usb.paused", ""); set_text(a->saved, "usb.mode", "lan");
    run(8000); plug(a); run(90000); assert(writes(a) == 1 && !see(A).failed[0]);        // replugged: at once
    // somebody's change waits for its confirm, for as long as a board allows
    fresh(false);
    two_hotspots();
    a = new_rc("rc32", "1.11", A); b = new_rc("rc32", "1.11", B);
    plug(a); run(15000);
    a->before = cJSON_Duplicate(a->saved, true); a->before_rev = 77; a->confirm_ms = 900000; a->confirm_at = now_ms + 900000;
    changed(); run(20000); plug(b);
    run(60000); assert(writes(b) == 1);
    assert(until(done, 120000) < 120000 && !strcmp(text(b->runs, "wifi.mode"), "ap"));
    run(900000); assert(!strcmp(text(a->runs, "wifi.ap_ssid"), "SegAP") && see(A).state == SEGAP_BOARD_READY);      // and then it gets ours
}

static segap_plan_link_t *yard(const char *region) {
    const int home = add_net(&cur, "g1", "Home", "home-pass-1");
    segap_plan_link_t *l = add_link(&cur, A, "RC32 A", false, false);
    add_seg(&cur, home, 0, true, "Yard");
    halow(l, SEGAP_HALOW_AP, "Yard", "home-pass-1");
    strcpy(l->halow.region, region);
    return l;
}

static void test_channels_of(void) {
    // another region while the board is away: never a channel from the region before
    fresh(false);
    for (int i = 0; i < 4; i++) { free(regions[i].list); memset(&regions[i], 0, sizeof regions[i]); }
    yard("US");
    rc_t *a = new_rc("rc32", "1.11", A);
    plug(a); changed(); run(100000); assert(done() && !strcmp(text(a->runs, "halow.region"), "US"));
    strcpy(cur.net[0].password, "home-pass-2"); strcpy(cur.link[0].halow.password, "home-pass-2"); changed(); run(4000);      // it restarts
    strcpy(cur.link[0].halow.region, "EU"); changed(); run(200000);
    assert(done() && !see(A).failed[0] && !a->refused && !strcmp(text(a->runs, "halow.region"), "EU") && !strcmp(text(a->runs, "halow.pass"), "home-pass-2"));
    // one answer that is missing isn't the end
    fresh(false);
    for (int i = 0; i < 4; i++) { free(regions[i].list); memset(&regions[i], 0, sizeof regions[i]); }
    yard("");
    a = new_rc("rc32", "1.11", A);
    cJSON *keep = a->channels; a->channels = cJSON_CreateObject();
    plug(a); changed(); run(60000); assert(done() && strstr(see(A).failed, "doesn't tell the HaLow channels") && !writes(a));
    cJSON_Delete(a->channels); a->channels = keep;
    run(120000); assert(!see(A).failed[0] && !strcmp(text(a->runs, "halow.mode"), "ap"));
    // typed in: no list is needed, without a login and with a firmware that can't tell one
    for (int i = 0; i < 2; i++) {
        fresh(false);
        for (int k = 0; k < 4; k++) { free(regions[k].list); memset(&regions[k], 0, sizeof regions[k]); }
        segap_plan_link_t *l = yard("US");
        l->halow.channel = 8; l->halow.bw = 4;
        a = new_rc("rc32", i ? "1.10" : "1.11", A);
        if (i) old_fw(a, "1.8.1");
        else { set_text(a->saved, "sys.admin_pass", "else"); set_text(a->runs, "sys.admin_pass", "else"); }
        plug(a); changed(); run(600000);
        assert(done() && !see(A).failed[0] && !strcmp(text(a->runs, "halow.mode"), "ap") && at(a->runs, "halow.channel")->valueint == 8 && a->sets == 1 && see(A).state == SEGAP_BOARD_READY);
        // an access point doesn't keep the factory login, whatever its firmware
        assert(i ? strcmp(text(a->runs, "sys.admin_pass"), "admin") && see(A).passwords == 1 && see(A).login == SEGAP_LOGIN_OK && a->wrong_most <= 1 : !see(A).passwords);
    }
}

static void test_other_passwords(void) {
    // at the board's own page somebody changes its login and its Wi-Fi password; SegAP gets the login later
    fresh(false);
    rig();
    plug(new_rc("rc32", "1.11", A)); plug(new_rc("xiao", "1.11", X));
    rc_t *a = rc(A), *x = rc(X);
    changed(); run(200000); check_rig();
    set_text(a->saved, "sys.admin_pass", "N3wpass six"); set_text(a->saved, "wifi.ap_pass", "another-one"); a->rev += 50; restart(a, 1);
    run(300000); assert(see(A).login == SEGAP_LOGIN_REFUSED);
    segap_usb_login_set(A, "admin", "N3wpass six", NULL);
    run(100000); assert(!strcmp(text(a->runs, "wifi.ap_pass"), "home-pass-1")); check_rig();
    // a new login that the board takes back: the one before counts again
    segap_why_t why;
    cJSON *set = cJSON_Parse("{\"sys\":{\"admin_pass\":\"N3wpass five\"}}");
    assert(segap_usb_config_set(X, set, NULL, &why) == ESP_ERR_INVALID_ARG && strstr(why.text, "Set a new password")); cJSON_Delete(set);
    set_text(x->saved, "sys.admin_pass", "N3wpass five"); restart(x, 1); run(60000);    // as a job of the server does it
    assert(see(X).login == SEGAP_LOGIN_REFUSED);
    set_text(x->saved, "sys.admin_pass", "admin"); restart(x, 1); run(60000);
    assert(see(X).login == SEGAP_LOGIN_OK && x->wrong_most <= 1); check_rig();
}

static void test_network_leaves(void) {     // a HaLow access point with a name of its own, whose network goes
    fresh(false);
    yard("US");
    rc_t *a = new_rc("rc32", "1.11", A);
    assert(!strcmp(text(a->runs, "wifi.mode"), "ap"));
    plug(a); changed(); run(100000);
    assert(done() && !strcmp(text(a->runs, "wifi.mode"), "off") && !strcmp(text(a->runs, "halow.lan.ip"), "10.192.15.129") && cJSON_IsFalse(at(a->runs, "halow.lan.nat")));
    cur.n_seg = 0; changed(); run(100000);
    assert(done() && !strcmp(text(a->runs, "halow.mode"), "ap") && !strcmp(text(a->runs, "halow.lan.ip"), "192.168.150.1") && cJSON_IsTrue(at(a->runs, "halow.lan.nat")) && writes(a) == 2);
    run(600000); assert(writes(a) == 2);
}

static void test_four_internet(void) {      // the same wrong password on all: the first one tells, and the change stays within its 15 minutes
    fresh(false);
    wifi_up = true;
    static const char *const s[] = { X, A, B, D };
    for (int i = 0; i < 4; i++) halow(add_link(&cur, s[i], "W", true, true), SEGAP_HALOW_STA, "Field", "field-pass");
    for (int i = 0; i < 4; i++) plug(new_rc(i ? "rc32" : "xiao", "1.11", s[i]));
    changed(); run(300000); assert(done());
    for (int i = 0; i < 4; i++) { assert(joined(rc(s[i]))); strcpy(cur.link[i].halow.password, "field-pass-wrong"); }
    changed();
    const uint32_t t = until(done, 1000000);
    printf("wrong HaLow password on four boards: over after %lu s\n", (unsigned long)t / 1000);
    assert(t < 600000);
    run(60000);
    int tried = 0;
    for (int i = 0; i < 4; i++) { assert(see(s[i]).failed[0] && joined(rc(s[i]))); tried += writes(rc(s[i])) == 2; }
    assert(tried == 1);
    for (int i = 0; i < 4; i++) strcpy(cur.link[i].halow.password, "field-pass");
    changed(); run(60000); for (int i = 0; i < 4; i++) assert(!see(s[i]).failed[0]);
}

static void test_fifth(void) {      // it doesn't take the place of a board that restarts
    fresh(false);
    rig();
    plug(new_rc("xiao", "1.11", X)); add_link(&cur, B, "RC32 B", true, false); add_link(&cur, D, "RC32 D", true, false);
    plug(new_rc("rc32", "1.11", B)); plug(new_rc("rc32", "1.11", D));
    rc_t *a = new_rc("rc32", "1.11", A), *e;
    plug(a); changed();
    while (!a->confirm_ms || a->id) run(200);
    e = new_rc("rc32", "1.11", "0E5EA1000005");
    plug(e); assert(!board_by_serial(e->serial));
    run(300000); check_rig(); assert(!board_by_serial(e->serial));
    unplug(rc(D)); run(61000);      // a place is free: usb_dev.c asks again
    assert(board_attached(e->id, &(usb_dev_info_t){ .kind = USB_IS_BOARD, .console = true, .net = true, .serial = "0E5EA1000005", .where = "hub 1" }) && board_by_serial(e->serial));
}

static void test_link_waits(void) {     // plugged in while somebody's change is on trial
    fresh(false);
    cfg_trial = true;
    plug(new_rc("rc32", "1.11", A)); run(60000);
    assert(!cur.n_link && !strstr(see(A).error, "No USB link"));
    cfg_trial = false; run(8000); assert(cur.n_link == 1);
}

int main(int n, char **v) {     // names of scenarios, or all
    static const struct { const char *name; void (*fn)(void); } all[] = {
        { "new", test_new },
        { "rig", test_rig },
        { "take_back", test_take_back },
        { "wrong_password", test_wrong_password },
        { "no_client", test_no_client },
        { "taken_back", test_taken_back },
        { "hand_made", test_hand_made },
        { "logins", test_logins },
        { "passwords", test_passwords },
        { "silent", test_silent },
        { "late_answer", test_late_answer },
        { "stuck_console", test_stuck_console },
        { "unplugged", test_unplugged },
        { "twins", test_twins },
        { "trials", test_trials },
        { "by_hand", test_by_hand },
        { "orders", test_orders },
        { "held_up", test_held_up },
        { "channels_of", test_channels_of },
        { "other_passwords", test_other_passwords },
        { "network_leaves", test_network_leaves },
        { "four_internet", test_four_internet },
        { "fifth", test_fifth },
        { "link_waits", test_link_waits },
    };
    setvbuf(stdout, NULL, _IONBF, 0);
    cur.number = 1;
    assert(segap_usb_start() == ESP_OK && listener);
    for (size_t i = 0; i < sizeof all / sizeof all[0]; i++) {
        bool wanted = n < 2;
        for (int k = 1; k < n; k++) wanted |= !strcmp(v[k], all[i].name);
        if (getenv("SHOW") && wanted) printf("---- %s\n", all[i].name);
        if (wanted) all[i].fn();
    }
    puts("usb_boards: all scenarios passed");
    return 0;
}
