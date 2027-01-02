// Between lane.c and lane_vfs.c
#pragma once
#include <stddef.h>
#include <stdint.h>

// Takes the channel's messages instead of segap_lane_read(). Called in ESP-Hosted's receiving task, which carries the Wi-Fi data too: copy and leave.
typedef void (*lane_sink_fn)(uint8_t kind, const uint8_t *body, size_t n);
void lane_sink(uint8_t channel, lane_sink_fn fn);
