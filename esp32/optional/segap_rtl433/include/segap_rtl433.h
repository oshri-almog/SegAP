// Receives and decodes 315 and 433.92 MHz signals with four CC1101 modules: two listen for OOK, two for FSK. rtl_433's decoders
// turn them into JSON. Page: http://<device>/rtl433 (login as on the setup page). See RTL433.md.
#pragma once
#include "cJSON.h"
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

// Call it before segap_start(), from app_main. Returns at once; the radios start when SegAP runs. In safe mode they stay off.
esp_err_t segap_rtl433_start(void);

// Radios, counters, the state of the wiring. Caller owns. NULL: no memory. [any]
cJSON *segap_rtl433_status(void);

// For segap_set_telemetry(): { signals, decoded, radios: [{ ch, mhz, mod, on, receiving, noise, captured, decoded }] }, all in "rtl433"
void segap_rtl433_telemetry(cJSON *values, void *arg);

#ifdef __cplusplus
}
#endif
