#pragma once
#include <limits.h>
#include <stdbool.h>
#include <stddef.h>
#include <string.h>
#include <sys/types.h>
#include "esp_err.h"
typedef void *httpd_handle_t;
typedef enum { HTTP_DELETE, HTTP_GET, HTTP_HEAD, HTTP_POST, HTTP_PUT } httpd_method_t;
#define HTTP_ANY INT_MAX
#define HTTPD_SOCK_ERR_FAIL -1
#define HTTPD_SOCK_ERR_TIMEOUT -3
#define HTTPD_TYPE_JSON "application/json"
typedef struct { httpd_handle_t handle; int method; const char uri[513]; size_t content_len; void *aux, *user_ctx; } httpd_req_t;
typedef struct { const char *uri; int method; esp_err_t (*handler)(httpd_req_t *r); void *user_ctx; } httpd_uri_t;
typedef enum { HTTPD_404_NOT_FOUND, HTTPD_405_METHOD_NOT_ALLOWED } httpd_err_code_t;
typedef struct { unsigned task_priority; size_t stack_size; uint32_t task_caps; int max_uri_handlers, max_resp_headers; bool lru_purge_enable;
                 bool (*uri_match_fn)(const char *, const char *, size_t); } httpd_config_t;
#define HTTPD_DEFAULT_CONFIG() { 0 }
esp_err_t httpd_start(httpd_handle_t *h, const httpd_config_t *c);
esp_err_t httpd_register_uri_handler(httpd_handle_t h, const httpd_uri_t *u);
esp_err_t httpd_register_err_handler(httpd_handle_t h, httpd_err_code_t e, esp_err_t (*fn)(httpd_req_t *, httpd_err_code_t));
bool httpd_uri_match_wildcard(const char *t, const char *uri, size_t len);
int httpd_req_to_sockfd(httpd_req_t *r);
int httpd_req_recv(httpd_req_t *r, char *buf, size_t len);
size_t httpd_req_get_hdr_value_len(httpd_req_t *r, const char *name);
esp_err_t httpd_req_get_hdr_value_str(httpd_req_t *r, const char *name, char *buf, size_t size);
esp_err_t httpd_req_get_url_query_str(httpd_req_t *r, char *buf, size_t size);
esp_err_t httpd_query_key_value(const char *q, const char *key, char *val, size_t size);
esp_err_t httpd_resp_set_status(httpd_req_t *r, const char *s);
esp_err_t httpd_resp_set_type(httpd_req_t *r, const char *t);
esp_err_t httpd_resp_set_hdr(httpd_req_t *r, const char *k, const char *v);
esp_err_t httpd_resp_send(httpd_req_t *r, const char *buf, ssize_t len);
esp_err_t httpd_resp_send_chunk(httpd_req_t *r, const char *buf, ssize_t len);
static inline esp_err_t httpd_resp_sendstr(httpd_req_t *r, const char *s) { return httpd_resp_send(r, s, (ssize_t)strlen(s)); }
esp_err_t httpd_req_async_handler_begin(httpd_req_t *r, httpd_req_t **out);
esp_err_t httpd_req_async_handler_complete(httpd_req_t *r);
esp_err_t httpd_sess_trigger_close(httpd_handle_t h, int fd);
