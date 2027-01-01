// What a device's descriptors say: its network and console interfaces, which configuration to take (package USBD). Plain C, tested on a PC
// (test/test_ncm.c, test/test_ecm.c, test/test_usb_dev.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// The interfaces of a HaLowRouter board, or of any device with a CDC-NCM or CDC-ECM network or a CDC-ACM console, in a configuration
// descriptor. NCM is preferred: it packs several frames into one transfer.
typedef struct {
    bool net, console;
    bool ecm;
    uint8_t config;             // the configuration's number
    uint8_t net_ctrl, net_data, net_alt, net_in, net_out, net_notif, mac_string;
    uint16_t net_in_mps, net_out_mps, net_notif_mps;
    uint8_t con_ctrl, con_data, con_in, con_out;
    uint16_t con_in_mps, con_out_mps;
} usb_board_itf_t;
bool usb_board_find(const uint8_t *cfg, size_t len, usb_board_itf_t *out);

// The configuration to begin with. Realtek's and newer ASIX adapters speak their maker's own protocol in the first one, and CDC in
// another. 1 for everything unknown: what is found there then decides.
uint8_t usb_config_first(uint16_t vid, uint16_t pid, uint16_t bcd_device);

// The chip's name, NULL = not a known adapter.
const char *usb_adapter_model(uint16_t vid, uint16_t pid, uint16_t bcd_device);
