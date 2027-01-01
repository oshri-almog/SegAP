// The log's memory: whole lines in a ring, the oldest fall out. Without ESP-IDF calls or locks: tested on a PC
// (test/test_core.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct { char *buf; size_t size, tail, used; uint64_t total; } log_ring_t;     // tail: the oldest line; total: bytes ever put in
// Whether a ring that survived a restart in memory holds whole lines from tail to used.
bool sg_log_ok(const log_ring_t *r);

#define LOG_TAG_MAX  16
#define LOG_TEXT_MAX 400

// Tag and text are cut at the lengths above, a character is never cut in the middle. level: 'E' 'W' 'I' 'D'.
void sg_log_put(log_ring_t *r, char level, const char *tag, int64_t uptime_ms, const char *text);

// The newest `lines` lines of a kind ("app", "radio", "usb"), oldest first. clock_ms: what to add to the uptime to get the
// time of day, 0 = the clock isn't set: then the uptime is shown. From alloc, NULL: another kind or no memory.
char *sg_log_text(const log_ring_t *r, const char *kind, int lines, int64_t clock_ms, void *(*alloc)(size_t));
// The lines after *cursor (0 = from the oldest), at most max bytes of text, whole lines; *cursor moves on. NULL: nothing new, or no memory.
char *sg_log_since(const log_ring_t *r, uint64_t *cursor, size_t max, int64_t clock_ms, void *(*alloc)(size_t));
// The end of a text, at most max bytes, beginning with a whole line.
char *sg_log_end(char *text, size_t max);
