// What ESP-IDF's VFS and its spinel code take from the rest of ESP-IDF, on top of fake_lane.h. For test_lane_vfs.c.
#pragma once
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <sys/select.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <unistd.h>
#ifdef __cplusplus
#include <cassert>
#include <cstdlib>
#include <cstring>
extern "C" {
#endif
#include "fake_lane.h"

// ---------------------------------------------------------------- newlib
#define _SYS_TYPES_FD_SET
struct _reent { int e; };
static inline struct _reent *__getreent(void) { static struct _reent r; return &r; }
#define __errno_r(r) errno
typedef int _lock_t;
#define _lock_acquire(l) ((void)(l))
#define _lock_release(l) ((void)(l))

// ----------------------------------------------------------------
#define MALLOC_CAP_DEFAULT 8
#define portTICK_PERIOD_MS 1
#define BIT(n) (1u << (n))
SemaphoreHandle_t xSemaphoreCreateBinary(void);
void vSemaphoreDelete(SemaphoreHandle_t s);
static inline BaseType_t xSemaphoreGiveFromISR(SemaphoreHandle_t s, BaseType_t *woken) { (void)woken; return xSemaphoreGive(s); }
static inline const char *esp_err_to_name(esp_err_t e) { (void)e; return "error"; }
void fake_log(char level, const char *format, ...);
#define ESP_LOGE(tag, ...) fake_log('E', __VA_ARGS__)
#define ESP_LOGW(tag, ...) fake_log('W', __VA_ARGS__)
#define ESP_LOGI(tag, ...) ((void)(tag))
#define ESP_LOGD(tag, ...) ((void)(tag))
void fake_fatal(const char *what);
#define ESP_ERROR_CHECK(x) do { if ((x) != ESP_OK) fake_fatal(#x); } while (0)
#define ESP_RETURN_ON_ERROR(x, tag, ...) do { esp_err_t e_ = (x); if (e_ != ESP_OK) { fake_log('E', __VA_ARGS__); return e_; } } while (0)
#define ESP_RETURN_ON_FALSE(x, e_, tag, ...) do { if (!(x)) { fake_log('E', __VA_ARGS__); return e_; } } while (0)
#define ESP_GOTO_ON_ERROR(x, to, tag, ...) do { ret = (x); if (ret != ESP_OK) { fake_log('E', __VA_ARGS__); goto to; } } while (0)

// ---------------------------------------------------------------- the UART that idles behind our device
typedef int uart_port_t, gpio_num_t;
typedef int esp_line_endings_t;
enum { ESP_LINE_ENDINGS_LF };
typedef struct { int baud_rate; } uart_config_t;
#define UART_PIN_NO_CHANGE (-1)
#define UART_HW_FIFO_LEN(n) 128
static inline esp_err_t uart_param_config(uart_port_t n, const uart_config_t *c) { (void)n; (void)c; return ESP_OK; }
static inline esp_err_t uart_set_pin(uart_port_t n, int a, int b, int c, int d) { (void)n; (void)a; (void)b; (void)c; (void)d; return ESP_OK; }
esp_err_t uart_driver_install(uart_port_t n, int rx, int tx, int q, void *h, int f);    // both count: a second install without a delete fails
esp_err_t uart_driver_delete(uart_port_t n);
static inline void uart_vfs_dev_use_driver(int n) { (void)n; }
static inline void uart_vfs_dev_port_set_rx_line_endings(int n, int m) { (void)n; (void)m; }
static inline void uart_vfs_dev_port_set_tx_line_endings(int n, int m) { (void)n; (void)m; }
void uart_vfs_dev_register(void);       // never: our device says that the path is there

#ifdef __cplusplus
}
#endif

// ---------------------------------------------------------------- what the file calls lead to: ESP-IDF's vfs.c instead of Linux
#ifdef FAKE_FILES
#ifdef __cplusplus
extern "C" {
#endif
int vfs_open(const char *path, int flags, ...);
int vfs_close(int fd);
ssize_t vfs_read(int fd, void *to, size_t n);
ssize_t vfs_write(int fd, const void *from, size_t n);
int vfs_access(const char *path, int mode);
int vfs_select(int n, fd_set *r, fd_set *w, fd_set *e, struct timeval *t);
#ifdef __cplusplus
}
#endif
#define open vfs_open
#define close vfs_close
#define read vfs_read
#define write vfs_write
#define access vfs_access
#define select vfs_select
#endif
