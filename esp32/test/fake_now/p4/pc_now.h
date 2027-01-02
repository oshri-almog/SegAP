// What segap_things and segap_espnow need of ESP-IDF, for their tests: one thread, and a clock that only waiting moves. The tests have the
// functions themselves.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include "esp_err.h"
typedef uint32_t TickType_t;
typedef struct pc_task *TaskHandle_t;
typedef struct pc_sem { bool mutex; int free; } *SemaphoreHandle_t;
#define pdTRUE 1
#define pdPASS 1
#define portMAX_DELAY 0xFFFFFFFFu
#define pdMS_TO_TICKS(ms) ((uint32_t)(ms))
#define MALLOC_CAP_SPIRAM 1
#define MALLOC_CAP_8BIT 2
#define MALLOC_CAP_INTERNAL 4
#define MALLOC_CAP_DMA 8
#define heap_caps_malloc(n, caps) malloc(n)
#define heap_caps_calloc(n, size, caps) calloc(n, size)
#define heap_caps_get_free_size(caps) 150000u
SemaphoreHandle_t xSemaphoreCreateMutex(void);
SemaphoreHandle_t xSemaphoreCreateBinary(void);
int xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms);
int xSemaphoreGive(SemaphoreHandle_t s);
void xTaskNotifyGive(TaskHandle_t t);
uint32_t ulTaskNotifyTake(int clear, uint32_t ms);
void vTaskDelay(uint32_t ms);
void vTaskDeleteWithCaps(TaskHandle_t t);
int xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *out, int caps);
int64_t esp_timer_get_time(void);
uint32_t esp_random(void);
const char *esp_err_to_name(esp_err_t e);

typedef int nvs_handle_t;
#define NVS_READONLY 0
#define NVS_READWRITE 1
#define ESP_ERR_NVS_NOT_FOUND 0x1102
esp_err_t nvs_open(const char *space, int mode, nvs_handle_t *h);
void nvs_close(nvs_handle_t h);
esp_err_t nvs_commit(nvs_handle_t h);
esp_err_t nvs_get_blob(nvs_handle_t h, const char *key, void *out, size_t *n);
esp_err_t nvs_set_blob(nvs_handle_t h, const char *key, const void *in, size_t n);
esp_err_t nvs_erase_key(nvs_handle_t h, const char *key);
esp_err_t nvs_get_u32(nvs_handle_t h, const char *key, uint32_t *v);
esp_err_t nvs_set_u32(nvs_handle_t h, const char *key, uint32_t v);
