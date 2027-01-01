// What our copy of espressif/usb adds. The library's own headers stay as they are.
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"
#ifdef __cplusplus
extern "C" {
#endif
typedef struct { uint8_t root; uint8_t hub; uint8_t port; } usb_ext_place_t;     // root 0 high-speed, 1 main; hub: its address, 0 = direct; port 1..
esp_err_t usb_ext_place(uint8_t dev_addr, usb_ext_place_t *out);
// As if it were pulled out and put in again, by place: works also where no device came up. A device there is reported gone; its port is
// reset and enumerated again once it is closed.
esp_err_t usb_ext_replug(const usb_ext_place_t *at);
// Places where something is connected and did not enumerate. The library tries them again by itself after 1, 3, 10, then every 60 s.
int usb_ext_failed(usb_ext_place_t *out, int max);
bool usb_ext_hub_lost(uint8_t root);                    // a hub there stopped working: only cycling the root port helps
esp_err_t usb_ext_root_power(uint8_t root, bool on);    // one port only
int usb_ext_free_channels(uint8_t root);
uint32_t usb_ext_split_errors(void);                    // errors that came without "channel halted", since the start
#ifdef __cplusplus
}
#endif
