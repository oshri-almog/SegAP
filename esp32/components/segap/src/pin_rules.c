#include "pin_rules.h"
#include <stddef.h>
#include <string.h>

static bool in(const int8_t *list, int gpio) {
    for (; list && *list >= 0; list++) if (*list == gpio) return true;
    return false;
}

const char *pin_fixed(const segap_board_t *b, int gpio) {
    if (gpio < 0) return NULL;
    const int8_t eth[] = { b->eth.mdc, b->eth.mdio, b->eth.clk, b->eth.reset, 28, 29, 30, 34, 35, 49, -1 };         // RMII of Espressif's reference design
    const int8_t sd[] = { b->sd.clk, b->sd.mosi, b->sd.miso, b->sd.cs, b->sd.d1, b->sd.d2, b->sd.power, -1 };
    if (gpio == 24 || gpio == 25) return "the main USB port";
    if (b->eth.address >= 0 && in(eth, gpio)) return "Ethernet";        // before the button: GPIO35 is both on these devices
    if (gpio == b->led) return "the LED";
    if (gpio == b->button) return "the button";
    if (b->sd.clk >= 0 && in(sd, gpio)) return "the SD card";
    return NULL;
}

const char *pin_why_not(const segap_board_t *b, int gpio) {
    if (gpio < 0 || gpio >= PINS) return "an ESP32-P4 has GPIO0 to GPIO54";
    if (!b->free_pins) return "nobody has tried the free pins of this device yet";
    if (in(b->free_pins, gpio)) return NULL;
    const char *who = pin_fixed(b, gpio);
    if (!who && gpio >= 34 && gpio <= 38) return "its level at the start decides how the chip starts";      // strapping pins
    static const struct { const char *who, *why; } texts[] = { { "the main USB port", "the main USB port is on it" }, { "the LED", "the LED is on it" },
        { "the button", "the button is on it" }, { "the SD card", "the SD card's socket is on it" }, { "Ethernet", "Ethernet is on it" } };
    for (size_t i = 0; who && i < sizeof texts / sizeof *texts; i++) if (!strcmp(who, texts[i].who)) return texts[i].why;
    return "it is not on this device's header, or the device needs it itself";
}

const char *pin_take(pin_table_t *t, int gpio, const char *owner) {
    if (gpio < 0 || gpio >= PINS) return "nobody: there is no such pin";
    if (t->user[gpio] && strcmp(t->user[gpio], owner)) return t->user[gpio];
    t->user[gpio] = owner;
    return NULL;
}

void pin_give(pin_table_t *t, int gpio, const char *owner) {
    if (gpio >= 0 && gpio < PINS && t->user[gpio] && !strcmp(t->user[gpio], owner)) t->user[gpio] = NULL;
}

void pin_mac(uint8_t m[6], pin_mac_t kind, int n) {
    if (kind == PIN_MAC_ETH) return;
    if (kind != PIN_MAC_PORT_HOST) m[0] |= 2;
    m[5] ^= (uint8_t)(kind == PIN_MAC_USB ? (n & 7) << 4 : kind == PIN_MAC_PORT ? 0x50 : 0x60);
}
