#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <net/if.h>
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "mbedtls/base64.h"
#include "boards_int.h"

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

// ---------------------------------------------------------------- segap/usb.h: asked by the pages, in the caller's task

// A copy of the board for one request. NULL: it can't be asked now. Wipe and free it.
static board_t *reach(const char *serial, board_t **b, esp_err_t *e, segap_why_t *why) {
    board_t *c = heap_caps_malloc(sizeof *c, MALLOC_CAP_SPIRAM);
    *b = NULL;
    if (!c) { *e = segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory"); return NULL; }
    if (boards[0].talk) {
        boards_take();
        *b = board_by_serial(serial);
        if (*b) *c = **b;
        boards_give();
    }
    if (!*b || !c->id) *e = segap_fail(why, ESP_ERR_NOT_FOUND, "This board isn't plugged in");
    else if (!board_there(c)) *e = segap_fail(why, ESP_ERR_INVALID_STATE, "SegAP can't reach the board at the moment");
    else if (!c->fine_ms) *e = segap_fail(why, ESP_ERR_NOT_ALLOWED, "SegAP has no working login for this board");
    else return c;
    usb_wipe(c, sizeof *c);
    free(c);
    return NULL;
}

static void done(board_t *c) { usb_wipe(c, sizeof *c); free(c); }

// body NULL = GET. The answer as JSON, or NULL with the reason.
static cJSON *request(board_t *b, const board_t *c, const char *path, const char *body, uint32_t ms, esp_err_t *e, segap_why_t *why) {
    char *a, text[120];
    size_t n;
    const int code = board_api(b, c, path, body, ms, &a, &n);
    cJSON *j = code >= 200 && code <= 299 && a && con_json_depth_ok(a, n, JSON_DEPTH_MAX) ? cJSON_Parse(a) : NULL;
    board_http_error(code, a, text, sizeof text);
    free(a);
    if (j) { *e = ESP_OK; return j; }
    if (code >= 200 && code <= 299) *e = segap_fail(why, ESP_ERR_INVALID_RESPONSE, "The board sent an answer SegAP doesn't understand");
    else *e = segap_fail(why, code == 401 || code == 403 || code == 429 ? ESP_ERR_NOT_ALLOWED : code == 409 ? ESP_ERR_INVALID_STATE : code == 404 ? ESP_ERR_NOT_SUPPORTED : code ? ESP_FAIL : ESP_ERR_TIMEOUT, "%s", text);
    return NULL;
}

cJSON *segap_usb_config_get(const char *serial, char rev[17], esp_err_t *e, segap_why_t *why) {
    rev[0] = 0;
    board_t *b, *c = reach(serial, &b, e, why);
    if (!c) return NULL;
    cJSON *j = request(b, c, "/api/config", NULL, 5000, e, why);
    done(c);
    const char *r = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(j, "rev"));
    if (r) strlcpy(rev, r, 17);
    cJSON_DeleteItemFromObjectCaseSensitive(j, "rev");
    return j;
}

esp_err_t segap_usb_config_set(const char *serial, const cJSON *changes, const char *if_rev, segap_why_t *why) { return board_change_user(serial, changes, if_rev, why); }

// The scan runs in the board by itself: start it, then ask for what it found.
static cJSON *halow_scan(board_t *b, const board_t *c, esp_err_t *e, segap_why_t *why) {
    cJSON *j = request(b, c, "/api/scan/halow?async=1&start=1", NULL, 5000, e, why);
    for (const uint32_t t0 = usb_ms(); j && usb_ms() - t0 < 25000;) {
        const char *s = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(j, "state"));
        if (!s || strcmp(s, "running")) break;
        vTaskDelay(pdMS_TO_TICKS(1500));
        cJSON *next = request(b, c, "/api/scan/halow?async=1", NULL, 5000, e, why);
        if (!next) continue;            // it may miss one answer while it scans
        cJSON_Delete(j);
        j = next;
    }
    if (j) *e = ESP_OK;
    return j;
}

static bool plain(const char *s, size_t max) {
    size_t n = s ? strlen(s) : 0;
    for (size_t i = 0; i < n; i++) if (!strchr("0123456789.-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz", s[i])) return false;
    return n >= 1 && n <= max;
}

esp_err_t segap_usb_ask(const char *serial, segap_ask_t what, const char *arg, cJSON **answer, segap_why_t *why) {
    *answer = NULL;
    esp_err_t e = ESP_OK;
    board_t *b, *c = reach(serial, &b, &e, why);
    if (!c) return e;
    char path[64];
    if (what == SEGAP_ASK_HALOW_SCAN) *answer = halow_scan(b, c, &e, why);
    else if (what == SEGAP_ASK_HALOW_CHANNELS) {
        const char *r = arg && arg[0] ? arg : c->region[0] ? c->region : c->st.region;
        snprintf(path, sizeof path, "/api/channels?region=%.2s", r);
        if (!plain(r, 2)) e = segap_fail(why, ESP_ERR_INVALID_ARG, "HaLow region must be two capital letters");
        else *answer = request(b, c, path, NULL, 5000, &e, why);
    } else if (what == SEGAP_ASK_RESTART) {
        if (c->chg.on || !board_op_begin(c->serial, OP_MS)) e = segap_fail(why, ESP_ERR_INVALID_STATE, "Wait until the board has finished its last change");
        else {
            *answer = request(b, c, "/api/reboot", "{}", 5000, &e, why);
            board_op_end(c->serial, NULL, e == ESP_OK);
        }
    } else if (what == SEGAP_ASK_FW) *answer = request(b, c, "/api/fwup", NULL, 5000, &e, why);
    else if (what == SEGAP_ASK_FW_CHECK) *answer = request(b, c, "/api/fwup/check", "{}", 10000, &e, why);
    else if (!plain(arg, 20)) e = segap_fail(why, ESP_ERR_INVALID_ARG, "This is not a firmware version");
    else {
        snprintf(path, sizeof path, "/api/fwup/install?version=%s", arg);
        *answer = request(b, c, path, "{}", 10000, &e, why);
    }
    done(c);
    return e;
}
