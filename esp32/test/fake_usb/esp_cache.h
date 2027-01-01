#pragma once
#include "esp_err.h"
#define ESP_CACHE_MSYNC_FLAG_DIR_M2C 1
#define ESP_CACHE_MSYNC_FLAG_DIR_C2M 2
#define ESP_CACHE_MSYNC_FLAG_UNALIGNED 4
#define esp_cache_msync(p, n, f) ((void)(p), (void)(n), (void)(f), ESP_OK)
