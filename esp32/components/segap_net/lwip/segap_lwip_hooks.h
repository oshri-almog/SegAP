// Read by lwIP's own sources (see ../CMakeLists.txt). All of these run in lwIP's task.
#pragma once
#include "lwip/arch.h"

#ifdef __cplusplus
extern "C" {
#endif
struct pbuf;
struct netif;
struct ip4_addr;
// Whether lwIP may forward this packet (dest in host byte order): 1 yes, 0 no, -1 lwIP decides.
int segap_lwip_can_forward(struct pbuf *p, u32_t dest);
// Every received packet, before address translation: 1 = dropped here (and freed). All four: src/hooks.c.
int segap_lwip_input(struct pbuf *p, struct netif *inp);
// A message to the hotspot's DHCP server, and what the server wants to answer (0 = nothing). Returns the answer.
s16_t segap_lwip_dhcps(const void *msg, u16_t len, s16_t state);
// The interface for an address: before the search with the packet's sender, and again with src NULL when no interface's own network
// covers it. NULL = lwIP goes on. For a forwarded packet it is what segap_lwip_can_forward decided; for one of our own its destination
// counts first, then ESP-IDF's hook, whose place this takes.
struct netif *segap_lwip_route(const struct ip4_addr *src, const struct ip4_addr *dest);
#ifdef __cplusplus
}
#endif
#undef LWIP_HOOK_IP4_ROUTE_SRC
#define LWIP_HOOK_IP4_ROUTE_SRC(src, dest) segap_lwip_route(src, dest)
#define LWIP_HOOK_IP4_CANFORWARD(p, dest) segap_lwip_can_forward(p, dest)
#define LWIP_HOOK_IP4_INPUT(p, inp) segap_lwip_input(p, inp)
#define LWIP_HOOK_DHCPS_POST_STATE(msg, len, state) segap_lwip_dhcps(msg, len, state)
