// ESP-NOW on the radio, the part without ESP-IDF: who may pass, how much, the ring between the Wi-Fi task and ours, the messages for the
// ESP32-P4. Tested on a PC: test/test_now_cp.c.
#pragma once
#include <stdatomic.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "lane_wire.h"

#define NOW_RING       8192     // bytes, a power of two
#define NOW_STRANGERS  100      // frames a second from senders that aren't listed: a flood of them leaves room for the listed ones
#define NOW_COUNTED    32       // senders whose frames are counted one by one
#define NOW_PEERS      20       // ESP-NOW's own limit

typedef struct { uint16_t number; uint8_t flags, count, mac[LANE_NOW_MACS][6]; } now_want_t;
bool now_want_parse(const uint8_t *body, size_t n, now_want_t *out);

typedef struct { uint32_t since; uint16_t total, strangers; uint8_t n; struct { uint8_t mac[6], count; } of[NOW_COUNTED]; } now_limit_t;
typedef enum { NOW_PASS, NOW_UNWANTED, NOW_LIMITED } now_verdict_t;
now_verdict_t now_may_pass(const now_want_t *w, now_limit_t *l, const uint8_t mac[6], uint32_t ms);

// One task writes, one reads, no lock: the writer is the Wi-Fi task and must never wait.
typedef struct { uint8_t *b; _Atomic uint32_t head, tail; } now_ring_t;     // counted in bytes since the start, the place is the rest by NOW_RING
typedef struct { uint16_t length; uint8_t mac[6], flags; int8_t rssi; uint32_t at; } now_entry_t;
bool now_ring_put(now_ring_t *r, const now_entry_t *e, const uint8_t *data);    // false: no room
uint32_t now_ring_due(const now_ring_t *r, uint32_t ms);    // in how many ms a message is to go out; 0 = now, UINT32_MAX = nothing there
// The next message into out (LANE_BODY_MAX bytes), lost and limited left at 0. Returns its length, 0 = nothing there.
size_t now_ring_pack(now_ring_t *r, uint32_t ms, uint8_t channel, uint8_t *out);

// Sending needs the receiver as a "peer"; the one that wasn't used for longest makes room.
typedef struct { uint8_t mac[NOW_PEERS][6]; bool far[NOW_PEERS]; uint32_t used[NOW_PEERS], clock; int n; } now_peers_t;
bool now_peer_known(now_peers_t *p, const uint8_t mac[6]);                  // and notes that it is used
bool now_peer_add(now_peers_t *p, const uint8_t mac[6], uint8_t out[6]);    // true: `out` has to go first
void now_peer_drop(now_peers_t *p, const uint8_t mac[6]);
bool *now_peer_far(now_peers_t *p, const uint8_t mac[6]);                   // whether it is sent to with long range (false in a new one); NULL: unknown
