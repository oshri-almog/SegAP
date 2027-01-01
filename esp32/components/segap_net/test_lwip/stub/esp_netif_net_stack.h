// There is one task: what goes to lwIP's is called at once
#pragma once
#include "esp_netif.h"
typedef esp_err_t (*esp_netif_callback_fn)(void *ctx);
static inline esp_err_t esp_netif_tcpip_exec(esp_netif_callback_fn fn, void *ctx) { return fn(ctx); }
void *esp_netif_get_netif_impl(esp_netif_t *n);
