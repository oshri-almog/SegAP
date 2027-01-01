// Which uplink is used (package UP; DESIGN 3.4): checks, verdicts, the choice, clashes of subnets, ping packets. Plain C, tested on a PC
// (test/test_uplink.c). Times are ms since the start.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// ---------------------------------------------------------------- one uplink

typedef struct { uint8_t every_s, fail_n, ok_n; } net_probe_t;      // esp32.uplinkProbe

typedef struct {
    bool up;                // link, address, and it may be used
    int8_t internet;        // 1, 0, -1 = not checked yet
    uint8_t good, bad;      // rounds with and without an answer, in a row
    uint8_t need;           // good rounds in a row that bring it back: ok_n, more after quick relapses
    int64_t since;          // when `internet` became 1
    int64_t clean;          // the first good round after the last failed one, 0 = none yet
} net_link_t;
void net_link_up(net_link_t *l, bool up);               // resets the state when `up` changes
void net_link_result(net_link_t *l, const net_probe_t *p, bool ok, int64_t now);

// A round of pings: the first host, 2 s later the second one, and 2 s later it has failed. An answer ends it.
typedef struct { uint8_t stage; int64_t start, next; } net_round_t;     // stage 0: waits until `next`; else pings that are under way
typedef enum { NET_ROUND_WAIT, NET_ROUND_FIRST, NET_ROUND_SECOND, NET_ROUND_GOOD, NET_ROUND_BAD } net_round_do_t;  // FIRST, SECOND: send that ping
net_round_do_t net_round_step(net_round_t *r, bool answered, int64_t now);
void net_round_next(net_round_t *r, const net_link_t *l, const net_probe_t *p, bool in_use, int64_t now);      // after GOOD and BAD: when the next one begins
int64_t net_round_wake(const net_round_t *r);           // when to come back at the latest

// ---------------------------------------------------------------- the choice

typedef struct {
    int current, pinned;    // index, -1 = none
    int64_t changed;        // when `current` changed, 0 = never
    uint16_t failback_s;    // 0 = an earlier one doesn't take over again by itself
    bool settle;            // no waiting: just started, or the user has just changed the order or the pin
} net_choice_t;
// l: in the order of the configuration. Returns the one to use, -1 = none.
int net_pick_uplink(const net_link_t *l, int n, const net_choice_t *c, int64_t now);
int64_t net_back_in(const net_link_t *l, int n, const net_choice_t *c, int i, int64_t now);     // ms until `i` takes over, 0 = nothing planned

// An uplink that has the addresses of one of our networks.
typedef struct {
    bool first;             // the network's own subnet, not one that this device chose
    bool used;              // the uplink carries traffic
    bool other;             // another uplink has internet
    bool refused;           // the uplink is refused for this already
    int devices;            // on the network there
    int64_t since;          // of `used` with these addresses
} net_same_t;
typedef enum { NET_SAME_LEAVE, NET_SAME_MOVE, NET_SAME_REFUSE } net_same_do_t;     // LEAVE: the radio or port with the network steps aside by itself
net_same_do_t net_same_addresses(const net_same_t *s, int64_t now);

// ---------------------------------------------------------------- pings

typedef struct { uint32_t ip; uint16_t rtt_ms, lost; uint8_t n; int64_t at; } net_way_t;       // lost: bits of the last n pings, at most 10
void net_way_note(net_way_t *w, int rtt_ms, int64_t now);       // < 0: no answer
uint8_t net_way_loss(const net_way_t *w);                       // percent

#define NET_PING_SIZE 40
#define NET_PING_IDS 9999       // ours are 1 to 9999: translated ones begin at 20000 (conn.h)
size_t net_ping_build(uint8_t *p, uint16_t id, uint16_t seq);   // an ICMP echo request of NET_PING_SIZE bytes
// An IP packet as a raw socket gives it: is it an echo reply, whose and which one?
bool net_ping_read(const uint8_t *p, size_t len, uint32_t *from, uint16_t *id, uint16_t *seq);
bool net_ping_answer(const uint8_t *p, size_t len, uint32_t from, uint16_t id, uint16_t seq);
