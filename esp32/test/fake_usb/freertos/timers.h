#pragma once
#include "FreeRTOS.h"
TimerHandle_t xTimerCreate(const char *name, TickType_t period, BaseType_t again, void *id, void (*fn)(TimerHandle_t));
BaseType_t xTimerStart(TimerHandle_t t, TickType_t wait);
BaseType_t xTimerStop(TimerHandle_t t, TickType_t wait);
BaseType_t xTimerReset(TimerHandle_t t, TickType_t wait);
BaseType_t xTimerDelete(TimerHandle_t t, TickType_t wait);
BaseType_t xTimerChangePeriod(TimerHandle_t t, TickType_t period, TickType_t wait);
BaseType_t xTimerIsTimerActive(TimerHandle_t t);
void vTimerSetReloadMode(TimerHandle_t t, BaseType_t again);
