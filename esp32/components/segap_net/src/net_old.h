// What is left of 0.2's net_rules: the part of the configuration document this component used, and the hotspot's filter. segap_plan_get()
// and fwd.h take their place: each package stops using this file, and whoever merges the last of them removes it with its half of
// test/test_net.c. Nothing new may use it. Addresses are in host byte order here.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "cJSON.h"
#include "net_rules.h"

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

// uplink.c, called by wifi.c; lwip_hooks.c, called by hotspot.c [any]
void net_uplink_config(const net_uplink_cfg_t *c);
void net_filter_set(const net_filter_t *f, const uint8_t (*blocked)[6], int n_blocked);
