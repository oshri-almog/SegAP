// The HaLow boards on USB whose router this board is (usbLinks[].mode "PHONE_ROUTER"): what may pass between them, the hotspot
// and the uplinks, and the way to the networks behind them. Everything here runs in lwIP's task, called by lwip_hooks.c.
// Addresses are in host byte order. No ESP-IDF calls outside ESP_PLATFORM: tested with IDF's lwIP on a PC (test_lwip).
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "lwip/netif.h"
#include "net_rules.h"

#define NET_SIDES 4
#define NET_BEHIND 8

typedef struct {
    struct netif *netif;
    uint8_t index;                      // lwIP's number of it
    bool client;                        // the board is our client. false: it is the router; its network is only kept apart
    bool internet;
    bool to_hotspot, from_hotspot;      // who may open connections; answers always pass
    uint32_t ip, mask;                  // our address on the link
    int n_behind;
    struct { uint32_t ip, mask; } behind[NET_BEHIND];
} net_side_t;
void net_wan_sides(const net_side_t *list, int n);      // all of them; one that is left out is closed

// Every received packet, before address translation. 1: drop it. 0: net_wan_forward decides, or it is for this board.
// -1: it has nothing to do with these boards.
int net_wan_input(uint8_t in_if, uint32_t dst, const net_filter_t *hotspot);
// Before forwarding (p->payload is the IP header, p->if_idx the interface it came in at). 1 yes, 0 no, -1 as above.
int net_wan_forward(const struct pbuf *p, uint32_t dst, const net_filter_t *hotspot);
// The interface that leads to a network behind a board, NULL = none. Only for what no interface's own network covers.
struct netif *net_wan_route(uint32_t dst);
