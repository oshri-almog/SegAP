// A receiver that isn't there: the sentences of a short drive, for trying the whole way to the page, the boards and the server without
// hardware. Half a minute standing, three minutes around a circle of 400 m at 50 km/h, half a minute standing; one fix is far off.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define PLAY_SECONDS 240
bool gps_play(int second, int64_t utc_ms, char *out, size_t size);      // RMC, GSA, GSV, GGA; false: it is over
