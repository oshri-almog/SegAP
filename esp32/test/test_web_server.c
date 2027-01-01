// The web server's handlers (web.c, web_api.c, web_jobs.c) against a pretended board and web server: who gets in, what is refused,
// what is passed on. test/web_stub holds the ESP-IDF headers. On Linux, with mbedTLS's sources from ESP-IDF:
//   sh test/test_web_server.sh
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "esp_random.h"
#include "freertos/idf_additions.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "lwip/sockets.h"
#include "web_int.h"

// ---------------------------------------------------------------- FreeRTOS, timer, random

static int64_t clock_us = 5000000;
int64_t esp_timer_get_time(void) { return __atomic_add_fetch(&clock_us, 40000, __ATOMIC_SEQ_CST); }    // 40 ms at each look
static void later(int seconds) { __atomic_add_fetch(&clock_us, seconds * 1000000LL, __ATOMIC_SEQ_CST); }
void esp_fill_random(void *buf, size_t n) { FILE *f = fopen("/dev/urandom", "rb"); assert(f && fread(buf, 1, n, f) == n); fclose(f); }

struct queue { pthread_mutex_t m; pthread_cond_t c; int n, max; size_t size; char *data; };
QueueHandle_t xQueueCreate(int n, size_t size) {
    struct queue *q = calloc(1, sizeof *q);
    pthread_mutex_init(&q->m, NULL); pthread_cond_init(&q->c, NULL);
    q->max = n; q->size = size; q->data = malloc(size * (size_t)n);
    return q;
}
int xQueueSend(QueueHandle_t q, const void *item, TickType_t t) {
    (void)t;
    pthread_mutex_lock(&q->m);
    int ok = q->n < q->max;
    if (ok) memcpy(q->data + q->size * (size_t)q->n++, item, q->size);
    pthread_cond_signal(&q->c);
    pthread_mutex_unlock(&q->m);
    return ok;
}
int xQueueReceive(QueueHandle_t q, void *item, TickType_t t) {
    (void)t;
    pthread_mutex_lock(&q->m);
    while (!q->n) pthread_cond_wait(&q->c, &q->m);
    memcpy(item, q->data, q->size);
    memmove(q->data, q->data + q->size, q->size * (size_t)--q->n);
    pthread_mutex_unlock(&q->m);
    return 1;
}
SemaphoreHandle_t xSemaphoreCreateMutex(void) { pthread_mutex_t *m = malloc(sizeof *m); pthread_mutex_init(m, NULL); return m; }
static void (*task_fn)(void *);
static void *run_task(void *a) { task_fn(a); return NULL; }
int xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, void *out, uint32_t caps) {
    (void)name; (void)stack; (void)prio; (void)out; (void)caps;
    pthread_t t;
    task_fn = fn;
    return pthread_create(&t, NULL, run_task, arg) == 0;
}

// ---------------------------------------------------------------- the web server

typedef struct {
    const char *head[8][2];
    const char *body; size_t len, at; int lost_after;   // lost_after: the connection breaks there, -1 = never
    char status[40], type[60], out[70000];
    char set[16][2][600]; int sets, sent, completed, closed;
} fake_t;
static fake_t f;
static uint32_t peer, own;
static httpd_uri_t uris[24]; static int uri_count;
static esp_err_t (*err_fn[2])(httpd_req_t *, httpd_err_code_t);

esp_err_t httpd_start(httpd_handle_t *h, const httpd_config_t *c) { assert(c->max_resp_headers == 12 && c->uri_match_fn); *h = &f; return ESP_OK; }
esp_err_t httpd_register_uri_handler(httpd_handle_t h, const httpd_uri_t *u) { (void)h; uris[uri_count++] = *u; return ESP_OK; }
esp_err_t httpd_register_err_handler(httpd_handle_t h, httpd_err_code_t e, esp_err_t (*fn)(httpd_req_t *, httpd_err_code_t)) { (void)h; err_fn[e] = fn; return ESP_OK; }
bool httpd_uri_match_wildcard(const char *t, const char *uri, size_t len) {
    size_t n = strlen(t);
    if (t[n - 1] == '*') return len >= n - 1 && !strncmp(t, uri, n - 1);
    return len == n && !strncmp(t, uri, n);
}
int httpd_req_to_sockfd(httpd_req_t *r) { (void)r; return 5; }
static bool trickle;            // one byte every 4 s
int httpd_req_recv(httpd_req_t *r, char *buf, size_t len) {
    (void)r;
    static int turn;
    if (trickle) {
        __atomic_add_fetch(&clock_us, 4000000, __ATOMIC_SEQ_CST);
        if (f.at == f.len) return 0;
        *buf = f.body[f.at++];
        return 1;
    }
    if (++turn % 5 == 0) return HTTPD_SOCK_ERR_TIMEOUT;     // slow now and then
    if (f.lost_after >= 0 && f.at >= (size_t)f.lost_after) return 0;
    size_t n = f.len - f.at < len ? f.len - f.at : len;
    if (n > 1400) n = 1400;
    if (f.lost_after >= 0 && n > (size_t)f.lost_after - f.at) n = (size_t)f.lost_after - f.at;
    memcpy(buf, f.body + f.at, n);
    f.at += n;
    return (int)n;
}
static const char *head(const char *name) {
    for (int i = 0; i < 8 && f.head[i][0]; i++) if (!strcasecmp(f.head[i][0], name)) return f.head[i][1];
    return NULL;
}
size_t httpd_req_get_hdr_value_len(httpd_req_t *r, const char *name) { (void)r; return head(name) ? strlen(head(name)) : 0; }
esp_err_t httpd_req_get_hdr_value_str(httpd_req_t *r, const char *name, char *buf, size_t size) {
    (void)r;
    if (!head(name)) return ESP_ERR_NOT_FOUND;
    assert(strlen(head(name)) < size);
    strcpy(buf, head(name));
    return ESP_OK;
}
esp_err_t httpd_req_get_url_query_str(httpd_req_t *r, char *buf, size_t size) {
    const char *q = strchr(r->uri, '?');
    if (!q) return ESP_ERR_NOT_FOUND;
    snprintf(buf, size, "%s", q + 1);
    return ESP_OK;
}
esp_err_t httpd_query_key_value(const char *q, const char *key, char *val, size_t size) {
    const char *p = strstr(q, key);
    if (!p || p[strlen(key)] != '=') return ESP_ERR_NOT_FOUND;
    p += strlen(key) + 1;
    size_t n = strcspn(p, "&");
    snprintf(val, size, "%.*s", (int)n, p);
    return ESP_OK;
}
esp_err_t httpd_resp_set_status(httpd_req_t *r, const char *s) { (void)r; strcpy(f.status, s); return ESP_OK; }
esp_err_t httpd_resp_set_type(httpd_req_t *r, const char *t) { (void)r; strcpy(f.type, t); return ESP_OK; }
esp_err_t httpd_resp_set_hdr(httpd_req_t *r, const char *k, const char *v) {
    (void)r;
    assert(f.sets < 12 && !f.sent);
    strcpy(f.set[f.sets][0], k); strcpy(f.set[f.sets++][1], v);
    return ESP_OK;
}
esp_err_t httpd_resp_send(httpd_req_t *r, const char *buf, ssize_t len) {
    (void)r;
    assert(!f.sent && len >= 0 && (size_t)len < sizeof f.out);      // exactly one answer
    memcpy(f.out, buf, (size_t)len); f.out[len] = 0;
    f.sent = 1;
    return ESP_OK;
}
static size_t chunks;
esp_err_t httpd_resp_send_chunk(httpd_req_t *r, const char *buf, ssize_t len) {
    (void)r;
    assert(!f.sent);
    if (!len) { f.sent = 1; return ESP_OK; }
    assert(chunks + (size_t)len < sizeof f.out);
    memcpy(f.out + chunks, buf, (size_t)len);
    chunks += (size_t)len;
    return ESP_OK;
}
esp_err_t httpd_req_async_handler_begin(httpd_req_t *r, httpd_req_t **out) { *out = malloc(sizeof *r); memcpy(*out, r, sizeof *r); return ESP_OK; }
esp_err_t httpd_req_async_handler_complete(httpd_req_t *r) { free(r); __atomic_store_n(&f.completed, 1, __ATOMIC_SEQ_CST); return ESP_OK; }
esp_err_t httpd_sess_trigger_close(httpd_handle_t h, int fd) { (void)h; assert(fd == 5); f.closed = 1; return ESP_OK; }
int stub_fcntl(int fd, int what, int arg) { (void)what; (void)arg; return fd == 40 || fd == 50 ? 0 : -1; }
static int address(uint32_t ip, struct sockaddr *a, socklen_t *l) {
    struct sockaddr_in6 s = { .sin6_family = AF_INET6 };            // as from a socket that takes IPv4 and IPv6
    s.sin6_addr.s6_addr[10] = s.sin6_addr.s6_addr[11] = 0xff;
    memcpy(s.sin6_addr.s6_addr + 12, &ip, 4);
    assert(*l >= sizeof s);
    memcpy(a, &s, sizeof s);
    return 0;
}
int stub_getpeername(int fd, struct sockaddr *a, socklen_t *l) { (void)fd; return address(peer, a, l); }
int stub_getsockname(int fd, struct sockaddr *a, socklen_t *l) { (void)fd; return address(own, a, l); }
// The page itself (page_data.c) is packed by the script, as in the build

// ---------------------------------------------------------------- the board

static char stored[WEB_HASH_SIZE], logged[60000], last[600];
static esp_err_t secret_error;
static segap_ap_state_t ap = SEGAP_AP_RUNNING;
static cJSON *config;
static int restarts, resets, scans, enabled_usb, forgot, ts_resets, kept;
static size_t written; static esp_err_t write_error; static bool updating, aborted; static char sum[70];
static uint32_t ip(const char *t) { return inet_addr(t); }

void segap_log(esp_log_level_t l, const char *tag, const char *fmt, ...) {
    (void)l; (void)tag;
    va_list a; va_start(a, fmt);
    size_t n = strlen(logged);
    vsnprintf(logged + n, sizeof logged - n, fmt, a);
    strcat(logged, "\n");
    va_end(a);
}
char *segap_log_read(const char *kind, int lines) { snprintf(last, sizeof last, "%s %d", kind, lines); return strdup("one line\n"); }
const segap_ident_t *segap_ident(void) { static const segap_ident_t i = { .product = "p4", .hostname = "p4-0001" }; return &i; }
const char *segap_err_code(esp_err_t e) {
    return e == ESP_ERR_INVALID_ARG ? "invalid" : e == ESP_ERR_INVALID_STATE ? "busy" : e == ESP_ERR_NOT_FOUND || e == ESP_ERR_NO_MEM ? "unavailable" : e == ESP_ERR_TIMEOUT ? "timeout" : e == ESP_ERR_NOT_ALLOWED ? "forbidden" : "failed";
}
esp_err_t segap_fail(segap_why_t *w, esp_err_t e, const char *fmt, ...) {
    if (!w) return e;
    va_list a; va_start(a, fmt); vsnprintf(w->text, sizeof w->text, fmt, a); va_end(a);
    return e;
}
esp_err_t segap_secret_get(const char *n, char *buf, size_t size) {
    assert(!strcmp(n, "web.pass") && size >= sizeof stored);
    if (secret_error) return secret_error;
    if (!stored[0]) return ESP_ERR_NOT_FOUND;
    strcpy(buf, stored);
    return ESP_OK;
}
esp_err_t segap_secret_set(const char *n, const char *v) { assert(!strcmp(n, "web.pass")); if (secret_error) return secret_error; strcpy(stored, v); return ESP_OK; }
static bool remote = true;
static segap_crash_t crash;
static char dump[50000];
static esp_err_t crash_error;
esp_err_t segap_remote_allow(bool on) { remote = on; return ESP_OK; }
bool segap_crash(segap_crash_t *out) { *out = crash; return crash.task[0]; }
esp_err_t segap_crash_read(uint32_t at, void *buf, size_t *n) {
    if (*n > crash.size - at) *n = crash.size - at;
    memcpy(buf, dump + at, *n);
    return at > 20000 ? crash_error : ESP_OK;
}
esp_err_t segap_crash_erase(void) { memset(&crash, 0, sizeof crash); return ESP_OK; }
esp_err_t segap_console_run(const char *line, bool dangerous, uint32_t ms, char **out, segap_why_t *why) {
    assert(ms == 10000);
    snprintf(last, sizeof last, "%s|%d", line, dangerous);
    if (!strcmp(line, "hotspot")) return segap_fail(why, ESP_ERR_NOT_ALLOWED, "This command works only on the device's own USB console");
    *out = strdup("two \"lines\"\nof it\n");
    return ESP_OK;
}
void segap_restart(const char *why, uint32_t ms) { (void)why; assert(ms >= 500); restarts++; }
void segap_factory_reset(void) { resets++; }
cJSON *segap_status_json(void) { return cJSON_Parse("{\"product\":\"p4\"}"); }
esp_err_t segap_confirm_update(void) { kept++; return ESP_OK; }
void segap_net_hotspot(segap_hotspot_t *h) { *h = (segap_hotspot_t){ .state = ap, .ssid = "SegAP-0001" }; h->ip.addr = ip("192.168.4.1"); h->mask.addr = ip("255.255.255.0"); }
esp_err_t segap_net_scan(segap_ap_t *out, size_t *n, segap_why_t *w) {
    if (++scans == 2) return segap_fail(w, ESP_FAIL, "No radio");
    assert(*n == 32);
    out[0] = (segap_ap_t){ .ssid = "Of\"fice", .rssi = -50, .channel = 6 };
    *n = 40;            // more than fit
    return ESP_OK;
}
void segap_ts_status(segap_ts_status_t *s) { *s = (segap_ts_status_t){ .name = "p4-0001.example.ts.net", .hostname = "p4-0001" }; }
void segap_ts_reset(void) { ts_resets++; }
void segap_agent_forget(void) { forgot++; }
esp_err_t segap_agent_enroll(const char *server, const char *code, segap_why_t *w) {
    snprintf(last, sizeof last, "%s|%s", server, code ? code : "-");
    return strstr(server, "bad") ? segap_fail(w, ESP_ERR_INVALID_ARG, "That is not a server address") : ESP_OK;
}
void segap_usb_watch(uint32_t s) { (void)s; }
esp_err_t segap_usb_board(const char *serial, segap_usb_board_t *b) {
    if (strcmp(serial, "0E5EA1000002")) return ESP_ERR_NOT_FOUND;
    *b = (segap_usb_board_t){ .mode = "off", .state = SEGAP_BOARD_CONSOLE };
    strcpy(b->serial, serial);
    return ESP_OK;
}
static int new_logins; static bool login_refused;
esp_err_t segap_usb_set_login(const char *s, const char *p, segap_why_t *w) {
    new_logins++;
    snprintf(last, sizeof last, "%s|%s", s, p);
    return login_refused ? segap_fail(w, ESP_ERR_TIMEOUT, "The board doesn't answer on its console") : ESP_OK;
}
esp_err_t segap_net_ping(const char *target, const char *uplink, int count, int ms, segap_ping_t *out, segap_why_t *w) {
    assert(count == 4 && ms == 1000);
    if (!strcmp(target, "nowhere.example")) return segap_fail(w, ESP_ERR_NOT_FOUND, "There is no nowhere.example");
    *out = (segap_ping_t){ .sent = count, .received = uplink ? 0 : 3, .avg_ms = 12.34f };
    return ESP_OK;
}
const char *segap_last_start(void) { return "restart"; }
segap_radio_state_t segap_net_radio(char version[20], segap_why_t *w) { (void)w; strcpy(version, "2.13.1"); return SEGAP_RADIO_UP; }
esp_err_t segap_usb_enable_network(const char *s, segap_why_t *w) { (void)s; (void)w; enabled_usb++; return ESP_OK; }
esp_err_t segap_usb_login_set(const char *s, const char *u, const char *p, segap_why_t *w) { (void)w; snprintf(last, sizeof last, "%s|%s|%s", s, u, p); return ESP_OK; }
cJSON *segap_cfg_get(char rev[SEGAP_REV_SIZE]) { if (rev) strcpy(rev, "abc"); return cJSON_Duplicate(config, true); }
cJSON *segap_cfg_stored(char rev[SEGAP_REV_SIZE]) { return segap_cfg_get(rev); }
esp_err_t segap_cfg_edit(segap_cfg_edit_fn fn, void *arg, segap_by_t by, segap_cfg_result_t *res) {
    assert(by == SEGAP_BY_PAGE);
    segap_why_t w = { 0 };
    cJSON *copy = cJSON_Duplicate(config, true);
    esp_err_t e = fn(copy, arg, &w);
    if (e != ESP_OK) { cJSON_Delete(copy); res->problems = cJSON_CreateArray(); cJSON_AddItemToArray(res->problems, cJSON_CreateString(w.text)); return ESP_ERR_INVALID_ARG; }
    cJSON_Delete(config); config = copy;
    strcpy(res->rev, "def"); res->changed = true;
    return ESP_OK;
}
esp_err_t segap_cfg_set_wifi(const char *ssid, const char *pass, segap_by_t by, segap_cfg_result_t *res) {
    assert(by == SEGAP_BY_PAGE);
    snprintf(last, sizeof last, "%s|%s", ssid, pass ? pass : "-");
    if (pass && strlen(pass) == 3) {
        res->problems = cJSON_CreateStringArray((const char *[]){ "first text", "second text" }, 2);
        return ESP_ERR_INVALID_ARG;
    }
    strcpy(res->rev, "def");
    return ESP_OK;
}
esp_err_t segap_update_begin(uint32_t size, segap_why_t *w) { (void)size; (void)w; assert(!updating); updating = true; written = 0; aborted = false; return ESP_OK; }
esp_err_t segap_update_write(const void *d, size_t n, segap_why_t *w) {
    assert(updating && !memcmp(d, f.body + written, n));    // in order and unchanged
    if (write_error) { updating = false; return segap_fail(w, write_error, "This firmware is for another board"); }
    written += n;
    return ESP_OK;
}
esp_err_t segap_update_end(const char *sha, segap_why_t *w) { (void)w; assert(updating && written == f.len); updating = false; strcpy(sum, sha ? sha : "-"); return ESP_OK; }
void segap_update_abort(void) { updating = false; aborted = true; }
void segap_update_status(segap_update_status_t *s) { *s = (segap_update_status_t){ .version = "0.2.0-1" }; }

// ---------------------------------------------------------------- asking

static char cookie[200] = "";
static const char *extra[2], *host = "192.168.4.1", *with = "segap", *origin;
static size_t claim;            // a Content-Length without the content
static int lost = -1;

static int ask_raw(int method, const char *uri, const char *body, size_t len) {
    httpd_req_t r = { .handle = &f, .method = method };
    int n = 0;
    memset(&f, 0, sizeof f);
    f.lost_after = lost;
    assert(strlen(uri) <= 512);
    strcpy((char *)r.uri, uri);
    r.content_len = claim ? claim : len;
    f.body = body; f.len = len;
    if (host) f.head[n][0] = "Host", f.head[n++][1] = host;
    if (with) f.head[n][0] = "X-Requested-With", f.head[n++][1] = with;
    if (origin) f.head[n][0] = "Origin", f.head[n++][1] = origin;
    if (cookie[0]) f.head[n][0] = "Cookie", f.head[n++][1] = cookie;
    if (extra[0]) f.head[n][0] = extra[0], f.head[n++][1] = extra[1];
    size_t path = strcspn(uri, "?");
    bool known = false, found = false;
    for (int i = 0; i < uri_count && !found; i++) {
        if (!httpd_uri_match_wildcard(uris[i].uri, uri, path)) continue;
        known = true;
        if (uris[i].method == method || uris[i].method == HTTP_ANY) { found = true; uris[i].handler(&r); }
    }
    if (!found) err_fn[known](&r, known ? HTTPD_405_METHOD_NOT_ALLOWED : HTTPD_404_NOT_FOUND);
    for (int i = 0; i < f.sets; i++) {
        if (strcmp(f.set[i][0], "Set-Cookie")) continue;
        assert(strstr(f.set[i][1], "HttpOnly") && strstr(f.set[i][1], "SameSite=Strict"));
        snprintf(cookie, sizeof cookie, "a=b; %.*s", (int)strcspn(f.set[i][1], ";"), f.set[i][1]);
    }
    return f.sent ? atoi(f.status) : 0;
}
static int ask(int method, const char *call, const char *body) {
    char uri[300];
    snprintf(uri, sizeof uri, "/api/v1/%s", call);
    int s = ask_raw(method, uri, body ? body : "", body ? strlen(body) : 0);
    if (s >= 400) assert(strstr(f.out, "\"error\":{\"code\":\"") && strstr(f.out, "\"message\":\""));
    return s;
}
#define GET(call) ask(HTTP_GET, call, NULL)
#define POST(call, body) ask(HTTP_POST, call, body)
static bool says(const char *part) { return strstr(f.out, part) != NULL; }
static const char *answer_head(const char *name) { for (int i = 0; i < f.sets; i++) if (!strcmp(f.set[i][0], name)) return f.set[i][1]; return ""; }
static void from(const char *p, const char *o) { peer = ip(p); own = ip(o); }
static void wait_done(void) { for (int i = 0; !__atomic_load_n(&f.completed, __ATOMIC_SEQ_CST); i++) { assert(i < 3000); usleep(1000); } usleep(2000); }

// ---------------------------------------------------------------- tests

static esp_err_t hello(httpd_req_t *r) { httpd_resp_set_status(r, "200 OK"); return httpd_resp_sendstr(r, r->user_ctx); }

static void test_setup(void) {
    from("192.168.20.9", "192.168.20.31");          // from an uplink
    assert(segap_web_in_setup() && GET("session") == 200 && says("\"setup\":true,\"admitted\":false") && says("SegAP-0001"));
    assert(POST("password", "{\"password\":\"long enough\"}") == 403 && says("setup_hotspot") && !stored[0]);
    assert(GET("status") == 403 && POST("login", "{\"password\":\"x\"}") == 403);
    from("192.168.20.9", "192.168.4.1");            // from there to the hotspot's address
    assert(POST("password", "{\"password\":\"long enough\"}") == 403);
    from("192.168.4.100", "192.168.4.1");
    ap = SEGAP_AP_FAILED;
    assert(POST("password", "{\"password\":\"long enough\"}") == 403);
    ap = SEGAP_AP_RUNNING;
    assert(GET("session") == 200 && says("\"admitted\":true,\"loggedIn\":false"));
    assert(GET("status") == 401 && says("\"setup\"") && POST("wifi/scan", "") == 401 && POST("firmware", "abc") == 401 && !updating);
    assert(POST("login", "{\"password\":\"x\"}") == 409);

    // a phone that looks for the internet
    host = "connectivitycheck.example";
    assert(ask_raw(HTTP_GET, "/generate_204", "", 0) == 302 && !strcmp(answer_head("Location"), "http://192.168.4.1/"));
    assert(ask_raw(HTTP_GET, "/", "", 0) == 302 && GET("session") == 403);
    from("192.168.20.9", "192.168.20.31");
    assert(ask_raw(HTTP_GET, "/generate_204", "", 0) == 404 && ask_raw(HTTP_GET, "/", "", 0) == 403);
    from("192.168.4.100", "192.168.4.1");
    host = "192.168.4.1";
    assert(ask_raw(HTTP_GET, "/", "", 0) == 200 && !strcmp(answer_head("Content-Encoding"), "gzip") && strstr(answer_head("Content-Security-Policy"), "script-src 'sha256-") && !memcmp(f.out, "\x1f\x8b", 2));

    assert(POST("password", "{\"password\":\"short\"}") == 400 && POST("password", "{\"password\":\"hotspot-pass\"}") == 400 && says("hotspot's"));
    assert(POST("password", "{}") == 400 && POST("password", "{\"password\":12345678}") == 400 && POST("password", "{\"password\":\"long\\u0000 enough\"}") == 400);
    with = NULL; assert(POST("password", "{\"password\":\"long enough\"}") == 403); with = "segap";
    origin = "http://evil.example"; assert(POST("password", "{\"password\":\"long enough\"}") == 403); origin = NULL;
    assert(!stored[0] && !cookie[0]);
    origin = "http://192.168.4.1";
    assert(POST("password", "{\"password\":\"long enough\"}") == 200 && cookie[0] && !strncmp(stored, "pbkdf2-sha256$", 14) && !segap_web_in_setup());
    origin = NULL;
    assert(!strstr(stored, "long") && GET("status") == 200 && says("p4"));
}

static void test_bodies(void) {
    const char *bad[] = { "", "x", "[]", "7", "null", "\"a\"", "{\"ssid\":\"a\"", "{\"ssid\":{\"a\":{\"b\":{\"c\":{}}}}}", "{\"password\":\"abcdefgh\"}", "{\"ssid\":7,\"password\":\"abcdefgh\"}", "{\"ssid\":\"\",\"password\":\"abcdefgh\"}", "{\"ssid\":\"Net\"}" };
    last[0] = 0;
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) assert(POST("wifi", bad[i]) == 400 && !last[0]);
    char *big = malloc(5001);
    memset(big, '[', 5000); big[5000] = 0;
    assert(POST("wifi", big) == 413);
    big[4000] = 0;
    assert(POST("wifi", big) == 400);
    free(big);
    claim = 2000000000; assert(POST("wifi", "") == 413); claim = 0;
    lost = 5; assert(POST("wifi", "{\"ssid\":\"Net\",\"password\":\"abcdefgh\"}") == 0 && !last[0]); lost = -1;
    trickle = true; assert(POST("login", "{\"password\":\"long enough\"}") == 0 && f.at <= 3); trickle = false;   // the connection is closed
}

static void test_calls(void) {
    assert(GET("settings") == 200 && says("\"rev\":\"abc\"") && !says("hotspot-pass") && !says("wifi-secret") && says("Office"));
    assert(POST("hotspot", "{\"ssid\":\"New\",\"address\":\"10.1.2.1\"}") == 200 && says("\"rev\":\"def\",\"changed\":true"));
    assert(GET("settings") == 200 && says("\"ssid\":\"New\",\"gateway\":\"10.1.2.1\"") && POST("hotspot", "{}") == 400 && POST("hotspot", "{\"address\":\"nonsense\"}") == 400 && says("192.168.4.1"));
    assert(POST("wifi", "{\"ssid\":\"Net\",\"password\":\"\"}") == 200 && !strcmp(last, "Net|"));
    assert(POST("wifi", "{\"ssid\":\"Net\",\"password\":\"abc\"}") == 400 && says("\"message\":\"first text\"") && says("\"problems\":[\"first text\",\"second text\"]"));
    assert(POST("wifi/forget", "{\"ssid\":\"Net\"}") == 200 && !strcmp(last, "Net|-"));
    assert(POST("enroll", "{\"server\":\"srv.example.ts.net\",\"code\":\"CODE-SECRET\"}") == 200 && !strcmp(last, "srv.example.ts.net|CODE-SECRET"));
    assert(POST("enroll", "{\"server\":\"segap://mgmt/enroll?u=a&c=b\",\"code\":\"\"}") == 200 && strstr(last, "|-"));
    assert(POST("enroll", "{\"code\":\"x\"}") == 400 && POST("enroll", "{\"server\":\"bad\"}") == 400 && says("That is not"));
    assert(POST("enroll/forget", "{}") == 200 && forgot == 1 && !ts_resets && POST("enroll/forget", "{\"tailscale\":true}") == 200 && ts_resets == 1);
    assert(POST("board/login", "{\"serial\":\"0E5EA1000002\",\"user\":\"admin\",\"password\":\"board-secret\"}") == 200 && strstr(last, "|admin|board-secret") && POST("board/login", "{\"serial\":\"x\"}") == 400);
    assert(GET("log?kind=usb&lines=99999") == 200 && !strcmp(last, "usb 2000") && !strncmp(f.type, "text/plain", 10));
    assert(GET("log") == 200 && !strcmp(last, "app 300") && GET("log?kind=other") == 400 && GET("log?lines=-5") == 200 && !strcmp(last, "app 1"));
    assert(POST("firmware/keep", "") == 200 && kept == 1 && POST("restart", "") == 200 && restarts == 1);
    assert(POST("reset", "{}") == 400 && POST("reset", "{\"confirm\":true}") == 400 && !resets && POST("reset", "{\"confirm\":\"reset\"}") == 200 && resets == 1);
    assert(GET("nothing") == 404 && GET("") == 404 && GET("statusx") == 404 && GET("wifi") == 405 && ask(HTTP_PUT, "status", "{}") == 405 && ask(HTTP_DELETE, "wifi", "") == 405);
    host = "evil.example"; assert(GET("status") == 403); host = NULL; assert(GET("status") == 403); host = "P4-0001.local:80"; assert(GET("status") == 200); host = "192.168.4.1";
}

static void test_jobs(void) {
    assert(GET("wifi/scan") == 200 && says("idle") && POST("wifi/scan", "") == 202);
    for (int i = 0; GET("wifi/scan") == 200 && says("running"); i++) { assert(i < 3000); usleep(1000); }
    assert(says("\"done\"") && says("Of\\\"fice"));
    assert(POST("wifi/scan", "") == 202);
    for (int i = 0; GET("wifi/scan") == 200 && says("running"); i++) { assert(i < 3000); usleep(1000); }
    assert(says("\"failed\"") && says("No radio"));
}

static void job_done(const char *call) { for (int i = 0; GET(call) == 200 && says("running"); i++) { assert(i < 3000); usleep(1000); } }
#define SERIAL "{\"serial\":\"0E5EA1000002\""

static void test_boards(void) {
    assert(GET("board/job") == 200 && says("idle"));
    const char *bad[] = { "{}", SERIAL "}", SERIAL ",\"role\":\"idle\"}", SERIAL ",\"role\":\"x\"}", SERIAL ",\"role\":1}", "{\"serial\":\"\",\"role\":\"off\"}", "{\"serial\":7,\"role\":\"off\"}" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) assert(POST("board/role", bad[i]) == 400);
    assert(POST("board/role", "{\"serial\":\"0E5EA1000009\",\"role\":\"gives\"}") == 503 && !enabled_usb);
    assert(POST("board/role", SERIAL ",\"role\":\"gives\"}") == 202);
    job_done("board/job");
    assert(says("done") && enabled_usb == 1 && GET("settings") == 200 && says("\"serial\":\"0E5EA1000002\",\"name\":\"RC32 0002\",\"role\":\"gives\"") && says("[\"usb\",\"wifi\"]"));
    assert(POST("board/role", SERIAL ",\"role\":\"gets\"}") == 202); job_done("board/job");
    assert(says("done") && GET("settings") == 200 && says("\"role\":\"gets\""));
    // back: only by the configuration, its USB network isn't switched beside it
    assert(POST("board/role", SERIAL ",\"role\":\"gives\"}") == 202); job_done("board/job");
    assert(says("done") && enabled_usb == 1 && GET("settings") == 200 && says("\"role\":\"gives\""));
    assert(POST("board/role", SERIAL ",\"role\":\"off\"}") == 202); job_done("board/job");
    assert(says("done") && GET("settings") == 200 && says("\"role\":\"off\""));

    const char *no[] = { "{}", SERIAL ",\"confirm\":true}", SERIAL ",\"password\":\"usb-secret\"}", SERIAL ",\"password\":\"usb-secret\",\"confirm\":\"true\"}",
        SERIAL ",\"password\":\"short\",\"confirm\":true}", SERIAL ",\"password\":\"two words\",\"confirm\":true}", SERIAL ",\"password\":\"line\\nend!\",\"confirm\":true}" };
    for (size_t i = 0; i < sizeof no / sizeof *no; i++) assert(POST("board/password", no[i]) == 400);
    assert(POST("board/password", "{\"serial\":\"0E5EA1000009\",\"password\":\"usb-secret\",\"confirm\":true}") == 503 && !new_logins);
    assert(POST("board/password", SERIAL ",\"password\":\"usb-secret\",\"confirm\":true}") == 202 && !says("usb-secret")); job_done("board/job");
    assert(says("done") && !says("usb-secret") && new_logins == 1 && !strcmp(last, "0E5EA1000002|usb-secret"));
    login_refused = true;
    assert(POST("board/password", SERIAL ",\"password\":\"usb-secret\",\"confirm\":true}") == 202); job_done("board/job");
    assert(says("failed") && says("console") && !says("usb-secret"));
    assert(POST("board/role", SERIAL ",\"role\":\"off\"}") == 202); job_done("board/job");   // the password isn't used again
    assert(says("done") && new_logins == 2);
}

static void test_diagnostics(void) {
    assert(GET("diagnostics") == 200 && says("\"internal\":{\"free\":") && says("\"task\":\"sg_net\"") && says("\"lastStart\":\"restart\"") && says("2.13.1") && says("\"used\":2,\"most\":32"));
    assert(GET("ping") == 200 && says("idle") && POST("ping", "{}") == 400 && POST("ping", "{\"target\":\"a b\"}") == 400 && POST("ping", "{\"target\":\"1.1.1.1\",\"uplink\":\"ap\"}") == 400);
    assert(POST("ping", "{\"target\":\"1.1.1.1\"}") == 202); job_done("ping");
    assert(says("done") && says("\"sent\":4,\"received\":3,\"avgMs\":12.3"));
    assert(POST("ping", "{\"target\":\"1.1.1.1\",\"uplink\":\"usb\"}") == 202); job_done("ping");
    assert(says("\"received\":0}"));
    assert(POST("ping", "{\"target\":\"nowhere.example\"}") == 202); job_done("ping");
    assert(says("failed") && says("There is no nowhere.example"));
}

static void test_remote(void) {
    assert(POST("console", "{\"line\":\"status\"}") == 0); wait_done();
    assert(atoi(f.status) == 200 && says("\"output\":\"two \\\"lines\\\"\\nof it\\n\"") && !strcmp(last, "status|0"));
    POST("console", "{\"line\":\"restart\",\"dangerous\":true}"); wait_done();
    assert(atoi(f.status) == 200 && !strcmp(last, "restart|1"));
    POST("console", "{\"line\":\"hotspot\"}"); wait_done();
    assert(atoi(f.status) == 403 && says("only on the device's own"));
    assert(POST("console", "{}") == 400 && POST("console", "{\"line\":\"\"}") == 400 && POST("console", "{\"line\":5}") == 400 && GET("console") == 405);
    assert(GET("crash") == 404 && POST("remote", "{}") == 400 && POST("remote", "{\"on\":1}") == 400 && remote && POST("remote", "{\"on\":false}") == 200 && !remote);
    crash = (segap_crash_t){ .task = "sg_usb", .version = "0.2.1-901", .sha = "0123456789abcdef", .size = 0 };
    assert(GET("crash") == 404);                    // only what the panic handler noted down
    crash.size = sizeof dump;
    for (size_t i = 0; i < sizeof dump; i++) dump[i] = (char)(i * 13 >> 4);
    chunks = 0;
    assert(GET("crash") == 200 && chunks == sizeof dump && !memcmp(f.out, dump, chunks) && strstr(answer_head("Content-Disposition"), "crash-0.2.1-901-01234567.bin"));
    crash_error = ESP_FAIL; chunks = 0;             // broken off: no end, so the browser doesn't take it for whole
    GET("crash");
    assert(!f.sent);
    crash_error = 0;
    char keep[200]; strcpy(keep, cookie); cookie[0] = 0;
    assert(GET("crash") == 401 && POST("console", "{\"line\":\"status\"}") == 401 && POST("remote", "{\"on\":true}") == 401 && !remote && POST("crash/erase", "") == 401 && crash.size);
    strcpy(cookie, keep);
    assert(POST("crash/erase", "") == 200 && !crash.size);
}

static void test_upload(void) {
    size_t n = 100001;
    char *img = malloc(n);
    for (size_t i = 0; i < n; i++) img[i] = (char)(i * 31 >> 3);
    restarts = 0;
    assert(ask_raw(HTTP_POST, "/api/v1/firmware", img, 0) == 400 && !restarts);
    claim = 50 << 20; assert(ask_raw(HTTP_POST, "/api/v1/firmware", img, n) == 413); claim = 0;
    ask_raw(HTTP_POST, "/api/v1/firmware", img, n); wait_done();
    assert(atoi(f.status) == 200 && says("0.2.0-1") && restarts == 1 && written == n && !strcmp(sum, "-") && !f.closed);
    char sha[65]; memset(sha, 'a', 64); sha[64] = 0;
    extra[0] = "X-SHA256"; extra[1] = sha;
    ask_raw(HTTP_POST, "/api/v1/firmware", img, n); wait_done();
    assert(atoi(f.status) == 200 && !strcmp(sum, sha) && restarts == 2);
    extra[1] = "short"; ask_raw(HTTP_POST, "/api/v1/firmware", img, n); wait_done();
    assert(atoi(f.status) == 400 && f.at == n && restarts == 2);
    extra[0] = NULL;
    write_error = ESP_ERR_INVALID_ARG;              // refused at the first piece: answered after the whole file
    ask_raw(HTTP_POST, "/api/v1/firmware", img, n); wait_done();
    assert(atoi(f.status) == 400 && says("another board") && f.at == n && restarts == 2 && !f.closed);
    write_error = 0;
    lost = 50000;                                   // the browser goes away
    ask_raw(HTTP_POST, "/api/v1/firmware", img, n); wait_done();
    assert(!f.sent && aborted && f.closed && restarts == 2);
    lost = -1;
    ask_raw(HTTP_POST, "/api/v1/firmware", img, n); wait_done();     // and the next one works
    assert(atoi(f.status) == 200 && restarts == 3);
    free(img);
}

static void test_pages(void) {
    static httpd_uri_t many = { .uri = "/many", .method = HTTP_GET, .handler = hello, .user_ctx = "many" };
    assert(ask_raw(HTTP_GET, "/mine/x?y=1", "", 0) == 200 && says("mine"));      // registered before the start
    assert(segap_web_register(&(httpd_uri_t){ .uri = "/open", .method = HTTP_POST, .handler = hello, .user_ctx = "open" }, false) == ESP_OK);
    assert(segap_web_register(&(httpd_uri_t){ .uri = "/open", .method = HTTP_POST, .handler = hello }, false) == ESP_ERR_INVALID_STATE);
    const char *bad[] = { "/", "open", "", "/api/v1/status", "/api/x" };
    for (int i = 0; i < 5; i++) assert(segap_web_register(&(httpd_uri_t){ .uri = bad[i], .method = HTTP_GET, .handler = hello }, false) == ESP_ERR_INVALID_ARG);
    assert(ask_raw(HTTP_POST, "/open", "", 0) == 200 && ask_raw(HTTP_GET, "/open", "", 0) == 405 && ask_raw(HTTP_GET, "/else", "", 0) == 404 && ask_raw(HTTP_POST, "/", "", 0) == 405);
    with = NULL;
    assert(ask_raw(HTTP_POST, "/open", "", 0) == 403);
    origin = "http://192.168.4.1"; assert(ask_raw(HTTP_POST, "/open", "", 0) == 200);
    origin = "http://evil.example"; with = "x"; assert(ask_raw(HTTP_POST, "/open", "", 0) == 403);
    origin = NULL; with = "segap";
    char keep[200]; strcpy(keep, cookie); cookie[0] = 0;
    assert(ask_raw(HTTP_GET, "/mine/x", "", 0) == 401 && ask_raw(HTTP_POST, "/open", "", 0) == 200);
    strcpy(cookie, keep);
    for (int i = 2; i < 16; i++) { char *u = malloc(10); snprintf(u, 10, "/many%d", i); many.uri = u; assert(segap_web_register(&many, true) == ESP_OK); }
    many.uri = "/one-more"; assert(segap_web_register(&many, true) == ESP_ERR_NO_MEM);
    assert(ask_raw(HTTP_GET, "/many15", "", 0) == 200);
}

static void test_login(void) {
    char old[200]; strcpy(old, cookie);
    cookie[0] = 0;
    from("192.168.20.9", "192.168.20.31");          // with a password from everywhere
    assert(GET("session") == 200 && says("\"setup\":false,\"admitted\":true,\"loggedIn\":false") && !says("SegAP"));
    assert(GET("status") == 401 && says("\"login\"") && POST("password", "{\"password\":\"taken over\"}") == 401);
    assert(POST("login", "{\"password\":\"long enough\"}") == 200 && strcmp(cookie, old) && GET("status") == 200);
    assert(POST("password", "{\"password\":\"even better\",\"old\":\"wrong one\"}") == 401 && says("wrong_password") && GET("status") == 200);
    assert(POST("password", "{\"password\":\"even better\",\"old\":\"long enough\"}") == 200 && GET("status") == 200);
    char now[200]; strcpy(now, cookie); strcpy(cookie, old);
    assert(GET("status") == 401);                   // the other sessions ended
    strcpy(cookie, now);
    assert(POST("logout", "") == 200); strcpy(cookie, now); assert(GET("status") == 401);
    cookie[0] = 0;
    for (int i = 0; i < 5; i++) assert(POST("login", i % 2 ? "{}" : "{\"password\":\"long enough\"}") == 401);
    assert(POST("login", "{\"password\":\"even better\"}") == 429 && atoi(answer_head("Retry-After")) == 10);
    from("192.168.20.10", "192.168.20.31"); assert(POST("login", "{\"password\":\"even better\"}") == 200);
    from("192.168.20.9", "192.168.20.31"); later(11); assert(POST("login", "{\"password\":\"even better\"}") == 200 && GET("status") == 200);
    later(12 * 3600 + 1); assert(GET("status") == 401);

    assert(web_pass_load() == ESP_OK && !segap_web_in_setup() && POST("login", "{\"password\":\"even better\"}") == 200);     // as after a restart
    secret_error = ESP_FAIL;                        // unreadable must not look like a new board
    from("192.168.4.100", "192.168.4.1");
    assert(web_pass_load() != ESP_OK && !segap_web_in_setup() && GET("status") == 401 && POST("login", "{\"password\":\"even better\"}") == 503 && POST("password", "{\"password\":\"taken over\"}") == 503);
    secret_error = 0; strcpy(stored, "nonsense");
    assert(web_pass_load() != ESP_OK && !segap_web_in_setup() && POST("password", "{\"password\":\"taken over\"}") == 503);
}

int main(void) {
    config = cJSON_Parse("{\"ssid\":\"SegAP-0001\",\"groups\":[{\"id\":\"g1\",\"password\":\"hotspot-pass\",\"gateway\":\"192.168.4.1\"}],\"esp32\":{\"uplinks\":[\"wifi\"],\"wifi\":[{\"ssid\":\"Office\",\"password\":\"wifi-secret\"}]}}");
    assert(segap_web_register(&(httpd_uri_t){ .uri = "/mine/*", .method = HTTP_GET, .handler = hello, .user_ctx = "mine" }, true) == ESP_OK);
    assert(!segap_httpd() && segap_web_start() == ESP_OK && segap_httpd() && uri_count == 2);
    test_setup(); test_bodies(); test_calls(); test_jobs(); test_boards(); test_diagnostics(); test_remote(); test_upload(); test_pages(); test_login();
    const char *secrets[] = { "long enough", "even better", "hotspot-pass", "wifi-secret", "CODE-SECRET", "board-secret", "usb-secret", "taken over", "segap://" };
    for (size_t i = 0; i < sizeof secrets / sizeof *secrets; i++) assert(!strstr(logged, secrets[i]));
    puts("web server: all good");
    return 0;
}
