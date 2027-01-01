// The HTTP client, answered by test_usb_boards.c.
#pragma once
#include <stdbool.h>
#include "esp_err.h"
struct ifreq;
typedef struct http *esp_http_client_handle_t;
typedef enum { HTTP_METHOD_GET, HTTP_METHOD_POST } esp_http_client_method_t;
typedef struct { const char *url, *user_agent; int timeout_ms; struct ifreq *if_name; bool disable_auto_redirect; esp_http_client_method_t method; } esp_http_client_config_t;
esp_http_client_handle_t esp_http_client_init(const esp_http_client_config_t *c);
esp_err_t esp_http_client_set_header(esp_http_client_handle_t h, const char *key, const char *value);
esp_err_t esp_http_client_open(esp_http_client_handle_t h, int len);
int esp_http_client_write(esp_http_client_handle_t h, const char *d, int n);
int64_t esp_http_client_fetch_headers(esp_http_client_handle_t h);
int esp_http_client_get_status_code(esp_http_client_handle_t h);
int esp_http_client_read(esp_http_client_handle_t h, char *d, int n);
bool esp_http_client_is_complete_data_received(esp_http_client_handle_t h);
esp_err_t esp_http_client_close(esp_http_client_handle_t h);
esp_err_t esp_http_client_cleanup(esp_http_client_handle_t h);
