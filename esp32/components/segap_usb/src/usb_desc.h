// What a device's descriptors say: its network and console interfaces, which configuration to take (package USBD). Plain C, tested on a PC
// (test/test_ncm.c, test/test_usb_dev.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// The interfaces of a HaLowRouter board (or any CDC-NCM and CDC-ACM device) in a configuration descriptor.
typedef struct {
    bool net, console;
    uint8_t net_ctrl, net_data, net_alt, net_in, net_out, net_notif, mac_string;
    uint16_t net_in_mps, net_out_mps, net_notif_mps;
    uint8_t con_ctrl, con_data, con_in, con_out;
    uint16_t con_in_mps, con_out_mps;
} usb_board_itf_t;
bool usb_board_find(const uint8_t *cfg, size_t len, usb_board_itf_t *out);
