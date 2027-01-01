// What SegAP's patches share inside the library. Everything here runs in the task that calls usb_host_lib_handle_events(),
// unless it says [any].
//
// The patches, each marked "SegAP P<number>" in the sources:
//   P1   https://github.com/espressif/esp-usb/pull/605: a hub or its port goes while devices behind it are still open
//   P2   https://github.com/espressif/esp-usb/issues/633: a halt waits for ever when the channel stops with an error
//   P3   https://github.com/espressif/esp-usb/issues/691: a failed debounce is no connection
//   P4   power per root port            P5  replug by place            P6  place of a device            P7  free channels
//   P9   full speed only, on ESP-IDF before 5.5.7
//   P10  a place where a device doesn't come up is tried again, an enumeration that hangs ends, and one that was canceled at the same time as
//        its port finished a reset doesn't abort
//   P11  a transfer of a hub that fails is sent twice more; then the hub is given up, freed when nothing is under way, and reported
//   P12  an error and "channel halted" that come apart; no wait for the hardware without a limit, and a channel that never stops is given to
//        nobody; "buffer not available" is a failed transfer and no abort; two tasks may halt the same endpoint
//   P13  a hub's own status change (its power supply) is acknowledged: else its bit stays set, and the next answers are mixed up
//   P14  too much current on a port of a hub is acknowledged, and a port that the hub switched off for it is switched on again at P10's
//        pauses. The original leaves the hub without reports, or asserts
//   P15  a plug that bounces while its device is enumerated: the port begins anew. The original asserts
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "freertos/FreeRTOS.h"
#include "hcd.h"
#include "usb/usb_ext.h"

#define USB_EXT_FOLLOW_MS   250     // how often the ports are looked at
#define USB_EXT_ENUM_MAX_MS 5000    // an enumeration takes about 1 s
#define USB_EXT_ROOT_OFF_MS 500

// P10: the pause before the next try
static inline TickType_t usb_ext_pause(unsigned tries)
{
    return pdMS_TO_TICKS(tries == 0 ? 1000 : tries == 1 ? 3000 : tries == 2 ? 10000 : 60000);
}

// ---- hub.c
void hub_ext_enum_started(unsigned int uid);
void hub_ext_enum_completed(unsigned int uid, uint8_t dev_addr);
void hub_ext_enum_canceled(unsigned int uid);       // after hub_node_disable(), not for a device the filter rejected
void hub_ext_hub_lost(uint8_t dev_addr);            // P11
uint8_t hub_ext_root_index(hcd_port_handle_t root_port_hdl);
esp_err_t hub_ext_place(uint8_t dev_addr, usb_ext_place_t *out);    // [any]
esp_err_t hub_ext_replug(const usb_ext_place_t *at);                // [any]
int hub_ext_failed(usb_ext_place_t *out, int max);                  // [any]
bool hub_ext_is_hub_lost(uint8_t root);                             // [any]
esp_err_t hub_ext_root_power(uint8_t root, bool on);                // [any]
int hub_ext_free_channels(uint8_t root);                            // [any]

// ---- ext_hub.c
// Carries out what the ports need (replug, next try), and writes down the places without a working device. Returns how many.
int ext_hub_follow(TickType_t now, usb_ext_place_t *failed, int max);
esp_err_t ext_hub_replug(uint8_t hub_addr, uint8_t port_num);       // done by the next ext_hub_follow() that finds the hub at rest
