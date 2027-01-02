// What segap_rcp_cp.c needs of ESP-IDF, for test_rcp.c
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#define CONFIG_ESP_HOSTED_DEFAULT_TASK_PRIORITY 21
typedef int esp_err_t;
enum { ESP_OK, ESP_FAIL, ESP_ERR_INVALID_STATE, ESP_ERR_NOT_SUPPORTED };
#define esp_err_to_name(e) ((e) ? "error" : "ok")
#define ESP_LOGI(t, ...) ((void)t)
#define ESP_LOGE(t, ...) ((void)t)
// FreeRTOS
typedef struct sem *SemaphoreHandle_t;
typedef struct stream *StreamBufferHandle_t;
typedef int BaseType_t;
#define pdTRUE 1
#define pdPASS 1
#define portMAX_DELAY 0xFFFFFFFFu
#define pdMS_TO_TICKS(x) (x)
typedef struct task *TaskHandle_t;
SemaphoreHandle_t xSemaphoreCreateBinary(void);
int xSemaphoreTake(SemaphoreHandle_t s, uint32_t ticks);
int xSemaphoreGive(SemaphoreHandle_t s);
StreamBufferHandle_t xStreamBufferCreate(size_t n, size_t trigger);
size_t xStreamBufferSpacesAvailable(StreamBufferHandle_t s);
size_t xStreamBufferSend(StreamBufferHandle_t s, const void *d, size_t n, uint32_t ticks);
size_t xStreamBufferReceive(StreamBufferHandle_t s, void *d, size_t n, uint32_t ticks);
int xTaskCreate(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *handle);
uint32_t uxTaskGetStackHighWaterMark(TaskHandle_t t);
void vTaskDelete(void *t);
// ESP-IDF
#define MALLOC_CAP_8BIT 4
uint32_t esp_get_free_heap_size(void);
size_t heap_caps_get_largest_free_block(int caps);
typedef struct { int max_fds; } esp_vfs_eventfd_config_t;
esp_err_t esp_vfs_eventfd_register(const esp_vfs_eventfd_config_t *c);
esp_err_t esp_coex_wifi_i154_enable(void);
void esp_coex_ieee802154_status_enable(void);
void esp_coex_ieee802154_status_disable(void);
esp_err_t esp_ieee802154_sleep(void);
// OpenThread
typedef struct otInstance otInstance;
typedef enum { OT_ERROR_NONE } otError;
typedef void (*esp_openthread_task_t)(void *);
enum { RADIO_MODE_NATIVE }; enum { HOST_CONNECTION_MODE_NONE = 9 };
typedef struct {
    struct { int radio_mode; } radio_config;
    struct { int host_connection_mode; } host_config;
    struct { const char *storage_partition_name; int netif_queue_size, task_queue_size; } port_config;
} esp_openthread_platform_config_t;
esp_err_t esp_openthread_init(const esp_openthread_platform_config_t *c);
bool esp_openthread_lock_acquire(uint32_t ticks);
void esp_openthread_lock_release(void);
void esp_openthread_ncp_app_init(otInstance *i);
otInstance *esp_openthread_get_instance(void);
esp_err_t esp_openthread_launch_mainloop(void);
esp_err_t esp_openthread_task_queue_post(esp_openthread_task_t fn, void *arg);
void otInstanceResetRadioStack(otInstance *i);
void otPlatUartReceived(const uint8_t *b, uint16_t n);
void otPlatUartSendDone(void);
