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
// Only from PSRAM, and only when enough of it stays free for everything else; NULL otherwise.
void *ag_psram_alloc(size_t n);
size_t ag_psram_total(void);                        // bytes, 0 = the board has none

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
long ag_b64_size(const char *s);                       // what it decodes to; -1: not strictly base64
void ag_b64_decode(const char *s, uint8_t *out);       // only after ag_b64_size
void ag_sha1(const uint8_t *in, size_t n, uint8_t out[20]);        // for the WebSocket handshake only
typedef struct { uint32_t h[8]; uint64_t n; uint8_t rest[64]; } ag_sha256_t;
void ag_sha256_begin(ag_sha256_t *s);
void ag_sha256_add(ag_sha256_t *s, const void *data, size_t n);
void ag_sha256_end(ag_sha256_t *s, char hex[65]);      // lower case
bool ag_hex_ok(const char *s, size_t n);               // exactly n lower-case hex digits
bool ag_id_ok(const char *s, size_t max, const char *more);     // 1 to max letters, digits or characters of `more`
bool ag_serial_ok(const char *s, char out[13]);        // a HaLow board's serial number, with or without separators
bool ag_ipv4_parse(const char *s, uint8_t out[4]);     // canonical dotted form only
bool ag_host_ok(const char *s);                        // a full DNS name: letters, digits, dashes, at least one dot
