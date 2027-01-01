// What the agent does with a HaLow board over its USB console (usb.pair), and what it notices about the boards. Only the
// contract's functions and cJSON: tested on a PC (test/test_agent.c).
#pragma once
#include "cJSON.h"
#include "segap/core.h"

#define PAIR_MIN_TIMEOUT 30000      // four conversations with the board

// usb.pair: pairs the board with the server's key and gives it new passwords. The data, or NULL with *e and why. The data
// holds passwords. Waits up to about 30 s; one at a time.
cJSON *boards_pair(const cJSON *args, uint32_t timeout_ms, uint32_t left_ms, esp_err_t *e, segap_why_t *why);

// A new password whose answer was lost is kept aside: once a board refuses the stored login, that one is tried. Often.
void boards_try_pending(void);

// Sees when SegAP has switched a board's USB mode, or somebody at this board gave it a new password, and the board is back:
// the data of the event rc32.config.changed, else NULL.
// Every second or so, in one task.
cJSON *boards_switched(int64_t now_ms);
