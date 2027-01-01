// The ports: Ethernet, USB Ethernet and the main USB port as WAN or LAN (package AP). The drivers hand over frames only.
#include <stdlib.h>
#include "ap_int.h"

// stub: AP
int segap_net_port_add(const segap_port_driver_t *d) { return -1; }
void segap_net_port_link(int port, bool up, uint16_t mbit) { }
void segap_net_port_input(int port, void *frame, size_t n) { free(frame); }
void segap_net_port_problem(int port, const char *text) { }
void segap_net_port_gone(int port) { }
size_t segap_net_ports(segap_port_t *out, size_t max) { return 0; }

// stub: AP
esp_err_t net_ports_start(void) { return ESP_OK; }
void net_ports_plan(const segap_plan_t *p) { }
void net_ports_tick(int64_t now) { }
