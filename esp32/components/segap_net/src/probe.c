// Pings that tell whether an uplink reaches the internet, and those for the map (package UP; DESIGN 3.4): one raw PCB of lwIP for all, in
// lwIP's task.
#include "net_int.h"
#include "uplink_rules.h"

// stub: UP
void segap_net_watch_pings(uint32_t seconds) { }

// stub: UP
bool segap_net_rtt(esp_ip4_addr_t ip, uint16_t *rtt_ms, uint8_t *loss_percent) { return false; }
