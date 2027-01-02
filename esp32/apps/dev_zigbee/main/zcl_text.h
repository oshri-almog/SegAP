// What a Zigbee device answers, as text. Plain C for hostile input, tested on a PC (test/test_lane_vfs.c's neighbour test_zcl_text.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// The value of a ZCL type at p, of which n bytes are there. Returns how many it takes, -1: not complete, or a type that isn't known.
// size: at least 8; what doesn't fit in out is cut.
int zcl_value(uint8_t type, const uint8_t *p, size_t n, char *out, size_t size);

// The records of a "read attributes response" (report: of "report attributes", which have no status), one call each.
// status: 0 or ZCL's error, then type and text are empty. Returns false when the message ends in the middle of one.
typedef void (*zcl_attr_fn)(uint16_t attr, uint8_t status, uint8_t type, const char *text, void *arg);
bool zcl_attrs(const uint8_t *p, size_t n, bool report, zcl_attr_fn fn, void *arg);

const char *zcl_cluster(uint16_t id);       // "on/off", "" = not in the list
const char *zcl_status(uint8_t status);     // "unsupported attribute", "" = not in the list
