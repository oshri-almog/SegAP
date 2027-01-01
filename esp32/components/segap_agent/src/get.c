#include "get.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "link.h"
#include "segap_int.h"
#include "text.h"

#ifdef ESP_PLATFORM
#include "esp_timer.h"
static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }
#else
#include <time.h>
static int64_t now_ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000LL + t.tv_nsec / 1000000; }
#endif

#define URL_MAX  4096       // GitHub's redirects carry a long signature
#define BUF      4096

// "https://host/path?query" on port 443: the host, and where the path begins.
static bool split(const char *url, char host[128], const char **path) {
    if (strncasecmp(url, "https://", 8) || strlen(url) > URL_MAX) return false;
    url += 8;
    size_t n = strcspn(url, "/?#:@");
    if (n < 1 || n > 127 || url[n] != '/') return false;
    memcpy(host, url, n);
    host[n] = 0;
    *path = url + n;
    return ag_host_ok(host);
}

static bool once(const char *host, const char *path, const char *accept, http_t *h, int64_t until, segap_why_t *why) {
    link_t l;
    char text[160] = "Not enough memory", *req = ag_big_alloc(URL_MAX + 512);
    uint8_t *in = ag_big_alloc(BUF);
    int64_t left = until - now_ms();
    bool ok = false;
    if (left <= 0) strcpy(text, "It took too long");
    else if (req && in && ag_link_open(&l, host, (esp_ip4_addr_t){ 0 }, 443, left < 20000 ? left : 20000, text)) {
        int n = snprintf(req, URL_MAX + 512, "GET %s HTTP/1.1\r\nHost: %s\r\nConnection: close\r\nUser-Agent: segap-esp32/%s\r\nAccept: %s\r\n"
            "Accept-Encoding: identity\r\n\r\n", path, host, segap_ident()->version, accept);
        left = until - now_ms();
        const char *bad = ag_link_write(&l, req, n) ? ag_link_answer(&l, h, in, BUF, left > 0 ? left : 1, NULL, NULL) : "The connection was lost";
        if (bad) snprintf(text, sizeof text, "%.100s: %.50s", host, bad);
        ok = !bad;
        ag_link_close(&l);
    }
    free(req);
    free(in);
    if (!ok) segap_fail(why, ESP_ERR_TIMEOUT, "%s", text);
    return ok;
}

char *ag_get(const char *url, const char *accept, size_t max, uint32_t timeout_ms, int *status, size_t *n, segap_why_t *why) {
    int64_t until = now_ms() + timeout_ms;
    http_t *h = calloc(1, sizeof *h);
    char host[128], *next = strdup(url), *body = NULL;
    const char *path;
    *status = 0;
    segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
    for (int hop = 0; h && next; hop++) {
        if (hop == 6 || !split(next, host, &path)) {
            segap_fail(why, ESP_FAIL, "The address leads nowhere");
            break;
        }
        h->max_body = max;
        if (!once(host, path, accept, h, until, why)) break;
        bool moved = h->status == 301 || h->status == 302 || h->status == 303 || h->status == 307 || h->status == 308;
        if (!moved || !h->location) {
            *status = h->status;
            if (h->status == 200) {
                body = h->body ? h->body : calloc(1, 1);
                *n = h->body_n;
                h->body = NULL;
            }
            break;
        }
        char *to = h->location[0] == '/' ? malloc(strlen(h->location) + sizeof host + 8) : strdup(h->location);
        if (to && h->location[0] == '/') sprintf(to, "https://%s%s", host, h->location);
        free(next);
        next = to;
        ag_http_free(h);
    }
    free(next);
    if (h) ag_http_free(h);
    free(h);
    return body;
}
