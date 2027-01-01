// What the radio's part of segap_net decides (package AP): DHCP range, when the hotspot runs, scans, channels, joining, load. Plain C,
// tested on a PC (test/test_wifi.c). Addresses are in host byte order.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "net_old.h"     // net_uplink_cfg_t, until net_pick_wifi takes the plan's networks

// The addresses lwIP's DHCP server is given: it takes at most 100, compares only their last number (so they must share the
// first three), and wants two or more. false: let it choose by itself.
bool net_dhcp_range(uint32_t ip, uint32_t mask, uint32_t start, uint32_t end, uint32_t *first, uint32_t *last);

// ---------------------------------------------------------------- hotspot

typedef struct {
    bool enabled, was_on;
    int8_t forced;                  // hotspot_set: 1 on, 0 off, -1 not used
    bool fallback, clash;
    int64_t offline_ms, online_ms;  // for how long; 0 = it isn't
    int clients;
} net_ap_in_t;
bool net_hotspot_wanted(const net_ap_in_t *in, const char **why_not);

// ---------------------------------------------------------------- Wi-Fi

typedef struct { char ssid[33]; uint8_t bssid[6]; int8_t rssi; uint8_t channel; bool open; } net_ap_t;
// Adds one found network: one entry per name (the strongest), nameless ones left out. Returns the new count.
size_t net_scan_add(net_ap_t *list, size_t n, size_t max, const net_ap_t *ap);
void net_scan_sort(net_ap_t *list, size_t n);
uint8_t net_auto_channel(const net_ap_t *list, size_t n);       // the quietest of 1, 6 and 11

// Failures of a network that was there, and of tries without having seen it: one that comes back is joined at once.
typedef struct { uint8_t fails, missed; int64_t not_before, blind_before; } net_try_t;
// The saved network to join, and the access point for it: the first in the config's order that is there, is due and has the
// right kind of protection; weak ones only when nothing else is. *ap < 0: try without having seen it (hidden name), one per
// `blind` round. -1: none.
int net_pick_wifi(const net_uplink_cfg_t *c, const net_try_t *tries, const net_ap_t *found, size_t n, int64_t now, unsigned blind, int *ap);
void net_try_failed(net_try_t *t, bool seen, int64_t now);
int64_t net_search_delay(unsigned round, bool gentle);          // ms; gentle: devices are on the hotspot and another uplink works
// The user's words for a refused or lost connection (reason: wifi_err_reason_t).
void net_join_problem(int reason, const char *ssid, char *out, size_t size);

// ---------------------------------------------------------------- load

typedef struct {
    int64_t at, since, said_at;     // ms: the last look, the start of the load, the last report
    uint32_t frames, said_low;
    uint8_t busy, idle;             // seconds in a row
    bool heavy, said;
} net_load_t;
// Whether the lowest free memory is to be written down now: after heavy traffic (at least 3 s of about 3 Mbit/s), and every
// minute while it goes on; but not again within 10 minutes unless the memory fell by another 4 KB. frames: counted since the start.
bool net_load_step(net_load_t *l, int64_t now, uint32_t frames, uint32_t lowest);
