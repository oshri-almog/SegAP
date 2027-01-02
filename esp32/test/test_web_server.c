// The web server's handlers (all of segap_web/src) against a pretended board and web server: who gets in, what is refused,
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
    char status[40], type[60], out[90000];
    char set[16][2][600]; int sets, sent, detached, completed, closed;
} fake_t;
static fake_t f;
static uint32_t peer, own;
static bool crowd;              // several answers at once: only how many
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
    if (crowd) return ESP_OK;
    assert(f.sets < 12 && !f.sent);
    strcpy(f.set[f.sets][0], k); strcpy(f.set[f.sets++][1], v);
    return ESP_OK;
}
esp_err_t httpd_resp_send(httpd_req_t *r, const char *buf, ssize_t len) {
    (void)r;
    if (crowd) { __atomic_add_fetch(&f.sent, 1, __ATOMIC_SEQ_CST); return ESP_OK; }
    assert(!f.sent && len >= 0 && (size_t)len < sizeof f.out);      // exactly one answer
    memcpy(f.out, buf, (size_t)len); f.out[len] = 0;
    f.sent = 1;
    return ESP_OK;
}
static size_t chunks; static int chunk_breaks = -1;    // the browser goes away after that many pieces
esp_err_t httpd_resp_send_chunk(httpd_req_t *r, const char *buf, ssize_t len) {
    (void)r;
    assert(!f.sent);
    if (!len) { f.out[chunks] = 0; f.sent = 1; return ESP_OK; }
    if (!chunk_breaks--) return ESP_FAIL;
    assert(chunks + (size_t)len < sizeof f.out);
    memcpy(f.out + chunks, buf, (size_t)len);
    chunks += (size_t)len;
    return ESP_OK;
}
esp_err_t httpd_req_async_handler_begin(httpd_req_t *r, httpd_req_t **out) { f.detached = 1; *out = malloc(sizeof *r); memcpy(*out, r, sizeof *r); return ESP_OK; }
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
    return e == ESP_ERR_INVALID_ARG ? "invalid" : e == ESP_ERR_INVALID_STATE ? "busy" : e == ESP_ERR_NOT_FOUND || e == ESP_ERR_NOT_SUPPORTED || e == ESP_ERR_NO_MEM ? "unavailable" : e == ESP_ERR_TIMEOUT ? "timeout" : e == ESP_ERR_NOT_ALLOWED ? "forbidden" : e == ESP_ERR_INVALID_VERSION ? "conflict" : "failed";
}
esp_err_t segap_fail(segap_why_t *w, esp_err_t e, const char *fmt, ...) {
    if (!w) return e;
    va_list a; va_start(a, fmt); vsnprintf(w->text, sizeof w->text, fmt, a); va_end(a);
    return e;
}
static char tailnet_login[4];       // what is stored about it, "" = nothing
static const char *person = "";     // whose machine 100.101.2.3 is, "" = nobody's
bool segap_ts_person(esp_ip4_addr_t a, char login[64]) { strcpy(login, a.addr == ip("100.101.2.3") ? person : ""); return *login; }
esp_err_t segap_secret_get(const char *n, char *buf, size_t size) {
    if (!strcmp(n, "web.tailnet")) { snprintf(buf, size, "%s", tailnet_login); return *buf ? ESP_OK : ESP_ERR_NOT_FOUND; }
    assert(!strcmp(n, "web.pass") && size >= sizeof stored);
    if (secret_error) return secret_error;
    if (!stored[0]) return ESP_ERR_NOT_FOUND;
    strcpy(buf, stored);
    return ESP_OK;
}
esp_err_t segap_secret_set(const char *n, const char *v) {
    if (!strcmp(n, "web.tailnet")) { strcpy(tailnet_login, v ? v : ""); return ESP_OK; }
    assert(!strcmp(n, "web.pass")); if (secret_error) return secret_error; strcpy(stored, v); return ESP_OK; }
static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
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
    if (!strcmp(line, "wait")) { pthread_mutex_lock(&gate); pthread_mutex_unlock(&gate); }
    if (!strcmp(line, "hotspot")) return segap_fail(why, ESP_ERR_NOT_ALLOWED, "This command works only on the device's own USB console");
    *out = strdup("two \"lines\"\nof it\n");
    return ESP_OK;
}
void segap_restart(const char *why, uint32_t ms) { (void)why; assert(ms >= 500); restarts++; }
void segap_factory_reset(void) { resets++; }
static bool no_status;
cJSON *segap_status_json(void) { return no_status ? NULL : cJSON_Parse("{\"product\":\"p4\",\"radio\":{\"state\":\"UP\",\"chip\":\"ESP32-C5\",\"version\":\"2.13.1\",\"fw\":{\"running\":1}},\"uplinks\":[{\"name\":\"wifi\",\"pinned\":false},{\"name\":\"usb:u1\",\"pinned\":true}]}"); }
esp_err_t segap_confirm_update(void) { kept++; return ESP_OK; }
void segap_net_hotspot(segap_hotspot_t *h) { *h = (segap_hotspot_t){ .state = ap, .ssid = "SegAP-0001" }; h->ip.addr = ip("192.168.4.1"); h->mask.addr = ip("255.255.255.0"); }
esp_err_t segap_net_scan(segap_ap_t *out, size_t *n, segap_why_t *w) {
    if (++scans == 2) return segap_fail(w, ESP_FAIL, "No radio");
    assert(*n == 32);
    out[0] = (segap_ap_t){ .ssid = "Of\"fice", .rssi = -50, .channel = 6 };
    *n = 40;            // more than fit
    return ESP_OK;
}
void segap_ts_status(segap_ts_status_t *s) { *s = (segap_ts_status_t){ .name = "p4-0001.example.ts.net", .hostname = "p4-0001" }; s->ip.addr = ip("100.64.0.7"); }
void segap_ts_reset(void) { ts_resets++; }
void segap_agent_forget(void) { forgot++; }
esp_err_t segap_agent_enroll(const char *server, const char *code, segap_why_t *w) {
    snprintf(last, sizeof last, "%s|%s", server, code ? code : "-");
    return strstr(server, "bad") ? segap_fail(w, ESP_ERR_INVALID_ARG, "That is not a server address") : ESP_OK;
}
void segap_usb_watch(uint32_t s) { (void)s; }
esp_err_t segap_usb_board(const char *serial, segap_usb_board_t *b) {
    if (strcasecmp(serial, "0E5EA1000002")) return ESP_ERR_NOT_FOUND;
    serial = "0E5EA1000002";
    *b = (segap_usb_board_t){ .mode = "off", .state = SEGAP_BOARD_CONSOLE, .owns = { "usb", "wifi" } };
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
    assert(by == SEGAP_BY_PAGE_TRIAL);
    segap_why_t w = { 0 };
    cJSON *copy = cJSON_Duplicate(config, true);
    esp_err_t e = fn(copy, arg, &w);
    if (e != ESP_OK) { cJSON_Delete(copy); res->problems = cJSON_CreateArray(); cJSON_AddItemToArray(res->problems, cJSON_CreateString(w.text)); return ESP_ERR_INVALID_ARG; }
    cJSON_Delete(config); config = copy;
    strcpy(res->rev, "def"); res->changed = true;
    return ESP_OK;
}
esp_err_t segap_cfg_set_wifi(const char *ssid, const char *pass, segap_by_t by, segap_cfg_result_t *res) {
    assert(by == SEGAP_BY_PAGE_TRIAL);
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
static bool radio_file;
void segap_update_status(segap_update_status_t *s) { *s = (segap_update_status_t){ .version = "0.2.0-1", .what = radio_file ? SEGAP_FW_RADIO : SEGAP_FW_DEVICE, .build = radio_file ? 7 : 0 }; }

// ---- 0.3
static uint32_t trial; static segap_by_t trial_by; static esp_err_t put_error, keep_error; static int undone, looks, card_mounts;
void segap_cfg_mask(cJSON *doc) {
    cJSON *g;
    cJSON_ArrayForEach(g, cJSON_GetObjectItem(doc, "groups")) cJSON_ReplaceItemInObject(g, "password", cJSON_CreateString(SEGAP_MASK));
    cJSON_ArrayForEach(g, cJSON_GetObjectItem(cJSON_GetObjectItem(doc, "esp32"), "wifi")) cJSON_ReplaceItemInObject(g, "password", cJSON_CreateString(SEGAP_MASK));
}
uint32_t segap_cfg_trial_left(void) { return trial; }
segap_by_t segap_cfg_trial_by(void) { return trial_by; }
esp_err_t segap_cfg_keep(void) { return keep_error; }
void segap_cfg_undo(const char *why) { assert(why[0]); undone++; }
esp_err_t segap_cfg_put(const cJSON *doc, const char *base, segap_by_t by, segap_cfg_result_t *res) {
    assert(by == SEGAP_BY_PAGE_TRIAL && cJSON_IsObject(doc));
    snprintf(last, sizeof last, "%s|%d", base, cJSON_GetArraySize(cJSON_GetObjectItem(doc, "long")));
    if (put_error == ESP_ERR_INVALID_ARG) res->problems = cJSON_CreateStringArray((const char *[]){ "one", "two" }, 2);
    if (put_error) return put_error;
    strcpy(res->rev, "new"); res->changed = true; trial = 300; trial_by = by;
    return ESP_OK;
}
esp_err_t segap_cfg_select_profile(const char *id, segap_by_t by, segap_cfg_result_t *res) {
    assert(by == SEGAP_BY_PAGE_TRIAL); snprintf(last, sizeof last, "%s", id); strcpy(res->rev, "def"); return ESP_OK;
}
esp_err_t segap_cfg_enable_network(const char *id, bool on, segap_by_t by, segap_cfg_result_t *res) {
    assert(by == SEGAP_BY_PAGE_TRIAL); snprintf(last, sizeof last, "%s|%d", id, on); strcpy(res->rev, "def"); return ESP_OK;
}
esp_err_t segap_net_hotspot_set(bool on, uint32_t ms, segap_why_t *w) { (void)ms; ap = on ? SEGAP_AP_RUNNING : SEGAP_AP_STOPPED; return on && trial == 7 ? segap_fail(w, ESP_FAIL, "No radio") : ESP_OK; }
esp_err_t segap_net_uplink_use(const char *n, segap_why_t *w) { snprintf(last, sizeof last, "%s", n); return !strcmp(n, "eth") ? segap_fail(w, ESP_ERR_INVALID_STATE, "Ethernet isn't up") : ESP_OK; }
size_t segap_net_channels(bool band5, uint8_t *out, size_t max) { assert(max >= 2); out[0] = band5 ? 36 : 1; out[1] = band5 ? 149 : 2; return 2; }
esp_err_t segap_net_survey(bool band5, segap_channel_t *out, size_t *n, segap_why_t *w) {
    if (band5) return segap_fail(w, ESP_ERR_NOT_SUPPORTED, "The own radio has 2.4 GHz only");
    out[0] = (segap_channel_t){ 1, 4, -40, false }; out[1] = (segap_channel_t){ 6, 0, 0, true }; *n = 2;
    return ESP_OK;
}
static void put_ip(esp_ip4_addr_t *a, const char *t) { a->addr = ip(t); }
size_t segap_net_segments(segap_segment_t *s, size_t max) {
    assert(max == SEGAP_SEGS);
    s[0] = (segap_segment_t){ .on = "radio0", .net_id = "g1", .up = true, .channel = 1 }; put_ip(&s[0].ip, "192.168.4.1"); put_ip(&s[0].mask, "255.255.255.0");
    s[1] = (segap_segment_t){ .on = "wifi:u2", .net_id = "g1", .up = true, .channel = 3 }; put_ip(&s[1].ip, "10.49.128.193"); put_ip(&s[1].mask, "255.255.255.192");
    s[2] = (segap_segment_t){ .on = "eth", .net_id = "g2" }; put_ip(&s[2].ip, "192.168.20.1"); put_ip(&s[2].mask, "255.255.255.0");    // down: an uplink has these addresses
    return 3;
}
size_t segap_net_uplinks(segap_uplink_t *u, size_t max) {
    assert(max == SEGAP_UPLINKS);
    u[0] = (segap_uplink_t){ .name = "wifi", .state = SEGAP_UP_STANDBY, .up = true }; u[1] = (segap_uplink_t){ .name = "usb:u1", .state = SEGAP_UP_ACTIVE, .current = true };
    return 2;
}
size_t segap_net_clients(segap_client_t *c, size_t max) {
    assert(max == SEGAP_CLIENTS);
    c[0] = (segap_client_t){ .mac = { 14, 94, 161, 0, 0, 17 }, .hostname = "<b>\"phone", .on = "radio0", .net_id = "g1", .rssi = -51, .rx = 5000000000ull }; put_ip(&c[0].ip, "192.168.4.100");
    c[1] = (segap_client_t){ .on = "eth", .net_id = "g2" }; put_ip(&c[1].ip, "192.168.20.5");
    return 2;
}
size_t segap_net_ports(segap_port_t *p, size_t max) { assert(max == 3); p[0] = (segap_port_t){ .name = "eth", .role = SEGAP_ROLE_LAN, .up = true }; p[1] = (segap_port_t){ .name = "usbeth" }; return 2; }
static uint32_t pings;
void segap_net_watch_pings(uint32_t s) { pings = s; }
bool segap_net_rtt(esp_ip4_addr_t a, uint16_t *ms, uint8_t *loss) { *ms = 3; *loss = a.addr == ip("192.168.7.1") ? 100 : 0; return a.addr != ip("192.168.20.5"); }
static bool no_plan;
segap_plan_t *segap_plan_get(void) {
    if (no_plan) return NULL;
    segap_plan_t *p = calloc(1, sizeof *p);
    p->n_net = 2; strcpy(p->net[0].id, "g1"); strcpy(p->net[0].name, "Home"); strcpy(p->net[1].id, "g2"); strcpy(p->net[1].name, "Empty");
    p->n_seg = 2; strcpy(p->seg[0].name, "radio0"); p->seg[0].first = true; put_ip(&p->seg[0].ip, "192.168.4.1"); strcpy(p->seg[1].name, "wifi:u2"); put_ip(&p->seg[1].ip, "10.49.128.193");
    p->n_link = 2; p->link[0].enabled = p->link[0].router = p->link[0].source = p->link[1].enabled = true;
    return p;
}
void segap_plan_free(segap_plan_t *p) { free(p); }
int segap_plan_link_by_serial(const segap_plan_t *p, const char *serial) { (void)p; return !strcmp(serial, "0E5EA1000001") ? 0 : !strcmp(serial, "0E5EA1000002") ? 1 : -1; }
size_t segap_usb_boards(segap_usb_board_t *b, size_t max) {
    assert(max == SEGAP_USB_BOARDS);
    b[0] = (segap_usb_board_t){ .serial = "0E5EA1000001", .link_id = "u1", .name = "XIAO", .state = SEGAP_BOARD_READY, .halow = "sta", .halow_up = true, .halow_rssi = -60 }; put_ip(&b[0].ip, "192.168.7.1");
    b[1] = (segap_usb_board_t){ .serial = "0E5EA1000002", .link_id = "u2", .name = "RC32 \"A\"", .state = SEGAP_BOARD_READY };
    b[2] = (segap_usb_board_t){ .serial = "0E5EA1000003", .state = SEGAP_BOARD_ERROR, .error = "wrong RC32 password" };
    return 3;
}
esp_netif_t *segap_usb_netif(const char *serial) { return serial[11] == '3' ? NULL : (esp_netif_t *)1; }
int esp_netif_get_mac(esp_netif_t *n, uint8_t mac[6]) { (void)n; memcpy(mac, "\x0e\x5e\xa1\0\0\x31", 6); return ESP_OK; }
static const char *lists[2];
char *segap_usb_board_text(const char *serial, segap_board_json_t what, size_t *n, uint32_t *age) {
    const char *t = what == SEGAP_BOARD_STATUS ? "{}" : serial[11] < '3' ? lists[serial[11] - '1'] : NULL;
    if (age) *age = 2400;
    if (n && t) *n = strlen(t);
    return t ? strdup(t) : NULL;
}
void segap_agent_status(segap_agent_status_t *a) { *a = (segap_agent_status_t){ .device_name = "My P4" }; }
cJSON *segap_gps_status(void) { return cJSON_Parse("{\"state\":\"fix\",\"sats\":9}"); }
char *segap_gps_raw(void) { return strdup("$GPGGA,1\r\n$GPRMC,2\n"); }
void segap_gps_look(void) { looks++; }
void segap_eth_look(void) { looks++; }
bool segap_main_port_computer(void) { return true; }
static int reads, asked_login, tried_again, set_calls; static segap_change_t usb_change; static esp_err_t set_error;
esp_err_t segap_usb_login_read(const char *s, segap_why_t *w) { (void)s; reads++; return login_refused ? segap_fail(w, ESP_ERR_TIMEOUT, "The board doesn't answer on its console") : ESP_OK; }
esp_err_t segap_usb_login_ask(const char *s) { assert(!strcmp(s, "0E5EA1000002")); asked_login++; return ESP_OK; }
void segap_usb_try_again(const char *s) { tried_again += s ? 1 : 100; }
cJSON *segap_usb_config_get(const char *s, char rev[17], esp_err_t *e, segap_why_t *w) {
    (void)s;
    if (login_refused) { *e = segap_fail(w, ESP_ERR_NOT_ALLOWED, "No working login"); return NULL; }
    strcpy(rev, "0011223344556677"); *e = ESP_OK;
    return cJSON_Parse("{\"sys\":{\"hostname\":\"rc32-a\"}}");
}
esp_err_t segap_usb_config_set(const char *s, const cJSON *c, const char *rev, segap_why_t *w) {
    char *t = cJSON_PrintUnformatted(c);
    snprintf(last, sizeof last, "%s|%s|%s", s, rev, t);
    free(t); set_calls++;
    return set_error ? segap_fail(w, set_error, "usb comes from the configuration") : ESP_OK;
}
segap_change_t segap_usb_config_state(const char *s, segap_why_t *w) { (void)s; if (usb_change == SEGAP_CHANGE_UNDONE) strcpy(w->text, "It had no internet"); return usb_change; }
static esp_err_t ask_error; static int questions;
esp_err_t segap_usb_ask(const char *s, segap_ask_t what, const char *arg, cJSON **answer, segap_why_t *w) {
    questions++;
    snprintf(last, sizeof last, "%s|%d|%s", s, what, arg ? arg : "-");
    if (ask_error) return segap_fail(w, ask_error, "The board has no HaLow client");
    *answer = what == SEGAP_ASK_RESTART ? NULL : cJSON_Parse("{\"from\":\"the board\"}");
    return ESP_OK;
}
static char track[40000]; static esp_err_t card_error;
void segap_store_mount(void) { card_mounts++; }
esp_err_t segap_store_eject(segap_why_t *w) { return card_error ? segap_fail(w, card_error, "There is no card") : ESP_OK; }
esp_err_t segap_store_format(segap_why_t *w) { (void)w; strcpy(last, "format"); return ESP_OK; }
esp_err_t segap_store_delete(const char *p, segap_why_t *w) { (void)w; snprintf(last, sizeof last, "%s", p); return ESP_OK; }
cJSON *segap_store_list(const char *dir, int from, int max, segap_why_t *w) {
    snprintf(last, sizeof last, "%s|%d|%d", dir, from, max);
    if (card_error) { segap_fail(w, card_error, "There is no card"); return NULL; }
    cJSON *l = cJSON_CreateArray();
    for (int i = 0; i < (from ? 3 : max); i++) { cJSON *x = cJSON_CreateObject(); cJSON_AddNumberToObject(x, "size", i); cJSON_AddItemToArray(l, x); }
    return l;
}
esp_err_t segap_store_read(const char *p, size_t at, void *buf, size_t *n, segap_why_t *w) {
    if (card_error || strstr(p, "missing")) return segap_fail(w, card_error ? card_error : ESP_ERR_NOT_FOUND, "There is no such file");
    size_t all = strlen(track);
    if (*n > all - at) *n = all - at;
    memcpy(buf, track + at, *n);
    return ESP_OK;
}

// ---- 0.4
static esp_err_t thing_error, updates_error; static segap_lane_status_t lane;
cJSON *segap_things_json(size_t max, bool values) { assert(max == 128 && values); return cJSON_Parse("{\"services\":[],\"devices\":[],\"more\":false}"); }
esp_err_t segap_things_do(const char *what, const cJSON *args, bool by_server, segap_why_t *w) {
    assert(!by_server && cJSON_IsObject(args));
    const char *id = cJSON_GetStringValue(cJSON_GetObjectItem(args, "id")), *key = cJSON_GetStringValue(cJSON_GetObjectItem(args, "key"));
    snprintf(last, sizeof last, "%s|%s|%s", what, id ? id : "-", key ? key : "-");
    return thing_error ? segap_fail(w, thing_error, "The sensor didn't answer") : ESP_OK;
}
void segap_lane_status(segap_lane_status_t *s) { *s = lane; }
esp_err_t segap_lane_echo(uint32_t bytes, uint32_t count, segap_lane_echo_t *out, segap_why_t *w) {
    snprintf(last, sizeof last, "%u|%u", (unsigned)bytes, (unsigned)count);
    if (lane.state != SEGAP_LANE_UP) return segap_fail(w, ESP_ERR_NOT_SUPPORTED, "The radio needs new firmware");
    *out = (segap_lane_echo_t){ count, count - 1, 0, 600, 900, 2400 };
    return ESP_OK;
}
cJSON *segap_updates_json(bool all) { assert(all); return cJSON_Parse("{\"now\":{\"state\":\"NONE\"}}"); }
esp_err_t segap_updates_check(segap_from_t from, segap_why_t *w) { snprintf(last, sizeof last, "check %d", from); return updates_error ? segap_fail(w, updates_error, "Just looked") : ESP_OK; }
esp_err_t segap_updates_install(const segap_updates_pick_t *p, segap_why_t *w) {
    assert(!p->by_server);
    snprintf(last, sizeof last, "%d|%d|%s", p->from, p->what, p->version);
    return updates_error ? segap_fail(w, updates_error, "A firmware is on trial") : ESP_OK;
}
static int server_allowed = -1;
esp_err_t segap_updates_allow_server(bool on) { server_allowed = on; return updates_error; }

// ---------------------------------------------------------------- asking

static char cookie[200] = "";
static const char *extra[2], *host = "192.168.4.1", *with = "segap", *origin;
static size_t claim;            // a Content-Length without the content
static int lost = -1;

static int ask_raw(int method, const char *uri, const char *body, size_t len) {
    httpd_req_t r = { .handle = &f, .method = method };
    int n = 0;
    memset(&f, 0, sizeof f);
    chunks = 0;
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
static void wait_done(void);
// A call whose answer comes later
static int ask_later(int method, const char *call, const char *body) {
    int s = ask(method, call, body);
    if (!f.detached) return s;
    wait_done();
    return atoi(f.status);
}
#define PUT(call, body) ask(HTTP_PUT, call, body)
#define LGET(call) ask_later(HTTP_GET, call, NULL)
#define LPOST(call, body) ask_later(HTTP_POST, call, body)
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
    assert(POST("hotspot", "{\"ssid\":\"New\",\"address\":\"10.1.2.1\"}") == 200 && says("\"rev\":\"def\",\"changed\":true,\"trialS\":0"));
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

static void test_config(void) {
    assert(GET("config") == 200 && says("\"rev\":\"abc\",\"config\":{") && says(SEGAP_MASK) && !says("hotspot-pass") && !says("wifi-secret"));
    trial = 0;
    assert(PUT("config", "{\"baseRev\":\"abc\",\"config\":{\"a\":1}}") == 200 && says("\"rev\":\"new\",\"changed\":true,\"trialS\":300") && !strcmp(last, "abc|0"));
    const char *bad[] = { "{}", "{\"config\":{}}", "{\"baseRev\":\"abc\"}", "{\"baseRev\":\"abc\",\"config\":[]}", "{\"baseRev\":\"\",\"config\":{}}", "x" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) assert(PUT("config", bad[i]) == 400);
    char *big = malloc(70000), *p = big + sprintf(big, "{\"baseRev\":\"abc\",\"config\":{\"long\":[1");
    while (p - big < 65000) p += sprintf(p, ",{\"n\":1}");
    strcpy(p, "]}}");
    assert(PUT("config", big) == 200 && atoi(strchr(last, '|') + 1) > 7000);        // much more than other requests may have
    assert(POST("profile", big) == 413);
    memset(p, ' ', 3000); p[3000] = 0;
    assert(PUT("config", big) == 413);
    free(big);
    with = NULL; assert(PUT("config", "{\"baseRev\":\"abc\",\"config\":{}}") == 403); with = "segap";
    put_error = ESP_ERR_INVALID_ARG; assert(PUT("config", "{\"baseRev\":\"abc\",\"config\":{}}") == 400 && says("\"message\":\"one\"") && says("[\"one\",\"two\"]"));
    put_error = ESP_ERR_INVALID_VERSION; assert(PUT("config", "{\"baseRev\":\"old\",\"config\":{}}") == 409 && says("conflict") && says("changed meanwhile"));
    put_error = ESP_ERR_INVALID_STATE; trial = 77; trial_by = SEGAP_BY_SERVER;
    assert(PUT("config", "{\"baseRev\":\"abc\",\"config\":{}}") == 409 && says("The management server is changing the settings: try again in 77 s"));
    trial_by = SEGAP_BY_PAGE_TRIAL; assert(PUT("config", "{\"baseRev\":\"abc\",\"config\":{}}") == 409 && !says("server"));
    put_error = 0;
    keep_error = ESP_ERR_INVALID_STATE; assert(POST("settings/keep", "") == 409 && says("busy")); keep_error = 0;
    assert(POST("settings/keep", "") == 200 && POST("settings/revert", "") == 200 && undone == 1);
    assert(POST("profile", "{\"id\":\"p2\"}") == 200 && !strcmp(last, "p2") && says("trialS") && POST("profile", "{}") == 400);
    assert(POST("network", "{\"id\":\"g1\",\"on\":false}") == 200 && !strcmp(last, "g1|0") && POST("network", "{\"id\":\"g1\",\"on\":1}") == 400);
    assert(LPOST("hotspot/state", "{\"on\":false}") == 200 && says("STOPPED") && LPOST("hotspot/state", "{\"on\":true}") == 200 && says("RUNNING") && POST("hotspot/state", "{}") == 400);
    trial = 7; assert(LPOST("hotspot/state", "{\"on\":true}") == 500 && says("No radio")); trial = 0;
}

static void test_network_password(void) {
    #define ASK "{\"id\":\"g1\",\"pagePassword\":\"long enough\"}"
    assert(POST("network/password", ASK) == 200 && !strcmp(f.out, "{\"password\":\"hotspot-pass\"}"));
    from("10.49.128.200", "192.168.4.1"); assert(POST("network/password", ASK) == 200);         // a device on a HaLow board's radio
    from("100.101.2.3", "100.64.0.7"); assert(POST("network/password", ASK) == 200);           // over Tailscale
    from("192.168.20.9", "192.168.20.31"); assert(POST("network/password", ASK) == 403 && says("own networks or over Tailscale") && !says("hotspot-pass"));    // an uplink; a port with the same addresses is down
    from("192.168.20.9", "100.64.0.7"); assert(POST("network/password", ASK) == 403);
    from("192.168.4.100", "192.168.4.1");
    assert(POST("network/password", "{\"id\":\"g1\",\"pagePassword\":\"wrong one\"}") == 401 && says("wrong_password") && POST("network/password", "{\"id\":\"g1\"}") == 401);
    assert(POST("network/password", "{\"id\":\"g9\",\"pagePassword\":\"long enough\"}") == 404 && POST("network/password", "{}") == 400);
}

static void test_uplinks(void) {
    assert(GET("uplinks") == 200 && says("{\"pinned\":\"usb:u1\",\"uplinks\":[{\"name\":\"wifi\""));
    assert(POST("uplink/use", "{\"name\":\"usb:u1\"}") == 200 && !strcmp(last, "usb:u1") && POST("uplink/use", "{\"name\":\"auto\"}") == 200 && !strcmp(last, "auto"));
    assert(POST("uplink/use", "{\"name\":\"eth\"}") == 409 && says("isn't up") && POST("uplink/use", "{\"name\":\"radio0\"}") == 400 && POST("uplink/use", "{}") == 400);
    assert(GET("channels") == 200 && says("\"channels\":[1,2],\"survey\":{\"state\":\"idle\",\"channels\":[]}") && GET("channels?band=5g") == 200 && says("[36,149]") && GET("channels?band=6g") == 400);
    assert(POST("channels/survey", "{}") == 400 && POST("channels/survey", "{\"band\":\"2g\"}") == 202); job_done("channels?band=2g");
    assert(says("\"done\"") && says("{\"channel\":1,\"networks\":4,\"strongest\":-40,\"best\":false},{\"channel\":6,\"networks\":0,\"strongest\":null,\"best\":true}"));
    assert(POST("channels/survey", "{\"band\":\"5g\"}") == 202); job_done("channels?band=5g"); assert(says("failed") && says("2.4 GHz only"));
}

static void test_map(void) {
    lists[0] = " {\"devices\":[{\"host\":\"a}\"}]}"; lists[1] = "{\"cut\":[";
    assert(GET("map?watch=1") == 200 && pings == 20);
    cJSON *m = cJSON_Parse(f.out);
    assert(m && says("\"me\":{\"name\":\"My P4\",\"ip\":\"192.168.4.1\"") && says("\"gps\":{\"state\":\"fix\",\"sats\":9}") && says("\"ifs\":[[\"wifi\",\"apsta\",true],[\"eth\",\"lan\",true]]"));
    assert(says("\"uplink\":\"usb:u1\",\"networks\":[{\"id\":\"g1\",\"name\":\"Home\",\"gateway\":\"192.168.4.1\",\"on\":[\"radio0\",\"wifi:u2\"]},{\"id\":\"g2\",\"name\":\"Empty\",\"gateway\":null,\"on\":[]}]"));
    assert(says("\"mac\":\"0e:5e:a1:00:00:11\"") && says("\"band\":\"2g\",\"rttMs\":3,\"loss\":0,\"ageS\":0") && says("\"rx\":5000000000") && says("\"rssi\":null,\"band\":null,\"rttMs\":null,\"loss\":null"));
    const cJSON *b = cJSON_GetObjectItem(m, "boards"), *first = cJSON_GetArrayItem(b, 0), *second = cJSON_GetArrayItem(b, 1), *third = cJSON_GetArrayItem(b, 2);
    assert(cJSON_GetArraySize(b) == 3 && cJSON_GetObjectItem(cJSON_GetObjectItem(first, "clients"), "devices") && cJSON_IsNull(cJSON_GetObjectItem(second, "clients")) && cJSON_IsNull(cJSON_GetObjectItem(third, "clients")));
    assert(!strcmp(field(first, "role"), "wan") && !strcmp(field(first, "uplink"), "active") && cJSON_IsNull(cJSON_GetObjectItem(first, "rttMs")) && !strcmp(field(first, "ownMac"), "0e:5e:a1:00:00:31"));
    assert(!strcmp(field(second, "role"), "lan") && cJSON_IsNull(cJSON_GetObjectItem(second, "uplink")) && says("\"on\":[{\"on\":\"wifi:u2\",\"net\":\"g1\",\"channel\":3,\"up\":true}]"));
    assert(!strcmp(field(third, "role"), "off") && cJSON_IsNull(cJSON_GetObjectItem(third, "linkId")) && cJSON_IsNull(cJSON_GetObjectItem(third, "ownMac")));
    cJSON_Delete(m);
    lists[0] = "{},\"me\":{}"; lists[1] = "[]"; no_plan = true; pings = 0;         // breaks out of its place; no object; no plan yet
    assert(GET("map") == 200 && !pings && (m = cJSON_Parse(f.out)) && says("\"networks\":[]"));
    cJSON_ArrayForEach(b, cJSON_GetObjectItem(m, "boards")) assert(cJSON_IsNull(cJSON_GetObjectItem(b, "clients")) && cJSON_IsNull(cJSON_GetObjectItem(b, "clientsAgeS")));
    cJSON_Delete(m);
    no_plan = false;
    chunk_breaks = 3; GET("map"); assert(!f.sent); chunk_breaks = -1;
}

static void test_board_settings(void) {
    #define S "serial=0e5ea1000002"
    login_refused = false;
    assert(LGET("board/config?" S) == 200 && says("{\"rev\":\"0011223344556677\",\"config\":{\"sys\":{\"hostname\":\"rc32-a\"}},\"owns\":[\"usb\",\"wifi\"]}"));
    assert(GET("board/config") == 400 && GET("board/config?serial=0E5EA1000009") == 503);
    login_refused = true; assert(LGET("board/config?" S) == 403 && says("No working login")); login_refused = false;
    assert(GET("board/config/state?" S) == 200 && says("{\"state\":\"none\",\"message\":\"\"}"));
    assert(POST("board/config", SERIAL ",\"ifRev\":\"1\"}") == 400 && POST("board/config", SERIAL ",\"ifRev\":\"1\",\"changes\":{}}") == 400 && POST("board/config", SERIAL ",\"changes\":{\"a\":1}}") == 400 && !set_calls);
    assert(POST("board/config", SERIAL ",\"ifRev\":\"11\",\"changes\":{\"wan\":{\"ifs\":{\"sta\":{\"dns\":[\"1.1.1.1\"]}}}}}") == 202);
    job_done("board/config/state?" S);
    assert(set_calls == 1 && !strcmp(last, "0E5EA1000002|11|{\"wan\":{\"ifs\":{\"sta\":{\"dns\":[\"1.1.1.1\"]}}}}"));
    usb_change = SEGAP_CHANGE_UNDONE; assert(GET("board/config/state?" S) == 200 && says("\"undone\",\"message\":\"It had no internet\""));
    set_error = ESP_ERR_INVALID_ARG; usb_change = SEGAP_CHANGE_DONE;
    assert(POST("board/config", SERIAL ",\"ifRev\":\"11\",\"changes\":{\"usb\":{\"mode\":\"x\"}}}") == 202); job_done("board/config/state?" S);
    assert(says("failed") && says("comes from the configuration")); set_error = 0;

    assert(POST("board/clear", SERIAL "}") == 200 && asked_login == 1 && POST("board/clear", "{}") == 400);
    assert(POST("board/try-again", SERIAL "}") == 200 && tried_again == 1 && POST("board/try-again", "{}") == 200 && tried_again == 101);
    assert(POST("board/login-read", SERIAL "}") == 202); job_done("board/job"); assert(says("done") && reads == 1);
    login_refused = true; assert(POST("board/login-read", SERIAL "}") == 202); job_done("board/job"); assert(says("failed") && says("console")); login_refused = false;

    questions = 0;
    assert(POST("board/halow-scan", SERIAL "}") == 202 && says("running"));
    int n = 0, st;
    while ((st = POST("board/halow-scan", SERIAL "}")) == 202) { assert(n++ < 3000); usleep(1000); }
    assert(st == 200 && says("the board") && questions == 1);
    assert(POST("board/halow-scan", SERIAL "}") == 202 && questions <= 2);          // handed out once
    later(61); usleep(20000); assert(POST("board/halow-scan", SERIAL "}") != 500);
    ask_error = ESP_ERR_NOT_SUPPORTED;
    for (n = 0; (st = GET("board/halow-channels?" S "&region=US")) == 202; n++) { assert(n < 3000); usleep(1000); }
    assert(says("no HaLow client") && !strcmp(last, "0E5EA1000002|1|US") && st >= 500); ask_error = 0;
    assert(GET("board/halow-channels?" S "&region=us") == 400 && GET("board/halow-channels?" S "&region=USA") == 400);

    assert(LPOST("board/restart", SERIAL "}") == 200 && !strcmp(f.out, "{}") && !strcmp(last, "0E5EA1000002|2|-"));
    assert(LGET("board/firmware?" S) == 200 && !strcmp(last, "0E5EA1000002|3|-") && says("the board"));
    assert(LPOST("board/firmware", SERIAL ",\"do\":\"check\"}") == 200 && !strcmp(last, "0E5EA1000002|4|-"));
    assert(LPOST("board/firmware", SERIAL ",\"do\":\"install\",\"version\":\"1.11.0\",\"ask\":0}") == 200 && !strcmp(last, "0E5EA1000002|5|1.11.0"));
    assert(POST("board/firmware", SERIAL "}") == 400 && POST("board/restart", "{\"serial\":\"0E5EA1000009\"}") == 503);
    assert(POST("usb/console-computer", "") == 200 && says("{\"computer\":true}"));
}

static void test_card(void) {
    assert(GET("gps/raw") == 200 && says("{\"lines\":[\"$GPGGA,1\",\"$GPRMC,2\"]}") && POST("gps/look", "") == 200 && POST("ethernet/look", "") == 200 && looks == 2 && POST("card/mount", "") == 200 && card_mounts == 1);
    assert(LGET("card/files?dir=logs") == 200 && !strcmp(last, "logs|0|101") && says("\"more\":true") && says("\"size\":99}") && !says("\"size\":100"));
    assert(LGET("card/files?dir=logs&from=100") == 200 && !strcmp(last, "logs|100|101") && says("\"more\":false") && LGET("card/files") == 200 && !strncmp(last, "|0", 2));
    assert(GET("card/files?dir=..") == 400 && GET("card/files?dir=a%2Fb") == 400 && GET("card/files?from=-1") == 400);
    for (char *p = track; p - track < 39000; ) p += sprintf(p, "2027-01-01T10:20:30Z,12.5,-7.25,100,3,90,5,9\n");
    strcat(track, "2027-01-01T10:20:31Z,12.5,-7.25");              // without a line end
    assert(LGET("card/file?path=track%2F2027-01-01.csv") == 200 && !strcmp(f.out, track) && !strncmp(f.type, "text/csv", 8) && strstr(answer_head("Content-Disposition"), "\"2027-01-01.csv\"") && !f.closed);
    track[2300] = 0;
    strcat(track, "\n2027-01-01T10:20:31Z,12.5,-7.25");
    assert(LGET("card/file?path=track/2027-01-01.csv&as=gpx") == 200 && !strncmp(f.out, "<?xml", 5) && strstr(f.out, "10:20:31Z</time></trkpt>\n</trkseg></trk></gpx>\n") && strstr(answer_head("Content-Disposition"), "\"2027-01-01.gpx\""));
    assert(GET("card/file?path=logs/a.log&as=gpx") == 400 && GET("card/file?path=track/a.csv&as=pdf") == 400 && GET("card/file?path=../config.a") == 400 && GET("card/file?path=logs/..") == 400 && GET("card/file") == 400);
    assert(LGET("card/file?path=logs/missing.log") == 503 && says("no such file") && !f.closed);
    chunk_breaks = 0; LGET("card/file?path=logs/a.log"); assert(!f.sent && f.closed); chunk_breaks = -1;
    assert(LPOST("card/delete", "{\"path\":\"logs/a.log\"}") == 200 && !strcmp(last, "logs/a.log") && POST("card/delete", "{\"path\":\"/etc\"}") == 400 && POST("card/delete", "{}") == 400);
    assert(POST("card/format", "{}") == 400 && POST("card/format", "{\"confirm\":true}") == 400 && LPOST("card/format", "{\"confirm\":\"format\"}") == 200 && !strcmp(last, "format"));
    assert(LPOST("card/eject", "") == 200); card_error = ESP_ERR_NOT_FOUND;
    assert(LPOST("card/eject", "") == 503 && says("no card") && LGET("card/files?dir=logs") == 503 && says("no card")); card_error = 0;
}

static void test_crowd(void) {          // four may wait for their answer, a fifth is told so
    pthread_mutex_lock(&gate);
    crowd = true;
    for (int i = 0; i < 4; i++) { assert(POST("console", "{\"line\":\"wait\"}") == 0); usleep(2000); }
    crowd = false;
    assert(POST("console", "{\"line\":\"wait\"}") == 409 && says("busy") && GET("status") == 200);       // the page goes on meanwhile
    crowd = true; f.sent = 0;
    pthread_mutex_unlock(&gate);
    for (int i = 0; __atomic_load_n(&f.sent, __ATOMIC_SEQ_CST) < 4; i++) { assert(i < 3000); usleep(1000); }
    usleep(5000);
    crowd = false;
    assert(LPOST("console", "{\"line\":\"status\"}") == 200);
}

static void test_diagnostics(void) {
    assert(GET("diagnostics") == 200 && says("\"internal\":{\"free\":") && says("\"task\":\"sg_net\"") && says("\"lastStart\":\"restart\"") && says("2.13.1") && says("\"used\":2,\"most\":32"));
    assert(GET("ping") == 200 && says("idle") && POST("ping", "{}") == 400 && POST("ping", "{\"target\":\"a b\"}") == 400 && POST("ping", "{\"target\":\"1.1.1.1\",\"uplink\":\"ap\"}") == 400);
    assert(POST("ping", "{\"target\":\"1.1.1.1\"}") == 202); job_done("ping");
    assert(says("done") && says("\"sent\":4,\"received\":3,\"avgMs\":12.3"));
    assert(POST("ping", "{\"target\":\"1.1.1.1\",\"uplink\":\"usb:u1\"}") == 202); job_done("ping");
    assert(says("\"received\":0}"));
    assert(POST("ping", "{\"target\":\"nowhere.example\"}") == 202); job_done("ping");
    assert(says("failed") && says("There is no nowhere.example"));
}

static void test_remote(void) {
    assert(LPOST("console", "{\"line\":\"status\"}") == 200 && says("\"output\":\"two \\\"lines\\\"\\nof it\\n\"") && !strcmp(last, "status|0"));
    assert(LPOST("console", "{\"line\":\"restart\",\"dangerous\":true}") == 200 && !strcmp(last, "restart|1"));
    assert(LPOST("console", "{\"line\":\"hotspot\"}") == 403 && says("only on the device's own"));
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
    assert(atoi(f.status) == 200 && says("{\"what\":\"device\",\"version\":\"0.2.0-1\",\"restarting\":true}") && restarts == 1 && written == n && !strcmp(sum, "-") && !f.closed);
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
    radio_file = true;
    ask_raw(HTTP_POST, "/api/v1/firmware", img, n); wait_done();
    assert(atoi(f.status) == 200 && says("\"what\":\"radio\",\"version\":\"0.2.0-1\",\"build\":7") && restarts == 4);
    free(img);
}

#define KEY "000102030405060708090a0b0c0d0e0f"
static void test_things(void) {
    assert(GET("things") == 200 && says("\"devices\":[]") && ask(HTTP_POST, "things", "{}") == 405 && GET("things/pair") == 405 && POST("things/other", "{}") == 404);
    const char *calls[] = { "pair", "add", "set", "forget", "send", "key" };
    for (int i = 0; i < 6; i++) {
        char call[24], want[60];
        snprintf(call, sizeof call, "things/%s", calls[i]);
        snprintf(want, sizeof want, "%s|n:0e5ea1000051|-", calls[i]);
        last[0] = 0;
        assert(LPOST(call, "[]") == 400 && !last[0]);
        assert(LPOST(call, "{\"id\":\"n:0e5ea1000051\"}") == 200 && !strcmp(last, want) && !strcmp(f.out, "{}"));
        assert(f.detached == !strcmp(calls[i], "send"));        // only that one waits for a sensor
    }
    assert(POST("things/pair?x=1", "{}") == 200 && !strncmp(last, "pair|", 5));
    assert(POST("things/key", "{\"id\":\"client\",\"via\":\"espnow\",\"key\":\"" KEY "\"}") == 200 && !strcmp(last, "key|client|" KEY) && !says(KEY));
    thing_error = ESP_ERR_TIMEOUT; assert(LPOST("things/send", "{}") == 504 && says("didn't answer"));
    thing_error = ESP_ERR_INVALID_STATE; assert(POST("things/add", "{}") == 409);
    thing_error = ESP_ERR_NOT_FOUND; assert(POST("things/forget", "{}") == 503);
    thing_error = ESP_ERR_INVALID_ARG; assert(POST("things/key", "{\"key\":\"" KEY "\"}") == 400 && !says(KEY));
    thing_error = ESP_OK;
}

static void test_radio(void) {
    lane = (segap_lane_status_t){ .state = SEGAP_LANE_OLD };
    assert(GET("radio") == 200 && says("\"chip\":\"ESP32-C5\"") && says("\"fw\":{\"running\":1}") && says("\"lane\":{\"state\":\"OLD\"") && says("\"memory\":null,\"channel\":null,\"uptimeS\":null"));
    assert(LPOST("radio/echo", "{}") == 503 && !strcmp(last, "50|100"));
    lane = (segap_lane_status_t){ .state = SEGAP_LANE_UP, .version = 1, .starts = 2, .sent = 3, .received = 4, .lost_out = 5, .lost_in = 6, .echo_us = 7, .known = true, .heap_free = 90000, .heap_lowest = 80000, .heap_block = 40000, .wifi_channel = 6, .uptime_s = 60 };
    assert(GET("radio") == 200 && says("\"lane\":{\"state\":\"UP\",\"version\":1,\"starts\":2,\"sent\":3,\"received\":4,\"lostOut\":5,\"lostIn\":6,\"echoUs\":7}") &&
           says("\"memory\":{\"free\":90000,\"lowest\":80000,\"block\":40000},\"channel\":6,\"uptimeS\":60"));
    no_status = true; assert(GET("radio") == 503); no_status = false;
    assert(LPOST("radio/echo", "{\"bytes\":1500,\"count\":200}") == 200 && !strcmp(last, "1500|200") && says("\"sent\":200,\"received\":199,\"damaged\":0,\"minUs\":600,\"avgUs\":900,\"maxUs\":2400"));
    const char *bad[] = { "{\"count\":201}", "{\"count\":0}", "{\"bytes\":1501}", "{\"bytes\":-1}", "{\"bytes\":\"50\"}", "{\"bytes\":1e99}", "{\"count\":null}" };
    last[0] = 0;
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) assert(LPOST("radio/echo", bad[i]) == 400 && !last[0]);
}

static void test_updates(void) {
    assert(GET("updates") == 200 && says("NONE"));
    assert(POST("updates/check", "{\"source\":\"github\"}") == 202 && !strcmp(last, "check 1") && POST("updates/check", "{\"source\":\"server\"}") == 202 && !strcmp(last, "check 2"));
    last[0] = 0;
    assert(POST("updates/check", "{}") == 400 && POST("updates/check", "{\"source\":\"file\"}") == 400);
    const char *bad[] = { "{}", "{\"source\":\"github\"}", "{\"what\":\"device\"}", "{\"source\":\"file\",\"what\":\"device\"}", "{\"source\":\"github\",\"what\":\"other\"}", "{\"source\":\"github\",\"what\":\"device\",\"version\":\"123456789012345678901\"}" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) assert(POST("updates/install", bad[i]) == 400 && !last[0]);
    assert(POST("updates/install", "{\"source\":\"github\",\"what\":\"device\",\"version\":\"0.4.1-1\"}") == 202 && !strcmp(last, "1|0|0.4.1-1"));
    assert(POST("updates/install", "{\"source\":\"server\",\"what\":\"radio\"}") == 202 && !strcmp(last, "2|1|"));
    assert(POST("updates/server", "{\"on\":1}") == 400 && server_allowed == -1 && POST("updates/server", "{\"on\":true}") == 200 && server_allowed == 1 && POST("updates/server", "{\"on\":false}") == 200 && !server_allowed);
    updates_error = ESP_ERR_INVALID_STATE;
    assert(POST("updates/install", "{\"source\":\"server\",\"what\":\"radio\"}") == 409 && says("on trial") && POST("updates/check", "{\"source\":\"github\"}") == 409 && POST("updates/server", "{\"on\":true}") == 409);
    updates_error = ESP_OK;
    char keep[200]; strcpy(keep, cookie); cookie[0] = 0;        // none of it without the login
    last[0] = 0;
    assert(GET("updates") == 401 && POST("updates/server", "{\"on\":true}") == 401 && POST("things/key", "{}") == 401 && GET("things") == 401 && GET("radio") == 401 && !last[0]);
    strcpy(cookie, keep);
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

// Without the password: only a person's machine, only over Tailscale, only while that is allowed
static void test_tailnet(void) {
    char keep[200], hash[WEB_HASH_SIZE];
    strcpy(keep, cookie); cookie[0] = 0;
    from("100.101.2.3", "100.64.0.7");
    assert(GET("status") == 401 && GET("session") == 200 && says("\"loggedIn\":false") && !says("tailnet"));     // a tagged machine
    person = "ada@example.com";
    assert(GET("session") == 200 && says("\"loggedIn\":true,\"tailnet\":\"ada@example.com\"") && GET("status") == 200 && says("\"tailnetLogin\":true,\"password\":true"));
    from("100.101.2.4", "100.64.0.7"); assert(GET("status") == 401);         // somebody else's address
    from("100.101.2.3", "192.168.20.31"); assert(GET("status") == 401);     // the right address, but not through the tailnet
    from("192.168.20.9", "100.64.0.7"); assert(GET("status") == 401);
    from("100.101.2.3", "100.64.0.7");
    assert(POST("password", "{\"password\":\"taken over\",\"old\":\"wrong one\"}") == 401);                  // the password itself still needs the old one
    assert(POST("tailnet-login", "{}") == 400 && POST("tailnet-login", "{\"on\":false}") == 200 && !strcmp(tailnet_login, "0") && GET("status") == 401);
    assert(POST("tailnet-login", "{\"on\":true}") == 401);
    strcpy(cookie, keep);
    assert(POST("tailnet-login", "{\"on\":true}") == 200 && !*tailnet_login);
    cookie[0] = 0;
    strcpy(hash, stored); stored[0] = 0; web_pass_load();                   // enrolled, but nobody chose a password yet
    assert(GET("session") == 200 && says("\"setup\":false") && GET("status") == 200 && says("\"password\":false") && POST("tailnet-login", "{\"on\":false}") == 409);
    person = "";
    assert(GET("session") == 200 && says("\"setup\":true,\"admitted\":false") && GET("status") == 403);
    strcpy(stored, hash); web_pass_load();
    strcpy(cookie, keep);
    from("192.168.4.2", "192.168.4.1");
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
    test_setup(); test_bodies(); test_calls(); test_jobs(); test_boards(); test_config(); test_network_password(); test_uplinks(); test_map(); test_board_settings(); test_card(); test_crowd();
    test_diagnostics(); test_remote(); test_upload(); test_things(); test_radio(); test_updates(); test_pages(); test_tailnet(); test_login();
    const char *secrets[] = { "long enough", "even better", "hotspot-pass", "wifi-secret", "CODE-SECRET", "board-secret", "usb-secret", "taken over", "segap://", KEY };
    for (size_t i = 0; i < sizeof secrets / sizeof *secrets; i++) assert(!strstr(logged, secrets[i]));
    puts("web server: all good");
    return 0;
}
