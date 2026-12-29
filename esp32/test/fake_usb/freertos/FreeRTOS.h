#pragma once
#include <stdint.h>
typedef uint32_t TickType_t;
typedef int portMUX_TYPE;
#define portMUX_INITIALIZER_UNLOCKED 0
#define portMAX_DELAY 0xFFFFFFFFu
#define pdPASS 1
#define pdMS_TO_TICKS(x) (x)
#define taskENTER_CRITICAL(l) (void)(l)
#define taskEXIT_CRITICAL(l) (void)(l)
#define vTaskDelay(t) (void)(t)
#define xTaskCreate(f, name, stack, arg, prio, h) ((void)(f), pdPASS)
#define xTaskCreateWithCaps(f, name, stack, arg, prio, h, caps) ((void)(f), pdPASS)
