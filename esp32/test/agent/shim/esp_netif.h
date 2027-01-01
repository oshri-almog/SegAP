#pragma once
#include "esp_err.h"
#include "esp_netif_ip_addr.h"
typedef struct esp_netif_obj { int unused; } esp_netif_t;
typedef struct { esp_ip4_addr_t ip, netmask, gw; } esp_netif_ip_info_t;
esp_err_t esp_netif_get_ip_info(esp_netif_t *n, esp_netif_ip_info_t *out);
esp_err_t esp_netif_get_netif_impl_name(esp_netif_t *n, char *name);
