// lwIP on a PC, with the options of the firmware that matter for forwarding
#pragma once
#define NO_SYS 1
#define SYS_LIGHTWEIGHT_PROT 0
#define LWIP_NETCONN 0
#define LWIP_SOCKET 0
#define LWIP_IPV4 1
#define LWIP_IPV6 0
#define MEM_LIBC_MALLOC 1
#define MEMP_MEM_MALLOC 1
#define MEM_ALIGNMENT 8
#define ESP_LWIP 1
#define IP_FORWARD 1
#define IP_NAPT 1
#define IP_NAPT_PORTMAP 1
#define LWIP_RAW 1
#define LWIP_DNS 0
#define LWIP_DHCP 0
#define LWIP_IP_ACCEPT_UDP_PORT(port) ((port) == PP_NTOHS(68))     // what LWIP_DHCP 1 does
#define LWIP_STATS 0
#define LWIP_SINGLE_NETIF 0
#define LWIP_HAVE_LOOPIF 0
#define LWIP_NETIF_LOOPBACK 0
#define LWIP_NETIF_EXT_STATUS_CALLBACK 1
#define ARP_TABLE_SIZE 64
#define ETHARP_SUPPORT_STATIC_ENTRIES 1
#define MEMP_NUM_SYS_TIMEOUT 20
#include <stdlib.h>
#define LWIP_HOOK_IP4_ROUTE_SRC ip4_route_src_hook     // as in ESP-IDF's; our hook file takes its place
#define LWIP_HOOK_FILENAME "segap_lwip_hooks.h"
