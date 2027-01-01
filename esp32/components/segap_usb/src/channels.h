// Who gets one of the USB controllers' channels (16 on the high-speed port, 8 on the main one), DESIGN 3.6 and 9.2 (package USBD). Each
// device holds one for its requests, a hub another one. What is given out here: two for a network, two for a console while somebody talks
// on it, one for what an adapter reports about its cable. Plain C, tested on a PC (test/test_ecm.c).
#pragma once
#include <stdbool.h>

typedef struct {            // one port
    int free;               // channels nobody has
    bool notice;            // an adapter's cable notice has one
    bool console_idle;      // a console still has two, and nobody talks on it
    bool talk;              // a conversation runs on another device
} ch_port_t;

typedef enum {
    CH_TAKE,
    CH_BACK_NOTICE,         // take the notice's back first, then ask again
    CH_BACK_CONSOLE,        // the same with the idle console's
    CH_WAIT,                // others need them all. Not a fault of the device that asks
} ch_answer_t;

ch_answer_t ch_network(const ch_port_t *p);
ch_answer_t ch_console(const ch_port_t *p);     // one conversation at a time per port
bool ch_notice(const ch_port_t *p, bool somebody_waits);    // it may take one: only when one more stays free, for a device that comes
ch_answer_t ch_newcomer(const ch_port_t *p);    // a device failed to come up, perhaps because it got no channel for its requests
