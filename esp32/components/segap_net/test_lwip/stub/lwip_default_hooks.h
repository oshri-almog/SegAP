// ESP-IDF's own route hook, copied from its lwip_default_hooks.c into test_lwip.c
#pragma once
#include "lwip/ip4_addr.h"
struct netif *ip4_route_src_hook(const ip4_addr_t *src, const ip4_addr_t *dest);
