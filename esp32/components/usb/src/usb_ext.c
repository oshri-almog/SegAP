// What SegAP adds to espressif/usb: usb/usb_ext.h. The work is done in hub.c, ext_hub.c, ext_port.c and hcd_dwc.c, where the patches are
// marked; usb_ext_private.h lists them (package USBD).
#include "usb_ext_private.h"

esp_err_t usb_ext_place(uint8_t dev_addr, usb_ext_place_t *out) { return hub_ext_place(dev_addr, out); }
esp_err_t usb_ext_replug(const usb_ext_place_t *at) { return hub_ext_replug(at); }
int usb_ext_failed(usb_ext_place_t *out, int max) { return hub_ext_failed(out, max); }
bool usb_ext_hub_lost(uint8_t root) { return hub_ext_is_hub_lost(root); }
esp_err_t usb_ext_root_power(uint8_t root, bool on) { return hub_ext_root_power(root, on); }
int usb_ext_free_channels(uint8_t root) { return hub_ext_free_channels(root); }
uint32_t usb_ext_split_errors(void) { return hcd_split_errors(); }
