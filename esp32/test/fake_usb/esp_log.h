// SHOW=1 prints what SegAP says, SHOW=2 the library's warnings, SHOW=3 everything
#pragma once
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include "esp_err.h"
uint32_t fake_now(void);
int fake_show(void);
typedef enum { ESP_LOG_NONE, ESP_LOG_ERROR, ESP_LOG_WARN, ESP_LOG_INFO, ESP_LOG_DEBUG, ESP_LOG_VERBOSE } esp_log_level_t;
#define SAY_(level, tag, ...) do { if (fake_show() >= (level)) { printf("%7u    %s: ", (unsigned)fake_now(), tag); printf(__VA_ARGS__); printf("\n"); } } while (0)
#define ESP_LOGE(tag, ...) SAY_(2, tag, __VA_ARGS__)
#define ESP_LOGW(tag, ...) SAY_(2, tag, __VA_ARGS__)
#define ESP_LOGI(tag, ...) SAY_(2, tag, __VA_ARGS__)
#define ESP_LOGD(tag, ...) SAY_(3, tag, __VA_ARGS__)
#define ESP_LOGV(tag, ...) SAY_(3, tag, __VA_ARGS__)
#define ESP_EARLY_LOGE ESP_LOGE
#define ESP_EARLY_LOGD ESP_LOGD
#define ESP_EARLY_LOGV ESP_LOGV
#define ESP_DRAM_LOGD ESP_LOGD
#define ESP_LOG_BUFFER_HEXDUMP(tag, b, n, l) ((void)(b), (void)(n))
