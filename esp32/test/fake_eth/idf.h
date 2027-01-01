// What eth.c and SegAP's headers need of ESP-IDF, for test_eth.c on a PC. suites/eth.sh makes the headers' names, each of which
// includes this file.
#pragma once
#include <stdarg.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef int esp_err_t;
enum { ESP_OK = 0, ESP_FAIL = -1, ESP_ERR_NO_MEM = 0x101, ESP_ERR_INVALID_ARG, ESP_ERR_INVALID_STATE, ESP_ERR_TIMEOUT = 0x107 };
const char *esp_err_to_name(esp_err_t e);
typedef enum { ESP_LOG_NONE, ESP_LOG_ERROR, ESP_LOG_WARN, ESP_LOG_INFO } esp_log_level_t;
typedef struct { uint32_t addr; } esp_ip4_addr_t;
typedef struct esp_netif_obj esp_netif_t;
typedef struct httpd_req httpd_req_t;
typedef void *httpd_handle_t;
typedef struct httpd_uri httpd_uri_t;
int64_t esp_timer_get_time(void);

typedef uint32_t TickType_t;
typedef int portMUX_TYPE;
typedef void *TaskHandle_t, *SemaphoreHandle_t;
enum { eSetBits };
#define portMUX_INITIALIZER_UNLOCKED 0
#define portENTER_CRITICAL(l) (void)(l)
#define portEXIT_CRITICAL(l) (void)(l)
#define portMAX_DELAY 0xFFFFFFFFu
#define pdPASS 1
#define pdMS_TO_TICKS(x) ((TickType_t)(x))
#define MALLOC_CAP_SPIRAM 1
#define MALLOC_CAP_8BIT 2
#define MALLOC_CAP_INTERNAL 4
#define MALLOC_CAP_DMA 8
extern size_t fake_free;
#define heap_caps_get_free_size(caps) fake_free
#define xSemaphoreCreateBinary() ((SemaphoreHandle_t)1)
#define xSemaphoreGive(s) (void)(s)
#define xSemaphoreTake(s, t) (void)(s)
#define xTaskNotifyWait(a, b, c, d) ((void)(c), (void)(d))
void vTaskDelay(TickType_t t);
void fake_notify(uint32_t bits);
#define xTaskNotify(t, bits, how) fake_notify(bits)
int fake_task(void (*fn)(void *), TaskHandle_t *out);
#define xTaskCreateWithCaps(fn, name, stack, arg, prio, out, caps) fake_task(fn, out)
