// The boot guard, safe mode, the watch over tasks and the rules for a server or uplinks that are away: components/segap/src/guard_rules.c.
// A model of a board around it: RTC memory that may or may not survive, a copy in flash, two firmware slots.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "guard_rules.h"

// ---------------------------------------------------------------- the board

typedef struct {
    guard_rec_t rtc, nvs;
    bool rtc_lives;                 // RTC memory survives a crash on this chip
    int slot;                       // what runs
    bool valid[2];                  // the boot loader would start it
    guard_run_t run;
    int mode, backs;
    bool left;                      // it asked to leave safe mode
    bool cut;                       // the power goes off at the next write of the copy
    int early;                      // so many starts crash before the copy can be read
} board_t;
static const uint8_t images[2][8] = { { 1, 2, 3 }, { 9, 8, 7 } };
static const char *const versions[2] = { "0.2.1-1", "0.2.1-2" };

static board_t new_board(bool rtc_lives) {
    board_t b = { .rtc_lives = rtc_lives, .valid = { true, true } };
    memset(&b.rtc, 0xA5, sizeof b.rtc);
    memset(&b.nvs, 0xFF, sizeof b.nvs);
    return b;
}

static bool save(board_t *b) {      // false: the power went off
    if (b->cut) { b->cut = false; return false; }
    memcpy(&b->nvs, &b->rtc, sizeof b->rtc);
    return true;
}

static bool other_runs(board_t *b, guard_start_t what) {        // act()
    if (what == GUARD_BACK) {
        if (b->valid[!b->slot]) {
            guard_given_up(&b->rtc);
            b->valid[b->slot] = false;
            b->slot = !b->slot;
            b->backs++;
            b->rtc.by = GUARD_BY_FAULT;                 // segap_restart_now()
            guard_seal(&b->rtc);
            return true;
        }
        guard_stay(&b->rtc);
    }
    b->mode = b->rtc.mode;
    return false;
}

// As bootguard.c does it
static void boot(board_t *b, guard_reset_t reset, bool power_was_off) {
    for (int round = 0; ; round++) {
        assert(round < 20);
        if (power_was_off || !b->rtc_lives) memset(&b->rtc, rand(), sizeof b->rtc);
        bool survived = guard_valid(&b->rtc);
        const uint8_t *image = images[b->slot];
        const char *version = versions[b->slot];
        memset(&b->run, 0, sizeof b->run);
        b->left = power_was_off = false;
        if (!survived) {
            memset(&b->rtc, 0, sizeof b->rtc);
            guard_start(&b->rtc, image, version, GUARD_RESET_OTHER);
            b->rtc.early = 1;
            guard_seal(&b->rtc);
        } else if (other_runs(b, guard_start(&b->rtc, image, version, reset))) { reset = GUARD_RESET_RESTART; continue; }
        if (b->early) { b->early--; reset = GUARD_RESET_CRASH; continue; }
        if (b->rtc.early) {
            guard_rec_t c;
            memcpy(&c, &b->nvs, sizeof c);
            guard_start_t what = guard_merge(&c, &b->rtc, image, version, survived ? GUARD_RESET_OTHER : reset);
            memcpy(&b->rtc, &c, sizeof c);
            if (other_runs(b, what)) { reset = GUARD_RESET_RESTART; continue; }
        }
        assert(!b->rtc.early);
        b->mode = b->rtc.mode;
        if (save(b)) return;
        reset = GUARD_RESET_OTHER;
        power_was_off = true;
    }
}

static bool on_main;                // the uplink hangs on the main USB port
static void live(board_t *b, uint32_t seconds, bool enrolled, bool connected, const char *uplink) {
    while (seconds--) {
        unsigned what = guard_second(&b->rtc, &b->run, enrolled, connected, *uplink, uplink, on_main);
        if (what & GUARD_SAVE) save(b);
        if (what & GUARD_LEAVE) b->left = true;
    }
    assert(guard_valid(&b->rtc));
}
static void crash(board_t *b, const char *task) {
    snprintf(b->rtc.crash.task, sizeof b->rtc.crash.task, "%s", task);
    guard_seal(&b->rtc);
    boot(b, GUARD_RESET_CRASH, false);
}
static void restart_by(board_t *b, guard_by_t by, guard_reset_t reset) {
    b->rtc.by = by;
    guard_seal(&b->rtc);
    boot(b, reset, false);
}
static void silent(board_t *b) { restart_by(b, GUARD_BY_FAULT, GUARD_RESET_RESTART); }      // segap_restart_now()

// ---------------------------------------------------------------- bad starts

static void test_steps(bool rtc_lives) {
    board_t b = new_board(rtc_lives);
    boot(&b, GUARD_RESET_OTHER, true);
    assert(b.mode == 0 && !b.rtc.bad);
    // nothing but a crash, a watchdog or the supervisor counts
    for (int i = 0; i < 10; i++) { live(&b, 20, true, false, "wifi"); boot(&b, i % 2 ? GUARD_RESET_OTHER : GUARD_RESET_RESTART, i % 3 == 0); }
    assert(b.mode == 0 && !b.rtc.bad);
    // three in a row: safe mode 1; three more: the other firmware
    for (int i = 1; i <= 3; i++) { live(&b, 30, true, true, "usb:u1"); crash(&b, "sg_usb"); assert(b.rtc.bad == i && b.mode == (i == 3)); }
    live(&b, 30, true, true, "wifi");
    crash(&b, "sg_usb");
    if (rtc_lives) silent(&b); else crash(&b, "sg_usb");        // without RTC memory nobody can tell the supervisor's restart from a planned one
    assert(b.rtc.bad == 5 && b.mode == 1 && b.slot == 0);
    crash(&b, "sg_usb");
    assert(b.slot == 1 && b.mode == 0 && !b.rtc.bad && b.backs == 1);
    if (rtc_lives) assert(!strcmp(b.rtc.given_up, "0.2.1-1"));
    // that one is bad too, and there is no way back: safe mode 2, and no circle
    for (int i = 1; i <= 6; i++) { live(&b, 5, true, false, ""); crash(&b, "sg_net"); assert(b.mode == (i < 3 ? 0 : i < 6 ? 1 : 2)); }
    for (int i = 0; i < 20; i++) { crash(&b, "sg_net"); assert(b.mode == 2 && b.slot == 1); }
    assert(b.backs == 1);
}

static void test_reset(void) {
    // ten minutes with the server: counted from anew
    board_t b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    crash(&b, ""); crash(&b, "");
    live(&b, 599, true, true, "wifi");
    assert(b.rtc.bad == 2);
    live(&b, 1, true, true, "wifi");
    assert(!b.rtc.bad && !b.nvs.bad);
    crash(&b, "");                                      // later than ten minutes after the start: not a bad start
    assert(!b.rtc.bad && b.mode == 0);
    // not enrolled: 30 minutes online
    crash(&b, ""); crash(&b, "");
    live(&b, 1799, false, false, "wifi");
    assert(b.rtc.bad == 2);
    live(&b, 1, false, false, "wifi");
    assert(!b.rtc.bad);
    // enrolled, and only the internet: no proof
    b = new_board(true);                                // six in a day would be another rule
    boot(&b, GUARD_RESET_OTHER, true);
    crash(&b, ""); crash(&b, "");
    live(&b, 7200, true, false, "wifi");
    assert(b.rtc.bad == 2);
    // the power off in between changes nothing
    boot(&b, GUARD_RESET_OTHER, true);
    assert(b.rtc.bad == 2);
    crash(&b, "");
    assert(b.mode == 1);
}

static void test_many(void) {       // six in a day, however long each run was and although each reached the server
    board_t b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    for (int i = 1; i <= 6; i++) { live(&b, 3 * 3600, true, true, "wifi"); assert(!b.rtc.bad); crash(&b, ""); assert(b.mode == (i == 6)); }
    // two days later it doesn't count any more: five hours between each
    b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    for (int i = 1; i <= 20; i++) { live(&b, 5 * 3600, true, true, "wifi"); crash(&b, ""); assert(b.mode == 0); }
    // the supervisor's own rhythm, once a day or every 6 hours, never ends there
    for (int i = 1; i <= 20; i++) { live(&b, 6 * 3600, true, false, "wifi"); silent(&b); assert(b.mode == 0); }
}

// What nobody can call a fault of the firmware's: restarts because the server or every uplink is away, and those that somebody asked for, also
// when only a watchdog could end them.
static void test_wishes(void) {
    board_t b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    guard_confirmed(&b.rtc);
    for (int i = 0; i < 20; i++) { live(&b, 30, true, false, "wifi"); restart_by(&b, GUARD_BY_WISH, GUARD_RESET_RESTART); restart_by(&b, GUARD_BY_PLAN, GUARD_RESET_RESTART); restart_by(&b, GUARD_BY_PLAN, GUARD_RESET_CRASH); }
    assert(!b.rtc.bad && !b.mode && !b.backs);
    // a server that is there for 11 minutes and away for two hours, for three days, with devices on the hotspot: one restart a day
    guard_look_state_t s = { 0 };
    int restarts = 0;
    for (uint32_t t = 0; t < 3 * 86400; t++) {
        bool there = t % 7900 < 660;
        guard_second(&b.rtc, &b.run, true, there, true, "wifi", false);
        guard_look_t in = { .enrolled = true, .connected = there, .online = true, .clients = 3 };
        if (guard_look(&b.rtc, &s, &in) != LOOK_SERVER) continue;
        restarts++;
        memset(&s, 0, sizeof s);
        restart_by(&b, GUARD_BY_WISH, GUARD_RESET_RESTART);
        assert(!b.mode && !b.backs && !b.rtc.bad);
    }
    assert(restarts == 3);
}

// Crashes months apart are no row, also on a board that never sees its server (a car, a field) or whose power goes off every evening
static void test_rare(void) {
    board_t b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    for (int i = 0; i < 20; i++) {
        boot(&b, GUARD_RESET_OTHER, true);
        live(&b, 120, true, false, "");
        crash(&b, "");
        assert(b.rtc.bad == 1 && !b.mode);
        live(&b, 7 * 3600, true, false, "");
        assert(!b.rtc.bad && !b.nvs.bad);
    }
    boot(&b, GUARD_RESET_OTHER, true);
    for (int i = 0; i < 5; i++) {
        crash(&b, "");
        assert(b.rtc.bad == 1 && !b.mode);
        for (int day = 0; day < 4; day++) { live(&b, 7300, true, false, ""); boot(&b, GUARD_RESET_OTHER, true); }
        assert(!b.rtc.bad);
    }
    // it has left safe mode by itself: after such a time it may do that again
    for (int i = 0; i < 3; i++) crash(&b, "");
    live(&b, 6 * 3600, true, false, "");
    assert(b.left);
    guard_mode(&b.rtc, 0);
    boot(&b, GUARD_RESET_RESTART, false);
    assert(b.rtc.left);
    live(&b, 6 * 3600, true, false, "");
    assert(!b.rtc.left);
    // but one that crashes at each start never gets there, however long that goes on
    for (int i = 0; i < 400; i++) { live(&b, 599, true, false, ""); crash(&b, ""); }
    assert(b.backs == 1 && b.mode == 2);
}

// The board crashes before it can read the copy: what stands there isn't lost, and those crashes count, too
static void test_early(void) {
    board_t b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    live(&b, 61, true, true, "usb:u1");
    for (int i = 0; i < 3; i++) crash(&b, "sg_net");
    assert(b.mode == 1 && !strcmp(b.nvs.way, "usb:u1"));
    b.early = 1;
    boot(&b, GUARD_RESET_OTHER, true);
    assert(b.mode == 1 && b.rtc.bad == 4 && !strcmp(b.rtc.way, "usb:u1") && !strcmp(b.nvs.way, "usb:u1"));
    // two in normal mode and one before the copy make three
    b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    crash(&b, ""); crash(&b, "");
    b.early = 1;
    boot(&b, GUARD_RESET_OTHER, true);
    assert(b.mode == 1 && b.rtc.bad == 3);
    // what the first record says about the last start stays
    guard_rec_t c, first;
    memcpy(&c, &b.nvs, sizeof c);
    strcpy(c.why, "long ago");
    guard_seal(&c);
    memset(&first, 0, sizeof first);
    guard_start(&first, images[0], versions[0], GUARD_RESET_OTHER);
    strcpy(first.why, "the start did not come to its end: log");
    strcpy(first.crash.task, "sg_flash");
    guard_seal(&first);
    guard_merge(&c, &first, images[0], versions[0], GUARD_RESET_OTHER);
    assert(guard_valid(&c) && !strcmp(c.why, first.why) && !strcmp(c.crash.task, "sg_flash") && c.mode == 1);
    // it never gets there: the other firmware runs without anybody reading the copy, and that one isn't to blame
    b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    b.early = 6;
    boot(&b, GUARD_RESET_OTHER, true);
    assert(b.backs == 1 && b.slot == 1 && !b.mode && !b.rtc.bad);
    b = new_board(true);                                // ... and there is none
    b.valid[1] = false;
    b.early = 8;
    boot(&b, GUARD_RESET_OTHER, true);
    assert(b.mode == 2 && !b.backs);
}

static void test_fresh(void) {
    // confirmed less than a day ago: the other firmware before safe mode
    board_t b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    guard_confirmed(&b.rtc);
    live(&b, 3600, true, true, "wifi");
    for (int i = 0; i < 4 && !b.backs; i++) { crash(&b, ""); live(&b, 10, true, false, ""); }
    assert(b.backs == 1 && b.slot == 1 && b.mode == 0);
    // ... which can't run: safe mode
    b = new_board(true);
    b.valid[1] = false;
    boot(&b, GUARD_RESET_OTHER, true);
    guard_confirmed(&b.rtc);
    for (int i = 0; i < 3; i++) crash(&b, "");
    assert(b.mode == 1 && !b.backs && b.slot == 0);
    // a day later it is an old one
    b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    guard_confirmed(&b.rtc);
    live(&b, 86400, true, true, "wifi");
    assert(!b.rtc.fresh && !b.nvs.fresh);
    for (int i = 0; i < 4; i++) crash(&b, "");
    assert(b.mode == 1 && !b.backs);
}

static void test_leaving(void) {
    board_t b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    for (int i = 0; i < 3; i++) crash(&b, "");
    assert(b.mode == 1);
    live(&b, 6 * 3600 - 1, true, true, "wifi");
    assert(!b.left && b.rtc.bad == 3);                  // healthy in safe mode: still only three
    live(&b, 1, true, true, "wifi");
    assert(b.left);
    guard_mode(&b.rtc, 0);
    boot(&b, GUARD_RESET_RESTART, false);
    assert(b.mode == 0 && !b.rtc.bad);
    // it happens again: this time it stays
    for (int i = 0; i < 3; i++) crash(&b, "");
    assert(b.mode == 1);
    live(&b, 24 * 3600, true, true, "wifi");
    assert(!b.left);
    // a planned restart doesn't end it, somebody's word does
    boot(&b, GUARD_RESET_RESTART, false);
    assert(b.mode == 1);
    guard_mode(&b.rtc, 0);
    boot(&b, GUARD_RESET_RESTART, false);
    assert(b.mode == 0);
    // another firmware ends it, too
    for (int i = 0; i < 3; i++) crash(&b, "");
    b.slot = 1;
    boot(&b, GUARD_RESET_RESTART, false);
    assert(b.mode == 0 && !b.rtc.bad);
    // ... and what it did on its trial isn't this one's fault
    b.slot = 0;
    crash(&b, "");
    assert(b.mode == 0 && !b.rtc.bad);
    // asked for
    guard_mode(&b.rtc, 2);
    boot(&b, GUARD_RESET_RESTART, false);
    assert(b.mode == 2);
    b.valid[1] = true;
    for (int i = 0; i < 9; i++) crash(&b, "");
    assert(b.mode == 2 && !b.backs);
}

// Safe mode ends and goes on by the time the board has run, not by that of one run
static void test_safe_time(void) {
    board_t b = new_board(true);                        // five hours a day
    boot(&b, GUARD_RESET_OTHER, true);
    guard_mode(&b.rtc, 1);
    boot(&b, GUARD_RESET_RESTART, false);
    live(&b, 5 * 3600 + 700, true, true, "wifi");
    assert(!b.left);
    boot(&b, GUARD_RESET_OTHER, true);
    live(&b, 3599, true, true, "wifi");
    assert(!b.left);                                    // of the last run only whole hours count
    live(&b, 1, true, true, "wifi");
    assert(b.left);
    // asked again every second until somebody has time for it, and not in the first ten minutes
    b.left = false;
    live(&b, 1, true, true, "wifi");
    assert(b.left);
    boot(&b, GUARD_RESET_OTHER, true);
    live(&b, 599, true, true, "wifi");
    assert(!b.left);
    live(&b, 1, true, true, "wifi");
    assert(b.left);
    // crashes in safe mode that come later than ten minutes after the start: six in a day are too many there as well
    b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    guard_mode(&b.rtc, 1);
    boot(&b, GUARD_RESET_RESTART, false);
    for (int i = 1; i <= 6; i++) { assert(b.mode == 1 && !b.backs); live(&b, 660, true, true, "wifi"); crash(&b, ""); }
    assert(b.backs == 1 && !b.mode);
}

static void test_driver(void) {
    board_t b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    for (int i = 1; i <= 3; i++) {                      // it hangs or crashes while the driver starts
        strcpy(b.rtc.driver, "gps"); guard_seal(&b.rtc);
        if (i == 2) silent(&b); else crash(&b, "segap");
        assert(b.mode == 0);
    }
    assert(!strcmp(b.rtc.off, "gps") && !b.rtc.bad && !guard_allows(&b.rtc, 0, "gps") && guard_allows(&b.rtc, 0, "card") && guard_allows(&b.rtc, 0, "usb"));
    // the next trouble is somebody else's
    for (int i = 0; i < 3; i++) crash(&b, "sg_net");
    assert(b.mode == 1 && !strcmp(b.rtc.off, "gps"));
    guard_mode(&b.rtc, 0);
    boot(&b, GUARD_RESET_RESTART, false);
    assert(!b.rtc.off[0] && guard_allows(&b.rtc, 0, "gps"));
    // its task is the crashed one, whatever started last; two different ones don't add up
    strcpy(b.rtc.driver, "eth"); guard_seal(&b.rtc); crash(&b, "sg_store");
    crash(&b, "sg_gps"); crash(&b, "sg_store");
    assert(b.mode == 1 && !b.rtc.off[0]);
    b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    for (int i = 0; i < 3; i++) { strcpy(b.rtc.driver, "eth"); guard_seal(&b.rtc); crash(&b, "sg_store"); }
    assert(b.mode == 0 && !strcmp(b.rtc.off, "card"));
    // with one left out the next bad one is safe mode's business: else the two would take turns for ever
    for (int i = 0; i < 3; i++) { assert(!b.mode); strcpy(b.rtc.driver, "gps"); guard_seal(&b.rtc); crash(&b, "segap"); }
    assert(b.mode == 1 && !strcmp(b.rtc.off, "card") && !guard_allows(&b.rtc, 1, "gps") && !guard_allows(&b.rtc, 1, "card"));
    // every optional driver, by its own task or the library's
    static const char *const tasks[][2] = { { "sg_eth", "eth" }, { "w5500_tsk", "eth" }, { "w6100_tsk", "eth" }, { "ch390_tsk", "eth" }, { "dm9051_tsk", "eth" }, { "ksz8851snl_tsk", "eth" },
        { "emac_rx", "eth" }, { "sg_port", "usbport" }, { "sg_gps", "gps" }, { "sg_store", "card" }, { "sg_lane", "lane" }, { "sg_espnow", "espnow" },
        { "rtl433", "rtl433" }, { "rtl_433_Receive", "rtl433" }, { "rtl_433_Decoder", "rtl433" } };
    for (size_t i = 0; i < sizeof tasks / sizeof *tasks; i++) {
        b = new_board(true);
        boot(&b, GUARD_RESET_OTHER, true);
        for (int k = 0; k < 3; k++) { live(&b, 300, true, true, "wifi"); crash(&b, tasks[i][0]); }
        assert(b.mode == 0 && !strcmp(b.rtc.off, tasks[i][1]) && !guard_allows(&b.rtc, 0, tasks[i][1]));
        live(&b, 700, true, true, "wifi");
        boot(&b, GUARD_RESET_RESTART, false);
        assert(!guard_allows(&b.rtc, 0, tasks[i][1]));          // stays so, until somebody says otherwise
    }
}

// The driver that crashes, or started last, is what leads to the server: it never stays off. An innocent task's crash isn't the driver's.
static void test_driver_is_way(void) {
    static const struct { const char *way; bool main; const char *task, *driver; } t[] = { { "eth", false, "w5500_tsk", "" }, { "eth", false, "segap", "eth" }, { "usb:u1", true, "sg_ts", "usbport" },
        { "usb:u1", true, "sg_usb", "usbport" }, { "usb:u1", true, "sg_port", "usbport" }, { "usbport", false, "sg_port", "" } };
    for (size_t i = 0; i < sizeof t / sizeof *t; i++) {
        const char *need = t[i].main ? "usbport" : t[i].way;
        board_t b = new_board(true);
        b.valid[1] = false;
        boot(&b, GUARD_RESET_OTHER, true);
        on_main = t[i].main;
        live(&b, 3600, true, true, t[i].way);
        on_main = false;
        boot(&b, GUARD_RESET_RESTART, false);
        int with = 0, without = 0;
        for (int k = 1; k <= 20; k++) {
            live(&b, 20, true, false, "");
            strcpy(b.rtc.driver, t[i].driver); guard_seal(&b.rtc);
            crash(&b, t[i].task);
            assert(!b.rtc.off[0] && b.mode == (k < 3 ? 0 : k < 6 ? 1 : 2));
            if (guard_allows(&b.rtc, b.mode, need)) with++; else without++;
        }
        assert(with >= 10 && without >= 8);             // every second start, with Wi-Fi alone in the others
        boot(&b, GUARD_RESET_OTHER, true);              // nobody is reached without it: with it again after half an hour
        for (int k = 0; k < 2 && !guard_allows(&b.rtc, b.mode, need); k++) { live(&b, 1800, true, false, ""); guard_way_again(&b.rtc); }
        assert(guard_allows(&b.rtc, b.mode, need));
    }
    // the card started a moment ago, and the agent crashes: three make safe mode, and the card isn't left out
    board_t b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    for (int i = 0; i < 3; i++) { assert(!b.mode); strcpy(b.rtc.driver, "card"); guard_seal(&b.rtc); crash(&b, i == 2 ? "sg_updates" : i ? "sg_agent" : "ml_net_io"); }
    assert(b.mode == 1 && !b.rtc.off[0]);
    // left out while Wi-Fi led to the server. At another place there is only the cable: tried again after 6 hours, as often as needed
    for (int i = 0; i < 2; i++) {
        b = new_board(true);
        boot(&b, GUARD_RESET_OTHER, true);
        live(&b, 700, true, true, "wifi");
        boot(&b, GUARD_RESET_OTHER, true);
        for (int k = 0; k < 3; k++) crash(&b, i ? "sg_gps" : "sg_eth");
        assert(!b.mode && !strcmp(b.rtc.off, i ? "gps" : "eth"));
        live(&b, 6 * 3600 - 5, true, false, "");
        assert(!b.left);
        live(&b, 10, true, false, "");
        assert(b.left == !i);                           // a GPS receiver leads nowhere
    }
    b = new_board(true);                                // and never while somebody is reached
    boot(&b, GUARD_RESET_OTHER, true);
    for (int k = 0; k < 3; k++) crash(&b, "sg_eth");
    live(&b, 10 * 3600, true, true, "wifi");
    assert(!b.left && !strcmp(b.rtc.off, "eth"));
}

// The start in safe mode after each way to the server: exactly what it needs runs.
static void test_last_way(void) {
    static const char *const parts[] = { "wifi", "usb", "usb:u1", "usb:u2", "usbport", "usbeth", "eth", "gps", "card" };
    static const struct { const char *way; bool main; const char *runs; } t[] = {
        { "wifi", false, " wifi " }, { "usb:u1", false, " wifi usb usb:u1 " }, { "usb:u1", true, " wifi usb usb:u1 usbport " }, { "usbeth", false, " wifi usb usbeth " },
        { "usbeth", true, " wifi usb usbeth usbport " }, { "eth", false, " wifi eth " }, { "usbport", false, " wifi usbport " },
        { "usb:0123456789abcdef", true, " wifi usb usbport " } };
    for (size_t i = 0; i < sizeof t / sizeof *t; i++) for (int lives = 0; lives < 2; lives++) {
        board_t b = new_board(lives);
        boot(&b, GUARD_RESET_OTHER, true);
        on_main = t[i].main;
        live(&b, 90, true, true, t[i].way);
        on_main = false;
        for (int k = 0; k < 3; k++) { crash(&b, "sg_x"); live(&b, 20, true, false, "wifi"); }
        assert(b.mode == 1 && !strcmp(b.rtc.way, t[i].way) && guard_way_main(&b.rtc) == t[i].main);
        for (size_t k = 0; k < sizeof parts / sizeof *parts; k++) {
            char word[32];
            snprintf(word, sizeof word, " %s ", parts[k]);
            if (guard_allows(&b.rtc, b.mode, parts[k]) != !!strstr(t[i].runs, word)) { printf("way %s: %s\n", t[i].way, parts[k]); abort(); }
        }
    }
    // the same board moves from the main port to the hub: noted again
    board_t b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    on_main = true;
    live(&b, 61, true, true, "usb:u1");
    assert(guard_way_main(&b.nvs) && guard_allows(&b.rtc, 1, "usbport"));
    on_main = false;
    live(&b, 61, true, true, "usb:u1");
    assert(!guard_way_main(&b.nvs) && !guard_allows(&b.rtc, 1, "usbport"));
}

static void test_way(void) {
    board_t b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    live(&b, 500, true, true, "wifi");
    assert(!strcmp(b.nvs.way, "wifi"));
    live(&b, 30, true, true, "usb:u1");                 // not yet
    live(&b, 30, true, false, "usb:u1");                // no server over it
    live(&b, 40, true, true, "usb:u1");
    assert(!strcmp(b.rtc.way, "wifi"));
    live(&b, 30, true, true, "usb:u1");
    assert(!strcmp(b.rtc.way, "usb:u1") && !strcmp(b.nvs.way, "usb:u1"));
    struct { const char *way, *yes, *no; } t[] = {
        { "", "wifi", "usb eth usbeth usbport usb:u1 gps card" }, { "wifi", "wifi", "usb eth gps card" }, { "usb", "wifi usb usb:u1", "eth usbport usbeth" },
        { "usb:u1", "wifi usb usb:u1", "usb:u2 eth usbport usbeth gps card" }, { "usbeth", "wifi usb usbeth", "usb:u1 eth" }, { "eth", "wifi eth", "usb usb:u1" },
        { "usbport", "wifi usbport", "usb eth" } };
    for (size_t i = 0; i < sizeof t / sizeof *t; i++) {
        strcpy(b.rtc.way, t[i].way);
        for (int yes = 0; yes < 2; yes++) {
            char parts[80];
            strcpy(parts, yes ? t[i].yes : t[i].no);
            for (char *p = strtok(parts, " "); p; p = strtok(NULL, " "))
                if (guard_allows(&b.rtc, 1, p) != yes || guard_allows(&b.rtc, 2, p) != yes || !guard_allows(&b.rtc, 0, p)) { printf("way %s: %s\n", t[i].way, p); abort(); }
        }
        assert(guard_allows(&b.rtc, 0, "hotspot") && guard_allows(&b.rtc, 1, "hotspot") && !guard_allows(&b.rtc, 2, "hotspot"));
    }
}

// The way to the server is what crashes
static void test_bad_way(void) {
#define USB(b) guard_allows(&(b).rtc, (b).mode, "usb")
    for (int known = 0; known < 2; known++) {           // the crashed task says so, or nobody does
        board_t b = new_board(true);
        b.valid[1] = false;
        boot(&b, GUARD_RESET_OTHER, true);
        live(&b, 61, true, true, "usb:u1");
        int with = 0, without = 0;
        for (int i = 1; i <= 20; i++) {
            live(&b, 20, true, USB(b), USB(b) ? "usb:u1" : "wifi");
            if (!USB(b)) break;                         // it doesn't crash any more
            crash(&b, known ? "sg_usb" : "");
            if (b.mode) { if (USB(b)) with++; else without++; }
        }
        assert(b.mode == 1 && without == 1 && with == !known && b.rtc.no_way);
        // a Wi-Fi network leads to the server as well: that is the way now
        live(&b, 61, true, true, "wifi");
        assert(!strcmp(b.nvs.way, "wifi") && !b.rtc.no_way && !USB(b));
    }
    // there is nothing but USB: every half hour with it again, and in the end another firmware
    board_t b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    live(&b, 61, true, true, "usb");
    for (int i = 0; i < 3; i++) { live(&b, 20, true, false, ""); crash(&b, "sg_board"); }
    for (int i = 0; i < 3; i++) {
        assert(b.mode == 1 && !USB(b) && !guard_allows(&b.rtc, 1, "usb:u1") && guard_allows(&b.rtc, 1, "wifi") && guard_allows(&b.rtc, 1, "hotspot"));
        live(&b, 1799, true, false, "");
        assert(guard_second(&b.rtc, &b.run, true, false, false, "", false) & GUARD_WAY);
        guard_way_again(&b.rtc);
        restart_by(&b, GUARD_BY_PLAN, GUARD_RESET_RESTART);
        assert(USB(b));
        live(&b, 20, true, true, "usb");
        crash(&b, "sg_usbhost");
    }
    assert(b.backs == 1 && !b.mode && USB(b));
    // somebody else crashes: every second start has the way
    b = new_board(true);
    b.valid[1] = false;
    boot(&b, GUARD_RESET_OTHER, true);
    live(&b, 61, true, true, "eth");
    int with = 0;
    for (int i = 0; i < 12; i++) { live(&b, 20, true, false, ""); crash(&b, "sg_net"); with += b.mode && guard_allows(&b.rtc, b.mode, "eth"); }
    assert(b.mode == 2 && with == 5);
    // the server is reached without it: no restart for the way's sake
    b.rtc.no_way = 1;
    live(&b, 1, true, true, "usb:other");
    live(&b, 3000, true, false, "");
    assert(!(guard_second(&b.rtc, &b.run, true, false, false, "", false) & GUARD_WAY));
#undef USB
}

static void test_record(void) {
    board_t b = new_board(true);
    boot(&b, GUARD_RESET_OTHER, true);
    strcpy(b.rtc.way, "wifi"); guard_seal(&b.rtc);
    crash(&b, "sg_net"); crash(&b, "sg_net");
    assert(guard_valid(&b.rtc) && b.rtc.bad == 2);
    // any damaged bit: the copy counts
    for (size_t i = 0; i < offsetof(guard_rec_t, crc) + 4; i++) {
        board_t c = b;
        ((uint8_t *)&c.rtc)[i] ^= 1 << i % 8;
        assert(!guard_valid(&c.rtc));
        boot(&c, GUARD_RESET_CRASH, false);
        assert(c.mode == 1 && !strcmp(c.rtc.way, "wifi"));
    }
    // both damaged: a new record, never safe mode out of nothing
    memset(&b.rtc, 0xFF, sizeof b.rtc);
    memset(&b.nvs, 0, sizeof b.nvs);
    boot(&b, GUARD_RESET_CRASH, false);
    assert(b.mode == 0 && !b.rtc.bad && !b.rtc.way[0] && guard_valid(&b.rtc));
}

// The power goes off at each write of the copy, in the middle of everything: the board always ends in a state it can leave, and a
// firmware that crashes at every start never runs for ever in normal mode.
static void test_power(void) {
    for (int seed = 0; seed < 2000; seed++) {
        srand(seed);
        board_t b = new_board(rand() % 2);
        b.valid[1] = rand() % 2;
        boot(&b, GUARD_RESET_OTHER, true);
        int worst = 0;
        for (int i = 0; i < 100; i++) {
            b.cut = rand() % 4 == 0;
            b.early = rand() % 10 == 0 ? rand() % 3 : 0;
            int before = b.slot;
            if (rand() % 5) { live(&b, rand() % 20, true, false, "wifi"); crash(&b, rand() % 3 ? "sg_usb" : "sg_eth"); } else boot(&b, GUARD_RESET_OTHER, true);
            assert(b.mode <= 2 && b.backs <= 1 && guard_valid(&b.rtc));
            if (before != b.slot) worst = 0;
            if (b.mode > worst) worst = b.mode;
            assert(before != b.slot || b.mode >= worst || b.rtc.off[0]);        // a power cut never brings a bad firmware back to normal
        }
        if (!b.mode && !b.rtc.off[0]) { printf("seed %d: slot %d, %d bad starts, normal mode\n", seed, b.slot, b.rtc.bad); abort(); }
    }
}

// ---------------------------------------------------------------- tasks

static void test_watch(void) {
    guard_watches_t l = { 0 };
    int net = guard_watch_add(&l, "sg_net", 180, 10), agent = guard_watch_add(&l, "sg_agent", 180, 12);
    assert(net == 0 && agent == 1 && !guard_late(&l, 190));
    assert(!strcmp(guard_late(&l, 191)->name, "sg_net"));
    l.w[net].last = 191;
    assert(!guard_late(&l, 192) && !strcmp(guard_late(&l, 193)->name, "sg_agent"));
    // both: the one that fell silent first, for the other one may only be waiting for it
    l.w[agent].last = 192;
    assert(!strcmp(guard_late(&l, 500)->name, "sg_net"));
    // the radio's update takes longer than the limit: announced, it may
    l.w[net].last = l.w[agent].last = 1000;
    l.w[net].busy = 1600;
    l.w[agent].last = 1590;
    assert(!guard_late(&l, 1600) && !strcmp(guard_late(&l, 1601)->name, "sg_net"));
    l.w[net].last = 1601; l.w[net].busy = 0;            // segap_alive() ends it
    l.w[agent].last = 1790;
    assert(!guard_late(&l, 1781) && guard_late(&l, 1782));
    l.w[net].busy = 2000 + (int64_t)UINT32_MAX;         // nobody asks it anything: lwIP's task between two calls
    l.w[agent].last = 1000000;
    assert(!guard_late(&l, 1000001));
    for (int i = 2; i < GUARD_WATCHES; i++) assert(guard_watch_add(&l, "a name that is too long for it", 60, 0) == i);
    assert(guard_watch_add(&l, "x", 1, 0) == -1 && strlen(l.w[5].name) == 15);
}

// ---------------------------------------------------------------- server and uplinks

typedef struct { int tailscale, server, uplink; uint32_t at; } counts_t;
static counts_t look(guard_rec_t *r, guard_look_state_t *s, guard_look_t in, uint32_t seconds) {     // ends at a restart
    counts_t c = { 0 };
    for (; c.at < seconds && !c.server && !c.uplink; c.at++) {
        r->total_s++;
        guard_do_t d = guard_look(r, s, &in);
        c.tailscale += d == LOOK_TAILSCALE;
        c.server += d == LOOK_SERVER;
        c.uplink += d == LOOK_UPLINK;
    }
    return c;
}

static void test_server_away(void) {
    guard_rec_t r = { 0 };
    guard_look_state_t s = { 0 };
    guard_look_t away = { .enrolled = true, .online = true, .clients = 3 }, there = { .enrolled = true, .online = true, .connected = true }, off = { .enrolled = true };
    counts_t c = look(&r, &s, away, 239);
    assert(!c.tailscale);
    c = look(&r, &s, away, 1);
    assert(c.tailscale == 1);
    c = look(&r, &s, away, 7200);
    assert(c.server == 1 && c.at == 6960 && c.tailscale == 1);       // once more after half an hour; two hours after it went, devices or not
    // after the restart: once a day, and only while nobody is there
    memset(&s, 0, sizeof s);
    c = look(&r, &s, away, 3 * 86400);
    assert(!c.server && c.tailscale == 2);
    away.clients = 0;
    c = look(&r, &s, away, 10);
    assert(c.server == 1);
    memset(&s, 0, sizeof s);
    c = look(&r, &s, away, 2 * 86400);
    assert(c.server == 1 && c.at == 86400);
    // the server was there: patience from the beginning
    memset(&s, 0, sizeof s);
    look(&r, &s, away, 7000); look(&r, &s, there, 1);
    assert(!s.silent_s && look(&r, &s, away, 239).tailscale == 0);
    // a weak uplink doesn't start the time again, and time without internet doesn't count
    memset(&s, 0, sizeof s); r.server_at = 0;
    for (int i = 0; i < 71; i++) { c = look(&r, &s, away, 100); assert(!c.server); c = look(&r, &s, off, 500); assert(!c.server && !c.uplink); }
    assert(look(&r, &s, away, 100).server == 1);
    // not enrolled, an update, a trial: never
    memset(&s, 0, sizeof s); r.server_at = 0;
    guard_look_t in = { .online = true };
    c = look(&r, &s, in, 86400);
    assert(!c.server && !c.tailscale);
    in = away; in.hands_off = true;
    c = look(&r, &s, in, 86400);
    assert(!c.server && !c.tailscale);
}

static void test_no_uplink(void) {
    guard_rec_t r = { 0 };
    guard_look_state_t s = { 0 };
    guard_look_t off = { .enrolled = true, .clients = 2 }, on = { .online = true };
    // a hotspot in a car or a field, never online or not any more: no restart for that
    assert(!look(&r, &s, off, 3 * 86400).uplink);
    look(&r, &s, on, 60);
    assert(!look(&r, &s, off, 3 * 86400).uplink);
    // the radio died, and nothing else is there
    memset(&s, 0, sizeof s);
    off.our_fault = true;
    assert(!look(&r, &s, off, 86400).uplink);           // it was dead from the start: a restart would go on for ever
    // ... but this one has reached its server before: the radio may have failed only this once
    guard_rec_t known = { .way = "wifi" };
    memset(&s, 0, sizeof s);
    counts_t k = look(&known, &s, off, 86400);
    assert(k.uplink == 1 && k.at == 1800);
    memset(&s, 0, sizeof s);
    k = look(&known, &s, off, 86400);
    assert(k.uplink == 1 && k.at == 6 * 3600);
    memset(&s, 0, sizeof s);
    look(&r, &s, on, 60);
    counts_t c = look(&r, &s, off, 86400);
    assert(c.uplink == 1 && c.at == 1800);
    memset(&s, 0, sizeof s);
    look(&r, &s, on, 60);
    c = look(&r, &s, off, 86400);
    assert(c.uplink == 1 && c.at == 6 * 3600 - 60);     // at most every 6 hours
    off.hands_off = true;
    look(&r, &s, on, 60);
    assert(!look(&r, &s, off, 3 * 86400).uplink);
}

int main(void) {
    setbuf(stdout, NULL);
    test_steps(true); test_steps(false); test_reset(); test_many(); test_wishes(); test_rare(); test_early(); test_fresh(); test_leaving(); test_safe_time(); test_driver(); test_driver_is_way(); test_way(); test_bad_way(); test_last_way(); test_record(); test_power();
    test_watch(); test_server_away(); test_no_uplink();
    puts("bootguard: all good");
}
