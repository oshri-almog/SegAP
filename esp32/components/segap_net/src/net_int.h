// Between the files of segap_net. Tasks: sg_net (wifi.c, hotspot.c) makes all esp_wifi_* calls; sg_check (uplink.c, ports.c) looks
// after uplinks and ports; what is marked [lwIP] runs in lwIP's task.
#pragma once
#include "esp_netif.h"
#include "esp_timer.h"
#include "net_rules.h"
#include "segap_int.h"

static inline int64_t net_ms(void) { return esp_timer_get_time() / 1000; }

// ---- net.c
void net_lock(void);
void net_unlock(void);                              // for what the public functions show; held for copying only
esp_err_t net_bind(int sock, esp_netif_t *netif);

// ---- uplink.c
esp_err_t net_uplink_start(esp_netif_t *none);
void net_uplink_plan(const segap_plan_t *p);        // [any]
void net_uplink_wifi(const char *ssid, int8_t rssi);
void net_uplink_look(void);                         // something changed: look at once [any]
uint32_t net_uplink_ask(void);
bool net_uplink_asked(uint32_t ticket);
void net_uplink_times(int64_t *offline_ms, int64_t *online_ms);
bool net_uplink_up(bool *other_than_wifi);
esp_netif_t *net_uplink_find(const char *name);     // also "usb": the board in use, else the first; NULL = not up
#define NET_SUBNETS 20
int net_subnets(net_subnet_t out[NET_SUBNETS]);     // net_rules.h; of everything that isn't a LAN of ours; Tailscale's range last

// ---- wifi.c: also owns the one place where a new plan is taken over, and segap_net_wait_applied, _scan, _radio.
// What AP's files need only among themselves stands in ap_int.h, which is AP's own.
typedef enum { NET_MSG_LOOK, NET_MSG_PLAN, NET_MSG_WIFI, NET_MSG_RADIO_LOST } net_msg_kind_t;
void net_post(net_msg_kind_t kind, int id, int value);
uint32_t net_poke(bool plan);
bool net_poked(uint32_t ticket);
esp_err_t net_wifi_start(void);
esp_netif_t *net_sta(void);
bool net_rpc(const char *what, esp_err_t e);
uint8_t net_sta_channel(void);

// ---- hotspot.c, lan.c, ports.c, hotspot_dns.c
void net_ap_start(void);
void net_ap_plan(const segap_plan_t *p);            // sg_net
// Addresses, DHCP server, fixed addresses and DNS for one of our own LANs. The netif exists; its link may be down. sg_net or sg_check
esp_err_t net_lan_up(esp_netif_t *netif, const segap_plan_t *p, int seg);
void net_lan_down(esp_netif_t *netif);
esp_err_t net_ports_start(void);
void net_ports_plan(const segap_plan_t *p);         // [any]
void net_ports_tick(int64_t now);                   // sg_check, every second
bool net_hotspot_dns(void);

// ---- hooks.c; the decisions are in fwd.h and conn.h
void segap_lwip_hooks_start(void);
void net_fwd_plan(const segap_plan_t *p);           // who may what; the one call per new plan is wifi.c's [waits: lwIP]
void net_fwd_lan(const char *on, const char *net_id, esp_netif_t *netif);   // this network runs on our own interface; NULL = no more [waits: lwIP]
typedef struct { char name[SEGAP_NAME]; esp_netif_t *netif; bool internet; } net_fwd_up_t;
void net_fwd_uplinks(const net_fwd_up_t *list, int n, int current);         // in order; current -1 = none [waits: lwIP]
bool net_fwd_asks_for(uint32_t device);             // may we look names up for this device? By its network's internet and uplink [waits: lwIP]
void net_fwd_lost(esp_netif_t *netif);              // this uplink failed: end its connections [waits: lwIP]
typedef struct { uint8_t mac[6]; uint32_t ip; uint64_t rx, tx; } net_count_t;
int net_fwd_counts(net_count_t *out, int max);      // bytes per device of our own LANs [any]
void net_client_name(const uint8_t mac[6], char name[33]);
bool net_host_get(const char *name, uint32_t *ip);
// The plan's seg[] that run now: bits, for segap_net_segments and _shared [any]
uint32_t net_fwd_segs(void);

// ---- hosted_fix.c, load.c, clock.c
typedef struct { uint32_t sent, dropped; } net_frames_t;
void net_hosted_mend(void);
void net_hosted_frames(net_frames_t out[2]);
void net_memory_start(void);
void net_load_tick(int64_t now);
void net_clock_tick(bool uplink);
