// What lwIP asks us: may this packet go on (what the hotspot's devices may reach), names with a fixed address, and the
// names devices give themselves in DHCP.
#include <string.h>
#include <strings.h>
#include "freertos/FreeRTOS.h"
#include "lwip/err.h"
#include "lwip/ip_addr.h"
#include "lwip/netif.h"
#include "lwip/api.h"
#include "lwip/pbuf.h"
#include "lwip/prot/ip4.h"
#include "lwip_default_hooks.h"
#include "dns_rules.h"
#include "net_int.h"
#include "net_old.h"
#include "segap_lwip_hooks.h"
#include "wan_side.h"

static portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;     // copies of a few bytes only
static net_filter_t filter;
static uint8_t blocked[NET_BLOCK_MAX][6];
static int n_blocked;
static struct { uint8_t mac[6]; char name[33]; } names[16];
static unsigned next_name;
static struct { char name[129]; uint32_t ip; } hosts[4];

void segap_lwip_hooks_start(void) { }   // called by segap_net_start: keeps this file (and not lwIP's weak hook) in the image

void net_filter_set(const net_filter_t *f, const uint8_t (*mac)[6], int n) {
    if (n > NET_BLOCK_MAX) n = NET_BLOCK_MAX;
    taskENTER_CRITICAL(&mux);
    filter = *f;
    if (n > 0) memcpy(blocked, mac, (size_t)n * 6);
    n_blocked = n;
    taskEXIT_CRITICAL(&mux);
}

static net_filter_t filter_get(void) {
    taskENTER_CRITICAL(&mux);
    net_filter_t f = filter;
    taskEXIT_CRITICAL(&mux);
    return f;
}

int segap_lwip_can_forward(struct pbuf *p, u32_t dest) {
    net_filter_t f = filter_get();
    int halow = net_wan_forward(p, dest, &f);                   // from or to a HaLow board whose router this board is
    if (halow >= 0) return halow ? -1 : 0;
    return net_filter_forward(&f, p->if_idx, dest) ? -1 : 0;    // -1: lwIP's own checks still apply
}

int segap_lwip_input(struct pbuf *p, struct netif *inp) {
    if (p->len < IP_HLEN) return 0;
    if (p->if_idx == NETIF_NO_INDEX) p->if_idx = netif_get_index(inp);
    net_filter_t f = filter_get();
    uint32_t dst = lwip_ntohl(((const struct ip_hdr *)p->payload)->dest.addr);
    int halow = net_wan_input(netif_get_index(inp), dst, &f);
    if (halow < 0 ? !net_filter_drop_in(&f, netif_get_index(inp), lwip_ntohl(netif_ip4_addr(inp)->addr), dst) : !halow) return 0;
    pbuf_free(p);
    return 1;
}

struct netif *segap_lwip_route(const ip4_addr_t *src, const ip4_addr_t *dest) {
    if (src) return ip4_route_src_hook(src, dest);              // ESP-IDF's: by the board's own address
    return net_wan_route(lwip_ntohl(dest->addr));
}

s16_t segap_lwip_dhcps(const void *msg, u16_t len, s16_t state) {
    uint8_t mac[6];
    char name[33];
    const uint8_t *m = msg;
    if (len < 34) return state;
    bool named = net_dhcp_name(m, len, mac, name), refuse = false;
    taskENTER_CRITICAL(&mux);
    for (int i = 0; i < n_blocked && !refuse; i++) refuse = !memcmp(blocked[i], m + 28, 6);
    if (named && !refuse) {
        unsigned at = 16;
        for (unsigned i = 0; i < 16; i++) if (!memcmp(names[i].mac, mac, 6)) at = i;
        if (at == 16) at = next_name++ % 16;
        memcpy(names[at].mac, mac, 6);
        memcpy(names[at].name, name, sizeof name);
    }
    taskEXIT_CRITICAL(&mux);
    return refuse ? 0 : state;
}

void net_client_name(const uint8_t mac[6], char name[33]) {
    name[0] = 0;
    taskENTER_CRITICAL(&mux);
    for (unsigned i = 0; i < 16; i++) if (names[i].name[0] && !memcmp(names[i].mac, mac, 6)) memcpy(name, names[i].name, 33);
    taskEXIT_CRITICAL(&mux);
}

esp_err_t segap_net_host_set(const char *name, esp_ip4_addr_t ip) {
    size_t len = name ? strlen(name) : 0;
    if (!len || len >= sizeof hosts[0].name) return ESP_ERR_INVALID_ARG;
    esp_err_t e = ip.addr ? ESP_ERR_NO_MEM : ESP_OK;
    taskENTER_CRITICAL(&mux);
    int at = -1;
    for (int i = 0; i < 4; i++) if (hosts[i].ip && !strcasecmp(hosts[i].name, name)) at = i;
    for (int i = 0; i < 4 && at < 0 && ip.addr; i++) if (!hosts[i].ip) at = i;
    if (at >= 0) {
        memcpy(hosts[at].name, name, len + 1);
        hosts[at].ip = ip.addr;
        e = ESP_OK;
    }
    taskEXIT_CRITICAL(&mux);
    return e;
}

bool net_host_get(const char *name, uint32_t *ip) {
    bool found = false;
    taskENTER_CRITICAL(&mux);
    for (int i = 0; i < 4 && !found; i++) if (hosts[i].ip && !strcasecmp(hosts[i].name, name)) { *ip = hosts[i].ip; found = true; }
    taskEXIT_CRITICAL(&mux);
    return found;
}

// Runs in the task that looks the name up.
int lwip_hook_netconn_external_resolve(const char *name, ip_addr_t *addr, u8_t type, err_t *err) {
    uint32_t ip;
    if (!net_host_get(name, &ip)) return 0;
    if (type == NETCONN_DNS_IPV6) { *err = ERR_VAL; return 1; }     // there is none; the public one would be the wrong server
    ip_addr_set_ip4_u32(addr, ip);
    *err = ERR_OK;
    return 1;
}
