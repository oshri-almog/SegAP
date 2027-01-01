// What usb_dev.c needs of ESP-IDF and SegAP, for test_usb_dev.c on a PC.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "cJSON.h"
#include "esp_err.h"
typedef struct { uint32_t addr; } esp_ip4_addr_t;
typedef struct { char user[65], pass[129]; } segap_login_t;
#define SEGAP_USB_BOARDS 4
#define SEGAP_LOG_USB "usb"
#define SEGAP_WATCH_S 180
static inline int segap_watch_add(const char *task, uint32_t limit_s) { (void)task; (void)limit_s; return 0; }
static inline void segap_alive(int n) { (void)n; }
enum { ESP_LOG_ERROR = 1, ESP_LOG_WARN, ESP_LOG_INFO };
#define segap_log(level, tag, ...) do { char line_[400]; snprintf(line_, sizeof line_, __VA_ARGS__); (void)(level); if (getenv("SHOW")) printf("%7u %s\n", (unsigned)fake_now(), line_); } while (0)
uint32_t fake_now(void);
