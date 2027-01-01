// test/run.sh uplink
#include "uplink_rules.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define IP(a, b, c, d) ((uint32_t)(a) << 24 | (b) << 16 | (c) << 8 | (d))

static const net_probe_t usual = { 5, 3, 2 };

static void result(net_link_t *l, bool ok, int64_t now) { net_link_result(l, &usual, ok, now); }

static void test_links(void) {
    net_link_t l = { 0 };
    result(&l, true, 0);
    assert(l.internet == 0 && !l.up);          // a zeroed link is down; results are ignored
    net_link_up(&l, true);
    assert(l.internet == -1);
    result(&l, false, 1000);
    result(&l, false, 1500);
    assert(l.internet == -1 && !l.clean);
    result(&l, true, 2000);
    assert(l.internet == 1 && l.clean == 2000);
    result(&l, false, 400000);
    result(&l, false, 401000);
    assert(l.internet == 1 && !l.clean);       // two failures change nothing
    result(&l, true, 402000);
    assert(l.clean == 402000);
    for (int i = 0; i < 3; i++) { assert(l.internet == 1); result(&l, false, 403000 + i); }
    assert(l.internet == 0 && l.need == 2);    // it had been good for long
    result(&l, true, 410000);
    assert(l.internet == 0);
    result(&l, true, 420000);
    assert(l.internet == 1);
    for (int k = 0, need = 4; k < 6; k++) {    // quick relapses: more answers wanted each time, at most 16
        for (int i = 0; i < 3; i++) result(&l, false, 430000);
        assert(l.internet == 0 && l.need == need);
        for (int i = 1; i < need; i++) { result(&l, true, 430002); assert(l.internet == 0); }
        result(&l, true, 430003);
        assert(l.internet == 1);
        if (need < 16) need *= 2;
    }
    result(&l, true, 430003 + 300001);
    assert(l.need == 2);
    net_link_up(&l, false);
    net_link_up(&l, true);
    assert(l.internet == -1 && !l.good && !l.bad && !l.clean);
    for (int i = 0; i < 1000; i++) result(&l, true, i);
    assert(l.good == 255);
    for (int i = 0; i < 1000; i++) result(&l, false, i);
    assert(l.bad == 255 && l.internet == 0);

    for (int fail = 1; fail <= 10; fail++) for (int ok = 1; ok <= 10; ok++) {          // the settings at their limits
        net_probe_t p = { 2, (uint8_t)fail, (uint8_t)ok };
        net_link_t k = { .up = true, .internet = 1, .since = -400000 };
        for (int i = 1; i <= fail; i++) { net_link_result(&k, &p, false, i); assert(k.internet == (i < fail)); }
        for (int i = 1; i <= ok; i++) { net_link_result(&k, &p, true, 100 + i); assert(k.internet == (i == ok)); }
        for (int i = 1; i <= fail; i++) net_link_result(&k, &p, false, 200 + i);
        assert(k.need == (ok > 8 ? 16 : ok * 2));
    }
}

static void test_rounds(void) {
    net_round_t r = { .next = 1000 };
    assert(net_round_wake(&r) == 1000 && net_round_step(&r, true, 999) == NET_ROUND_WAIT);     // an old answer starts nothing
    assert(net_round_step(&r, false, 1000) == NET_ROUND_FIRST && net_round_wake(&r) == 3000);
    assert(net_round_step(&r, false, 2999) == NET_ROUND_WAIT && net_round_step(&r, false, 3000) == NET_ROUND_SECOND && net_round_wake(&r) == 5000);
    assert(net_round_step(&r, false, 4999) == NET_ROUND_WAIT && net_round_step(&r, false, 5000) == NET_ROUND_BAD && !r.stage);
    net_link_t l = { .up = true, .internet = 1, .bad = 1 };
    net_round_next(&r, &l, &usual, true, 5000);
    assert(r.next == 5000);                     // 3 s after its beginning have passed
    assert(net_round_step(&r, false, 5000) == NET_ROUND_FIRST && net_round_step(&r, true, 5100) == NET_ROUND_GOOD);
    l.bad = 0;
    net_round_next(&r, &l, &usual, true, 5100); assert(r.next == 10000);
    net_round_next(&r, &l, &usual, false, 5100); assert(r.next == 20000);       // standby: three times as long
    l.internet = -1;
    net_round_next(&r, &l, &usual, false, 5100); assert(r.next == 8000);
    l.internet = 0;
    net_round_next(&r, &l, &usual, false, 5100); assert(r.next == 20000);       // known to be dead
    l.good = 1;
    net_round_next(&r, &l, &usual, false, 5100); assert(r.next == 8000);        // coming back
    net_probe_t quick = { 2, 1, 1 }, slow = { 10, 3, 2 };
    net_round_next(&r, &l, &quick, false, 5100); assert(r.next == 7000);
    l = (net_link_t){ .up = true, .internet = 1 };
    net_round_next(&r, &l, &slow, false, 5100); assert(r.next == 35000);
}

static net_link_t ok_since(int64_t t) { return (net_link_t){ .up = true, .internet = 1, .good = 9, .need = 2, .since = t, .clean = t }; }
static const net_link_t down = { .internet = -1 }, unchecked = { .up = true, .internet = -1 }, dead = { .up = true, .bad = 3 };

static void test_pick(void) {
    net_link_t l[10];
    for (int i = 0; i < 10; i++) l[i] = down;
    net_choice_t c = { .current = -1, .pinned = -1, .failback_s = 60 };
    int64_t now = 1000000;
#define PICK() net_pick_uplink(l, 10, &c, now)
#define BACK(i) net_back_in(l, 10, &c, i, now)
    assert(PICK() == -1 && net_pick_uplink(l, 0, &c, now) == -1);
    c.current = 99; c.pinned = 99;
    assert(PICK() == -1);
    c.current = c.pinned = -1;
    l[7] = dead; assert(PICK() == 7);           // link only is better than nothing
    l[8] = unchecked; assert(PICK() == 8);      // unchecked before known bad
    l[9] = ok_since(now); assert(PICK() == 9);
    c.current = 7; c.changed = now;
    assert(PICK() == 9);                        // away from a dead one at once, whatever was before
    c.current = 8;
    assert(PICK() == 8);                        // other changes 10 s apart
    now += 9999; assert(PICK() == 8 && BACK(9) == 1);
    now++; assert(PICK() == 9);
    c.changed = now; c.settle = true; assert(PICK() == 9);
    c.settle = false;

    // back to an earlier one
    c.current = 9; c.changed = now - 100000;
    l[3] = ok_since(now);
    assert(PICK() == 9 && BACK(3) == 60000 && !BACK(9) && !BACK(4));
    now += 59999; assert(PICK() == 9 && BACK(3) == 1);
    l[1] = ok_since(now - 1000);                // an even earlier one that isn't ready yet doesn't keep the other one waiting
    now++; assert(PICK() == 3 && BACK(1) == 58999);
    l[3].clean = 0; assert(PICK() == 9 && BACK(3) == 60000);             // its last round failed
    c.failback_s = 0; assert(PICK() == 9 && !BACK(3));
    c.settle = true; assert(PICK() == 1);
    c.settle = false; c.failback_s = 60;
    l[3].clean = now - 60000;
    c.changed = now - 2000; assert(PICK() == 9 && BACK(3) == 8000);
    c.changed = 0;
    l[9] = down; assert(PICK() == 1);           // the one in use is gone
    l[9] = dead; assert(PICK() == 1);
    c.current = 1; l[3] = down; l[9] = ok_since(0);
    assert(PICK() == 1 && !BACK(9));            // never to a later one while it works

    // pinned
    c.pinned = 9; c.changed = now - 3000;
    assert(PICK() == 1 && BACK(9) == 7000);
    c.settle = true; assert(PICK() == 9);
    c.settle = false; c.current = 9; c.changed = 1;
    assert(PICK() == 9 && !BACK(1));            // no way back to an earlier one
    l[9] = dead; assert(PICK() == 1);           // as long as it works
    l[9] = down; assert(PICK() == 1);
    c.current = 1; l[9] = ok_since(now); assert(PICK() == 9);           // and again, without the minute
    l[1] = l[9] = dead; l[7] = l[8] = down; assert(PICK() == 9);
    l[9] = unchecked; l[1] = unchecked; assert(PICK() == 9);

    // none good: stay, except when settling
    c = (net_choice_t){ .current = 5, .pinned = -1, .failback_s = 60 };
    for (int i = 0; i < 10; i++) l[i] = dead;
    assert(PICK() == 5);
    c.settle = true; assert(PICK() == 0);
    for (int i = 0; i < 10; i++) l[i] = unchecked;
    assert(PICK() == 0);
    c.settle = false; assert(PICK() == 5);
#undef PICK
#undef BACK

    for (int k = 0; k < 200000; k++) {          // whatever is given: one that is up, of the best kind, or the one in use
        int n = rand() % 11, best = 0;
        for (int i = 0; i < n; i++) {
            l[i] = (net_link_t){ .up = rand() & 1, .internet = (int8_t)(rand() % 3 - 1), .clean = rand() % 200000 };
            int kind = !l[i].up ? 0 : l[i].internet == 1 ? 3 : l[i].internet ? 2 : 1;
            if (kind > best) best = kind;
        }
        c = (net_choice_t){ .current = rand() % 12 - 1, .pinned = rand() % 12 - 1, .changed = rand() % 200000, .failback_s = (uint16_t)(rand() % 100), .settle = rand() % 4 == 0 };
        int p = net_pick_uplink(l, n, &c, 200000);
        assert(best ? p >= 0 && p < n && l[p].up && (p == c.current || l[p].internet == (best == 3 ? 1 : best == 2 ? -1 : 0)) : p == -1);
        if (best == 3 && p == c.current) assert(l[p].internet);         // never stays on a dead one while another one works
        for (int i = 0; i < n; i++) assert(net_back_in(l, n, &c, i, 200000) >= 0);
    }
}

static void test_same(void) {
    net_same_t s = { .used = true, .since = 1000 };
    assert(net_same_addresses(&s, 30999) == NET_SAME_LEAVE && net_same_addresses(&s, 31000) == NET_SAME_MOVE);
    s.used = false; assert(net_same_addresses(&s, 99999) == NET_SAME_LEAVE);        // an unused uplink moves nothing
    s = (net_same_t){ .first = true, .used = true, .devices = 3 };
    assert(net_same_addresses(&s, 99999) == NET_SAME_LEAVE);                         // the only way out: the network steps aside
    s.other = true; assert(net_same_addresses(&s, 0) == NET_SAME_REFUSE);
    s.devices = 0; assert(net_same_addresses(&s, 0) == NET_SAME_LEAVE);
    s.refused = true; assert(net_same_addresses(&s, 0) == NET_SAME_REFUSE);          // and stays so when the devices leave
    s.other = false; assert(net_same_addresses(&s, 0) == NET_SAME_LEAVE);
}

// Ten uplinks, each with its own rounds, as uplink.c runs them. dark: no answer in that time, e.g. during a HaLow scan.
typedef struct { net_link_t l[10]; net_round_t r[10]; int64_t sent[10], dark_from[10], dark_to[10]; net_choice_t c; int changes; } sim_t;

static void sim(sim_t *s, const net_probe_t *p, int64_t from, int64_t to) {
    for (int64_t now = from; now < to; now += 100) {
        for (int i = 0; i < 10; i++) {
            bool lit = s->sent[i] && (s->sent[i] < s->dark_from[i] || s->sent[i] >= s->dark_to[i]) && now >= s->sent[i] + 100;
            switch (net_round_step(&s->r[i], lit, now)) {
            case NET_ROUND_FIRST: case NET_ROUND_SECOND: s->sent[i] = now; break;
            case NET_ROUND_GOOD: net_link_result(&s->l[i], p, true, now); net_round_next(&s->r[i], &s->l[i], p, i == s->c.current, now); s->sent[i] = 0; break;
            case NET_ROUND_BAD: net_link_result(&s->l[i], p, false, now); net_round_next(&s->r[i], &s->l[i], p, i == s->c.current, now); s->sent[i] = 0; break;
            case NET_ROUND_WAIT: break;
            }
        }
        s->c.settle = now < 90000;
        int k = net_pick_uplink(s->l, 10, &s->c, now);
        if (k != s->c.current) { s->c.current = k; s->c.changed = now; s->changes++; }
    }
}

static sim_t ten(void) {
    sim_t s = { .c = { .current = -1, .pinned = -1, .failback_s = 60 } };
    for (int i = 0; i < 10; i++) net_link_up(&s.l[i], true);
    return s;
}

static void test_time(void) {
    for (int phase = 0; phase < 15000; phase += 100) {          // a scan of 8 s, whenever it begins: no switch
        sim_t s = ten();
        s.dark_from[0] = 100000 + phase; s.dark_to[0] = s.dark_from[0] + 8000;
        sim(&s, &usual, 0, 140000);
        assert(s.c.current == 0 && s.changes == 1);
    }
    int64_t longest = 0, sum = 0;
    for (int phase = 0; phase < 5000; phase += 100) {           // a real failure: how long until the switch
        sim_t s = ten();
        int64_t at = 100000 + phase, t = at;
        s.dark_from[0] = at; s.dark_to[0] = INT64_MAX;
        sim(&s, &usual, 0, at);
        while (s.c.current == 0) { sim(&s, &usual, t, t + 100); t += 100; assert(t < at + 20000); }
        assert(s.c.current == 1);
        if (t - at > longest) longest = t - at;
        sum += t - at;
    }
    printf("uplink: failure to switch: %.1f s on average, at most %.1f s\n", (double)sum / 50 / 1000, (double)longest / 1000);
    assert(longest <= 17200);

    sim_t s = ten();                                            // back after a minute without a failed round
    s.dark_from[0] = 100000; s.dark_to[0] = 130000;
    sim(&s, &usual, 0, 190000);
    assert(s.c.current == 1);
    sim(&s, &usual, 190000, 215000);
    assert(s.c.current == 0 && s.changes == 3);

    s = ten();                                                  // a flapping one: 20 s good, 20 s bad. Nobody follows it
    s.c.current = 1;
    for (int64_t t = 90000; t < 1290000; t += 40000) {
        s.dark_from[0] = t; s.dark_to[0] = t + 20000;
        sim(&s, &usual, t, t + 40000);
    }
    assert(s.c.current == 1 && s.changes == 0);

    s = ten();                                                  // all dead, then one comes back
    for (int i = 0; i < 10; i++) { s.dark_from[i] = 100000; s.dark_to[i] = i == 6 ? 200000 : INT64_MAX; }
    sim(&s, &usual, 0, 199000);
    int before = s.changes;
    assert(s.c.current >= 0);
    sim(&s, &usual, 199000, 225000);
    assert(s.c.current == 6 && s.changes == before + 1);

    s = ten();                                                  // in the first 90 s the order counts at once
    s.dark_from[0] = 0; s.dark_to[0] = 40000;
    sim(&s, &usual, 0, 39000);
    assert(s.c.current == 1);
    sim(&s, &usual, 39000, 60000);
    assert(s.c.current == 0);

    for (int every = 2; every <= 10; every += 8) for (int fail = 1; fail <= 10; fail += 9) {    // the limits
        net_probe_t p = { (uint8_t)every, (uint8_t)fail, 10 };
        s = ten();
        s.dark_from[0] = 100000; s.dark_to[0] = INT64_MAX;
        sim(&s, &p, 0, 100000);
        assert(s.c.current == 0);
        sim(&s, &p, 100000, 100000 + every * 1000 + fail * 4000 + 500);
        assert(s.c.current == 1);
    }
}

static void test_way(void) {
    net_way_t w = { 0 };
    assert(net_way_loss(&w) == 0);
    net_way_note(&w, 12, 5);
    assert(w.rtt_ms == 12 && w.at == 5 && net_way_loss(&w) == 0);
    net_way_note(&w, -1, 6);
    assert(w.rtt_ms == 12 && net_way_loss(&w) == 50);
    for (int i = 0; i < 20; i++) net_way_note(&w, -1, 7);
    assert(net_way_loss(&w) == 100);
    for (int i = 0; i < 9; i++) net_way_note(&w, 3, 8);
    assert(net_way_loss(&w) == 10);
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
    test_rounds();
    test_pick();
    test_same();
    test_time();
    test_way();
    test_ping();
    puts("uplink: all tests passed");
}
