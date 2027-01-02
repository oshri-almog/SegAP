// What both ends of the lane use of ESP-IDF and ESP-Hosted. rtos.c: tasks as coroutines and a clock that jumps to the next thing to do;
// test_lane.c: the wire between the chips, the radio's life.
#pragma once
#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef int esp_err_t;
enum { ESP_OK, ESP_FAIL = -1, ESP_ERR_NO_MEM = 0x101, ESP_ERR_INVALID_ARG, ESP_ERR_INVALID_STATE, ESP_ERR_INVALID_SIZE, ESP_ERR_NOT_FOUND, ESP_ERR_NOT_SUPPORTED,
    ESP_ERR_TIMEOUT };
enum { ESP_LOG_ERROR, ESP_LOG_WARN, ESP_LOG_INFO };
size_t strlcpy(char *to, const char *from, size_t size);
int64_t esp_timer_get_time(void);

#define MALLOC_CAP_SPIRAM 1
#define MALLOC_CAP_8BIT 2
#define MALLOC_CAP_INTERNAL 4
static inline void *heap_caps_malloc(size_t n, int caps) { (void)caps; return malloc(n); }
static inline void *heap_caps_calloc(size_t k, size_t n, int caps) { (void)caps; return calloc(k, n); }
size_t heap_caps_get_largest_free_block(int caps);
uint32_t esp_get_free_heap_size(void);
uint32_t esp_get_minimum_free_heap_size(void);
typedef struct { uint16_t revision; } esp_chip_info_t;
void esp_chip_info(esp_chip_info_t *c);
esp_err_t esp_flash_get_size(void *chip, uint32_t *size);
typedef int wifi_second_chan_t;
esp_err_t esp_wifi_get_channel(uint8_t *ch, wifi_second_chan_t *second);
#define ESP_IDF_VERSION_MAJOR 5
#define ESP_IDF_VERSION_MINOR 5
#define ESP_IDF_VERSION_PATCH 5
#define CONFIG_ESP_HOSTED_DEFAULT_TASK_PRIORITY 21

// ---------------------------------------------------------------- FreeRTOS, 1000 ticks a second
typedef int BaseType_t;
typedef uint32_t TickType_t;
#define pdTRUE 1
#define pdFALSE 0
#define pdPASS 1
#define portMAX_DELAY UINT32_MAX
#define pdMS_TO_TICKS(ms) ((TickType_t)(ms))
typedef int portMUX_TYPE;
#define portMUX_INITIALIZER_UNLOCKED 0
void fake_critical(portMUX_TYPE *m, int by);        // nobody waits in there
#define taskENTER_CRITICAL(m) fake_critical(m, 1)
#define taskEXIT_CRITICAL(m) fake_critical(m, -1)
typedef struct fake_sem { int count; } StaticSemaphore_t, *SemaphoreHandle_t;
typedef struct fake_queue *QueueHandle_t;
typedef struct fake_box { uint8_t *storage; size_t room, used; int n; struct { void *d; size_t n; } m[2048]; } StaticMessageBuffer_t, *MessageBufferHandle_t;
BaseType_t xTaskCreate(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, void *out);
BaseType_t xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, void *out, int caps);
void vTaskDelay(TickType_t t);
SemaphoreHandle_t xSemaphoreCreateMutex(void);
SemaphoreHandle_t xSemaphoreCreateMutexStatic(StaticSemaphore_t *s);
SemaphoreHandle_t xSemaphoreCreateBinaryStatic(StaticSemaphore_t *s);
BaseType_t xSemaphoreTake(SemaphoreHandle_t s, TickType_t t);
BaseType_t xSemaphoreGive(SemaphoreHandle_t s);
QueueHandle_t xQueueCreate(unsigned n, unsigned size);
BaseType_t xQueueSend(QueueHandle_t q, const void *item, TickType_t t);
BaseType_t xQueueReceive(QueueHandle_t q, void *item, TickType_t t);
MessageBufferHandle_t xMessageBufferCreate(size_t room);
MessageBufferHandle_t xMessageBufferCreateStatic(size_t room, uint8_t *storage, StaticMessageBuffer_t *b);
size_t xMessageBufferSend(MessageBufferHandle_t b, const void *d, size_t n, TickType_t t);
size_t xMessageBufferReceive(MessageBufferHandle_t b, void *d, size_t n, TickType_t t);
int fake_tasks(const char *name);       // how many of that name there are

// ---------------------------------------------------------------- ESP-Hosted, the ESP32-P4's side
enum { ESP_HCI_IF = 4 };
#define H_BUFF_NO_ZEROCOPY 0
uint8_t is_transport_tx_ready(void);
int esp_hosted_tx(uint8_t type, uint8_t num, uint8_t *data, uint16_t len, uint8_t zcopy, uint8_t *owner, void (*release)(void *), uint8_t flags);

// ---------------------------------------------------------------- ESP-Hosted, the radio's side (interface.h)
typedef struct { uint8_t if_type, if_num; uint8_t *payload; uint16_t payload_len; } interface_buffer_handle_t;
typedef struct { int state; } interface_handle_t;
typedef struct { int32_t (*write)(interface_handle_t *h, interface_buffer_handle_t *b); } if_ops_t;
typedef struct { if_ops_t *if_ops; } interface_context_t;
