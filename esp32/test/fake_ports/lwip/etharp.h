#pragma once
#include <stddef.h>
#include <stdint.h>
typedef struct { uint32_t addr; } ip4_addr_t;
struct eth_addr { uint8_t addr[6]; };
struct netif;
#define ARP_TABLE_SIZE 10
int etharp_get_entry(size_t i, ip4_addr_t **ip, struct netif **netif, struct eth_addr **mac);
