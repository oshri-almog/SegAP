#pragma once
#include <assert.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
typedef int esp_err_t;
enum { ESP_OK = 0, ESP_FAIL = -1, ESP_ERR_NO_MEM = 0x101, ESP_ERR_INVALID_ARG, ESP_ERR_INVALID_STATE, ESP_ERR_INVALID_SIZE, ESP_ERR_NOT_FOUND, ESP_ERR_NOT_SUPPORTED,
       ESP_ERR_TIMEOUT, ESP_ERR_INVALID_RESPONSE, ESP_ERR_INVALID_CRC, ESP_ERR_INVALID_VERSION, ESP_ERR_INVALID_MAC, ESP_ERR_NOT_FINISHED, ESP_ERR_NOT_ALLOWED };
static inline const char *esp_err_to_name(esp_err_t e) { static char t[12]; snprintf(t, sizeof t, "0x%x", e); return t; }
#define ESP_ERROR_CHECK(x) do { esp_err_t e_ = (x); if (e_ != ESP_OK) { printf("ESP_ERROR_CHECK 0x%x: %s:%d %s\n", e_, __FILE__, __LINE__, #x); fflush(stdout); abort(); } } while (0)
#define unlikely(x) (x)
#define likely(x) (x)
#ifndef __containerof
#define __containerof(p, t, m) ((t *)((char *)(p) - offsetof(t, m)))
#endif
