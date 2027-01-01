// Finds the receiver: watches the pins for serial traffic, takes the bit rate from the shortest pulse, and tries until sentences with a
// good checksum come. Then reads it, and looks again when it goes quiet. Way and numbers from HaLowRouter's gps.cpp (licence: nmea.c).
// Plain C; what touches the chip is gps_uart.c, on a PC the test.
#pragma once
#include "nmea.h"

#define FIND_PINS 8
typedef struct { uint32_t edges, min_us; } gps_edges_t;     // min_us: the shortest pulse, UINT32_MAX = none
typedef enum { FIND_OFF, FIND_POWER, FIND_EDGES, FIND_TRY, FIND_RUN, FIND_NONE } gps_find_state_t;
typedef enum { FIND_FINE, FIND_NO_PIN, FIND_QUIET, FIND_NO_NMEA, FIND_NO_UART } gps_find_why_t;

typedef struct {
    uint32_t want_baud;             // 0 = find it
    gps_find_state_t state;
    gps_find_why_t why;             // of the last search
    int8_t rx;                      // found on, -1 = not
    uint32_t baud;
    int64_t since;
    uint8_t n_pins, n_order, n_rates, at, rate, tries;
    int8_t pins[FIND_PINS], order[FIND_PINS];       // watched; those with traffic, the busiest first
    uint32_t rates[10], good;
} gps_find_t;

extern const uint32_t gps_rates[8];
void gps_find_start(gps_find_t *f, uint32_t baud, int64_t now);     // or "look again"
void gps_find_stop(gps_find_t *f);
// One step. Calls fix() for every moment the receiver reported. Returns how many ms the caller may wait; 0 = it has waited already.
uint32_t gps_find_step(gps_find_t *f, nmea_t *n, int64_t now, void (*fix)(const nmea_fix_t *fix));
uint32_t gps_rate_of(uint32_t pulse_us);        // the bit rate with the nearest bit time, 0 = none

// ---- gps_uart.c
int gps_hw_pins(int8_t out[FIND_PINS]);         // claims the pins to look at, and the one to send on
void gps_hw_keep(int8_t pin);                   // gives back all others, -1 = all
void gps_hw_watch(const int8_t *pins, int n);   // counts edges from now on
void gps_hw_watched(gps_edges_t *out);          // and ends it; in the order of the pins
bool gps_hw_open(int8_t rx, uint32_t baud);     // closes an open one first
void gps_hw_close(void);
int gps_hw_read(void *buf, int n, uint32_t ms);
