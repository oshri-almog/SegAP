// The main USB-C port as a network adapter (CDC-NCM) and console for a computer, phone or router. Hands frames to segap_net.
#pragma once
#include "segap/core.h"
#ifdef __cplusplus
extern "C" {
#endif
// [start] Waits 4 s with the console on the port, then gives it its job by the plan: nothing, HaLow boards (switches the wires over for
// segap_usb), or the network adapter. Closes SEGAP_STEP_RESTART, or reports it as failed (HELD, no driver).
esp_err_t segap_usbport_start(void);
typedef enum { SEGAP_USBPORT_CONSOLE, SEGAP_USBPORT_HELD, SEGAP_USBPORT_BOARDS, SEGAP_USBPORT_WAITING, SEGAP_USBPORT_RUNNING, SEGAP_USBPORT_ASLEEP,
               SEGAP_USBPORT_ERROR } segap_usbport_state_t;
segap_usbport_state_t segap_usbport_state(segap_why_t *why);            // HELD: set to boards, but a computer is plugged in [any]
bool segap_usbport_takes_boards(void);      // segap_usb installs the library with both controllers then [any]
void segap_usbport_flash(void);             // restarts; for that one start the port is the console, so that a flashing tool finds the device [any]
#ifdef __cplusplus
}
#endif
