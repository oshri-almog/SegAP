// What segap_net's uplink.c, probe.c and net.c need of ESP-IDF and FreeRTOS, for test_uplinks.c: esp_netif on IDF's real lwIP, one
// thread, and a clock that the test moves.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "esp_netif_ip_addr.h"
typedef struct esp_netif_obj esp_netif_t;
typedef struct { esp_ip4_addr_t ip, netmask, gw; } esp_netif_ip_info_t;
#define ESP_IPADDR_TYPE_V4 0
typedef struct { struct { union { esp_ip4_addr_t ip4; } u_addr; uint8_t type; } ip; } esp_netif_dns_info_t;
typedef enum { ESP_NETIF_DNS_MAIN, ESP_NETIF_DNS_BACKUP, ESP_NETIF_DNS_FALLBACK, ESP_NETIF_DNS_MAX } esp_netif_dns_type_t;
typedef esp_err_t (*esp_netif_callback_fn)(void *ctx);
esp_err_t esp_netif_tcpip_exec(esp_netif_callback_fn fn, void *ctx);
esp_err_t esp_netif_get_ip_info(esp_netif_t *n, esp_netif_ip_info_t *out);
esp_err_t esp_netif_get_dns_info(esp_netif_t *n, esp_netif_dns_type_t t, esp_netif_dns_info_t *out);
esp_err_t esp_netif_set_dns_info(esp_netif_t *n, esp_netif_dns_type_t t, esp_netif_dns_info_t *in);
esp_err_t esp_netif_set_default_netif(esp_netif_t *n);
esp_err_t esp_netif_get_netif_impl_name(esp_netif_t *n, char *name);
const char *esp_netif_get_ifkey(esp_netif_t *n);
esp_netif_t *esp_netif_next_unsafe(esp_netif_t *n);
bool esp_netif_is_netif_up(esp_netif_t *n);
char *esp_ip4addr_ntoa(const esp_ip4_addr_t *a, char *out, int size);
