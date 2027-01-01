// Which settings a HaLow board gets, from the plan, its status and its own configuration; nothing to do = nothing sent
// (DESIGN.md 5). Plain C with cJSON, tested on a PC (test/test_board_plan.c).
#pragma once
#include "cJSON.h"
#include "segap/plan.h"
#include "segap/usb.h"
#include "board_rules.h"

// What this device has set on a board before and has to take back one day. Kept per serial number in NVS.
enum { OURS_WIFI = 1, OURS_HALOW_AP = 2, OURS_HALOW_UP = 4, OURS_CLIENT = 8, OURS_HALOW_LAN = 16 };   // _UP: its HaLow as an uplink. _LAN: only its addresses

typedef struct {
    const segap_plan_t *plan;
    int link;                           // index in plan->link[], -1 = the board has none
    bool hotspots;                      // false after "Stop": no 2.4 GHz hotspot on any board
    uint8_t ours;
    uint8_t wifi_channel;               // for a hotspot that is set to automatic, 0 = not decided yet
    uint8_t halow_channel, halow_bw;    // from halow_plan.c, 0 = not chosen yet
    uint8_t usb_third;                  // N: its USB network has to be 192.168.N.0/24, 0 = as it is
    int n_own;
    uint8_t own[SEGAP_USB_BOARDS][6];   // the BSSIDs of our own HaLow access points, on other boards
    char halow_own[SEGAP_USB_BOARDS][33];   // and their names
    bool own_starts;                    // one of them is starting, or getting its settings: its BSSID isn't known yet
} board_ask_t;

typedef struct {
    cJSON *set;             // what the board has to have, in the form of its configuration. NULL: nothing, or `problem`. Caller owns
    uint64_t hash;          // of what depends on us alone: another one = other settings
    uint8_t ours;           // once it has them
    bool client;            // then this device is its router
    bool managed;           // more than 0.2 would write: it carries networks or its HaLow is ours
    bool secrets;           // there are passwords in it
    bool choose;            // waits for halow_plan.c
    bool wait;              // the 2.4 GHz channel isn't decided yet: written now, the board would restart twice
    bool factory;           // give it a new password for its page, too
    int8_t seg[2];          // the plan's seg[] on its Wi-Fi and on its HaLow, -1 = none
    char problem[120];      // it can't have them: why. "" = it can
    char note[120];         // it can, but
} board_want_t;
// have: the board's own configuration, NULL = not read yet (then only hash, seg, ours, client, managed and problem count)
void board_want(const board_ask_t *ask, const board_status_t *st, const cJSON *have, board_want_t *out);

// The part of want that the board doesn't have, NULL = it has everything. unknown: also what the board doesn't tell (passwords in
// its GET /api/config). Caller owns; it may hold passwords.
cJSON *board_diff(const cJSON *want, const cJSON *have, bool unknown);

// The networks that run on a board by its configuration, [0] Wi-Fi, [1] HaLow. Host byte order; ip 0 = none.
typedef struct { uint32_t ip, mask; } board_net_t;
void board_nets(const cJSON *have, board_net_t out[2]);

// Whether a change for the board touches what this device decides (owns: "usb", "wan.ifs.usb", ...). NULL = no, else which.
const char *board_owned(const cJSON *changes, const char owns[4][16]);
void board_owns(const segap_plan_t *p, int link, char owns[4][16]);

uint64_t board_hash(uint64_t h, const void *data, size_t n);    // FNV-1a; begin with 0
