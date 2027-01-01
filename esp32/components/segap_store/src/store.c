// The SD card over SPI3 (package CARD; DESIGN 8.2). Only the task sg_store touches it.
#include <string.h>
#include "segap_int.h"

static esp_err_t none(segap_why_t *why) { return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "The SD card is not in this version"); }

// stub: CARD
esp_err_t segap_store_start(void) { return ESP_OK; }
void segap_store_state(segap_store_state_t *out) { memset(out, 0, sizeof *out); }
esp_err_t segap_store_line(const char *kind, const char *line) { return ESP_ERR_NOT_FOUND; }
esp_err_t segap_store_put(const char *path, const void *data, size_t n, segap_why_t *why) { return none(why); }
esp_err_t segap_store_read(const char *path, size_t at, void *buf, size_t *n, segap_why_t *why) { *n = 0; return none(why); }
cJSON *segap_store_list(const char *dir, int from, int max, segap_why_t *why) { none(why); return NULL; }
esp_err_t segap_store_delete(const char *path, segap_why_t *why) { return none(why); }
esp_err_t segap_store_format(segap_why_t *why) { return none(why); }
esp_err_t segap_store_eject(segap_why_t *why) { return none(why); }
void segap_store_mount(void) { }
