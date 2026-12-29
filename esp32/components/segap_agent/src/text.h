// Small text helpers of the agent, without ESP-IDF calls: tested on a PC (test/test_agent.c).
// Everything the linker sees has a prefix (ag_, relay_, session_, ...): other components use the same plain words.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "cJSON.h"

// Memory for large buffers: PSRAM on the board. free() releases it.
void *ag_big_alloc(size_t n);
void *ag_big_realloc(void *p, size_t n);

// Overwrites a secret; the compiler can't leave it out.
void ag_wipe(void *p, size_t n);

// Bytes that aren't valid UTF-8 become '?': the server closes the connection for a frame with invalid ones.
void ag_utf8_clean(char *s);
bool ag_utf8_ok(const char *s, size_t n);
// Copies at most max bytes and never half a character. dst has room for max + 1.
void ag_clip(char *dst, const char *src, size_t max);
// Adds a string cut to max bytes; NULL or "" adds null (or nothing).
void ag_add_text(cJSON *o, const char *key, const char *s, size_t max);
void ag_add_text_opt(cJSON *o, const char *key, const char *s, size_t max);
void ag_add_int(cJSON *o, const char *key, double v, bool known);     // null when not known

// Whether a text nests no deeper than max: cJSON parses by recursion, on the stack.
bool ag_json_depth_ok(const char *s, size_t n, int max);
cJSON *ag_json_parse(const char *s, size_t n);         // NULL: not JSON, too deep, or not an object
const char *ag_json_str(const cJSON *o, const char *key);  // "" when missing or no string

size_t ag_b64_encode(const uint8_t *in, size_t n, char *out);      // out: 4 * ((n + 2) / 3) + 1
void ag_sha1(const uint8_t *in, size_t n, uint8_t out[20]);        // for the WebSocket handshake only
bool ag_ipv4_parse(const char *s, uint8_t out[4]);     // canonical dotted form only
bool ag_host_ok(const char *s);                        // a full DNS name: letters, digits, dashes, at least one dot
