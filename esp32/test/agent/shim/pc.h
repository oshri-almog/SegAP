// What agent.c needs of FreeRTOS and ESP-IDF, on threads. Time runs SPEED times faster than the clock on the wall.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include "esp_err.h"

#define SPEED 50
#define pdMS_TO_TICKS(ms) ((uint32_t)(ms))
#define pdTRUE 1
#define pdPASS 1
#define portMAX_DELAY 0xFFFFFFFFu
#define MALLOC_CAP_SPIRAM 1
#define MALLOC_CAP_8BIT 2
typedef int BaseType_t;
typedef struct pc_task *TaskHandle_t;
typedef struct pc_queue *QueueHandle_t;
typedef QueueHandle_t SemaphoreHandle_t;

BaseType_t xTaskCreate(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *out);
#define xTaskCreateWithCaps(fn, name, stack, arg, prio, out, caps) xTaskCreate(fn, name, stack, arg, prio, out)
void vTaskDeleteWithCaps(TaskHandle_t t);
void vTaskDelay(uint32_t ms);
void xTaskNotifyGive(TaskHandle_t t);
uint32_t ulTaskNotifyTake(int clear, uint32_t ms);

QueueHandle_t xQueueCreate(int n, size_t size);
BaseType_t xQueueSend(QueueHandle_t q, const void *item, uint32_t ms);
BaseType_t xQueueReceive(QueueHandle_t q, void *item, uint32_t ms);
SemaphoreHandle_t xSemaphoreCreateMutex(void);
void xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms);
void xSemaphoreGive(SemaphoreHandle_t s);

int64_t esp_timer_get_time(void);
uint32_t esp_random(void);
void esp_fill_random(void *p, size_t n);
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
