// Between net.c, uplink.c, probe.c and ping.c (package UP). All in sg_check except where marked.
#pragma once
#include "net_int.h"

#define NET_SLOTS 12                                // interfaces that are or were uplinks: Wi-Fi, 4 boards, 3 ports, and some room

// ---- uplink.c
esp_err_t net_uplink_init(void);                    // before anything else of segap_net [start]
void net_plan_net_name(const char *id, char *out, size_t size);     // "the network Home", "the hotspot" when it isn't known [any]

// ---- probe.c: pings by number, each of them has one at a time
#define NET_ECHO_SLOT 3                             // per uplink: its gateway, the first host, the second one
#define NET_ECHO_MAP (NET_SLOTS * NET_ECHO_SLOT)
#define NET_ECHOES (NET_ECHO_MAP + 1)
void net_echo_send(int n, esp_netif_t *netif, uint32_t ip);     // the answer to its last one doesn't count any more; ip as in the packet [waits: lwIP]
void net_echo_forget(int n);
int net_echo_ms(int n);                             // the answer took so long, at least 1; -1 = none yet
int64_t net_map_step(int64_t now);                  // pings for the map; when to come back, INT64_MAX = nobody looks
void net_count_start(esp_netif_t *netif);           // counts its bytes from now on [waits: lwIP]
void net_count_get(esp_netif_t *netif, uint32_t *rx, uint32_t *tx);     // they go round at 4 GB
