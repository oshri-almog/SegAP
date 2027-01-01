// Between the files of segap_net. Tasks: sg_net (wifi.c, hotspot.c) makes all esp_wifi_* calls and may be held up by the
// radio for seconds; sg_check (uplink.c) checks and chooses the uplinks, so that a dead radio doesn't hold those up.
#pragma once
#include "esp_netif.h"
#include "esp_timer.h"
#include "net_rules.h"
#include "segap_int.h"

static inline int64_t net_ms(void) { return esp_timer_get_time() / 1000; }

// net.c: one lock for everything the public functions show. Held for copying only.
void net_lock(void);
void net_unlock(void);
esp_err_t net_bind(int sock, esp_netif_t *netif);   // the socket uses only this interface

// uplink.c
esp_err_t net_uplink_start(esp_netif_t *none);      // none: an interface that is down, the default route while offline
void net_uplink_config(const net_uplink_cfg_t *c);
void net_uplink_wifi(const char *ssid, int8_t rssi);
void net_uplink_look(void);                         // something changed: look at once [any]
uint32_t net_uplink_ask(void);                      // the same, with a number for net_uplink_asked [any]
bool net_uplink_asked(uint32_t ticket);             // it has looked, and the default route is right
void net_uplink_times(int64_t *offline_ms, int64_t *online_ms);     // one of them is 0
bool net_uplink_up(bool *other_than_wifi);          // any with a link and an address; a working one besides Wi-Fi
#define NET_SUBNETS 9
int net_subnets(net_subnet_t out[NET_SUBNETS]);     // of all interfaces but the hotspot, and Tailscale's range last
esp_netif_t *net_uplink_find(const char *name);     // NULL = not up

// wifi.c
typedef enum { NET_MSG_LOOK, NET_MSG_CONFIG, NET_MSG_WIFI, NET_MSG_RADIO_LOST } net_msg_kind_t;
void net_post(net_msg_kind_t kind, int id, int value);      // to sg_net [any]
uint32_t net_poke(bool config);                     // asks sg_net to go through everything once (and read the config first)
bool net_poked(uint32_t ticket);                    // it has, and nothing is under way any more
esp_err_t net_wifi_start(void);
esp_netif_t *net_sta(void);
bool net_rpc(const char *what, esp_err_t e);        // logs a failed call and notices a radio that no longer answers
#define NET_FOUND_MAX 40
size_t net_found(net_ap_t *out, size_t max);        // the last scan's result
net_ap_t *net_room(void);                           // room for NET_FOUND_MAX of them, only for a moment and only in sg_net
uint32_t net_scan_ask(void);
bool net_scan_done(uint32_t ticket, bool *ok);      // ok may be NULL
uint8_t net_sta_channel(void);                      // 0 = not connected

// hotspot.c, all in sg_net except where marked
void net_ap_start(void);                            // makes the interface (called by segap_net_start)
void net_ap_radio(const uint8_t mac[6]);            // the radio is there: its MAC
bool net_ap_write(const net_hotspot_cfg_t *c);      // the settings on the radio; NULL = a hidden name nobody can join
void net_ap_config(const net_hotspot_cfg_t *c);     // a changed configuration
void net_ap_step(int64_t now, bool fallback, segap_radio_state_t radio, const char *radio_why);
void net_ap_power(uint8_t dbm);                     // 0 = full; counts for the Wi-Fi uplink too
void net_ap_device(const uint8_t mac[6], bool came, int reason);     // reason: wifi_err_reason_t
void net_ap_lost(void);                             // the radio is gone
bool net_ap_settled(bool *ok);
int net_ap_clients(void);
void net_ap_channel(uint8_t channel);
extern volatile int8_t net_ap_forced;               // segap_net_hotspot_set

// hotspot_dns.c
bool net_hotspot_dns(void);                         // whether devices are to ask the board for names (it starts that server)

// lwip_hooks.c [any]
void segap_lwip_hooks_start(void);
void net_filter_set(const net_filter_t *f, const uint8_t (*blocked)[6], int n_blocked);
void net_client_name(const uint8_t mac[6], char name[33]);          // "" = unknown
bool net_host_get(const char *name, uint32_t *ip);                  // network byte order

// hosted_fix.c
typedef struct { uint32_t sent, dropped; } net_frames_t;    // frames to the radio since the start
void net_hosted_mend(void);                         // once the radio answers; before frames move
void net_hosted_frames(net_frames_t out[2]);        // [0] Wi-Fi uplink, [1] hotspot [any]

// load.c
void net_memory_start(void);                        // first of all in segap_net_start
void net_load_tick(int64_t now);

// clock.c, eth.c
void net_clock_tick(bool uplink);                   // in sg_check
esp_err_t net_eth_start(void);                      // ESP_ERR_NOT_SUPPORTED: no Ethernet on this board
