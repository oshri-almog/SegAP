// What segap_usbport needs of ESP-IDF, for test_usbport.c and test_usbnet.c on a PC: one thread, a clock that only the test moves.
#pragma once
#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifndef ESP_OK
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_NO_MEM 0x101
#define ESP_ERR_INVALID_ARG 0x102
#define ESP_ERR_INVALID_STATE 0x103
#define ESP_ERR_INVALID_SIZE 0x104
#define ESP_ERR_NOT_FOUND 0x105
#define ESP_ERR_NOT_SUPPORTED 0x106
#define ESP_ERR_NOT_ALLOWED 0x10D
#endif
#define esp_err_to_name(e) ((e) == ESP_ERR_NO_MEM ? "ESP_ERR_NO_MEM" : "an error")
#define RTC_NOINIT_ATTR

extern int64_t fake_us;                 // the time
#define esp_timer_get_time() fake_us
#define esp_rom_delay_us(us) (void)(fake_us += (us))
extern int fake_heap;                   // allocations that still succeed, -1 = all
extern size_t fake_free;
#define MALLOC_CAP_SPIRAM 1
#define MALLOC_CAP_INTERNAL 2
#define MALLOC_CAP_DMA 4
#define MALLOC_CAP_8BIT 8
static inline bool fake_heap_ok(void) { return fake_heap < 0 || (fake_heap && fake_heap--); }
#define heap_caps_calloc(n, size, caps) (fake_heap_ok() ? calloc(n, size) : NULL)
#define heap_caps_malloc(n, caps) (fake_heap_ok() ? malloc(n) : NULL)
#define heap_caps_get_free_size(caps) fake_free

enum { ESP_RST_POWERON = 1, ESP_RST_SW = 3 };
typedef void (*shutdown_handler_t)(void);
int esp_reset_reason(void);
esp_err_t esp_register_shutdown_handler(shutdown_handler_t h);
#define GPIO_DRIVE_CAP_3 3
#define gpio_set_drive_capability(pin, cap) (void)0

// ---- FreeRTOS
typedef uint32_t TickType_t;
typedef int BaseType_t;
typedef void *TaskHandle_t;
typedef int portMUX_TYPE;
#define portMUX_INITIALIZER_UNLOCKED 0
#define portMAX_DELAY 0xFFFFFFFFu
#define pdPASS 1
#define pdTRUE 1
#define pdFALSE 0
#define pdMS_TO_TICKS(x) (x)
#define portENTER_CRITICAL_SAFE(l) assert(!(*(l))++)
#define portEXIT_CRITICAL_SAFE(l) assert(*(l) && !--*(l))
#define xPortInIsrContext() 0
extern TaskHandle_t fake_task;
extern void (*fake_wait)(TickType_t ticks);     // what happens while a task waits
#define xTaskGetCurrentTaskHandle() fake_task
#define vTaskDelay(t) fake_wait(t)
#define vTaskDeleteWithCaps(t) (void)(t)
BaseType_t xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *out, uint32_t caps);
typedef struct { int n, max; void *at[32]; } fake_queue_t, *QueueHandle_t, *SemaphoreHandle_t;
static inline QueueHandle_t xQueueCreateWithCaps(int max, size_t size, uint32_t caps) {
    (void)caps;
    assert(max <= 32 && size == sizeof(void *));
    QueueHandle_t q = fake_heap_ok() ? calloc(1, sizeof *q) : NULL;
    if (q) q->max = max;
    return q;
}
static inline int xQueueSend(QueueHandle_t q, const void *item, TickType_t t) { (void)t; if (q->n == q->max) return pdFALSE; q->at[q->n++] = *(void *const *)item; return pdTRUE; }
static inline int xQueuePeek(QueueHandle_t q, void *item, TickType_t t) { (void)t; if (!q->n) return pdFALSE; *(void **)item = q->at[0]; return pdTRUE; }
static inline int xQueueReceive(QueueHandle_t q, void *item, TickType_t t) {
    if (!xQueuePeek(q, item, t)) return pdFALSE;
    memmove(q->at, q->at + 1, (size_t)--q->n * sizeof *q->at);
    return pdTRUE;
}
#define uxQueueMessagesWaiting(q) (q)->n
#define xSemaphoreCreateBinary() (fake_heap_ok() ? (SemaphoreHandle_t)calloc(1, sizeof(fake_queue_t)) : NULL)
static inline int xSemaphoreGive(SemaphoreHandle_t s) { s->n = 1; return pdTRUE; }
static inline int xSemaphoreTake(SemaphoreHandle_t s, TickType_t t) { if (!s->n) fake_wait(t); int n = s->n; s->n = 0; return n; }

// ---- the PHY
typedef struct phy *usb_phy_handle_t;
typedef struct { int controller, target, otg_mode, otg_speed; } usb_phy_config_t;
enum { USB_PHY_CTRL_OTG, USB_PHY_TARGET_INT, USB_OTG_MODE_DEVICE, USB_PHY_SPEED_FULL };
esp_err_t usb_new_phy(const usb_phy_config_t *c, usb_phy_handle_t *out);
#define usb_del_phy(p) (void)(p)
typedef struct { bool dp_pu, dm_pu, dp_pd, dm_pd; } usb_wrap_pull_override_vals_t;
extern int USB_WRAP;
#define usb_wrap_ll_phy_enable_pull_override(hw, v) ((void)(hw), (void)(v))

// ---- for SegAP's public headers
typedef struct { uint32_t addr; } esp_ip4_addr_t;
typedef struct esp_netif_obj esp_netif_t;
typedef void *httpd_handle_t;
typedef struct httpd_uri httpd_uri_t;
typedef struct httpd_req httpd_req_t;
typedef enum { ESP_LOG_NONE, ESP_LOG_ERROR, ESP_LOG_WARN, ESP_LOG_INFO, ESP_LOG_DEBUG } esp_log_level_t;
