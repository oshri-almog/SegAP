// A small FreeRTOS for the PC: tasks are coroutines that change only where they wait (rtos.c), a tick is a millisecond of the model.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include "esp_err.h"
typedef uint32_t TickType_t;
typedef int BaseType_t;
typedef unsigned UBaseType_t;
typedef int portMUX_TYPE;
typedef struct fake_task *TaskHandle_t;
typedef struct fake_sem *SemaphoreHandle_t;
typedef struct fake_queue *QueueHandle_t;
typedef struct fake_timer *TimerHandle_t;
#define portMUX_INITIALIZER_UNLOCKED 0
#define portMAX_DELAY 0xFFFFFFFFu
#define pdPASS 1
#define pdFAIL 0
#define pdTRUE 1
#define pdFALSE 0
#define pdMS_TO_TICKS(x) ((TickType_t)(x))
void fake_enter(void);
void fake_exit(void);
#define taskENTER_CRITICAL(l) ((void)(l), fake_enter())
#define taskEXIT_CRITICAL(l) ((void)(l), fake_exit())
#define portYIELD_FROM_ISR() ((void)0)
#define IRAM_ATTR
#include "timers.h"
