// Ethernet of the board: a PHY on RMII, or a module on the header over SPI. Hands frames to segap_net (segap_net_port_...).
#pragma once
#include "segap/core.h"
#ifdef __cplusplus
extern "C" {
#endif
esp_err_t segap_eth_start(void);                        // [start] does nothing when the plan names no Ethernet
typedef enum { SEGAP_ETH_OFF, SEGAP_ETH_LOOKING, SEGAP_ETH_NONE, SEGAP_ETH_RUNNING, SEGAP_ETH_SILENT } segap_eth_state_t;    // SILENT: the module doesn't answer any more
segap_eth_state_t segap_eth_state(char model[16], segap_why_t *why);    // [any]
void segap_eth_look(void);                              // "Look again" [any]
#ifdef __cplusplus
}
#endif
