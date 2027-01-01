// What the main USB port does, and what its network adapter decides. Plain C without ESP-IDF calls, the time from the caller: tested
// on a PC (test/test_usbport.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// ---------------------------------------------------------------- the port's job, decided once per start

typedef enum { PORT_CONSOLE, PORT_HELD, PORT_BOARDS, PORT_NETWORK, PORT_ERROR } port_job_t;
#define PORT_WAIT_MS 4000               // the console has the port for that long at every start
#define PORT_MIN_FREE (40 * 1024)       // internal memory that a new driver must find (DESIGN.md 17)

typedef struct {
    port_job_t want;            // CONSOLE, BOARDS or NETWORK, by the configuration
    bool connector;             // the board's profile: GPIO24/25 lead to a connector that can do it
    bool built;                 // the network adapter is in this firmware
    bool safe_mode, allowed;    // segap_safe_mode(), segap_safe_allows("usbport")
    bool flashing;              // the restart was made to flash the device over this port
    bool computer;              // one was seen on the port since the start
    size_t free;                // internal memory
} port_in_t;
typedef struct {
    port_job_t job;
    const char *why;            // for the user, NULL = nothing to say
    const char *failed;         // the job wasn't taken up: what the configuration's trial is told. NULL = it was
} port_out_t;
// Asked before the wait (computer false, all memory free), and again after it.
port_out_t port_decide(const port_in_t *in);

// A mark in memory that survives a restart: one start with the console only.
typedef struct { uint32_t magic, mark, sum; } port_note_t;
void port_note_set(port_note_t *n);
bool port_note_take(port_note_t *n);    // true once after port_note_set(), also with anything else in the memory before

// ---------------------------------------------------------------- the serial port's lines

// A tool wants to flash: the 1200 baud touch (Arduino), or the order in which esptool moves DTR and RTS to reset a board into its
// loader: (0,1), (1,0), (0,0), within a second. Terminals move them too, but not like that.
typedef struct { uint32_t baud, at; bool dtr; uint8_t last, step; } port_lines_t;
bool port_lines(port_lines_t *l, bool dtr, bool rts, uint32_t now);

// ---------------------------------------------------------------- a computer that takes no more data

// Seen with other adapters of this kind: the computer stops asking for data while all looks well. Leaving the bus for a moment helps.
// One that does it again and again is left alone longer and longer.
typedef struct { uint32_t moved, last, limit; } port_stall_t;   // starts as 0
#define PORT_STALL_MS 1000
#define PORT_AWAY_MS 800                // off the bus
bool port_stall(port_stall_t *s, bool waiting, bool moved, uint32_t now);   // waiting: frames wait. True: leave the bus now

// ---------------------------------------------------------------- the console's text

// A ring of bytes, its size a power of two (the counters run over); the caller locks.
typedef struct { uint8_t *buf; size_t size, head, tail; } port_ring_t;      // head, tail: counters that only grow
size_t port_ring_put(port_ring_t *r, const uint8_t *p, size_t n);           // what fits
void port_ring_push(port_ring_t *r, const uint8_t *p, size_t n);            // all of it; the oldest text goes
size_t port_ring_get(port_ring_t *r, uint8_t *p, size_t n);
static inline size_t port_ring_count(const port_ring_t *r) { return r->head - r->tail; }
