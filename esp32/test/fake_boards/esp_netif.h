#pragma once
#include "esp_err.h"
#include "esp_netif_ip_addr.h"
typedef struct esp_netif_obj { int unused; } esp_netif_t;
#define esp_netif_htonl(x) __builtin_bswap32(x)
