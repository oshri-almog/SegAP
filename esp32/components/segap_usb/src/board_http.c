#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <net/if.h>
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "mbedtls/base64.h"
#include "usb_int.h"

#define BODY_MAX (256 * 1024)

static char *read_body(esp_http_client_handle_t c, size_t *n) {
    size_t cap = 16 * 1024, len = 0;
    char *b = heap_caps_malloc(cap, MALLOC_CAP_SPIRAM);
    int got = 0;
    uint32_t t0 = usb_ms();
    for (;;) {
        size_t want = cap - 1 - len < 2048 ? cap - 1 - len : 2048;
        if (!b || usb_ms() - t0 > 10000 || (got = esp_http_client_read(c, b + len, (int)want)) <= 0) break;
        len += (size_t)got;
        if (len + 1 < cap) continue;
        char *more = cap < BODY_MAX ? heap_caps_realloc(b, cap * 2, MALLOC_CAP_SPIRAM) : NULL;
        if (!more) { free(b); return NULL; }
        b = more;
        cap *= 2;
    }
    if (!b || got < 0 || !esp_http_client_is_complete_data_received(c)) { free(b); return NULL; }
    b[len] = 0;
    *n = len;
    return b;
}

static bool authorize(esp_http_client_handle_t c, const segap_login_t *l) {
    char plain[sizeof l->user + sizeof l->pass], head[8 + 4 * sizeof plain / 3 + 8] = "Basic ";
    int n = snprintf(plain, sizeof plain, "%s:%s", l->user, l->pass);
    size_t out = 0;
    bool ok = mbedtls_base64_encode((unsigned char *)head + 6, sizeof head - 6, &out, (const unsigned char *)plain, (size_t)n) == 0 &&
              esp_http_client_set_header(c, "Authorization", head) == ESP_OK;
    usb_wipe(plain, sizeof plain);
    usb_wipe(head, sizeof head);
    return ok;
}

int board_http(esp_netif_t *netif, esp_ip4_addr_t ip, const char *path, const char *body, const segap_login_t *login, uint32_t timeout_ms, char **answer, size_t *n) {
    *answer = NULL;
    *n = 0;
    char url[80];
    struct ifreq ifr = { 0 };
    snprintf(url, sizeof url, "http://" IPSTR "%s", IP2STR(&ip), path);
    // through the board's own link, also when another uplink has the same subnet
    if (!netif || esp_netif_get_netif_impl_name(netif, ifr.ifr_name) != ESP_OK || !ifr.ifr_name[0]) return 0;
    const esp_http_client_config_t cfg = { .url = url, .timeout_ms = (int)timeout_ms, .if_name = &ifr, .disable_auto_redirect = true, .user_agent = "SegAP",
        .method = body ? HTTP_METHOD_POST : HTTP_METHOD_GET };
    int len = body ? (int)strlen(body) : 0;
    esp_http_client_handle_t c = esp_http_client_init(&cfg);
    if (!c) return 0;
    int code = 0;
    if (authorize(c, login) && esp_http_client_set_header(c, "X-Requested-With", "SegAP") == ESP_OK &&
        esp_http_client_set_header(c, "Cache-Control", "no-cache") == ESP_OK && (!body || esp_http_client_set_header(c, "Content-Type", "application/json") == ESP_OK) &&
        esp_http_client_open(c, len) == ESP_OK && (!body || esp_http_client_write(c, body, len) == len) &&
        esp_http_client_fetch_headers(c) >= 0) {
        code = esp_http_client_get_status_code(c);
        *answer = read_body(c, n);
    }
    esp_http_client_close(c);
    esp_http_client_cleanup(c);
    return code > 0 ? code : 0;
}

// ---------------------------------------------------------------- segap/usb.h

// stub: BRD
cJSON *segap_usb_config_get(const char *serial, char rev[17], esp_err_t *e, segap_why_t *why) {
    rev[0] = 0;
    *e = segap_fail(why, ESP_ERR_NOT_SUPPORTED, "Reading a board's settings is not in this version");
    return NULL;
}

// stub: BRD
esp_err_t segap_usb_config_set(const char *serial, const cJSON *changes, const char *if_rev, segap_why_t *why) {
    return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "Changing a board's settings is not in this version");
}

// stub: BRD
segap_change_t segap_usb_config_state(const char *serial, segap_why_t *why) { return SEGAP_CHANGE_NONE; }

// stub: BRD
esp_err_t segap_usb_ask(const char *serial, segap_ask_t what, const char *arg, cJSON **answer, segap_why_t *why) {
    *answer = NULL;
    return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "Asking a board is not in this version");
}
