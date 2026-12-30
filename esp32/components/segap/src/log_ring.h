// The log's memory: whole lines in a ring, the oldest fall out. Without ESP-IDF calls or locks: tested on a PC
// (test/test_core.c).
#pragma once
#include <stddef.h>
#include <stdint.h>

typedef struct { char *buf; size_t size, tail, used; } log_ring_t;     // tail: the oldest line

#define LOG_TAG_MAX  16
#define LOG_TEXT_MAX 400

// Tag and text are cut at the lengths above, a character is never cut in the middle. level: 'E' 'W' 'I' 'D'.
void sg_log_put(log_ring_t *r, char level, const char *tag, int64_t uptime_ms, const char *text);

// The newest `lines` lines of a kind ("app", "radio", "usb"), oldest first. clock_ms: what to add to the uptime to get the
// time of day, 0 = the clock isn't set: then the uptime is shown. From alloc, NULL: another kind or no memory.
char *sg_log_text(const log_ring_t *r, const char *kind, int lines, int64_t clock_ms, void *(*alloc)(size_t));
