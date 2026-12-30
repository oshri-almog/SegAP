// When the root port is switched off and on. The USB library never retries a device that failed its first requests, and only
// a port cycle frees a device whose requests hang. Switching on again before everything is freed makes the library abort, so
// the order is fixed: off, all devices closed and freed, a pause, on. Plain C, tested on a PC (test/test_console.c).
#pragma once
#include <stdbool.h>
#include <stdint.h>

#define PORT_ANSWER_MS  3000    // a device normally answers its first requests within 0.6 s
#define PORT_PAUSE_MS   500     // the first pause; doubles up to PORT_PAUSE_MAX
#define PORT_PAUSE_MAX  32000
#define PORT_HEALTHY_MS 60000   // that long without trouble: the next pause is short again
#define PORT_STUCK_MS   10000

typedef enum { PORT_ON, PORT_FREEING, PORT_PAUSE } port_state_t;
typedef enum { PORT_NONE, PORT_SWITCH_OFF, PORT_SWITCH_ON } port_act_t;
typedef struct {
    port_state_t state;
    uint32_t since;             // start of the state
    uint32_t silent_since;      // a device is there that didn't finish its first requests; 0 = none
    uint32_t good_since, empty_since;   // 0 = not so now
    int tries;                  // cycles since the last good time
    bool silent;                // the last device didn't answer
    bool stuck;                 // the library doesn't free the devices
} port_cycle_t;

typedef struct {
    int devices;                // all the library knows, also those that failed
    int ready;                  // those that finished their first requests, hubs included
    int opened;                 // those our driver holds open
    int good;                   // those that work
    bool all_free;              // the library's "all free" since the last call
    bool wanted;                // a device needs the cycle
} port_input_t;

port_act_t port_cycle_step(port_cycle_t *p, const port_input_t *in, uint32_t now_ms);
void port_cycle_failed(port_cycle_t *p, uint32_t now_ms);   // switching on was refused and it was switched off again
