// CDC-ECM and the cable's notices, which configuration an adapter is used in, who gets a channel, when something gets a new start.
// test/run.sh ecm
#include "channels.h"
#include "ecm.h"
#include "port_cycle.h"
#include "usb_desc.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void descriptors(void) {
    // RTL8153, second configuration: ECM, the data interface's endpoints in alternate setting 1
    uint8_t c[] = { 9,2,0,0,2,2,0,0x80,250, 9,4,0,0,1,2,6,0,0, 5,0x24,0,0x10,1, 5,0x24,6,0,1, 13,0x24,0x0F,3,0,0,0,0,0xEA,5,0,0,0,
        7,5,0x83,3,16,0,8, 9,4,1,0,0,0x0A,0,0,0, 9,4,1,1,2,0x0A,0,0,0, 7,5,0x81,2,0,2,0, 7,5,2,2,0,2,0 };
    c[2] = sizeof c;
    usb_board_itf_t i;
    assert(usb_board_find(c, sizeof c, &i) && i.net && i.ecm && !i.console && i.config == 2);
    assert(i.net_ctrl == 0 && i.net_data == 1 && i.net_alt == 1 && i.net_in == 0x81 && i.net_out == 2 && i.net_in_mps == 512 && i.net_notif == 0x83 && i.net_notif_mps == 16 && i.mac_string == 3);
    for (int k = 0; k < 200000; k++) {          // damaged ones: never outside the buffer
        size_t n = (size_t)rand() % (sizeof c + 1);
        uint8_t *x = malloc(n ? n : 1);
        memcpy(x, c, n);
        for (int j = rand() % 4; j && n; j--) x[(size_t)rand() % n] = (uint8_t)rand();
        usb_board_find(x, n, &i);
        free(x);
    }
    // both in one configuration: NCM, and the console stays found
    uint8_t d[] = { 9,2,0,0,6,1,0,0x80,250, 9,4,0,0,1,2,6,0,0, 9,4,1,1,2,0x0A,0,0,0, 7,5,0x81,2,64,0,0, 7,5,1,2,64,0,0,
        9,4,2,0,1,2,0x0D,0,0, 9,4,3,1,2,0x0A,0,1,0, 7,5,0x82,2,64,0,0, 7,5,2,2,64,0,0, 9,4,4,0,1,2,2,0,0, 9,4,5,0,2,0x0A,0,0,0, 7,5,0x83,2,64,0,0, 7,5,3,2,64,0,0 };
    assert(usb_board_find(d, sizeof d, &i) && i.net && !i.ecm && i.net_data == 3 && i.net_in == 0x82);
    assert(usb_config_first(0x0BDA, 0x8153, 0x3000) == 2 && usb_config_first(0x0B95, 0x1790, 0x0100) == 1 && usb_config_first(0x0B95, 0x1790, 0x0200) == 2 && usb_config_first(0x303A, 0x4071, 0) == 1);
    assert(!strcmp(usb_adapter_model(0x0B95, 0x1790, 0x0200), "AX88179A") && !strcmp(usb_adapter_model(0x0B95, 0x1790, 0x0100), "AX88179") && !usb_adapter_model(0x1111, 2, 3));
}

static void cable(void) {
    cable_t c = { 0 };
    const uint8_t up[8] = { 0xA1, 0, 1, 0, 0, 0, 0, 0 }, down[8] = { 0xA1, 0, 0, 0, 0, 0, 0, 0 };
    const uint8_t fast[16] = { 0xA1, 0x2A, 0, 0, 0, 0, 8, 0, 0, 0xCA, 0x9A, 0x3B, 0, 0xCA, 0x9A, 0x3B };
    assert(cable_notice(&c, down, 8) && c.told && !c.up && !cable_notice(&c, down, 8));
    assert(cable_notice(&c, up, 8) && c.up && !cable_notice(&c, up, 7));
    assert(cable_notice(&c, fast, 16) && c.mbit == 1000 && !cable_notice(&c, fast, 16) && !cable_notice(&c, fast, 8));
    c = (cable_t){ 0 };             // packets of 8 and of 16 bytes
    assert(cable_packet(&c, up, 8, 8) && c.up && !cable_packet(&c, fast, 8, 8) && cable_packet(&c, fast + 8, 8, 8) && c.mbit == 1000);
    assert(!cable_packet(&c, fast, 8, 8) && cable_packet(&c, down, 8, 8) && !c.up && cable_packet(&c, up, 8, 16) && c.up);
    c.mbit = 0;
    assert(cable_packet(&c, fast, 16, 16) && c.mbit == 1000 && cable_packet(&c, down, 8, 64) && !c.part_n);
    assert(ecm_frame_ok(14) && ecm_frame_ok(1514) && !ecm_frame_ok(13) && !ecm_frame_ok(1515));
}

static void channels(void) {
    // three boards, a hub and an adapter that run: 2 + 9 + 3. Two are left
    ch_port_t p = { .free = 2 };
    assert(ch_notice(&p, false) && !ch_notice(&p, true) && ch_console(&p) == CH_TAKE && ch_network(&p) == CH_TAKE);
    p = (ch_port_t){ .free = 1, .notice = true };
    assert(ch_console(&p) == CH_BACK_NOTICE && ch_network(&p) == CH_BACK_NOTICE && ch_newcomer(&p) == CH_TAKE && !ch_notice(&p, false));
    p = (ch_port_t){ .free = 0, .talk = true };
    assert(ch_console(&p) == CH_WAIT && ch_network(&p) == CH_WAIT && ch_newcomer(&p) == CH_WAIT);
    p = (ch_port_t){ .free = 0, .console_idle = true };
    assert(ch_console(&p) == CH_BACK_CONSOLE && ch_network(&p) == CH_BACK_CONSOLE && ch_newcomer(&p) == CH_BACK_CONSOLE);
    p = (ch_port_t){ .free = 9, .talk = true };
    assert(ch_console(&p) == CH_WAIT && ch_network(&p) == CH_TAKE && !ch_notice(&p, false));    // one conversation per port
}

static void new_starts(void) {
    replugs_t r = { 0 };
    const uint32_t a = replug_key(0, 1, 2), b = replug_key(1, 0, 0), t0 = 0xFFFFF000u;      // across the counter's end
    int n = 0;
    for (uint32_t t = 0; t < 3600000; t += 100) n += replug_due(&r, a, t0 + t);
    assert(n == 13 && replug_tries(&r, a) == 13 && !replug_tries(&r, b));       // 0 2 7 22 52 112 232 532 1132 1732 2332 2932 3532 s
    assert(replug_due(&r, b, t0 + 1000));
    for (uint32_t t = 0; t <= 59000; t += 100) replug_good(&r, a, t0 + 3600000 + t);
    assert(replug_tries(&r, a) == 13);
    replug_good(&r, a, t0 + 3600000 + 60000);
    assert(!replug_tries(&r, a) && replug_due(&r, a, t0 + 3700000) && replug_tries(&r, b) == 1);
    for (int i = 0; i < 20; i++) assert(replug_due(&r, replug_key(0, 9, (uint8_t)i), t0 + 3800000 + (uint32_t)i));      // the oldest give way

    root_cycle_t c = { 0 };
    root_input_t in = { .hub = true, .behind = 3, .good = 2, .stubborn = true };
    for (uint32_t t = 1; t < 100000; t += 100) assert(!root_cycle_step(&c, &in, t));      // never while another device works
    in.good = 0;
    assert(root_cycle_step(&c, &in, 100000) && !root_cycle_step(&c, &in, 100100) && root_cycle_wait(&c, 400000) == 300000);
    for (uint32_t t = 100200; t < 700000; t += 100) assert(!root_cycle_step(&c, &in, t));
    assert(root_cycle_step(&c, &in, 700000));

    // a hub that lost everything at once
    for (int fall = 0; fall < 4; fall++) {
        memset(&c, 0, sizeof c);
        in = (root_input_t){ .hub = true, .behind = 2, .good = 2 };
        uint32_t t = 1, when = 0;
        for (; t < 20000; t += 100) assert(!root_cycle_step(&c, &in, t));
        if (fall == 1) in.behind = 1;                                           // one after the other: they were pulled out
        if (fall == 1) for (; t < 25000; t += 100) assert(!root_cycle_step(&c, &in, t));
        if (fall == 0) { in.behind = 1; for (int i = 0; i < 5; i++, t += 100) assert(!root_cycle_step(&c, &in, t)); }
        if (fall == 3) in.hub = false;                                          // the hub itself was pulled out
        in.behind = in.good = 0;
        const uint32_t from = t;
        for (; t < 200000; t += 100) { if (fall == 2 && t > from + 10000) in.behind = 1; if (root_cycle_step(&c, &in, t)) { assert(!when); when = t - from; } }
        assert(fall == 0 ? when >= 15000 && when < 15200 : fall == 1 ? when >= 45000 && when < 45200 : !when);
    }
    memset(&c, 0, sizeof c);        // one that the library gave up: growing pauses, and anew once something worked for a minute
    in = (root_input_t){ .hub = true, .hub_lost = true };
    int starts = 0;
    for (uint32_t t = 5; t < 1000000; t += 100) starts += root_cycle_step(&c, &in, t);
    assert(starts == 6 && root_cycle_wait(&c, 1000000) > 300000);          // 0 5 20 80 380 980 s
    in.good = 1;
    assert(!root_cycle_step(&c, &in, 1000000) && !c.dead && !root_cycle_step(&c, &in, 1060000));
    in.good = 0;
    assert(root_cycle_step(&c, &in, 1060100));
}

int main(void) {
    srand(1);
    descriptors();
    cable();
    channels();
    new_starts();
    printf("ecm: descriptors, cable, channels, new starts ok\n");
}
