// The boards SegAP knows. Pins from the schematics (p4-facts/hardware.md).
#include <string.h>
#include "segap/board.h"

#define NO_ETH  { .address = -1, .mdc = -1, .mdio = -1, .clk = -1, .reset = -1 }
#define IP101   { .address = 1, .mdc = 31, .mdio = 52, .clk = 50, .reset = 51 }
#define NO_MORE .eth_spi = { -1, -1, -1, -1, -1, -1 }, .gps = { -1, -1, NULL }, .sd = { .clk = -1 }     // until somebody tests them
// With Ethernet, GPIO35 is both BOOT and a data line of the PHY: no button there.

static const int8_t firebeetle_gps[] = { 32, 33, 4, 5, -1 };
static const int8_t firebeetle_free[] = { 4, 5, 20, 21, 22, 23, 28, 29, 30, 31, 32, 33, 49, 50, 51, 52, -1 };

// The header of the ESP32-P4-WIFI6 as the carrier board of the four CC1101 uses it. GPIO26/27 are the second full-speed USB port's.
static const int8_t wifi6_gps[] = { 51, 52, -1 };
static const int8_t wifi6_free[] = { 2, 3, 4, 5, 20, 21, 22, 23, 26, 27, 28, 29, 30, 31, 49, 50, 51, 52, -1 };

static const int8_t osptek_gps[] = { 2, 3, 22, 23, -1 };
static const int8_t osptek_free[] = { 1, 2, 3, 22, 23, 27, 28, 29, 30, 31, 32, 33, 46, 47, 48, 49, 50, 51, 52, -1 };

static const segap_board_t boards[] = {
    { .id = "firebeetle2-p4", .model = "DFRobot FireBeetle 2 ESP32-P4", .tested = true, .radio = true, .console = SEGAP_CONSOLE_USB_JTAG,
      .usb_host = true, .led = 3, .button = 35, .eth = NO_ETH,
      .usb_main = true, .eth_spi = { .sclk = 20, .mosi = 21, .miso = 22, .cs = 23, .irq = 51, .rst = -1 }, .gps = { 32, 33, firebeetle_gps },
      .sd = { .clk = 43, .mosi = 44, .miso = 39, .cs = 42, .d1 = 40, .d2 = 41, .power = 45, .ldo = 4, .power_low = true }, .free_pins = firebeetle_free },
    // Its high-speed port leads to the USB-A socket, or to the USB-C socket in the middle when that one has 5 V: boards go to USB-A. GPIO24/25 are
    // on the header only. The slide switch gives the serial chip and BOOT to the P4 or to the radio. GPIO6 is wired to the radio, 7 to 13 and 53
    // are the sound's, 4, 5, 20, 21 and 26 the display's and the camera's, 45 tells whether a card is in.
    { .id = "osptek-p4c5", .model = "OSPTEK ESP32-P4C5", .tested = true, .radio = true, .console = SEGAP_CONSOLE_UART0,
      .usb_host = true, .led = -1, .button = 35, .eth = NO_ETH,
      .eth_spi = { .sclk = 30, .mosi = 29, .miso = 31, .cs = 28, .irq = 32, .rst = -1 }, .gps = { 2, 3, osptek_gps },
      .sd = { .clk = 43, .mosi = 44, .miso = 39, .cs = 42, .d1 = 40, .d2 = 41, .power = -1, .ldo = 4 }, .free_pins = osptek_free },
    { .id = "waveshare-p4-wifi6", .model = "Waveshare ESP32-P4-WIFI6", .radio = true, .console = SEGAP_CONSOLE_UART0,
      .usb_host = true, .led = -1, .button = 35, .eth = NO_ETH, .eth_spi = { -1, -1, -1, -1, -1, -1 }, .gps = { 51, 52, wifi6_gps },
      .sd = { .clk = 43, .mosi = 44, .miso = 39, .cs = 42, .d1 = 40, .d2 = 41, .power = 45, .ldo = 4, .power_low = true }, .free_pins = wifi6_free },
    { .id = "waveshare-p4-nano", .model = "Waveshare ESP32-P4-NANO", .radio = true, .console = SEGAP_CONSOLE_UART0,
      .usb_host = true, .led = -1, .button = -1, .eth = IP101, NO_MORE },
    { .id = "waveshare-p4-eth", .model = "Waveshare ESP32-P4-ETH", .radio = false, .console = SEGAP_CONSOLE_UART0,
      .usb_host = true, .led = -1, .button = -1, .eth = IP101, NO_MORE },
    { .id = "p4-function-ev", .model = "Espressif ESP32-P4-Function-EV-Board", .radio = true, .console = SEGAP_CONSOLE_USB_JTAG,
      .usb_host = true, .led = -1, .button = -1, .eth = IP101, NO_MORE },
    { .id = "olimex-p4-pc", .model = "Olimex ESP32-P4-PC", .radio = false, .console = SEGAP_CONSOLE_USB_JTAG,
      .usb_host = true, .usb_hub = true, .led = 2, .led_low = true, .button = -1, .eth = IP101, NO_MORE },
    { .id = "olimex-p4-devkit", .model = "Olimex ESP32-P4-DevKit", .radio = false, .console = SEGAP_CONSOLE_USB_JTAG,
      .usb_host = true, .led = 2, .led_low = true, .button = -1, .eth = IP101, NO_MORE },
};

const segap_board_t *segap_board_find(const char *id) {
    for (size_t i = 0; id && i < sizeof boards / sizeof *boards; i++) if (!strcmp(boards[i].id, id)) return &boards[i];
    return NULL;
}
