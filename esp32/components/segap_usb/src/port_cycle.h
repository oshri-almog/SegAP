// When a device or a whole USB port gets a new start, DESIGN.md 5. How it is done is the library's business (usb_ext.h):
// it takes the device off, waits until everything is freed, resets its place and enumerates it again. Plain C, tested on a PC
// (test/test_ecm.c).
//
// A replug concerns one place: a port of a hub, or a root port with a single device on it. Cycling a root port with a hub on it takes
// everything behind the hub along, so it is the last means: when nothing else works there, at most every 10 minutes. A hub that the library
// gave up is different: nobody behind it can be disturbed any more, so it gets its new starts at growing pauses, the first at once.
#pragma once
#include <stdbool.h>
#include <stdint.h>

// ---- one place
#define REPLUG_PLACES  8
#define REPLUG_ROOT    3            // that many replugs without success: the root port is the next step
#define REPLUG_GOOD_MS 60000        // works for that long: the pauses begin anew
typedef struct {
    uint32_t key;                   // replug_key()
    int tries;
    uint32_t next_ms, good_ms;      // good_ms: works since, 0 = it doesn't
    uint32_t used_ms;
} replug_t;
typedef struct { replug_t p[REPLUG_PLACES]; } replugs_t;
static inline uint32_t replug_key(uint8_t root, uint8_t hub, uint8_t port) { return 1u << 24 | (uint32_t)root << 16 | (uint32_t)hub << 8 | port; }

// The device there hangs: whether it is replugged now. At once the first time, then after growing pauses up to 10 minutes.
bool replug_due(replugs_t *r, uint32_t key, uint32_t now_ms);
void replug_good(replugs_t *r, uint32_t key, uint32_t now_ms);      // called again and again while the device works
int replug_tries(const replugs_t *r, uint32_t key);

// ---- one root port
#define ROOT_PAUSE_MS 600000
#define HUB_FALL_MS   1000          // all of a hub's devices gone within that time, and none back after:
#define HUB_GONE_MS   15000
#define HUB_GONE1_MS  45000         // a single one: that may be a board that restarts, or one that was pulled out
typedef struct {
    bool hub;                       // a hub is there
    bool hub_lost;                  // the library says it stopped working
    int behind;                     // devices behind hubs
    int good;                       // devices that work, anywhere on this port
    bool stubborn;                  // a device behind a hub that REPLUG_ROOT replugs didn't bring back
} root_input_t;
typedef struct {
    bool cycled;
    uint32_t cycled_ms;             // the last time
    int behind, before;             // devices now; before they began to go
    uint32_t fall_ms, empty_ms;     // since when they go; since when there is none. 0 = not so
    bool lost;                      // the hub needs a new start, as it seems: it may be that its boards were pulled out
    bool dead;                      // the library gave the hub up, and nothing works on this port
    int tries;                      // new starts of such a hub since something last worked for REPLUG_GOOD_MS
    uint32_t good_ms;
} root_cycle_t;
bool root_cycle_step(root_cycle_t *c, const root_input_t *in, uint32_t now_ms);     // true: cycle the port now
uint32_t root_cycle_wait(const root_cycle_t *c, uint32_t now_ms);                   // ms until it may be cycled again
