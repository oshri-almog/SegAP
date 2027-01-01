// What 0.2's segap_net and segap_usb still say to each other: for the way from 0.2 to 0.3 only. The packages FWD (segap_net_sides), BRD
// (the step BOARDS) and AP (segap_net_wait_applied) replace it; whoever merges the last of them removes this file. Nothing new may use it.
#pragma once
#include "esp_netif.h"

#ifdef __cplusplus
extern "C" {
#endif

// A board on its own interface. client: this device is its router, and gives it and what is behind it the internet of whichever
// uplink is in use. Else the board is the router; it is named here so that no client reaches its network.
typedef struct {
    esp_netif_t *netif;
    esp_ip4_addr_t ip, mask;            // ours on the link
    bool client, internet;
    bool to_hotspot, from_hotspot;      // who may open connections to whom; answers always pass
    uint8_t n_behind;
    struct { esp_ip4_addr_t ip, mask; } behind[8];      // networks that are reached through the board
} segap_halow_side_t;
// All of them at once: one that isn't named any more gets nothing through. Nothing ever comes in from an uplink or the
// tailnet but answers. [waits: lwIP]
void segap_net_halow_sides(const segap_halow_side_t *list, size_t n);
// Address translation for what comes in there. On after its link came up, off before it goes down. [waits: lwIP]
esp_err_t segap_net_halow_nat(esp_netif_t *netif, bool on);

// Asks for the boards' links to follow the configuration in force now; followed: they do, and the uplink "usb" has said so to
// segap_net. For segap_net_wait_applied(). [any]
uint32_t segap_usb_follow(void);
bool segap_usb_followed(uint32_t ticket);

#ifdef __cplusplus
}
#endif
