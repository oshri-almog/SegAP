// What store.c needs of FreeRTOS and ESP-IDF, for test_store.c: the task is a thread, but only one of task and test runs at a time, and
// time stands still except when both wait.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#define portMAX_DELAY 0xFFFFFFFFu
#define pdTRUE 1
#define pdPASS 1
#define pdMS_TO_TICKS(x) (x)
#define portTICK_PERIOD_MS 1
#define MALLOC_CAP_SPIRAM 1
#define MALLOC_CAP_8BIT 2
#define MALLOC_CAP_INTERNAL 4
#define MALLOC_CAP_DMA 8
#define MALLOC_CAP_DEFAULT 16
#define heap_caps_malloc_prefer(n, count, ...) malloc(n)
typedef uint32_t TickType_t;
typedef struct queue *QueueHandle_t, *SemaphoreHandle_t;
typedef struct thread *TaskHandle_t;
QueueHandle_t xQueueCreate(int n, size_t size);
int xQueueSend(QueueHandle_t q, const void *item, uint32_t ms);
int xQueueReceive(QueueHandle_t q, void *item, uint32_t ms);
SemaphoreHandle_t xSemaphoreCreateMutex(void);
SemaphoreHandle_t xSemaphoreCreateBinary(void);
int xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms);
int xSemaphoreGive(SemaphoreHandle_t s);
void vSemaphoreDelete(SemaphoreHandle_t s);
int xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *out, int caps);
void vTaskDeleteWithCaps(TaskHandle_t t);
size_t heap_caps_get_free_size(int caps);
int64_t esp_timer_get_time(void);
#if defined(__GLIBC__) && !__GLIBC_PREREQ(2, 38)
size_t strlcpy(char *to, const char *from, size_t size);
#endif
