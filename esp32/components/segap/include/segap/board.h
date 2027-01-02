// What the board has. The radio's SDIO pins are build settings (sdkconfig.radio-c6, sdkconfig.radio-c5), not part of this.
#pragma once
#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum { SEGAP_CONSOLE_USB_JTAG, SEGAP_CONSOLE_UART0 } segap_console_kind_t;

typedef struct {
    const char *id;                 // "firebeetle2-p4"
    const char *model;              // "DFRobot FireBeetle 2 ESP32-P4": shown on the page and the server (at most 80)
    bool tested;                    // SegAP ran on it; the others are written from their schematics
    bool radio;                     // an ESP32-C6 or C5 on SDIO is fitted (it may still be dead: segap_net_radio)
    segap_console_kind_t console;
    bool usb_host;                  // the high-speed port is wired as a host
    bool usb_hub;                   // behind an on-board hub: full-speed boards don't work there
    int8_t led, button;             // GPIO, -1 = none
    bool led_low;                   // the LED is on at level 0
    struct {                        // Ethernet with an IP101 on RMII; address -1 = none
        int8_t address, mdc, mdio, clk, reset;
    } eth;
    bool usb_main;                  // GPIO24/25 lead to a connector that can also be a HaLow board's or a network port
    struct { int8_t sclk, mosi, miso, cs, irq, rst; } eth_spi;      // for a module on the header; sclk -1 = no suggestion
    struct { int8_t rx, tx; const int8_t *search; } gps;            // search: pins to look at, ends with -1; NULL = none
    struct { int8_t clk, mosi, miso, cs, d1, d2, power, ldo; bool power_low; } sd;      // clk -1 = no socket
    const int8_t *free_pins;        // the header's pins that settings may use, ends with -1
} segap_board_t;

const segap_board_t *segap_board(void);                 // [any] never NULL after segap_start()
const segap_board_t *segap_board_find(const char *id);  // [any] NULL = unknown

#ifdef __cplusplus
}
#endif
