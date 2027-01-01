// Where lwIP asks fwd.c and conn.c, and what segap_net tells them (package FWD). Until this file does the work, lwip_hooks.c and
// wan_side.c are 0.2's: FWD moves what stays of them here (segap_net_host_set, the DHCP hook, the names) and removes them.
#include "conn.h"
#include "fwd.h"
#include "lwip/lwip_napt.h"
#include "lwip/netif.h"
#include "lwip/pbuf.h"
#include "lwip/prot/ip4.h"
#include "net_int.h"

// ---------------------------------------------------------------- in place of lwIP's address translation (--wrap in ../CMakeLists.txt)

// stub: FWD. All three pass on to lwIP's own
void __real_ip_napt_recv(struct pbuf *p, struct ip_hdr *h);
void __wrap_ip_napt_recv(struct pbuf *p, struct ip_hdr *h) { __real_ip_napt_recv(p, h); }

err_t __real_ip_napt_forward(struct pbuf *p, struct ip_hdr *h, struct netif *in, struct netif *out);
err_t __wrap_ip_napt_forward(struct pbuf *p, struct ip_hdr *h, struct netif *in, struct netif *out) { return __real_ip_napt_forward(p, h, in, out); }

int __real_ip_napt_enable_netif(struct netif *netif, int enable);
int __wrap_ip_napt_enable_netif(struct netif *netif, int enable) { return __real_ip_napt_enable_netif(netif, enable); }

// ---------------------------------------------------------------- net_int.h

// stub: FWD
void net_fwd_plan(const segap_plan_t *p) { }
void net_fwd_lan(const char *on, const char *net_id, esp_netif_t *netif) { }
void net_fwd_uplinks(const net_fwd_up_t *list, int n, int current) { }
void net_fwd_lost(esp_netif_t *netif) { }
int net_fwd_counts(net_count_t *out, int max) { return 0; }
uint32_t net_fwd_segs(void) { return 0; }

// ---------------------------------------------------------------- segap/net.h

// stub: FWD
void segap_net_sides(const segap_side_t *list, size_t n, uint32_t number) { }
size_t segap_net_shared(segap_cidr_t *out, size_t max) { return 0; }
size_t segap_net_segments(segap_segment_t *out, size_t max) { return 0; }
void segap_net_segment_note(const char *on, bool up, uint8_t channel, uint8_t clients, const char *problem) { }
