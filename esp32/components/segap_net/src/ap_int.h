// Between wifi.c, hotspot.c, lan.c and ports.c (package AP). All in sg_net except where marked.
#pragma once
#include "net_int.h"
#include "wifi_rules.h"

// wifi.c
#define NET_FOUND_MAX 40
size_t net_found(net_ap_t *out, size_t max);        // the last scan's result [any]
net_ap_t *net_room(void);                           // room for NET_FOUND_MAX of them, only for a moment and only in sg_net
uint32_t net_scan_ask(void);
bool net_scan_done(uint32_t ticket, bool *ok);      // ok may be NULL

// hotspot.c
void net_ap_radio(const uint8_t mac[6]);            // the radio is there: its MAC
bool net_ap_write(const net_hotspot_cfg_t *c);      // the settings on the radio; NULL = a hidden name nobody can join
void net_ap_config(const net_hotspot_cfg_t *c);     // a changed configuration (0.2; then net_ap_plan)
void net_ap_step(int64_t now, bool fallback, segap_radio_state_t radio, const char *radio_why);
void net_ap_power(uint8_t dbm);                     // 0 = full; counts for the Wi-Fi uplink too
void net_ap_device(const uint8_t mac[6], bool came, int reason);     // reason: wifi_err_reason_t
void net_ap_lost(void);                             // the radio is gone
bool net_ap_settled(bool *ok);
int net_ap_clients(void);
void net_ap_channel(uint8_t channel);
