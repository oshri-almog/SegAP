#pragma once
#include "FreeRTOS.h"
TaskHandle_t xTaskGetCurrentTaskHandle(void);
TickType_t xTaskGetTickCount(void);
void vTaskDelay(TickType_t t);
uint32_t ulTaskNotifyTake(BaseType_t clear, TickType_t t);
void xTaskNotifyGive(TaskHandle_t h);
void vTaskNotifyGiveFromISR(TaskHandle_t h, BaseType_t *woken);
BaseType_t xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *h, int caps);
