#include "link.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/select.h>
#include "esp_crt_bundle.h"
#include "esp_timer.h"

#define WRITE_MS 30000

static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }

static void explain(esp_tls_t *tls, const char *name, char *why) {
    esp_tls_error_handle_t h = NULL;
    int code = 0, flags = 0;
    esp_err_t e = esp_tls_get_error_handle(tls, &h) == ESP_OK && h ? esp_tls_get_and_clear_last_error(h, &code, &flags) : ESP_FAIL;
    if (e == ESP_ERR_ESP_TLS_CANNOT_RESOLVE_HOSTNAME) snprintf(why, 160, "Can't find %.90s: DNS doesn't know it (yet)", name);
    else if (flags & MBEDTLS_X509_BADCERT_EXPIRED || flags & MBEDTLS_X509_BADCERT_FUTURE)
        snprintf(why, 160, "The certificate of %.80s is out of date, or the board's clock is wrong", name);
    else if (flags) snprintf(why, 160, "The certificate of %.80s could not be verified", name);
    else if (e == ESP_ERR_ESP_TLS_FAILED_CONNECT_TO_HOST || e == ESP_ERR_ESP_TLS_CONNECTION_TIMEOUT || e == ESP_ERR_ESP_TLS_SOCKET_SETOPT_FAILED ||
             e == ESP_ERR_ESP_TLS_CANNOT_CREATE_SOCKET) snprintf(why, 160, "Can't reach %.90s: no connection", name);
    else snprintf(why, 160, "The secure connection to %.80s failed (%s 0x%x)", name, esp_err_to_name(e), (unsigned)code);
}

bool ag_link_open(link_t *l, const char *name, esp_ip4_addr_t ip, uint16_t port, uint32_t timeout_ms, char *why) {
    char address[16];
    esp_tls_cfg_t cfg = { .common_name = name, .timeout_ms = timeout_ms, .crt_bundle_attach = esp_crt_bundle_attach, .addr_family = ESP_TLS_AF_INET };
    snprintf(address, sizeof address, IPSTR, IP2STR(&ip));
    const char *to = ip.addr ? address : name;
    l->fd = -1;
    l->tls = esp_tls_init();
    if (!l->tls) {
        snprintf(why, 160, "Not enough memory");
        return false;
    }
    if (esp_tls_conn_new_sync(to, strlen(to), port, &cfg, l->tls) != 1 || esp_tls_get_conn_sockfd(l->tls, &l->fd) != ESP_OK) {
        explain(l->tls, name, why);
        ag_link_close(l);
        return false;
    }
    fcntl(l->fd, F_SETFL, fcntl(l->fd, F_GETFL, 0) | O_NONBLOCK);
    return true;
}

static bool wait_fd(int fd, bool write, uint32_t ms) {
    fd_set s;
    FD_ZERO(&s);
    FD_SET(fd, &s);
    struct timeval t = { .tv_sec = ms / 1000, .tv_usec = ms % 1000 * 1000 };
    return select(fd + 1, write ? NULL : &s, write ? &s : NULL, NULL, &t) != 0;     // an error shows itself in the next read or write
}

bool ag_link_wait(link_t *l, uint32_t ms) { return esp_tls_get_bytes_avail(l->tls) > 0 || wait_fd(l->fd, false, ms); }

int ag_link_read(link_t *l, void *buf, size_t size) {
    ssize_t n = esp_tls_conn_read(l->tls, buf, size);
    if (n > 0) return n;
    return n == ESP_TLS_ERR_SSL_WANT_READ || n == ESP_TLS_ERR_SSL_WANT_WRITE ? 0 : -1;
}

bool ag_link_write(link_t *l, const void *data, size_t n) {
    const uint8_t *p = data;
    int64_t until = now_ms() + WRITE_MS;
    while (n) {
        ssize_t k = esp_tls_conn_write(l->tls, p, n);
        if (k > 0) { p += k; n -= k; }
        else if (k != ESP_TLS_ERR_SSL_WANT_READ && k != ESP_TLS_ERR_SSL_WANT_WRITE) return false;
        else if (now_ms() >= until) return false;
        else wait_fd(l->fd, k == ESP_TLS_ERR_SSL_WANT_WRITE, 200);
    }
    return true;
}

void ag_link_close(link_t *l) {
    if (l->tls) esp_tls_conn_destroy(l->tls);
    l->tls = NULL;
    l->fd = -1;
}

const char *ag_link_answer(link_t *l, http_t *h, uint8_t *buf, size_t size, uint32_t timeout_ms, const uint8_t **left, size_t *left_n) {
    int64_t until = now_ms() + timeout_ms;
    while (now_ms() < until) {
        if (!ag_link_wait(l, 200)) continue;
        int n = ag_link_read(l, buf, size);
        if (!n) continue;
        const uint8_t *in = buf;
        size_t rest = n > 0 ? n : 0;
        http_result_t r = n < 0 ? ag_http_end(h) : ag_http_feed(h, &in, &rest);
        if (r == HTTP_MORE) continue;
        if (r != HTTP_DONE) return n < 0 ? "The server closed the connection without an answer" : "The server's answer can't be read";
        if (left) { *left = in; *left_n = rest; }
        return NULL;
    }
    return "The server didn't answer in time";
}
