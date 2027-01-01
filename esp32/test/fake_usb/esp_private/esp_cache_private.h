#pragma once
#include "esp_err.h"
#define esp_cache_get_alignment(caps, out) (*(out) = 64, ESP_OK)
