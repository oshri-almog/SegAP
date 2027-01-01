// ESP-IDF's own route hook, copied from its lwip_default_hooks.c into test_lwip.c
#pragma once
#include "lwip/ip4_addr.h"
#include "lwip/ip_addr.h"
#include "lwip/err.h"
struct netif *ip4_route_src_hook(const ip4_addr_t *src, const ip4_addr_t *dest);
int lwip_hook_netconn_external_resolve(const char *name, ip_addr_t *addr, u8_t type, err_t *err);
#ifndef NETCONN_DNS_IPV6        // lwip/api.h has them only with threads
#define NETCONN_DNS_IPV4 0
#define NETCONN_DNS_IPV6 1
#endif
