// Which address a device gets from ESP-IDF's DHCP server (package AP): the one set for it ("staticLeases"), else the one it had last time,
// also over a restart of this device, else a free one that isn't meant for anybody else. The server itself only counts upwards and
// forgets everything. Everything here runs in lwIP's task and in network byte order. test/test_dhcp.c runs it with the real server.
#pragma once
#include <stdbool.h>
#include <stdint.h>

typedef struct { uint8_t mac[6]; uint32_t ip; } dhcp_fixed_t;
#define DHCP_FIXED 64
void dhcp_fixed_set(const dhcp_fixed_t *list, int n);       // of all networks; each server takes those in its own subnet
uint32_t dhcp_fixed_for(const uint8_t mac[6], uint32_t ip, uint32_t mask);  // the address set for it in that network, 0 = none
const uint8_t *dhcp_fixed_owner(uint32_t ip);               // whose it is, NULL = nobody's

// After each start of a server on this interface: from now on its messages come here first. false: it can't be done, the server goes on alone.
struct netif;
bool dhcp_fixed_hook(struct netif *netif);

// What devices had, for the flash. It doesn't say on which network: that follows from the address.
#define DHCP_KEPT 64
typedef struct {
    uint32_t version, seq;
    struct { uint8_t mac[6], unused[2]; uint32_t ip, seq; } e[DHCP_KEPT];   // ip 0 = free; seq: higher = later
} dhcp_kept_t;
#define DHCP_KEPT_VERSION 1
void dhcp_kept_load(const dhcp_kept_t *t);      // another version is ignored
bool dhcp_kept_changed(dhcp_kept_t *out);       // a device has another address since the last call: out is filled
unsigned dhcp_refused(void);                    // devices that got none since the start, because all are given away
