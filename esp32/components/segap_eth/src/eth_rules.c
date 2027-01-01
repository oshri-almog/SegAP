#include "eth_rules.h"
#include <stdio.h>
#include <string.h>

// ---------------------------------------------------------------- what is wanted

int eth_chip_by_key(const char *key) {
    for (int i = 0; i < ETH_CHIPS; i++) if (!strcmp(eth_chips[i].key, key)) return i;
    return -1;
}

eth_want_t eth_want(const char *module, eth_pins_t pins, bool named, eth_phy_t phy, eth_pins_t suggested) {
    eth_want_t w;
    memset(&w, 0, sizeof w);        // it is compared with memcmp
    bool own = phy.address >= 0;
    w.chip = -1;
    w.pins = (eth_pins_t){ -1, -1, -1, -1, -1, -1 };
    w.phy = (eth_phy_t){ -1, -1, -1, -1, -1 };
    if (!strcmp(module, "none") || (!*module && !own)) return w;
    if (!*module || !strcmp(module, "rmii")) {
        if (!named) return w;       // 20 KB of internal memory for a port that nobody uses
        w.kind = ETH_PHY;
        w.own = own;
        w.phy = own ? phy : (eth_phy_t){ .address = -1, .mdc = 31, .mdio = 52, .clk = 50, .reset = pins.rst };
        return w;
    }
    w.chip = (int8_t)eth_chip_by_key(module);
    if (w.chip < 0 && strcmp(module, "auto")) return w;     // the rules of the configuration refuse it
    w.kind = ETH_MODULE;
    w.pins = pins.sclk < 0 && pins.mosi < 0 && pins.miso < 0 && pins.cs < 0 ? suggested : pins;
    return w;
}

int eth_want_pins(const eth_want_t *w, int8_t out[ETH_PINS]) {
    static const int8_t data[] = { 28, 29, 30, 34, 35, 49 };    // ESP-IDF's default, and what all boards with a PHY use
    int n = 0;
    if (w->kind == ETH_PHY) {
        memcpy(out, data, sizeof data);
        n = sizeof data;
        out[n++] = w->phy.mdc;
        out[n++] = w->phy.mdio;
        out[n++] = w->phy.clk;
        if (w->phy.reset >= 0) out[n++] = w->phy.reset;
    } else if (w->kind == ETH_MODULE) {
        const int8_t all[] = { w->pins.sclk, w->pins.mosi, w->pins.miso, w->pins.cs, w->pins.irq, w->pins.rst };
        for (int i = 0; i < 6; i++) if (all[i] >= 0) out[n++] = all[i];
    }
    return n;
}

// ---------------------------------------------------------------- chips

// The strongest signature first: W5500 has a single byte with one bit set. Sources: ESP-IDF 5.5.5 esp_eth (w5500.h VERSIONR, dm9051.h,
// ksz8851.h CIDER), espressif/w6100 1.0.1 (CIDR, SHAR, NETLCKR), espressif/ch390 0.4.1. Nothing but the test pattern writes.
#define DAVICOM(vl, vh, pl, ph) { { { 0x28 }, 1, 1, { 0xFF }, { vl } }, { { 0x29 }, 1, 1, { 0xFF }, { vh } }, \
                                  { { 0x2A }, 1, 1, { 0xFF }, { pl } }, { { 0x2B }, 1, 1, { 0xFF }, { ph } } }
const eth_chip_t eth_chips[ETH_CHIPS] = {
    { .name = "DM9051", .key = "dm9051", .task = "dm9051_tsk", .cmd_bits = 1, .addr_bits = 7, .id = DAVICOM(0x46, 0x0A, 0x51, 0x90),
      .wr = { 0x90 }, .rd = { 0x10 }, .n_cmd = 1, .n_test = 1, .got = { { 0x7E }, 1, 1, { 0x01 }, { 0x01 } }, .irq_level = 1 },
    { .name = "CH390", .key = "ch390", .task = "ch390_tsk", .cmd_bits = 1, .addr_bits = 7, .id = DAVICOM(0x00, 0x1C, 0x51, 0x91),
      .wr = { 0x90 }, .rd = { 0x10 }, .n_cmd = 1, .n_test = 1, .got = { { 0x7E }, 1, 1, { 0x01 }, { 0x01 } }, .irq_level = 1 },
    { .name = "KSZ8851SNL", .key = "ksz8851snl", .task = "ksz8851snl_tsk", .cmd_bits = 2, .addr_bits = 14, .fifo = true,
      .id = { { { 0x0F, 0x00 }, 2, 2, { 0xF0, 0xFF }, { 0x70, 0x88 } } },
      .wr = { 0x4C, 0x40 }, .rd = { 0x0C, 0x40 }, .n_cmd = 2, .n_test = 2, .got = { { 0x32, 0x48 }, 2, 2, { 0x00, 0x20 }, { 0x00, 0x20 } } },
    { .name = "W6100", .key = "w6100", .task = "w6100_tsk", .cmd_bits = 16, .addr_bits = 8, .id = { { { 0, 0, 0 }, 3, 2, { 0xFF, 0xFF }, { 0x61, 0x00 } } },
      .unlock = { 0x41, 0xF5, 0x04, 0x3A }, .wr = { 0x41, 0x20, 0x04 }, .rd = { 0x41, 0x20, 0x00 }, .n_cmd = 3, .n_test = 6,
      .got = { { 0x00, 0x20, 0x08 }, 3, 1, { 0x04 }, { 0x04 } } },
    { .name = "W5500", .key = "w5500", .task = "w5500_tsk", .cmd_bits = 16, .addr_bits = 8, .id = { { { 0x00, 0x39, 0x00 }, 3, 1, { 0xFF }, { 0x04 } } },
      .wr = { 0x00, 0x09, 0x04 }, .rd = { 0x00, 0x09, 0x00 }, .n_cmd = 3, .n_test = 6, .got = { { 0x00, 0x02, 0x08 }, 3, 1, { 0x04 }, { 0x04 } } },
};

bool eth_ask(const eth_ask_t *a, eth_xfer_t xfer, void *arg) {
    for (int turn = 0; turn < 2; turn++) {
        uint8_t out[8] = { 0 }, in[8] = { 0 };
        memcpy(out, a->out, a->n_out);
        if (!xfer(arg, out, in, a->n_out + a->n_in)) return false;
        for (int i = 0; i < a->n_in; i++) if ((in[a->n_out + i] & a->mask[i]) != a->want[i]) return false;
    }
    return true;
}

bool eth_chip_there(int chip, eth_xfer_t xfer, void *arg) {
    const eth_chip_t *c = &eth_chips[chip];
    for (int i = 0; i < 4 && c->id[i].n_out; i++) if (!eth_ask(&c->id[i], xfer, arg)) return false;
    return true;
}

int eth_chip_find(eth_xfer_t xfer, void *arg) {
    for (int i = 0; i < ETH_CHIPS; i++) if (eth_chip_there(i, xfer, arg)) return i;
    return -1;
}

bool eth_line_ok(int chip, eth_xfer_t xfer, void *arg) {
    static const uint8_t patterns[] = { 0x00, 0xFF, 0xAA, 0x55, 0x01, 0x80, 0xFE, 0x7F, 0x33, 0xCC, 0x0F, 0xF0 };
    const eth_chip_t *c = &eth_chips[chip];
    uint8_t out[12], in[12];
    if (c->unlock[0] && !xfer(arg, c->unlock, in, sizeof c->unlock)) return false;
    for (size_t round = 0; round < 4 * sizeof patterns; round++) {
        memset(out, 0, sizeof out);
        memcpy(out, c->wr, c->n_cmd);
        for (int i = 0; i < c->n_test; i++) out[c->n_cmd + i] = patterns[(round + (size_t)i) % sizeof patterns];
        uint8_t sent[6];
        memcpy(sent, out + c->n_cmd, c->n_test);
        size_t n = (size_t)c->n_cmd + c->n_test;
        if (!xfer(arg, out, in, n)) return false;
        memset(out, 0, sizeof out);
        memcpy(out, c->rd, c->n_cmd);
        if (!xfer(arg, out, in, n) || memcmp(in + c->n_cmd, sent, c->n_test) || !eth_chip_there(chip, xfer, arg)) return false;
    }
    return true;
}

int eth_mhz_below(int mhz) { return mhz > 20 ? 20 : mhz > 10 ? 10 : mhz > 5 ? 5 : 0; }

// ---------------------------------------------------------------- wires

bool eth_pin_free(eth_levels_t s, bool select, bool sure) {
    if ((s.down_low && s.down_high) || (s.up_low && s.up_high)) return false;
    if (!s.down_high && s.up_high) return true;
    bool high = s.down_high && s.up_high;
    return high ? select || sure : sure && !s.down_high;
}

// ---------------------------------------------------------------- while it runs

#define CHECK_MS 10000
#define AGAIN_MS 1000

void eth_watch_start(eth_watch_t *w, int64_t now) { *w = (eth_watch_t){ .due = now + CHECK_MS }; }

eth_verdict_t eth_watch_id(eth_watch_t *w, int64_t now, bool right, bool trouble) {
    w->due = now + (right ? CHECK_MS : AGAIN_MS);
    if (!right) return ++w->wrong >= 3 ? ETH_SILENT : ETH_GO_ON;
    w->wrong = 0;
    if (!trouble) return ETH_GO_ON;
    if (!w->slow || now - w->slow_since > 60000) { w->slow = 0; w->slow_since = now; }
    return ++w->slow >= 3 ? ETH_RESTART : ETH_GO_ON;
}

// Asked every millisecond a driver makes some hundred reads in 100 ms; one that goes round makes several thousand
bool eth_spin(eth_spin_t *s, int64_t now) {
    if (now - s->from > 100000) { s->from = now; s->reads = 0; }
    return ++s->reads > 1500;
}

// ---------------------------------------------------------------- texts

void eth_text_pins(char *out, size_t size, const int8_t *pins, int n) {
    size_t at = 0;
    if (size) *out = 0;
    for (int i = 0; i < n && at < size; i++) {
        int k = snprintf(out + at, size - at, "%s%d", !i ? "GPIO" : i == n - 1 ? " and " : ", ", pins[i]);
        if (k > 0) at += (size_t)k;
    }
}
