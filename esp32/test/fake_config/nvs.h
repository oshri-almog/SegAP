#pragma once
#include <stddef.h>
#include "esp_err.h"
typedef int nvs_handle_t;
enum { NVS_READONLY, NVS_READWRITE };
esp_err_t nvs_open(const char *space, int mode, nvs_handle_t *h);
void nvs_close(nvs_handle_t h);
esp_err_t nvs_commit(nvs_handle_t h);
esp_err_t nvs_erase_key(nvs_handle_t h, const char *key);
esp_err_t nvs_get_blob(nvs_handle_t h, const char *key, void *out, size_t *n);
esp_err_t nvs_set_blob(nvs_handle_t h, const char *key, const void *in, size_t n);
