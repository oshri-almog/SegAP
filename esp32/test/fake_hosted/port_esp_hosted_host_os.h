// FreeRTOS and ESP-Hosted's table of system functions, as far as segap_net/src/hosted_fix.c uses them.
#pragma once
#include <stddef.h>
#include <stdint.h>
typedef void *TaskHandle_t;
TaskHandle_t xTaskGetCurrentTaskHandle(void);
void vTaskDelay(uint32_t ticks);
#define pdMS_TO_TICKS(ms) (ms)
#define HOSTED_BLOCK_MAX 0xFFFFFFFFu
typedef struct {
    void *(*_h_malloc)(size_t size);
    unsigned (*_h_usleep)(unsigned us);
    int (*_h_unlock_mutex)(void *mutex);
    int (*_h_lock_mutex)(void *mutex, int timeout_ms);
} hosted_osi_funcs_t;
extern hosted_osi_funcs_t g_hosted_osi_funcs;
