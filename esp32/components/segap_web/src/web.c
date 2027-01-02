// The web server: who may do what, the setup page, pages of other components, answers for a phone that looks for the internet.
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "lwip/sockets.h"
#include "page_data.h"
#include "web_int.h"

static httpd_handle_t server;

httpd_handle_t segap_httpd(void) { return __atomic_load_n(&server, __ATOMIC_ACQUIRE); }
int64_t web_now_ms(void) { return esp_timer_get_time() / 1000; }

// ---------------------------------------------------------------- the client

static uint32_t ip4_of(const struct sockaddr_storage *a) {
    if (a->ss_family == AF_INET) return ((const struct sockaddr_in *)a)->sin_addr.s_addr;
#if CONFIG_LWIP_IPV6
    const uint8_t *b = (const uint8_t *)&((const struct sockaddr_in6 *)a)->sin6_addr;
    static const uint8_t mapped[12] = { [10] = 0xff, [11] = 0xff };
    uint32_t ip;
    if (a->ss_family != AF_INET6 || memcmp(b, mapped, 12)) return 0;
    memcpy(&ip, b + 12, 4);
    return ip;
#else
    return 0;
#endif
}

web_client_t web_client(httpd_req_t *r) {
    struct sockaddr_storage peer = { 0 }, own = { 0 };
    socklen_t pl = sizeof peer, ol = sizeof own;
    int fd = httpd_req_to_sockfd(r);
    if (getpeername(fd, (struct sockaddr *)&peer, &pl) || getsockname(fd, (struct sockaddr *)&own, &ol)) return (web_client_t){ 0 };
    web_client_t c = { .ip = ip4_of(&peer), .own = ip4_of(&own) };
    segap_hotspot_t h = { 0 };
    segap_net_hotspot(&h);
    c.hotspot = h.state == SEGAP_AP_RUNNING && web_on_hotspot(c.ip, c.own, h.ip.addr, h.mask.addr);
    return c;
}

bool web_client_inside(httpd_req_t *r) {
    web_client_t c = web_client(r);
    segap_ts_status_t ts = { 0 };
    segap_ts_status(&ts);
    bool inside = web_on_tailnet(c.ip, c.own, ts.ip.addr);
    segap_segment_t *s = heap_caps_calloc(SEGAP_SEGS, sizeof *s, MALLOC_CAP_SPIRAM);
    size_t n = s ? segap_net_segments(s, SEGAP_SEGS) : 0;
    // One that is down may have stepped aside for an uplink with the same addresses
    for (size_t i = 0; i < n; i++) inside |= s[i].up && web_in_subnet(c.ip, s[i].ip.addr, s[i].mask.addr);
    free(s);
    return inside;
}

bool web_query(httpd_req_t *r, const char *key, char *buf, size_t size) {
    char query[256];
    buf[0] = 0;
    esp_err_t e = httpd_req_get_url_query_str(r, query, sizeof query);
    if (e == ESP_OK) e = httpd_query_key_value(query, key, buf, size);
    if (e == ESP_ERR_NOT_FOUND) return true;
    return e == ESP_OK && web_url_decode(buf);
}

bool web_header(httpd_req_t *r, const char *name, char *buf, size_t size) {
    buf[0] = 0;
    if (httpd_req_get_hdr_value_len(r, name) >= size) return false;
    httpd_req_get_hdr_value_str(r, name, buf, size);
    return true;
}

bool web_host_check(httpd_req_t *r) {
    char host[128];
    if (!web_header(r, "Host", host, sizeof host)) return false;
    segap_ts_status_t ts = { 0 };
    segap_ts_status(&ts);
    return web_host_ok(host, (const char *const[]){ segap_ident()->hostname, ts.name, ts.hostname }, 3);
}

#define TAILNET_LOGIN "web.tailnet"
static atomic_bool tailnet_login = true;

bool web_tailnet_login(void) { return tailnet_login; }
esp_err_t web_tailnet_login_set(bool on) {
    esp_err_t e = segap_secret_set(TAILNET_LOGIN, on ? NULL : "0");     // nothing stored: on
    if (e != ESP_OK && !(on && e == ESP_ERR_NOT_FOUND)) return e;
    tailnet_login = on;
    segap_log(ESP_LOG_WARN, SEGAP_LOG_WEB, "opening this page over Tailscale without the password is %s", on ? "allowed" : "not allowed");
    return ESP_OK;
}

bool web_by_tailnet(httpd_req_t *r, char login[64]) {
    char who[64];
    if (!tailnet_login) return false;
    web_client_t c = web_client(r);
    segap_ts_status_t ts = { 0 };
    segap_ts_status(&ts);
    return web_on_tailnet(c.ip, c.own, ts.ip.addr) && segap_ts_person((esp_ip4_addr_t){ c.ip }, login ? login : who);
}

bool web_logged_in(httpd_req_t *r) {
    char cookies[1024], token[2 * WEB_TOKEN + 1];
    if (web_by_tailnet(r, NULL)) return true;
    return web_pass_state() == WEB_PASS_SET && web_header(r, "Cookie", cookies, sizeof cookies)
        && web_cookie(cookies, "segap", token, sizeof token) && web_session_find(web_sessions, token, web_now_ms());
}

// ---------------------------------------------------------------- answers

static const char *status_line(int status) {
    switch (status) {
    case 200: return "200 OK";
    case 202: return "202 Accepted";
    case 302: return "302 Found";
    case 400: return "400 Bad Request";
    case 401: return "401 Unauthorized";
    case 403: return "403 Forbidden";
    case 404: return "404 Not Found";
    case 405: return "405 Method Not Allowed";
    case 409: return "409 Conflict";
    case 413: return "413 Content Too Large";
    case 429: return "429 Too Many Requests";
    case 503: return "503 Service Unavailable";
    case 504: return "504 Gateway Timeout";
    default: return "500 Internal Server Error";
    }
}

void web_head(httpd_req_t *r, int status) {
    httpd_resp_set_status(r, status_line(status));
    httpd_resp_set_hdr(r, "Cache-Control", "no-store");
    httpd_resp_set_hdr(r, "X-Content-Type-Options", "nosniff");
    httpd_resp_set_hdr(r, "X-Frame-Options", "DENY");
    httpd_resp_set_hdr(r, "Referrer-Policy", "no-referrer");
}

static esp_err_t plain(httpd_req_t *r, int status, const char *text) {
    web_head(r, status);
    httpd_resp_set_type(r, "text/plain; charset=utf-8");
    return httpd_resp_sendstr(r, text);
}

// ---------------------------------------------------------------- pages

// Before the board has a password, a phone on the hotspot that looks for the internet is led to the setup page.
static bool lead_to_setup(httpd_req_t *r) {
    return r->method == HTTP_GET && web_pass_state() == WEB_PASS_NONE && web_client(r).hotspot;
}

static esp_err_t redirect_to_setup(httpd_req_t *r) {
    char url[32];
    segap_hotspot_t h = { 0 };
    segap_net_hotspot(&h);
    snprintf(url, sizeof url, "http://" IPSTR "/", IP2STR(&h.ip));
    web_head(r, 302);
    httpd_resp_set_hdr(r, "Location", url);
    httpd_resp_set_type(r, "text/plain; charset=utf-8");
    return httpd_resp_sendstr(r, "Set up this device");      // iOS wants a body
}

static esp_err_t page(httpd_req_t *r) {
    if (!web_host_check(r)) return lead_to_setup(r) ? redirect_to_setup(r) : plain(r, 403, "Open this device by its address or its own name.");
    web_head(r, 200);
    httpd_resp_set_type(r, "text/html; charset=utf-8");
    httpd_resp_set_hdr(r, "Content-Encoding", "gzip");
    httpd_resp_set_hdr(r, "Content-Security-Policy", page_csp);
    return httpd_resp_send(r, (const char *)page_gz, (ssize_t)page_gz_size);
}

#define PAGES 16
static struct { httpd_uri_t uri; bool login; } pages[PAGES];
static int page_count;
static portMUX_TYPE pages_lock = portMUX_INITIALIZER_UNLOCKED;

esp_err_t segap_web_register(const httpd_uri_t *uri, bool login) {
    if (!uri || !uri->uri || !uri->handler || uri->uri[0] != '/' || !uri->uri[1] || !strncmp(uri->uri, "/api/", 5)) return ESP_ERR_INVALID_ARG;
#if CONFIG_HTTPD_WS_SUPPORT
    if (uri->is_websocket) return ESP_ERR_NOT_SUPPORTED;    // the server answers its handshake before a login could be checked
#endif
    esp_err_t e = ESP_OK;
    taskENTER_CRITICAL(&pages_lock);
    for (int i = 0; i < page_count; i++) {
        if (pages[i].uri.method == uri->method && !strcmp(pages[i].uri.uri, uri->uri)) e = ESP_ERR_INVALID_STATE;
    }
    if (e == ESP_OK && page_count == PAGES) e = ESP_ERR_NO_MEM;
    if (e == ESP_OK) {
        pages[page_count].uri = *uri;
        pages[page_count].login = login;
        __atomic_store_n(&page_count, page_count + 1, __ATOMIC_RELEASE);    // entries never change afterwards
    }
    taskEXIT_CRITICAL(&pages_lock);
    return e;
}

#define LINKS 4
static struct { const char *title, *uri; } links[LINKS];
static int link_count;

esp_err_t segap_web_link(const char *title, const char *uri) {
    if (!title || !*title || !uri || uri[0] != '/' || uri[1] == '/') return ESP_ERR_INVALID_ARG;
    esp_err_t e = ESP_ERR_NO_MEM;
    taskENTER_CRITICAL(&pages_lock);
    if (link_count < LINKS) {
        links[link_count].title = title;
        links[link_count].uri = uri;
        __atomic_store_n(&link_count, link_count + 1, __ATOMIC_RELEASE);
        e = ESP_OK;
    }
    taskEXIT_CRITICAL(&pages_lock);
    return e;
}

void web_links(cJSON *status) {
    int n = __atomic_load_n(&link_count, __ATOMIC_ACQUIRE);
    cJSON *list = n && status ? cJSON_AddArrayToObject(status, "links") : NULL;
    for (int i = 0; list && i < n; i++) {
        cJSON *o = cJSON_CreateObject();
        cJSON_AddStringToObject(o, "title", links[i].title);
        cJSON_AddStringToObject(o, "uri", links[i].uri);
        cJSON_AddItemToArray(list, o);
    }
}

static bool from_our_page(httpd_req_t *r) {
    char host[128], origin[160], with[16];
    if (!web_header(r, "Host", host, sizeof host) || !web_header(r, "Origin", origin, sizeof origin)) return false;
    if (origin[0]) return web_origin_ok(origin, host);
    return web_header(r, "X-Requested-With", with, sizeof with) && with[0];
}

static esp_err_t registered_page(httpd_req_t *r, int i) {
    if (r->method != HTTP_GET && r->method != HTTP_HEAD && !from_our_page(r)) return plain(r, 403, "Refused: this request came from another site.");
    if (pages[i].login) {
        if (!web_host_check(r)) return plain(r, 403, "Open this device by its address or its own name.");
        if (!web_logged_in(r)) return plain(r, 401, "Log in on the setup page first.");
    }
    r->user_ctx = pages[i].uri.user_ctx;
    return pages[i].uri.handler(r);
}

// Everything the server has no handler for. Registered pages are found here and not in the server's own table, because that one
// isn't safe to change from another task while requests come in.
static esp_err_t other(httpd_req_t *r, httpd_err_code_t err) {
    size_t len = web_path_len(r->uri);
    bool known = err == HTTPD_405_METHOD_NOT_ALLOWED;
    int n = __atomic_load_n(&page_count, __ATOMIC_ACQUIRE);
    for (int i = 0; i < n; i++) {
        if (!httpd_uri_match_wildcard(pages[i].uri.uri, r->uri, len)) continue;
        known = true;
        if ((int)pages[i].uri.method == r->method || pages[i].uri.method == HTTP_ANY) return registered_page(r, i);
    }
    if (!known && lead_to_setup(r)) return redirect_to_setup(r);
    esp_err_t e = known ? plain(r, 405, "This address doesn't take that kind of request.") : plain(r, 404, "There is no such page.");
    return r->content_len > 8192 ? ESP_FAIL : e;            // an error closes the connection instead of reading the rest
}

// ---------------------------------------------------------------- start

esp_err_t segap_web_start(void) {
    if (server) return ESP_ERR_INVALID_STATE;
    esp_err_t e = web_pass_load();
    if (e != ESP_OK) segap_log(ESP_LOG_ERROR, SEGAP_LOG_WEB, "the setup page's password can't be read (%s): nobody can log in", esp_err_to_name(e));
    esp_log_level_set("httpd_uri", ESP_LOG_ERROR);      // it calls every page of a project "not found" before other() finds it
    char off[4];
    tailnet_login = segap_secret_get(TAILNET_LOGIN, off, sizeof off) != ESP_OK || off[0] != '0';
    if ((e = web_jobs_start()) != ESP_OK) return e;
    httpd_config_t c = HTTPD_DEFAULT_CONFIG();
    c.stack_size = 10240;
    c.task_caps = MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT;
    c.lru_purge_enable = true;
    c.max_uri_handlers = 24;        // the project's own (segap_httpd) included
    c.max_resp_headers = 12;
    c.uri_match_fn = httpd_uri_match_wildcard;
    httpd_handle_t h = NULL;
    if ((e = httpd_start(&h, &c)) != ESP_OK) return e;
    httpd_register_uri_handler(h, &(httpd_uri_t){ .uri = "/", .method = HTTP_GET, .handler = page });
    httpd_register_uri_handler(h, &(httpd_uri_t){ .uri = WEB_API "*", .method = HTTP_ANY, .handler = web_api });
    httpd_register_err_handler(h, HTTPD_404_NOT_FOUND, other);
    httpd_register_err_handler(h, HTTPD_405_METHOD_NOT_ALLOWED, other);
    __atomic_store_n(&server, h, __ATOMIC_RELEASE);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_WEB, "setup page on http://%s.local%s", segap_ident()->hostname,
              web_pass_state() == WEB_PASS_NONE ? ", no password yet: only devices on the hotspot may use it" : "");
    return ESP_OK;
}
