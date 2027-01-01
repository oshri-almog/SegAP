#pragma once
#include "freertos/FreeRTOS.h"
typedef struct queue *QueueHandle_t;
QueueHandle_t xQueueCreate(int n, size_t size);
int xQueueSend(QueueHandle_t q, const void *item, TickType_t t);
int xQueueReceive(QueueHandle_t q, void *item, TickType_t t);
