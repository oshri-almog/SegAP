#pragma once
#include <stdbool.h>
#include "esp_err.h"
#define ESP_INTR_FLAG_LEVEL1 2
#define ESP_INTR_FLAG_LOWMED 14
#define ESP_INTR_FLAG_INTRDISABLED 2048
#define ESP_INTR_FLAG_IRAM 1024
typedef struct fake_intr *intr_handle_t;
esp_err_t esp_intr_alloc(int irq, int flags, void (*fn)(void *), void *arg, intr_handle_t *out);
esp_err_t esp_intr_free(intr_handle_t h);
esp_err_t esp_intr_enable(intr_handle_t h);
esp_err_t esp_intr_disable(intr_handle_t h);
