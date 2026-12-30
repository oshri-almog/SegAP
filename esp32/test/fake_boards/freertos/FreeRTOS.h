// What segap_usb/src/usb_boards.c needs of FreeRTOS, for test_usb_boards.c: one thread, and a clock that only waiting moves.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
typedef uint32_t TickType_t;
typedef int BaseType_t;
typedef void *TaskHandle_t;
typedef struct sem *SemaphoreHandle_t;
typedef struct ring *StreamBufferHandle_t;
typedef struct { int unused; } StaticStreamBuffer_t;
#define pdTRUE 1
#define pdPASS 1
#define portMAX_DELAY 0xFFFFFFFFu
#define pdMS_TO_TICKS(ms) ((uint32_t)(ms))
#define MALLOC_CAP_SPIRAM 0
SemaphoreHandle_t xSemaphoreCreateMutex(void);
BaseType_t xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms);
void xSemaphoreGive(SemaphoreHandle_t s);
StreamBufferHandle_t xStreamBufferCreateStatic(size_t size, size_t trigger, uint8_t *mem, StaticStreamBuffer_t *head);
size_t xStreamBufferSend(StreamBufferHandle_t r, const void *data, size_t n, uint32_t ms);
size_t xStreamBufferReceive(StreamBufferHandle_t r, void *data, size_t n, uint32_t ms);
void xTaskNotifyGive(TaskHandle_t t);
uint32_t ulTaskNotifyTake(int clear, uint32_t ms);
BaseType_t xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *out, int caps);
