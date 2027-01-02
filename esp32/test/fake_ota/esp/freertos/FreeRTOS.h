// What update.c needs of FreeRTOS, in one thread: test_update.c has the functions.
#pragma once
#include <stdint.h>
#include "esp_err.h"
#define pdTRUE 1
#define pdMS_TO_TICKS(ms) ((uint32_t)(ms))
#define portMAX_DELAY 0xFFFFFFFFu
typedef uint32_t TickType_t;
typedef void *TaskHandle_t;
typedef void (*TaskFunction_t)(void *);
typedef struct fake_mutex *SemaphoreHandle_t;
SemaphoreHandle_t xSemaphoreCreateMutex(void);
int xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms);
void xSemaphoreGive(SemaphoreHandle_t s);
void vTaskDelay(uint32_t ms);
void vTaskDeleteWithCaps(TaskHandle_t t);
const char *esp_err_to_name(esp_err_t e);
