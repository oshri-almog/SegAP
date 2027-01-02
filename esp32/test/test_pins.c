// The pins of the boards, who may use them, and the MAC addresses: components/segap/src/pin_rules.c, boards.c.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "pin_rules.h"

static bool in(const int8_t *l, int g) { for (; *l >= 0; l++) if (*l == g) return true; return false; }

static void test_boards(void) {
    static const char *const ids[] = { "firebeetle2-p4", "osptek-p4c5", "waveshare-p4-wifi6", "waveshare-p4-nano", "waveshare-p4-eth", "p4-function-ev", "olimex-p4-pc", "olimex-p4-devkit" };
    for (size_t i = 0; i < sizeof ids / sizeof *ids; i++) {
        const segap_board_t *b = segap_board_find(ids[i]);
        assert(b && !strcmp(b->id, ids[i]) && strlen(b->model) <= 80);
        if (b->free_pins) continue;
        // nobody has tried it: nothing is suggested, and nothing may be set
        assert(b->eth_spi.sclk < 0 && b->gps.rx < 0 && !b->gps.search && b->sd.clk < 0 && !b->usb_main);
        for (int g = 0; g < PINS; g++) assert(pin_why_not(b, g));
    }
    assert(!segap_board_find("x") && !segap_board_find(NULL));
    const segap_board_t *f = segap_board_find("firebeetle2-p4");
    const int8_t eth[] = { f->eth_spi.sclk, f->eth_spi.mosi, f->eth_spi.miso, f->eth_spi.cs, f->eth_spi.irq, -1 }, gps[] = { f->gps.rx, f->gps.tx, -1 };
    const int8_t sd[] = { f->sd.clk, f->sd.mosi, f->sd.miso, f->sd.cs, f->sd.d1, f->sd.d2, f->sd.power, -1 };
    for (int i = 0; eth[i] >= 0; i++) assert(!pin_why_not(f, eth[i]) && !in(gps, eth[i]) && !in(sd, eth[i]) && !in(f->gps.search, eth[i]));
    for (int i = 0; gps[i] >= 0; i++) assert(!pin_why_not(f, gps[i]) && !in(sd, gps[i]));
    for (int i = 0; f->gps.search[i] >= 0; i++) assert(!pin_why_not(f, f->gps.search[i]));
    for (int i = 0; sd[i] >= 0; i++) assert(pin_why_not(f, sd[i]) && !strcmp(pin_fixed(f, sd[i]), "the SD card"));
    for (int i = 0; f->free_pins[i] >= 0; i++) assert(!pin_fixed(f, f->free_pins[i]));
}

static void test_why(void) {
    const segap_board_t *f = segap_board_find("firebeetle2-p4"), *nano = segap_board_find("waveshare-p4-nano");
    static const struct { int gpio; const char *why; } t[] = { { -1, "an ESP32-P4 has GPIO0 to GPIO54" }, { 55, "an ESP32-P4 has GPIO0 to GPIO54" }, { 24, "the main USB port is on it" },
        { 25, "the main USB port is on it" }, { 3, "the LED is on it" }, { 35, "the button is on it" }, { 43, "the SD card's socket is on it" },
        { 36, "its level at the start decides how the chip starts" }, { 37, "its level at the start decides how the chip starts" },
        { 14, "it is not on this device's header, or the device needs it itself" }, { 54, "it is not on this device's header, or the device needs it itself" } };
    for (size_t i = 0; i < sizeof t / sizeof *t; i++) if (strcmp(pin_why_not(f, t[i].gpio), t[i].why)) { printf("GPIO%d: %s\n", t[i].gpio, pin_why_not(f, t[i].gpio)); abort(); }
    assert(!pin_fixed(f, -1) && !pin_fixed(f, 14));
    assert(!strcmp(pin_fixed(nano, 31), "Ethernet") && !strcmp(pin_fixed(nano, 35), "Ethernet") && !pin_fixed(nano, 43));
}

static void test_table(void) {
    pin_table_t t = { 0 };
    char owner[] = "GPS";                                                   // compared by its letters, not by where it stands
    assert(!pin_take(&t, 32, "GPS") && !pin_take(&t, 32, owner) && !strcmp(pin_take(&t, 32, "Ethernet"), "GPS"));
    pin_give(&t, 32, "Ethernet");                                           // not its own
    assert(!strcmp(t.user[32], "GPS"));
    pin_give(&t, 32, "GPS");
    pin_give(&t, 32, "GPS");
    assert(!pin_take(&t, 32, "Ethernet") && pin_take(&t, 55, "GPS") && pin_take(&t, -1, "GPS"));
    pin_give(&t, 99, "GPS");
}

static void test_mac(void) {
    uint8_t all[8][6];
    const uint8_t base[6] = { 0x0C, 0x5E, 0xA1, 0, 0, 0x42 };
    static const uint8_t last[] = { 0x42, 0x42, 0x52, 0x62, 0x72, 0x12, 0x22 };     // Ethernet, USB slots 0 to 3, main port, the computer's side
    static const pin_mac_t kind[] = { PIN_MAC_ETH, PIN_MAC_USB, PIN_MAC_USB, PIN_MAC_USB, PIN_MAC_USB, PIN_MAC_PORT, PIN_MAC_PORT_HOST };
    for (int i = 0; i < 7; i++) {
        memcpy(all[i], base, 6);
        pin_mac(all[i], kind[i], i - 1);
        assert(all[i][5] == last[i] && all[i][0] == (i == 0 || i == 6 ? 0x0C : 0x0E) && !(all[i][0] & 1));
        for (int k = 0; k < i; k++) assert(memcmp(all[i], all[k], 6));
    }
}

int main(void) {
    test_boards(); test_why(); test_table(); test_mac();
    puts("pins: all good");
}
