// Between wifi.c, hotspot.c, lan.c and ports.c. All in sg_net except where marked.
#pragma once
#include "net_int.h"
#include "wifi_rules.h"

// wifi.c
#define NET_FOUND_MAX 40
size_t net_found(net_ap_t *out, size_t max);        // the last scan's result, one per name and band [any]
net_ap_t *net_room(void);                           // room for NET_FOUND_MAX of them, only for a moment and only in sg_net
size_t net_air(net_channel_t out[NET_CHANNELS], bool *scanned);     // what it found per channel, this device's own networks left out [any]
uint32_t net_scan_ask(void);
bool net_scan_done(uint32_t ticket, bool *ok);      // ok may be NULL
bool net_radio_band5(void);                         // the radio can do 5 GHz
bool net_radio_only24(void);                        // but ESP-NOW keeps it on 2.4 GHz
size_t net_board_channels(uint8_t out[NET_BOARDS]); // 2.4 GHz channels of the hotspots on HaLow boards [any]
segap_plan_t *net_plan_copy(const segap_plan_t *p); // in PSRAM; segap_plan_free(). NULL: no memory [any]

// hotspot.c
void net_ap_radio(const uint8_t mac[6]);            // the radio is there: its MAC
void net_ap_first(void);                            // the settings on the radio before it starts
void net_ap_step(int64_t now, segap_radio_state_t radio, const char *radio_why);
void net_ap_power(uint8_t dbm);                     // 0 = full; counts for the Wi-Fi uplink too
uint8_t net_ap_dbm(void);                           // the configured one
void net_ap_device(const uint8_t mac[6], bool came, int reason);    // reason: wifi_err_reason_t
void net_ap_lost(void);                             // the radio is gone
void net_ap_bands(void);                            // other bands are allowed now: the channel is chosen again, if that changes anything
bool net_ap_settled(bool *ok);
int net_ap_clients(void);
bool net_ap_band5(void);                            // the band it is set to, if the radio can do it
uint8_t net_ap_channel_now(void);                   // on the air, 0 = it is off [any]
void net_ap_channel(uint8_t channel);               // the radio is on this one now
void net_client_bytes(segap_client_t *list, size_t n);      // fills in rx and tx [any, waits for a moment]

// lan.c: our own LANs, on the radio and on ports
typedef struct { uint32_t ip, mask, first, last, dns1, dns2, lease_min; bool gateway; } net_lan_cfg_t;      // host byte order
net_lan_cfg_t net_lan_cfg(const segap_plan_t *p, int seg);      // what devices are told: a difference = they need new addresses [any]
typedef struct { int64_t at; char text[120]; } net_lan_clash_t;
// An uplink has the addresses of this network: the network steps aside, and stays so for 5 minutes after that uplink is gone: it must not
// come and go with a weak one. Only for a network's own subnet: one that this device chose moves (uplink.c, segap_plan_move). [any]
bool net_lan_clash(net_lan_clash_t *k, const segap_plan_t *p, int seg, const esp_netif_t *netif, int64_t now);
bool net_lan_dns_stale(const esp_netif_t *netif, int clients);      // the DNS server it tells devices isn't the right one any more [any]
bool net_lan_of(uint32_t device, uint32_t *own, uint32_t *mask, char net_id[17]);    // the LAN with this address, network byte order [any]
void net_lan_fixed(const segap_plan_t *p);          // the fixed addresses of a new plan [any, waits: lwIP]
bool net_lan_wrong(const segap_client_t *k);        // it has an address that is another one's, or not the one set for it [any, waits: lwIP]
void net_lan_start(void);                           // [start] what devices had before the restart
void net_lan_tick(int64_t now);                     // writes that down

// ports.c
bool net_ports_settled(uint32_t number);            // they follow this plan, or can't [any]
size_t net_ports_clients(segap_client_t *out, size_t max);      // [any]

// load.c
void net_traffic_tick(int64_t now);                 // once an hour, for the card
void net_traffic_plan(const segap_plan_t *p);
