// Addresses, DHCP server, fixed addresses and DNS for one of our own LANs: a network on radio0 or on a port (package AP).
#include "ap_int.h"
#include "dhcp_fixed.h"

// stub: AP
esp_err_t net_lan_up(esp_netif_t *netif, const segap_plan_t *p, int seg) { return ESP_ERR_NOT_SUPPORTED; }

// stub: AP
void net_lan_down(esp_netif_t *netif) { }
