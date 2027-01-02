#pragma once
#include <stdint.h>
typedef int StaticSemaphore_t;
typedef int *SemaphoreHandle_t;
#define portMAX_DELAY 0xffffffffu
#define taskYIELD() ((void)0)
#define portYIELD() ((void)0)
#define vTaskDelay(t) ((void)(t))
static inline SemaphoreHandle_t xSemaphoreCreateMutexStatic(StaticSemaphore_t *s) { return s; }
static inline int xSemaphoreTake(SemaphoreHandle_t s, uint32_t t) { (void)s; (void)t; return 1; }
static inline int xSemaphoreGive(SemaphoreHandle_t s) { (void)s; return 1; }
