#pragma once
#include "esp_err.h"
#define ESP_RETURN_ON_ERROR(x, tag, ...) do { esp_err_t e_ = (x); if (e_ != ESP_OK) return e_; } while (0)
#define ESP_RETURN_ON_FALSE(a, e, tag, ...) do { if (!(a)) return e; } while (0)
#define ESP_GOTO_ON_ERROR(x, l, tag, ...) do { ret = (x); if (ret != ESP_OK) goto l; } while (0)
#define ESP_GOTO_ON_FALSE(a, e, l, tag, ...) do { if (!(a)) { ret = e; goto l; } } while (0)
