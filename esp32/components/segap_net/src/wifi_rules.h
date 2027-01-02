// What the radio's part of segap_net and the ports decide: DHCP range, when the hotspot runs, scans, channels, joining, a
// router on a LAN's cable, load. Plain C, tested on a PC (test/test_wifi.c). Addresses are in host byte order.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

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

// Why the radio says a device left (wifi_err_reason_t), for the log.
const char *net_leave_reason(int reason);

// ---------------------------------------------------------------- Wi-Fi

typedef struct { char ssid[33]; uint8_t bssid[6]; int8_t rssi; uint8_t channel; bool open; } net_ap_t;
static inline bool net_band5(uint8_t channel) { return channel > 14; }
// Adds one found network: one entry per name and band (the strongest), nameless ones left out. Returns the new count.
size_t net_scan_add(net_ap_t *list, size_t n, size_t max, const net_ap_t *ap);
void net_scan_sort(net_ap_t *list, size_t n);

#define NET_KNOWN 8
typedef struct { char ssid[33], password[65]; } net_known_t;    // a saved network; password "" = open
// Failures of a network that was there, and of tries without having seen it: one that comes back is joined at once.
typedef struct { uint8_t fails, missed; int64_t not_before, blind_before; } net_try_t;
// The saved network to join, and the access point for it: the first in the config's order that is there, is due and has the
// right kind of protection; weak ones only when nothing else is. *ap < 0: try without having seen it (hidden name), one per
// `blind` round. Of a name on both bands the one on `band5` (the hotspot's band, for both share a channel) unless it is weak. -1: none.
int net_pick_wifi(const net_known_t *known, int n_known, const net_try_t *tries, const net_ap_t *found, size_t n, int64_t now, unsigned blind, bool band5, int *ap);
void net_try_failed(net_try_t *t, bool seen, int64_t now);
int64_t net_search_delay(unsigned round, bool gentle);          // ms; gentle: devices are on the hotspot and another uplink works
// ESP-NOW hears nothing while the radio looks around: with it, and while another uplink has internet (rare), a search for a network to join
// waits until NET_RARE_MS after the last one. last: 0 = none yet
#define NET_RARE_MS 600000
bool net_search_due(int64_t last, int64_t now, bool rare);
// The user's words for a refused or lost connection (reason: wifi_err_reason_t).
void net_join_problem(int reason, const char *ssid, char *out, size_t size);

// ---------------------------------------------------------------- channels

#define NET_CHANNELS 45
typedef struct { uint8_t channel, networks; int8_t strongest; uint32_t load; } net_channel_t;      // what a scan found there; load: sum of the signals
size_t net_channel_add(net_channel_t *t, size_t n, size_t max, uint8_t channel, int rssi);          // one access point; returns the new count
// The quietest channel for a hotspot: of 1, 6 and 11, or on 5 GHz of those in `may` (wide: 40 MHz, pairs). own: the channels of this
// device's other radios, which stand beside this one: they count more than anything found. 0: none is allowed.
uint8_t net_auto_channel(const net_channel_t *t, size_t n, bool band5, bool wide, const uint8_t *may, size_t n_may, const uint8_t *own, size_t n_own);

// The 2.4 GHz hotspots on HaLow boards. channel: as configured, 0 = automatic; chosen: what it gets.
#define NET_BOARDS 4
typedef struct { char name[24]; uint8_t channel, chosen; } net_board_t;
// Gives the automatic ones a channel. One that had a channel (`before`) keeps it unless one that is set by hand now stands in its way: a
// board restarts for a new one. own: the channel of this device's own radio, 0 = none or 5 GHz. Returns whether anything changed.
bool net_spread(net_board_t *b, size_t n, const net_board_t *before, size_t n_before, uint8_t own, const net_channel_t *t, size_t n_t);

// ---------------------------------------------------------------- ESP-NOW

typedef struct {
    bool wanted;                    // segap_espnow_wanted()
    bool two_bands, only_24;        // what the radio can, and how it is set now
    bool busy;                      // it searches, joins or leaves a network
    uint8_t joined;                 // the uplink's channel, 0 = not joined
    uint8_t hotspot;                // the hotspot's, 0 = it is off
    uint8_t channel;                // of the configuration, 0 = automatic
} net_now_in_t;
// What has to be done for the bands now. LEAVE: the uplink is on 5 GHz; it joins again afterwards. BAND: switch between "2.4 GHz only" and both.
typedef enum { NET_NOW_FINE, NET_NOW_LEAVE, NET_NOW_BAND } net_now_t;
net_now_t net_now_band(const net_now_in_t *in);
uint8_t net_now_channel(const net_now_in_t *in);    // the channel to set by hand, 0 = the radio has one by its hotspot or uplink, or is busy

// ---------------------------------------------------------------- another DHCP server on a LAN's cable

#define NET_DISCOVER_SIZE 342
size_t net_discover(uint8_t frame[NET_DISCOVER_SIZE], const uint8_t mac[6], uint32_t xid);      // an Ethernet frame that asks for one
// An Ethernet frame in which a DHCP server speaks to somebody; xid 0: to anybody
bool net_dhcp_answer(const uint8_t *frame, size_t n, uint32_t xid);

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
