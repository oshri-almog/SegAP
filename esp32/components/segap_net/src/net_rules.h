// What segap_net decides, without ESP-IDF calls: tested on a PC (test/test_net.c). Addresses are in host byte order here.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "cJSON.h"

// ---------------------------------------------------------------- the part of the configuration this component uses

#define NET_WIFI_MAX 8
#define NET_BLOCK_MAX 64
#define NET_REACH_MAX 4
enum { NET_USB, NET_WIFI, NET_ETH, NET_UPLINKS };       // the uplinks' numbers; their names in net_uplink_name
extern const char *const net_uplink_name[NET_UPLINKS];

typedef enum { NET_WPA2, NET_WPA2_WPA3, NET_WPA3 } net_security_t;

typedef struct {
    bool enabled;                   // a network is switched on
    char ssid[33], password[65], group_id[17], profile_id[33];
    uint8_t channel;                // 0 = automatic
    bool hidden, ht40;
    uint8_t max_clients;            // 1-10
    uint8_t tx_dbm;                 // 0 = full
    net_security_t security;
    uint32_t ip, mask, dhcp_start, dhcp_end, dns1, dns2;
    uint32_t lease_min;
    bool internet, tailscale;
    uint8_t n_reach, n_blocked;
    char reach[NET_REACH_MAX][17];  // ids of HaLow links whose networks the devices may reach
    uint8_t blocked[NET_BLOCK_MAX][6];
} net_hotspot_cfg_t;

typedef struct {
    uint8_t order[NET_UPLINKS], n_order;
    uint8_t n_wifi;
    struct { char ssid[33], password[65]; } wifi[NET_WIFI_MAX];     // password: the document's mask; the caller puts the real one there
    bool fallback;                  // the hotspot only while the board is offline
    char country[3];
} net_uplink_cfg_t;

typedef struct { net_hotspot_cfg_t ap; net_uplink_cfg_t up; } net_cfg_t;

// doc has passed the store's check; whatever is missing or wrong all the same gets its default. false: not an object.
bool net_cfg_parse(const cJSON *doc, net_cfg_t *out);
// What a new configuration changes on a running hotspot
#define NET_AP_AIR 1        // the radio's settings: every device is thrown out
#define NET_AP_ADDRESSES 2  // devices need a new address
#define NET_AP_RULES 4      // what they may reach, who is blocked: nobody notices
unsigned net_ap_changes(const net_hotspot_cfg_t *a, const net_hotspot_cfg_t *b);
bool net_ip_parse(const char *s, uint32_t *ip);
bool net_mac_parse(const char *s, uint8_t mac[6]);          // with ':' or '-', or without
static inline uint32_t net_mask(int prefix) { return prefix <= 0 ? 0 : 0xFFFFFFFFu << (32 - (prefix > 32 ? 32 : prefix)); }
int net_prefix(uint32_t mask);

// The addresses lwIP's DHCP server is given: it takes at most 100, compares only their last number (so they must share the
// first three), and wants two or more. false: let it choose by itself.
bool net_dhcp_range(uint32_t ip, uint32_t mask, uint32_t start, uint32_t end, uint32_t *first, uint32_t *last);

// ---------------------------------------------------------------- which uplink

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

// ---------------------------------------------------------------- subnets

#define NET_TAILNET 0x64400000u     // 100.64.0.0/10
#define NET_TAILNET_MASK 0xFFC00000u
bool net_overlap(uint32_t ip1, uint32_t mask1, uint32_t ip2, uint32_t mask2);
typedef struct { uint32_t ip, mask; const void *own; char what[48]; } net_subnet_t;     // what: "the Wi-Fi uplink"
const net_subnet_t *net_clash(uint32_t ip, uint32_t mask, const void *own, const net_subnet_t *list, int n);

// Forwarding. Packets from outside that aim into the hotspot are dropped before address translation; what goes there
// after it is an answer.
typedef struct {
    bool on;
    uint8_t hotspot_if;             // lwIP's index
    uint32_t ip, mask;
    bool internet, tailscale;
    int n;
    struct { uint32_t ip, mask; bool allow; } board[NET_REACH_MAX];     // the networks of HaLow boards on USB
} net_filter_t;
bool net_filter_forward(const net_filter_t *f, uint8_t in_if, uint32_t dst);
bool net_filter_drop_in(const net_filter_t *f, uint8_t in_if, uint32_t in_ip, uint32_t dst);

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

// ---------------------------------------------------------------- packets

#define NET_PING_SIZE 40
size_t net_ping_build(uint8_t *p, uint16_t id, uint16_t seq);   // an ICMP echo request of NET_PING_SIZE bytes
// Whether an IP packet as a raw socket gives it is the answer to that request.
bool net_ping_answer(const uint8_t *p, size_t len, uint32_t from, uint16_t id, uint16_t seq);
// Makes the answer to a DNS question in place: one address for every name, ip 0 = "can't tell now". Its length, 0 = no
// answer. size: of the buffer.
size_t net_dns_answer(uint8_t *p, size_t len, size_t size, uint32_t ip);
// The device's MAC and name (option 12, unprintable characters replaced) in a DHCP message. false: not one, or no name.
bool net_dhcp_name(const uint8_t *msg, size_t len, uint8_t mac[6], char name[33]);
