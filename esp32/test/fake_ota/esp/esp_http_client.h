// A download that test_update.c serves from memory.
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"
typedef struct fake_http *esp_http_client_handle_t;
typedef struct { const char *url, *user_agent; int (*crt_bundle_attach)(void *); int timeout_ms, buffer_size, buffer_size_tx; bool disable_auto_redirect; } esp_http_client_config_t;
esp_http_client_handle_t esp_http_client_init(const esp_http_client_config_t *c);
esp_err_t esp_http_client_open(esp_http_client_handle_t c, int n);
int64_t esp_http_client_fetch_headers(esp_http_client_handle_t c);
int esp_http_client_get_status_code(esp_http_client_handle_t c);
esp_err_t esp_http_client_set_redirection(esp_http_client_handle_t c);
esp_err_t esp_http_client_close(esp_http_client_handle_t c);
int esp_http_client_read(esp_http_client_handle_t c, char *buf, int n);
bool esp_http_client_is_complete_data_received(esp_http_client_handle_t c);
esp_err_t esp_http_client_cleanup(esp_http_client_handle_t c);
