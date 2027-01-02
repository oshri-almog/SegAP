// The parts of ESP-IDF and ESP-Hosted that segap_radio.c uses; test_radio.c plays them
#pragma once
#include <inttypes.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef int esp_err_t;
enum { ESP_OK, ESP_FAIL = -1, ESP_ERR_INVALID_ARG = 0x102, ESP_ERR_NVS_NOT_FOUND = 0x1102 };
const char *esp_err_to_name(esp_err_t e);

void say(const char *tag, const char *fmt, ...);
#define ESP_LOGE(tag, ...) say(tag, __VA_ARGS__)
#define ESP_LOGW ESP_LOGE
#define ESP_LOGI ESP_LOGE
#define ESP_LOGD ESP_LOGE

int64_t esp_timer_get_time(void);
void gpio_set_level(int pin, int level);
enum { taskSCHEDULER_NOT_STARTED = 1, taskSCHEDULER_RUNNING };
int xTaskGetSchedulerState(void);
#define MALLOC_CAP_INTERNAL 0
#define MALLOC_CAP_8BIT 0
static inline void *heap_caps_malloc(size_t n, int caps) { (void)caps; return malloc(n); }

typedef int portMUX_TYPE;
#define portMUX_INITIALIZER_UNLOCKED 0
#define taskENTER_CRITICAL(m) ((void)++*(m))
#define taskEXIT_CRITICAL(m) ((void)--*(m))

#define ESP_PARTITION_TYPE_DATA 1
typedef struct { uint32_t size; } esp_partition_t;
const esp_partition_t *esp_partition_find_first(int type, int subtype, const char *name);
esp_err_t esp_partition_read(const esp_partition_t *p, size_t at, void *to, size_t n);

enum { NVS_READWRITE = 1 };
typedef uint32_t nvs_handle_t;
esp_err_t nvs_open(const char *space, int mode, nvs_handle_t *h);
esp_err_t nvs_get_blob(nvs_handle_t h, const char *key, void *to, size_t *n);
esp_err_t nvs_set_blob(nvs_handle_t h, const char *key, const void *from, size_t n);
esp_err_t nvs_commit(nvs_handle_t h);
void nvs_close(nvs_handle_t h);

typedef struct { uint32_t n; } mbedtls_sha256_context;      // not the real sum: the test makes the same one
static inline void mbedtls_sha256_init(mbedtls_sha256_context *c) { c->n = 1; }
static inline void mbedtls_sha256_starts(mbedtls_sha256_context *c, int is224) { (void)c; (void)is224; }
static inline void mbedtls_sha256_update(mbedtls_sha256_context *c, const uint8_t *p, size_t n) { while (n--) c->n = c->n * 31 + *p++; }
static inline void mbedtls_sha256_finish(mbedtls_sha256_context *c, uint8_t out[32]) { memset(out, 0x5A, 32); memcpy(out, &c->n, 4); }
static inline void mbedtls_sha256_free(mbedtls_sha256_context *c) { (void)c; }

typedef struct { uint32_t major1, minor1, patch1; } esp_hosted_coprocessor_fwver_t;
int esp_hosted_init(void);
int esp_hosted_connect_to_slave(void);
int esp_hosted_get_coprocessor_fwversion(esp_hosted_coprocessor_fwver_t *v);
esp_err_t esp_hosted_slave_ota_begin(void);
esp_err_t esp_hosted_slave_ota_write(uint8_t *d, uint32_t n);
esp_err_t esp_hosted_slave_ota_end(void);
esp_err_t esp_hosted_slave_ota_activate(void);
