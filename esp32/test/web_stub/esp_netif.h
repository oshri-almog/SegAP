#pragma once
#include "esp_netif_ip_addr.h"
typedef struct esp_netif esp_netif_t;
int esp_netif_get_mac(esp_netif_t *n, uint8_t mac[6]);
