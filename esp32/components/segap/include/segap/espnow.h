// ESP-NOW: sensors and buttons with an ESP32 or ESP8266 as devices of segap/things.h (gateway), or this device's own values for another
// gateway (client). Settings: esp32.espnow (CONFIG.md). Implemented by segap_espnow. Rules: segap_int.h.
#pragma once
#include "segap/core.h"

#ifdef __cplusplus
extern "C" {
#endif

// Registers the service "espnow" and, when it is switched on, starts its task. Follows the plan: closes SEGAP_STEP_RADIO. Name for the boot
// guard: "espnow". Everything else goes through segap/things.h. [start]
esp_err_t segap_espnow_start(void);

// ESP-NOW runs or is to run: on a radio with both bands it needs 2.4 GHz, and searches for Wi-Fi networks should be rare. True only when it is
// switched on, allowed by the boot guard, and the radio's firmware can do it. For segap_net. [any]
bool segap_espnow_wanted(void);

#ifdef __cplusplus
}
#endif
