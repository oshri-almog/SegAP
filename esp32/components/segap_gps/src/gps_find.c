#include "gps_find.h"
#include <math.h>
#include <string.h>

#define POWER_MS  1000          // a receiver begins to send about half a second after power comes
#define EDGES_MS  1500
#define TRY_MS    2300          // they send at least once a second
#define SILENT_MS 15000
#define READ_MS   100

const uint32_t gps_rates[8] = { 9600, 115200, 38400, 57600, 4800, 19200, 230400, 460800 };      // in the order they are tried

uint32_t gps_rate_of(uint32_t us) {
    uint32_t best = 0;
    double near = 0.35;         // about 40 %
    for (int i = 0; i < 8; i++) {
        double d = fabs(log(us * (double)gps_rates[i] / 1e6));
        if (d < near) { near = d; best = gps_rates[i]; }
    }
    return best;
}

static void enter(gps_find_t *f, gps_find_state_t s, int64_t now) { f->state = s; f->since = now; }

static void none(gps_find_t *f, gps_find_why_t why, int64_t now) {
    gps_hw_close();
    gps_hw_keep(-1);
    f->why = why;
    enter(f, FIND_NONE, now);
}

void gps_find_start(gps_find_t *f, uint32_t baud, int64_t now) {
    gps_find_stop(f);
    f->want_baud = baud;
    f->tries = 0;
    f->why = FIND_FINE;
    enter(f, FIND_POWER, now);
}

void gps_find_stop(gps_find_t *f) {
    if (f->state == FIND_EDGES) { gps_edges_t e[FIND_PINS]; gps_hw_watched(e); }
    if (f->state != FIND_OFF) { gps_hw_close(); gps_hw_keep(-1); }
    f->state = FIND_OFF;
    f->rx = -1;
    f->baud = 0;
}

static void watch(gps_find_t *f, int64_t now) {
    f->rx = -1;
    f->baud = 0;
    f->n_pins = (uint8_t)gps_hw_pins(f->pins);
    if (!f->n_pins) { none(f, FIND_NO_PIN, now); return; }
    gps_hw_watch(f->pins, f->n_pins);
    enter(f, FIND_EDGES, now);
}

static void try_next(gps_find_t *f, nmea_t *n, int64_t now) {
    if (f->at >= f->n_order) { none(f, FIND_NO_NMEA, now); return; }
    nmea_reset(n);
    f->good = n->sentences;
    if (!gps_hw_open(f->order[f->at], f->rates[f->rate])) { none(f, FIND_NO_UART, now); return; }
    enter(f, FIND_TRY, now);
}

static void edges(gps_find_t *f, nmea_t *n, int64_t now) {
    gps_edges_t e[FIND_PINS];
    uint32_t busy[FIND_PINS], pulse = 0;
    gps_hw_watched(e);
    f->n_order = f->n_rates = f->at = f->rate = 0;
    for (int i = 0; i < f->n_pins; i++) {
        if (e[i].edges < 40) continue;      // one sentence has hundreds
        int j = f->n_order++;
        for (; j > 0 && e[i].edges > busy[j - 1]; j--) { busy[j] = busy[j - 1]; f->order[j] = f->order[j - 1]; }
        busy[j] = e[i].edges;
        f->order[j] = f->pins[i];
        if (!j) pulse = e[i].min_us;
    }
    if (!f->n_order) { none(f, FIND_QUIET, now); return; }
    uint32_t first = f->want_baud ? f->want_baud : gps_rate_of(pulse);
    if (first) f->rates[f->n_rates++] = first;
    for (int i = 0; i < 8 && !f->want_baud; i++) if (gps_rates[i] != first) f->rates[f->n_rates++] = gps_rates[i];
    try_next(f, n, now);
}

static void read_it(nmea_t *n, int64_t now, void (*fix)(const nmea_fix_t *fix)) {
    char b[256];
    int got = gps_hw_read(b, sizeof b, READ_MS);
    for (int i = 0; i < got; i++) if (nmea_feed(n, b[i], now)) fix(&n->fix);
    if (got <= 0 && nmea_idle(n, now)) fix(&n->fix);
}

uint32_t gps_find_step(gps_find_t *f, nmea_t *n, int64_t now, void (*fix)(const nmea_fix_t *fix)) {
    int64_t t = now - f->since;
    switch (f->state) {
    case FIND_OFF: return 1000;
    case FIND_POWER: if (t >= POWER_MS) watch(f, now); return READ_MS;
    case FIND_EDGES: if (t >= EDGES_MS) edges(f, n, now); return READ_MS;
    case FIND_TRY:
        read_it(n, now, fix);
        if (n->sentences - f->good >= 2) {
            f->rx = f->order[f->at];
            f->baud = f->rates[f->rate];
            f->tries = 0;
            f->why = FIND_FINE;
            gps_hw_keep(f->rx);
            enter(f, FIND_RUN, now);
        } else if (t >= TRY_MS) {
            if (++f->rate >= f->n_rates) { f->rate = 0; f->at++; }
            try_next(f, n, now);
        }
        return 0;
    case FIND_RUN:
        read_it(n, now, fix);
        if (now - n->good_ms > SILENT_MS) {     // pulled out, or another receiver
            gps_hw_close();
            gps_hw_keep(-1);
            watch(f, now);
        }
        return 0;
    case FIND_NONE:             // one that starts late; then rarely
        if (t >= (f->tries < 3 ? 60000 : 600000)) {
            if (f->tries < 3) f->tries++;
            watch(f, now);
        }
        return 1000;
    }
    return 1000;
}
