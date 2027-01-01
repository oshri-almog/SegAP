// Reports made while the server can't be reached, sent as tel.batch afterwards. In memory: the flash is too precious; card.h keeps them on an SD card too. At most
// one per 5 minutes (the newest), 24 hours, 2 MB; the oldest go first. For one task. Tested on a PC (test/test_agent.c).
#pragma once
#include <stddef.h>
#include <stdint.h>

#define TELBUF_WINDOW_MS (5 * 60000)
#define TELBUF_ITEMS     288
#define TELBUF_BYTES     (2 * 1024 * 1024)
#define TELBUF_BATCH     (128 * 1024)       // per message, so that requests get their turn in between

void telbuf_add(char *report, int64_t time_ms);     // takes the text; time_ms: the one in it
int telbuf_count(void);
// The message with the oldest reports and how many they are; NULL = none waits. free() it. They stay until telbuf_sent().
char *telbuf_batch(int64_t time_ms, int *n);
void telbuf_windows(int64_t *out, int n);            // of the oldest n
void telbuf_sent(int n);
void telbuf_clear(void);
