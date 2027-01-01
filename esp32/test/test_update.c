// The trial of a new firmware with a false clock: components/segap/src/guard_rules.c, guard_trial().
#include <assert.h>
#include <stdio.h>
#include "guard_rules.h"

typedef struct { guard_verdict_t v; int at_s; } end_t;
// online from on_s, the server from server_s (-1 = never), both gone again after gone_s (0 = never)
static end_t run(guard_trial_t t, int on_s, int server_s, int gone_s, int until_s) {
    int64_t since = 0;
    for (int ms = 0; ms <= until_s * 1000; ms += 1000) {
        int s = ms / 1000;
        bool gone = gone_s && s >= gone_s;
        t.online = on_s >= 0 && s >= on_s && !gone;
        t.connected = server_s >= 0 && s >= server_s && !gone;
        guard_verdict_t v = guard_trial(&t, &since, ms);
        if (v != TRIAL_GOES_ON) return (end_t){ v, s };
    }
    return (end_t){ TRIAL_GOES_ON, until_s };
}
static void is(end_t e, guard_verdict_t v, int at_s) { if (e.v != v || e.at_s != at_s) { printf("verdict %d at %d s, expected %d at %d s\n", e.v, e.at_s, v, at_s); assert(0); } }

int main(void) {
    const int day = 86400;
    guard_trial_t enrolled = { .enrolled = true, .was_online = true }, alone = { .was_online = true }, offline = { 0 };
    // enrolled: only the server counts, whoever installed the image, and also when the board was offline before or the mark is missing
    is(run(enrolled, 10, 30, 0, day), TRIAL_KEEP, 90);
    is(run(enrolled, 10, -1, 0, day), TRIAL_BACK, 900);
    is(run(enrolled, -1, -1, 0, day), TRIAL_BACK, 900);
    is(run((guard_trial_t){ .enrolled = true }, 10, -1, 0, day), TRIAL_BACK, 900);
    // the server came late: it gets its minute
    is(run(enrolled, 10, 880, 0, day), TRIAL_KEEP, 940);
    is(run(enrolled, 10, 880, 930, day), TRIAL_BACK, 930);
    is(run(enrolled, 10, 30, 80, day), TRIAL_BACK, 900);            // 50 s are not enough
    // not enrolled: the internet; a board that was offline before proves itself by running
    is(run(alone, 20, -1, 0, day), TRIAL_KEEP, 80);
    is(run(alone, -1, -1, 0, day), TRIAL_BACK, 900);
    is(run(offline, -1, -1, 0, day), TRIAL_KEEP, 300);
    is(run(offline, 10, -1, 0, day), TRIAL_KEEP, 70);
    // held: nothing but somebody's word ends it, until its time is over
    enrolled.hold_s = 3600;
    is(run(enrolled, 10, 30, 0, day), TRIAL_BACK, 3600);
    enrolled.hold_s = 600;
    is(run(enrolled, 10, 30, 0, day), TRIAL_BACK, 600);
    // the project decides
    alone.manual = true;
    is(run(alone, 20, 30, 0, day), TRIAL_GOES_ON, day);
    // the timer behind it all: never before the rules above have had their time
    assert(guard_trial_end_s(0) == 1320 && guard_trial_end_s(600) == 1320 && guard_trial_end_s(3600) == 3720);
    puts("update: all good");
}
