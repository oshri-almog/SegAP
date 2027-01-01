// lwIP on a PC, as far as ESP-IDF's DHCP server needs it
#pragma once
#include <stdlib.h>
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
#define ESP_DHCPS 1
#define ESP_DHCPS_TIMER 1
#define LWIP_DHCP 0
#define DHCP_COARSE_TIMER_MSECS 1000     // from lwip/dhcp.h, as with ESP-IDF's CONFIG_LWIP_DHCP_COARSE_TIMER_SECS=1
#define LWIP_DNS 0
#define LWIP_TCP 0
#define LWIP_RAW 0
#define LWIP_STATS 0
#define LWIP_HAVE_LOOPIF 0
#define LWIP_NETIF_LOOPBACK 0
#define ETHARP_SUPPORT_STATIC_ENTRIES 1
#define ETHARP_STATIC_ENTRIES 1
#define IP_NAPT 0
