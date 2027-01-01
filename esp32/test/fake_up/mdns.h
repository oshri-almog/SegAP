#pragma once
#include "esp_netif.h"
enum { MDNS_EVENT_ENABLE_IP4 = 1, MDNS_EVENT_ANNOUNCE_IP4 = 2 };
esp_err_t mdns_register_netif(esp_netif_t *n);
esp_err_t mdns_netif_action(esp_netif_t *n, int what);
