// What segap_gps/src/gps.c needs of FreeRTOS, for test_gps_task.c: one thread, and a clock that only waiting moves.
#pragma once
#include <stdint.h>
typedef uint32_t TickType_t;
typedef struct task *TaskHandle_t;
typedef struct sem *SemaphoreHandle_t;
#define pdTRUE 1
#define pdPASS 1
#define portMAX_DELAY 0xFFFFFFFFu
#define pdMS_TO_TICKS(ms) ((uint32_t)(ms))
SemaphoreHandle_t xSemaphoreCreateMutex(void);
int xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms);
void xSemaphoreGive(SemaphoreHandle_t s);
void xTaskNotifyGive(TaskHandle_t t);
uint32_t ulTaskNotifyTake(int clear, uint32_t ms);
int xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *out, int caps);
