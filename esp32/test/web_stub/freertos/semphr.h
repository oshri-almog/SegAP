#pragma once
#include "freertos/FreeRTOS.h"
typedef pthread_mutex_t *SemaphoreHandle_t;
SemaphoreHandle_t xSemaphoreCreateMutex(void);
#define xSemaphoreTake(s, t) pthread_mutex_lock(s)
#define xSemaphoreGive(s) pthread_mutex_unlock(s)
