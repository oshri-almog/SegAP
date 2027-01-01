#pragma once
#include "FreeRTOS.h"
QueueHandle_t xQueueCreate(unsigned n, unsigned size);
void vQueueDelete(QueueHandle_t q);
BaseType_t xQueueSend(QueueHandle_t q, const void *item, TickType_t t);
BaseType_t xQueueReceive(QueueHandle_t q, void *item, TickType_t t);
UBaseType_t uxQueueMessagesWaiting(QueueHandle_t q);
