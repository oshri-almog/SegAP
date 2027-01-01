// Firmware images the server hands over in pieces (node.blob.put, node.blob.drop), kept in PSRAM until one is uploaded to a
// unit (node.http with bodyBlob). From any task. Without ESP-IDF calls: tested on a PC (test/test_agent.c).
#pragma once
#include "cJSON.h"
#include "segap/core.h"

#define BLOBS           2
#define BLOB_SIZE_MAX   (8 * 1024 * 1024)
#define BLOB_PIECE_MAX  196608
#define BLOB_IDLE_MS    (15 * 60000)
#define BLOB_PSRAM      (12u << 20)     // a board with less doesn't announce the capability

// The answer's data; NULL: *e, why and perhaps *details. now_ms: the board's own clock.
cJSON *blob_put(const cJSON *args, int64_t now_ms, esp_err_t *e, segap_why_t *why, cJSON **details);
cJSON *blob_drop(const cJSON *args, esp_err_t *e, segap_why_t *why);
void blob_sweep(int64_t now_ms);        // drops what nobody used for 15 minutes
void blob_forget(void);                 // drops all: another server

// A complete image for an upload; it stays until blob_release(), also when it is dropped meanwhile.
typedef struct blob blob_t;
blob_t *blob_take(const char *id, segap_why_t *why);
void blob_release(blob_t *b);
// The next image that an upload has used, each once: for the SD card. NULL = none. blob_release() it.
blob_t *blob_next_used(void);
const uint8_t *blob_data(const blob_t *b, size_t *size, const char **sha256);
