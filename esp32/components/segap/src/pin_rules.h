// Which GPIO somebody may use and who uses it, and the MAC addresses of our interfaces. Plain C: tested on a PC (test/test_pins.c).
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "segap/board.h"

#define PINS 55                                             // of an ESP32-P4

// Why settings may not use this pin of this device, a part of a sentence: "GPIO24 can't be used: {it}". NULL = they may.
const char *pin_why_not(const segap_board_t *b, int gpio);
// What the device itself has on it ("LED", "Ethernet", ...), NULL = nothing.
const char *pin_fixed(const segap_board_t *b, int gpio);

typedef struct { const char *user[PINS]; } pin_table_t;
const char *pin_take(pin_table_t *t, int gpio, const char *owner);      // NULL = it is the owner's now (or was before), else who has it
void pin_give(pin_table_t *t, int gpio, const char *owner);             // nothing when it is somebody else's

// From the chip's universal address: on-board or module Ethernet keep it; all others get the local bit and another last byte. The computer's
// side of the main port has no local bit: with it Android calls the port something else than an Ethernet adapter.
typedef enum { PIN_MAC_ETH, PIN_MAC_USB, PIN_MAC_PORT, PIN_MAC_PORT_HOST } pin_mac_t;       // as segap_mac_t
void pin_mac(uint8_t mac[6], pin_mac_t kind, int n);
