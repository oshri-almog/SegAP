// Read by lwIP's own sources (see ../CMakeLists.txt). All of these run in lwIP's task.
#pragma once
#include "lwip/arch.h"

#ifdef __cplusplus
extern "C" {
#endif
struct pbuf;
struct netif;
// Whether lwIP may forward this packet (dest in host byte order): 1 yes, 0 no, -1 lwIP decides.
int segap_lwip_can_forward(struct pbuf *p, u32_t dest);
// Every received packet, before address translation: 1 = dropped here (and freed).
int segap_lwip_input(struct pbuf *p, struct netif *inp);
// A message to the hotspot's DHCP server, and what the server wants to answer (0 = nothing). Returns the answer.
s16_t segap_lwip_dhcps(const void *msg, u16_t len, s16_t state);
#ifdef __cplusplus
}
#endif
#define LWIP_HOOK_IP4_CANFORWARD(p, dest) segap_lwip_can_forward(p, dest)
#define LWIP_HOOK_IP4_INPUT(p, inp) segap_lwip_input(p, inp)
#define LWIP_HOOK_DHCPS_POST_STATE(msg, len, state) segap_lwip_dhcps(msg, len, state)
