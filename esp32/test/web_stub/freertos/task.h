#pragma once
#include "freertos/FreeRTOS.h"
typedef const char *TaskHandle_t;
static inline TaskHandle_t xTaskGetHandle(const char *name) { return name[0] == 'h' ? NULL : name; }
#define uxTaskGetStackHighWaterMark(t) ((void)(t), 1234)
