#pragma once
#include "net_rules.h"
typedef int esp_err_t;
typedef struct { uint32_t addr; } esp_ip4_addr_t;
#define ESP_OK 0
#define ESP_ERR_NO_MEM 0x101
#define ESP_ERR_INVALID_ARG 0x102
#ifndef NETCONN_DNS_IPV6
#define NETCONN_DNS_IPV4 0
#define NETCONN_DNS_IPV6 1
#endif
void net_filter_set(const net_filter_t *f, const uint8_t (*blocked)[6], int n);
void net_client_name(const uint8_t mac[6], char name[33]);
bool net_host_get(const char *name, uint32_t *ip);
esp_err_t segap_net_host_set(const char *name, esp_ip4_addr_t ip);
int lwip_hook_netconn_external_resolve(const char *name, ip_addr_t *addr, u8_t type, err_t *err);
