// The boards SegAP knows. Pins from the schematics (p4-facts/hardware.md).
#include <string.h>
#include "segap/board.h"

#define NO_ETH  { .address = -1, .mdc = -1, .mdio = -1, .clk = -1, .reset = -1 }
#define IP101   { .address = 1, .mdc = 31, .mdio = 52, .clk = 50, .reset = 51 }
// With Ethernet, GPIO35 is both BOOT and a data line of the PHY: no button there.

static const segap_board_t boards[] = {
    { .id = "firebeetle2-p4", .model = "DFRobot FireBeetle 2 ESP32-P4", .tested = true, .radio = true, .console = SEGAP_CONSOLE_USB_JTAG,
      .usb_host = true, .led = 3, .button = 35, .eth = NO_ETH },
    { .id = "waveshare-p4-wifi6", .model = "Waveshare ESP32-P4-WIFI6", .radio = true, .console = SEGAP_CONSOLE_UART0,
      .usb_host = true, .led = -1, .button = 35, .eth = NO_ETH },
    { .id = "waveshare-p4-nano", .model = "Waveshare ESP32-P4-NANO", .radio = true, .console = SEGAP_CONSOLE_UART0,
      .usb_host = true, .led = -1, .button = -1, .eth = IP101 },
    { .id = "waveshare-p4-eth", .model = "Waveshare ESP32-P4-ETH", .radio = false, .console = SEGAP_CONSOLE_UART0,
      .usb_host = true, .led = -1, .button = -1, .eth = IP101 },
    { .id = "p4-function-ev", .model = "Espressif ESP32-P4-Function-EV-Board", .radio = true, .console = SEGAP_CONSOLE_USB_JTAG,
      .usb_host = true, .led = -1, .button = -1, .eth = IP101 },
    { .id = "olimex-p4-pc", .model = "Olimex ESP32-P4-PC", .radio = false, .console = SEGAP_CONSOLE_USB_JTAG,
      .usb_host = true, .usb_hub = true, .led = 2, .led_low = true, .button = -1, .eth = IP101 },
    { .id = "olimex-p4-devkit", .model = "Olimex ESP32-P4-DevKit", .radio = false, .console = SEGAP_CONSOLE_USB_JTAG,
      .usb_host = true, .led = 2, .led_low = true, .button = -1, .eth = IP101 },
};

const segap_board_t *segap_board_find(const char *id) {
    for (size_t i = 0; id && i < sizeof boards / sizeof *boards; i++) if (!strcmp(boards[i].id, id)) return &boards[i];
    return NULL;
}
