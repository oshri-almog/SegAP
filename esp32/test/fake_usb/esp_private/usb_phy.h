#pragma once
#include "esp_err.h"
typedef struct fake_phy *usb_phy_handle_t;
typedef struct { int controller, target, otg_mode, otg_speed; const void *ext_io_conf, *otg_io_conf; } usb_phy_config_t;
enum { USB_PHY_CTRL_OTG, USB_PHY_TARGET_INT, USB_PHY_TARGET_UTMI, USB_OTG_MODE_HOST, USB_PHY_SPEED_UNDEFINED };
#define usb_new_phy(c, h) ((void)(c), *(h) = NULL, ESP_OK)
#define usb_del_phy(h) ((void)(h), ESP_OK)
