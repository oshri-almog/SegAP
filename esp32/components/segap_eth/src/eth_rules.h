// Ethernet, what decides: what the configuration asks for, which chip answers on the wires, whether the wires carry a clock rate, and
// when a module counts as silent. Plain C, tested on a PC (test_eth.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// ---------------------------------------------------------------- what is wanted
typedef struct { int8_t sclk, mosi, miso, cs, irq, rst; } eth_pins_t;      // -1 = none
typedef struct { int8_t address, mdc, mdio, clk, reset; } eth_phy_t;       // address -1 = find it
typedef enum { ETH_NOTHING, ETH_PHY, ETH_MODULE } eth_kind_t;              // the board's own PHY or one on the header; a module over SPI
typedef struct {
    uint8_t kind;
    bool own;               // ETH_PHY: soldered to the board
    int8_t chip;            // ETH_MODULE: index of eth_chips, -1 = the one that answers
    eth_pins_t pins;
    eth_phy_t phy;
} eth_want_t;
// module, pins: esp32.eth. named: "eth" is a network's port or an uplink. phy, suggested: the board's (phy.address, sclk -1 = none).
eth_want_t eth_want(const char *module, eth_pins_t pins, bool named, eth_phy_t phy, eth_pins_t suggested);
#define ETH_PINS 12
int eth_want_pins(const eth_want_t *w, int8_t out[ETH_PINS]);              // those it occupies

// ---------------------------------------------------------------- chips
// Every chip is asked with raw bytes: n_out go out, then n_in come back, in one frame under CS.
typedef bool (*eth_xfer_t)(void *arg, const uint8_t *out, uint8_t *in, size_t n);       // both directions at once; false = no transfer
typedef struct { uint8_t out[3], n_out, n_in, mask[2], want[2]; } eth_ask_t;
typedef struct {
    const char *name, *key, *task;      // for the user, in the configuration, the driver's receiving task
    uint8_t cmd_bits, addr_bits;        // the driver's frame
    bool fifo;                          // KSZ8851SNL: 6 address bits with the commands 2 and 3
    eth_ask_t id[4];                    // n_out 0 = no more
    uint8_t unlock[4];                  // before the test pattern; all 0 = not needed
    uint8_t wr[3], rd[3], n_cmd, n_test;    // writes and reads the chip's MAC address: the test pattern goes there
    eth_ask_t got;                      // a received frame is waiting: (answer & mask) == want
    uint8_t irq_level;                  // of the INT wire while it reports something
} eth_chip_t;
#define ETH_CHIPS 5
extern const eth_chip_t eth_chips[ETH_CHIPS];
int eth_chip_by_key(const char *key);                                       // -1 = none of these

bool eth_ask(const eth_ask_t *a, eth_xfer_t xfer, void *arg);               // asked twice, right twice
bool eth_chip_there(int chip, eth_xfer_t xfer, void *arg);
int eth_chip_find(eth_xfer_t xfer, void *arg);                              // -1 = none answers
bool eth_line_ok(int chip, eth_xfer_t xfer, void *arg);                     // patterns come back unchanged; the chip needs a reset afterwards
#define ETH_MHZ_LOOK 5
#define ETH_MHZ_BEST 40
int eth_mhz_below(int mhz);                                                 // 40, 20, 10, 5; 0 = there is none

// ---------------------------------------------------------------- wires before anything drives them
typedef struct { bool down_low, down_high, up_low, up_high; } eth_levels_t;     // seen with a pull-down and with a pull-up
// A pin we want to drive is free when it follows the pulls. select: CS or RST, which a module may hold high. sure: the user named the
// module, so its own resistors on SCLK and MOSI are fine too. A level that changes by itself never is.
bool eth_pin_free(eth_levels_t seen, bool select, bool sure);

// ---------------------------------------------------------------- while it runs
typedef enum { ETH_GO_ON, ETH_RESTART, ETH_SILENT } eth_verdict_t;
typedef struct { uint8_t wrong, slow; int64_t due, slow_since; } eth_watch_t;   // ms
void eth_watch_start(eth_watch_t *w, int64_t now);
// The ID was read (right or not). trouble: because sending failed. Every 10 s; after a wrong one every second, three are silence.
// Three troubles with a right ID within a minute: the chip needs its driver anew.
eth_verdict_t eth_watch_id(eth_watch_t *w, int64_t now, bool right, bool trouble);

// The drivers' receiving task has the priority of the data paths and can go round for ever on a bus that answers nonsense (W5500,
// esp_eth_mac_w5500.c, "while (emac->packets_remain)"). True: that is what it does.
typedef struct { int64_t from; uint32_t reads; } eth_spin_t;                // us
bool eth_spin(eth_spin_t *s, int64_t now);

// ---------------------------------------------------------------- texts
void eth_text_pins(char *out, size_t size, const int8_t *pins, int n);      // "GPIO20, 21, 22 and 23"
