// What flash.c needs besides test/agent/shim: NVS with text entries, and one task that does everything itself.
#pragma once
#include "pc.h"
typedef void (*TaskFunction_t)(void *);
typedef struct { int unused; } StaticSemaphore_t;
#define MALLOC_CAP_INTERNAL 4
#define MALLOC_CAP_DMA 8
#define NVS_KEY_NAME_MAX_SIZE 16
#define NVS_NS_NAME_MAX_SIZE 16
#define ESP_ERR_NVS_INVALID_LENGTH 0x110c
#define ESP_ERR_NVS_NO_FREE_PAGES 0x110d
#define ESP_ERR_NVS_NEW_VERSION_FOUND 0x1110
static inline BaseType_t fake_take(SemaphoreHandle_t s, uint32_t ms) { (void)s; (void)ms; return pdTRUE; }
#define xSemaphoreTake fake_take
#undef xTaskCreateWithCaps
#define xTaskCreateWithCaps(fn, name, stack, arg, prio, out, caps) ((void)(caps), xTaskCreate(fn, name, stack, arg, prio, out))
void *heap_caps_malloc(size_t n, int caps);
TaskHandle_t xTaskGetCurrentTaskHandle(void);
SemaphoreHandle_t xSemaphoreCreateBinaryStatic(StaticSemaphore_t *s);
SemaphoreHandle_t xSemaphoreCreateBinary(void);
void vSemaphoreDelete(SemaphoreHandle_t s);
esp_err_t nvs_flash_init(void);
esp_err_t nvs_flash_erase(void);
esp_err_t nvs_erase_all(nvs_handle_t h);
esp_err_t nvs_get_str(nvs_handle_t h, const char *key, char *out, size_t *n);
esp_err_t nvs_set_str(nvs_handle_t h, const char *key, const char *value);
