// What SegAP adds to espressif/usb (package USBD, which also marks its patches in the other files): usb/usb_ext.h
#include "usb/usb_ext.h"

// stub: USBD
esp_err_t usb_ext_place(uint8_t dev_addr, usb_ext_place_t *out) { return ESP_ERR_NOT_SUPPORTED; }
esp_err_t usb_ext_replug(const usb_ext_place_t *at) { return ESP_ERR_NOT_SUPPORTED; }
int usb_ext_failed(usb_ext_place_t *out, int max) { return 0; }
bool usb_ext_hub_lost(uint8_t root) { return false; }
esp_err_t usb_ext_root_power(uint8_t root, bool on) { return ESP_ERR_NOT_SUPPORTED; }
int usb_ext_free_channels(uint8_t root) { return 0; }
uint32_t usb_ext_split_errors(void) { return 0; }
