#pragma once
#include <stdint.h>
typedef uint32_t TickType_t;
typedef void *TaskHandle_t;
typedef struct sem { int taken; } StaticSemaphore_t, *SemaphoreHandle_t;
#define pdTRUE 1
#define pdPASS 1
#define portMAX_DELAY 0xFFFFFFFFu
#define pdMS_TO_TICKS(ms) ((uint32_t)(ms))
SemaphoreHandle_t xSemaphoreCreateMutexStatic(StaticSemaphore_t *s);
int xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms);
void xSemaphoreGive(SemaphoreHandle_t s);
void xTaskNotifyGive(TaskHandle_t t);
uint32_t ulTaskNotifyTake(int clear, uint32_t ms);
int xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *out, int caps);
