// Addresses and subnets, for all parts of segap_net (package INT): plain C, tested on a PC (test/test_net.c). Host byte order.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

bool net_ip_parse(const char *s, uint32_t *ip);
bool net_mac_parse(const char *s, uint8_t mac[6]);          // with ':' or '-', or without
static inline uint32_t net_mask(int prefix) { return prefix <= 0 ? 0 : 0xFFFFFFFFu << (32 - (prefix > 32 ? 32 : prefix)); }
int net_prefix(uint32_t mask);

#define NET_TAILNET 0x64400000u     // 100.64.0.0/10
#define NET_TAILNET_MASK 0xFFC00000u
bool net_overlap(uint32_t ip1, uint32_t mask1, uint32_t ip2, uint32_t mask2);
typedef struct { uint32_t ip, mask; const void *own; char what[49]; } net_subnet_t;     // host byte order; what: "the Wi-Fi uplink"
const net_subnet_t *net_clash(uint32_t ip, uint32_t mask, const void *own, const net_subnet_t *list, int n);
