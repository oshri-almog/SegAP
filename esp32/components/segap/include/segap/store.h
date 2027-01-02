// The SD card. Only the task sg_store touches it; nothing may depend on it.
#pragma once
#include "segap/core.h"
#ifdef __cplusplus
extern "C" {
#endif
esp_err_t segap_store_start(void);                                                          // [start], last of all
typedef enum { SEGAP_CARD_OFF, SEGAP_CARD_NONE, SEGAP_CARD_READY, SEGAP_CARD_UNREADABLE, SEGAP_CARD_EXFAT, SEGAP_CARD_FULL, SEGAP_CARD_READONLY, SEGAP_CARD_EJECTED } segap_card_t;
typedef struct { segap_card_t state; char name[16]; uint32_t total_mb, free_mb; char error[120]; } segap_store_state_t;
void segap_store_state(segap_store_state_t *out);                                           // [any]
// One line into today's file of a kind ("traffic", "track", "signals", "decoded"); dropped when the queue is full or there is no card. [any]
esp_err_t segap_store_line(const char *kind, const char *line);
// The first line of such a file names its columns: segap_store/src/store_rules.c.
// A whole file, relative to /segap: "[A-Za-z0-9._-]+/[A-Za-z0-9._-]+", no part begins with a dot. Written beside and renamed.
// [waits: 6 s and 1 s per 256 KB]
esp_err_t segap_store_put(const char *path, const void *data, size_t n, segap_why_t *why);
// n: room in buf, then what was read. Behind the end: ESP_OK with 0. [waits: 6 s]
esp_err_t segap_store_read(const char *path, size_t at, void *buf, size_t *n, segap_why_t *why);
// [{name, size, time}] by name, time in seconds since 1970 or null. dir "": the folders, with the number of their files. [waits: 6 s]
// Writes the log and the lines now instead of within 30 s: before a restart. Doesn't wait for it. [any]
void segap_store_flush(void);
cJSON *segap_store_list(const char *dir, int from, int max, segap_why_t *why);
esp_err_t segap_store_delete(const char *path, segap_why_t *why);                           // [waits: 6 s]
esp_err_t segap_store_format(segap_why_t *why);                                             // [waits: 60 s]
esp_err_t segap_store_eject(segap_why_t *why);  void segap_store_mount(void);               // [waits: 6 s]; [any]
#ifdef __cplusplus
}
#endif
