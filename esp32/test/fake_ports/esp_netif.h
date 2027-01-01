// As much of ESP-IDF's interfaces as ports.c uses; test_ports.c plays them.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
typedef int esp_err_t;
enum { ESP_OK, ESP_FAIL = -1, ESP_ERR_NO_MEM = 0x101, ESP_ERR_INVALID_STATE = 0x103 };
static inline const char *esp_err_to_name(esp_err_t e) { return e ? "error" : "ok"; }
typedef struct { uint32_t addr; } esp_ip4_addr_t;
typedef struct { esp_ip4_addr_t ip, netmask, gw; } esp_netif_ip_info_t;
#define IPSTR "%u.%u.%u.%u"
#define IP2STR(a) (unsigned)((a)->addr & 255), (unsigned)((a)->addr >> 8 & 255), (unsigned)((a)->addr >> 16 & 255), (unsigned)((a)->addr >> 24)
typedef struct esp_netif_obj esp_netif_t;
typedef struct { esp_netif_t *netif; esp_err_t (*post_attach)(esp_netif_t *netif, void *arg); } esp_netif_driver_base_t;
typedef struct {
    void *handle;
    esp_err_t (*transmit)(void *h, void *data, size_t len);
    esp_err_t (*transmit_wrap)(void *h, void *data, size_t len, void *pbuf);
    void (*driver_free_rx_buffer)(void *h, void *data);
} esp_netif_driver_ifconfig_t;
typedef struct { int flags, get_ip_event, lost_ip_event, route_prio; const char *if_key, *if_desc; } esp_netif_inherent_config_t;
typedef struct { const esp_netif_inherent_config_t *base; const void *stack; } esp_netif_config_t;
enum { ESP_NETIF_DHCP_SERVER = 1, ESP_NETIF_FLAG_AUTOUP = 2, ESP_NETIF_DHCP_CLIENT = 4, ESP_NETIF_FLAG_GARP = 8, ESP_NETIF_FLAG_EVENT_IP_MODIFIED = 16 };
enum { IP_EVENT_ETH_GOT_IP, IP_EVENT_ETH_LOST_IP };
#define ESP_NETIF_NETSTACK_DEFAULT_ETH NULL
typedef enum { ESP_NETIF_DHCP_INIT, ESP_NETIF_DHCP_STARTED, ESP_NETIF_DHCP_STOPPED } esp_netif_dhcp_status_t;
typedef enum { ESP_NETIF_DNS_MAIN, ESP_NETIF_DNS_BACKUP } esp_netif_dns_type_t;
#define ESP_IPADDR_TYPE_V4 0
typedef struct { struct { int type; union { esp_ip4_addr_t ip4; } u_addr; } ip; } esp_netif_dns_info_t;

esp_netif_t *esp_netif_new(const esp_netif_config_t *c);
void esp_netif_destroy(esp_netif_t *n);
esp_err_t esp_netif_attach(esp_netif_t *n, void *driver);
esp_err_t esp_netif_set_driver_config(esp_netif_t *n, const esp_netif_driver_ifconfig_t *c);
esp_err_t esp_netif_set_mac(esp_netif_t *n, uint8_t mac[]);
esp_err_t esp_netif_set_hostname(esp_netif_t *n, const char *name);
esp_err_t esp_netif_get_ip_info(esp_netif_t *n, esp_netif_ip_info_t *ip);
esp_err_t esp_netif_set_ip_info(esp_netif_t *n, const esp_netif_ip_info_t *ip);
esp_err_t esp_netif_set_dns_info(esp_netif_t *n, esp_netif_dns_type_t t, esp_netif_dns_info_t *d);
esp_err_t esp_netif_dhcpc_get_status(esp_netif_t *n, esp_netif_dhcp_status_t *s);
esp_err_t esp_netif_dhcpc_start(esp_netif_t *n);
esp_err_t esp_netif_dhcpc_stop(esp_netif_t *n);
void esp_netif_action_start(void *n, const void *base, int id, void *data);
void esp_netif_action_connected(void *n, const void *base, int id, void *data);
void esp_netif_action_disconnected(void *n, const void *base, int id, void *data);
esp_err_t esp_netif_receive(esp_netif_t *n, void *frame, size_t len, void *eb);
esp_err_t esp_netif_tcpip_exec(esp_err_t (*fn)(void *), void *arg);
