// Which uplink is used (package UP): links, the choice, ping packets. Plain C, tested on a PC (test/test_uplink.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
    bool up;                // link, address, and the config allows it
    int8_t internet;        // 1, 0, -1 = not checked yet
    uint8_t good, bad;      // answers and failures in a row
    uint8_t need;           // answers in a row that bring it back: 2, more after quick relapses
    int64_t since;          // ms: when `internet` became 1
} net_link_t;
void net_link_up(net_link_t *l, bool up);               // resets the state when `up` changes
void net_link_result(net_link_t *l, bool ok, int64_t now);
int64_t net_check_delay(const net_link_t *l);           // ms from a result to the next check
// links are in the order of the config; current: index of the one in use, -1 = none. Returns the one to use, -1 = none.
int net_pick_uplink(const net_link_t *links, int n, int current);

#define NET_PING_SIZE 40
size_t net_ping_build(uint8_t *p, uint16_t id, uint16_t seq);   // an ICMP echo request of NET_PING_SIZE bytes
// Whether an IP packet as a raw socket gives it is the answer to that request.
bool net_ping_answer(const uint8_t *p, size_t len, uint32_t from, uint16_t id, uint16_t seq);
