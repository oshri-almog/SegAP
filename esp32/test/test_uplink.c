// test/run.sh uplink
#include "uplink_rules.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define IP(a, b, c, d) ((uint32_t)(a) << 24 | (b) << 16 | (c) << 8 | (d))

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

int main(void) {
    test_links();
    test_pick();
    test_ping();
    puts("uplink: all tests passed");
}
