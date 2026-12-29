// The whole agent (agent.c with its tasks) on a PC: threads for FreeRTOS, 50 times faster than real, TCP without TLS to a server
// that is played here. Built and run by build.sh.
#define main unit_tests
#include "test_agent.c"
#undef main
#include <netdb.h>
#include <errno.h>
#include <fcntl.h>
#include <stdatomic.h>
#include "link.h"
#include "pc.h"

// ---------------------------------------------------------------- FreeRTOS and ESP-IDF

struct pc_task { void (*fn)(void *); void *arg; pthread_mutex_t m; pthread_cond_t c; uint32_t n; };
struct pc_queue { pthread_mutex_t m; pthread_cond_t c; int max, n; size_t size; uint8_t *data; };
static __thread struct pc_task *self;

static int64_t real_us(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000000LL + t.tv_nsec / 1000; }
int64_t esp_timer_get_time(void) { static int64_t zero; if (!zero) zero = real_us() - 1000; return (real_us() - zero) * SPEED; }
static bool cond_wait(pthread_cond_t *c, pthread_mutex_t *m, int64_t end_us) {      // false: the time is over
    if (end_us == INT64_MAX) return !pthread_cond_wait(c, m);
    int64_t left = end_us - real_us();
    if (left <= 0) return false;
    struct timespec t;
    clock_gettime(CLOCK_REALTIME, &t);
    int64_t ns = t.tv_nsec + left * 1000;
    t.tv_sec += ns / 1000000000;
    t.tv_nsec = ns % 1000000000;
    pthread_cond_timedwait(c, m, &t);
    return true;
}
static int64_t until(uint32_t ms) { return ms == portMAX_DELAY ? INT64_MAX : real_us() + ms * 1000LL / SPEED; }
static void *trampoline(void *arg) { self = arg; self->fn(self->arg); return NULL; }
static struct pc_task *new_task(void) { struct pc_task *t = calloc(1, sizeof *t); pthread_mutex_init(&t->m, NULL); pthread_cond_init(&t->c, NULL); return t; }
BaseType_t xTaskCreate(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *out) {
    (void)name; (void)stack; (void)prio;
    struct pc_task *t = new_task();
    t->fn = fn;
    t->arg = arg;
    if (out) *out = t;
    pthread_t th;
    assert(!pthread_create(&th, NULL, trampoline, t));
    pthread_detach(th);
    return pdPASS;
}
void vTaskDeleteWithCaps(TaskHandle_t t) { assert(!t); free(self); pthread_exit(NULL); }
void vTaskDelay(uint32_t ms) { usleep(ms * 1000 / SPEED); }
void xTaskNotifyGive(TaskHandle_t t) { pthread_mutex_lock(&t->m); t->n++; pthread_cond_signal(&t->c); pthread_mutex_unlock(&t->m); }
uint32_t ulTaskNotifyTake(int clear, uint32_t ms) {
    int64_t end = until(ms);
    pthread_mutex_lock(&self->m);
    while (!self->n && cond_wait(&self->c, &self->m, end)) { }
    uint32_t n = self->n;
    self->n = clear ? 0 : n ? n - 1 : 0;
    pthread_mutex_unlock(&self->m);
    return n;
}
QueueHandle_t xQueueCreate(int n, size_t size) { struct pc_queue *q = calloc(1, sizeof *q); pthread_mutex_init(&q->m, NULL); pthread_cond_init(&q->c, NULL); q->max = n; q->size = size; q->data = malloc(n * size); return q; }
BaseType_t xQueueSend(QueueHandle_t q, const void *item, uint32_t ms) {
    int64_t end = until(ms);
    pthread_mutex_lock(&q->m);
    while (q->n == q->max && cond_wait(&q->c, &q->m, end)) { }
    bool ok = q->n < q->max;
    if (ok) memcpy(q->data + q->size * q->n++, item, q->size);
    pthread_cond_broadcast(&q->c);
    pthread_mutex_unlock(&q->m);
    return ok;
}
BaseType_t xQueueReceive(QueueHandle_t q, void *item, uint32_t ms) {
    int64_t end = until(ms);
    pthread_mutex_lock(&q->m);
    while (!q->n && cond_wait(&q->c, &q->m, end)) { }
    bool ok = q->n > 0;
    if (ok) { memcpy(item, q->data, q->size); memmove(q->data, q->data + q->size, q->size * --q->n); }
    pthread_cond_broadcast(&q->c);
    pthread_mutex_unlock(&q->m);
    return ok;
}
SemaphoreHandle_t xSemaphoreCreateMutex(void) { return xQueueCreate(1, 1); }
void xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms) { (void)ms; assert(!pthread_mutex_lock(&s->m)); }
void xSemaphoreGive(SemaphoreHandle_t s) { assert(!pthread_mutex_unlock(&s->m)); }
uint32_t esp_random(void) { return rand() * 2654435761u; }
void esp_fill_random(void *p, size_t n) { for (size_t i = 0; i < n; i++) ((uint8_t *)p)[i] = rand(); }
const char *esp_err_to_name(esp_err_t e) { return e == ESP_OK ? "ESP_OK" : "error"; }

static struct { char key[16]; uint8_t v[600]; size_t n; } nvs[8];
static int nvs_find(const char *key) { for (int i = 0; i < 8; i++) if (!strcmp(nvs[i].key, key)) return i; return -1; }
static atomic_bool in_flash_task;
esp_err_t nvs_open(const char *space, int mode, nvs_handle_t *h) { (void)mode; *h = 1; assert(!strcmp(space, "segap_agent") && in_flash_task); return ESP_OK; }
void nvs_close(nvs_handle_t h) { (void)h; }
esp_err_t nvs_commit(nvs_handle_t h) { (void)h; return ESP_OK; }
esp_err_t nvs_get_blob(nvs_handle_t h, const char *key, void *out, size_t *n) { (void)h; int i = nvs_find(key); if (i < 0) return ESP_ERR_NVS_NOT_FOUND; if (*n < nvs[i].n) return ESP_ERR_INVALID_SIZE; *n = nvs[i].n; memcpy(out, nvs[i].v, *n); return ESP_OK; }
esp_err_t nvs_set_blob(nvs_handle_t h, const char *key, const void *in, size_t n) { (void)h; int i = nvs_find(key); if (i < 0) i = nvs_find(""); assert(n <= 600); strcpy(nvs[i].key, key); memcpy(nvs[i].v, in, nvs[i].n = n); return ESP_OK; }
esp_err_t nvs_erase_key(nvs_handle_t h, const char *key) { (void)h; int i = nvs_find(key); if (i < 0) return ESP_ERR_NVS_NOT_FOUND; memset(&nvs[i], 0, sizeof nvs[i]); return ESP_OK; }
esp_err_t nvs_get_u32(nvs_handle_t h, const char *key, uint32_t *v) { size_t n = 4; return nvs_get_blob(h, key, v, &n); }
esp_err_t nvs_set_u32(nvs_handle_t h, const char *key, uint32_t v) { return nvs_set_blob(h, key, &v, 4); }
static pthread_mutex_t flash = PTHREAD_MUTEX_INITIALIZER;
esp_err_t segap_flash_run(esp_err_t (*fn)(void *), void *arg) {
    pthread_mutex_lock(&flash);
    in_flash_task = true;
    esp_err_t e = fn(arg);
    in_flash_task = false;
    pthread_mutex_unlock(&flash);
    return e;
}

// ---------------------------------------------------------------- the rest of the contract

static char token[256], joined_key[201], joined_name[64], last_log[200];
static uint32_t joined_server, host_to, resolves;
static atomic_int trial_confirms, connected_events, lost_events, joins;
static segap_event_fn listener;
static const segap_board_t the_board = { .model = "DFRobot FireBeetle 2 ESP32-P4" };
const segap_board_t *segap_board(void) { return &the_board; }
esp_err_t segap_secret_set(const char *n, const char *v) { (void)n; strcpy(token, v ? v : ""); return ESP_OK; }
esp_err_t segap_secret_get(const char *n, char *buf, size_t size) { (void)n; if (!token[0]) return ESP_ERR_NOT_FOUND; assert(strlen(token) < size); strcpy(buf, token); return ESP_OK; }
esp_err_t segap_listen(segap_event_fn fn, void *arg) { (void)arg; listener = fn; return ESP_OK; }
void segap_emit(segap_event_t id, const char *text, uint32_t flags, bool local) { (void)text; (void)flags; (void)local; if (id == SEGAP_EVENT_SERVER_CONNECTED) connected_events++; if (id == SEGAP_EVENT_SERVER_DISCONNECTED) lost_events++; }
void segap_log(esp_log_level_t level, const char *tag, const char *format, ...) {
    char t[400];
    va_list a;
    va_start(a, format);
    vsnprintf(t, sizeof t, format, a);
    va_end(a);
    (void)level; (void)tag;
    assert(!has(t, "tskey") && !has(t, "T0KEN") && !has(t, "K7Q2"));    // no secrets, ever
    strncpy(last_log, t, sizeof last_log - 1);
    if (getenv("LOUD")) fprintf(stderr, "%8lld  %s\n", (long long)(esp_timer_get_time() / 1000), t);
}
static atomic_bool no_uplink;
bool segap_net_current(segap_uplink_t *out) { (void)out; return !no_uplink; }
esp_err_t segap_net_host_set(const char *name, esp_ip4_addr_t ip) { assert(!strcmp(name, "mgmt.tail1234.ts.net")); host_to = ip.addr; return ESP_OK; }
bool segap_time_wait(uint32_t ms) { (void)ms; return true; }
void segap_time_hint(int64_t ms) { assert(ms > 1600000000000LL); }
uint32_t segap_cfg_trial_left(void) { return trial; }
void segap_cfg_confirm(void) { if (trial) trial_confirms++; trial = 0; }
esp_err_t segap_ts_resolve(const char *name, esp_ip4_addr_t *out) { (void)name; out->addr = resolves; return resolves ? ESP_OK : ESP_ERR_NOT_FOUND; }
esp_err_t segap_ts_warm(esp_ip4_addr_t ip, uint32_t ms) { (void)ms; return ip.addr == inet_addr("100.64.0.1") ? ESP_OK : ESP_ERR_TIMEOUT; }
esp_err_t segap_ts_login(const segap_ts_login_t *l, segap_why_t *why) {
    (void)why;
    strcpy(joined_key, l->auth_key);
    strcpy(joined_name, l->hostname);
    joined_server = l->server.addr;
    ts = (segap_ts_status_t){ .state = SEGAP_TS_WAITING };
    joins++;
    return ESP_OK;
}
static void event(segap_event_t id) { segap_event_info_t e = { .id = id }; listener(&e, NULL); }

// ---------------------------------------------------------------- link.c without TLS

static int server_port, listen_fd;
static atomic_bool refuse_all;
static char dialled[160];       // the last "name ip port"
// What the network's own DNS says.
static const char *lookup = "203.0.113.5";
int getaddrinfo(const char *name, const char *service, const struct addrinfo *hints, struct addrinfo **res) {
    (void)name, (void)service, (void)hints;
    static struct sockaddr_in a;
    static struct addrinfo r;
    a = (struct sockaddr_in){ .sin_family = AF_INET, .sin_addr.s_addr = inet_addr(lookup) };
    r = (struct addrinfo){ .ai_family = AF_INET, .ai_addr = (struct sockaddr *)&a, .ai_addrlen = sizeof a };
    *res = &r;
    return 0;
}
void freeaddrinfo(struct addrinfo *res) { (void)res; }

bool ag_link_open(link_t *l, const char *name, esp_ip4_addr_t ip, uint16_t port, uint32_t ms, char *why) {
    (void)ms;
    static esp_tls_t dummy;
    snprintf(dialled, sizeof dialled, "%s " IPSTR " %u", name, IP2STR(&ip), port);
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK), .sin_port = htons(server_port) };
    l->fd = socket(AF_INET, SOCK_STREAM, 0);
    if (refuse_all || connect(l->fd, (struct sockaddr *)&a, sizeof a)) {
        close(l->fd);
        snprintf(why, 160, "Can't reach %.90s: no connection", name);
        return false;
    }
    l->tls = &dummy;
    fcntl(l->fd, F_SETFL, O_NONBLOCK);
    return true;
}
bool ag_link_wait(link_t *l, uint32_t ms) {
    fd_set s;
    FD_ZERO(&s);
    FD_SET(l->fd, &s);
    struct timeval t = { 0, ms * 1000 / SPEED };
    return select(l->fd + 1, &s, NULL, NULL, &t) != 0;
}
int ag_link_read(link_t *l, void *buf, size_t size) { ssize_t n = recv(l->fd, buf, size, 0); return n > 0 ? n : n < 0 && errno == EAGAIN ? 0 : -1; }
bool ag_link_write(link_t *l, const void *data, size_t n) { return send(l->fd, data, n, MSG_NOSIGNAL) == (ssize_t)n; }
void ag_link_close(link_t *l) { close(l->fd); l->tls = NULL; }
const char *ag_link_answer(link_t *l, http_t *h, uint8_t *buf, size_t size, uint32_t ms, const uint8_t **left, size_t *left_n) {
    for (uint32_t waited = 0; waited < ms; waited += 200) {
        if (!ag_link_wait(l, 200)) continue;
        int n = ag_link_read(l, buf, size);
        const uint8_t *in = buf;
        size_t rest = n > 0 ? n : 0;
        http_result_t r = n < 0 ? ag_http_end(h) : ag_http_feed(h, &in, &rest);
        if (r == HTTP_MORE) continue;
        if (r != HTTP_DONE) return "The server's answer can't be read";
        if (left) { *left = in; *left_n = rest; }
        return NULL;
    }
    return "The server didn't answer in time";
}

// ---------------------------------------------------------------- the server

static int conn = -1;
static char head[4096];
static uint8_t inbox[1 << 20];
static size_t inbox_n;

static void take_connection(void) {     // reads the request's head (and body) into `head`
    conn = accept(listen_fd, NULL, NULL);
    size_t n = 0;
    memset(head, 0, sizeof head);
    for (;;) {
        char *end = strstr(head, "\r\n\r\n"), *len = strstr(head, "Content-Length: ");
        if (end && strlen(end + 4) >= (len ? strtoul(len + 16, NULL, 10) : 0)) break;
        ssize_t k = recv(conn, head + n, sizeof head - 1 - n, 0);
        assert(k > 0);
        n += k;
    }
    inbox_n = 0;
}
static void reply(const char *status, const char *body) {
    char t[2000];
    int n = snprintf(t, sizeof t, "HTTP/1.1 %s\r\nContent-Type: application/json\r\nContent-Length: %zu\r\n\r\n%s", status, strlen(body), body);
    send(conn, t, n, MSG_NOSIGNAL);
    close(conn);
}
static void push(int first, const void *data, size_t n) {
    static uint8_t raw[70000];
    size_t k = frame(raw, first, data, n);
    assert(send(conn, raw, k, MSG_NOSIGNAL) == (ssize_t)k);
}
static void say(const char *text) { push(0x81, text, strlen(text)); }
static void hang_up(int code) { uint8_t p[2] = { code >> 8, code }; push(0x88, p, 2); }

// The next frame from the board, unmasked; pings are answered unless `deaf`. NULL: the connection is closed or 60 s (board time) passed.
static bool deaf;
static char *hear(int *op) {
    static char text[1 << 20];
    struct timeval tv = { 60 / SPEED + 1, 0 };
    setsockopt(conn, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    for (;;) {
        if (inbox_n >= 2) {
            size_t n = inbox[1] & 0x7F, h = n == 126 ? 4 : n == 127 ? 10 : 2;
            if (n == 126 && inbox_n >= 4) n = inbox[2] << 8 | inbox[3];
            if (n == 127 && inbox_n >= 10) { n = 0; for (int i = 0; i < 8; i++) n = n << 8 | inbox[2 + i]; }
            if (inbox_n >= h + 4 && inbox_n >= h + 4 + n) {
                for (size_t i = 0; i < n; i++) text[i] = inbox[h + 4 + i] ^ inbox[h + (i & 3)];
                text[n] = 0;
                *op = inbox[0] & 15;
                inbox_n -= h + 4 + n;
                memmove(inbox, inbox + h + 4 + n, inbox_n);
                if (*op != WS_OP_PING) return text;
                if (deaf) continue;
                push(0x8A, text, n);
                continue;
            }
        }
        ssize_t k = recv(conn, inbox + inbox_n, sizeof inbox - inbox_n, 0);
        if (k <= 0) return NULL;
        inbox_n += k;
    }
}
// The next text that holds `part`; other messages (reports) are passed over, `never` must not appear in them.
static char *hear_text(const char *part, const char *never) {
    int op;
    char *t;
    while ((t = hear(&op))) {
        if (op != WS_OP_TEXT) continue;
        assert(!never || !has(t, never));
        if (has(t, part)) return t;
    }
    printf("never heard %s\n", part);
    abort();
}
static void upgrade(void) {
    char t[300], key[30] = "", acc[29];
    take_connection();
    assert(has(head, "GET /agent/v1/ws HTTP/1.1\r\nHost: mgmt.tail1234.ts.net\r\n") && has(head, "Authorization: Bearer T0KEN"));
    sscanf(strstr(head, "Sec-WebSocket-Key: ") + 19, "%29[^\r]", key);
    ag_ws_accept(key, acc);
    int n = snprintf(t, sizeof t, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", acc);
    send(conn, t, n, MSG_NOSIGNAL);
}
static void session_up(void) {
    upgrade();
    hear_text("\"t\":\"hello\"", NULL);
    say(welcome);
    hear_text("\"t\":\"tel\"", NULL);
}
static segap_agent_status_t status(void) { segap_agent_status_t s; segap_agent_status(&s); return s; }
static void wait_state(segap_agent_state_t want) {
    for (int i = 0; i < 400; i++) { if (status().state == want) return; usleep(10000); }
    segap_agent_status_t s = status();
    printf("state %d (%s), wanted %d\n", s.state, s.message, want);
    abort();
}
static void expect_quiet(int ms) {      // nobody connects for that long (board time)
    fd_set s;
    FD_ZERO(&s);
    FD_SET(listen_fd, &s);
    struct timeval t = { ms / 1000 / SPEED, ms % (1000 * SPEED) * 1000 / SPEED };
    assert(select(listen_fd + 1, &s, NULL, NULL, &t) == 0);
}
#define ANSWER "{\"deviceId\":\"5b1c0f60\",\"token\":\"T0KEN1\",\"serverName\":\"SegAP management\",\"tailscale\":{\"authKey\":\"tskey-auth-kTEST-0123456789\"," \
    "\"hostname\":\"segap-p4-0001\",\"server\":{\"name\":\"mgmt.tail1234.ts.net\",\"ips\":[\"100.64.0.1\"]}}}"

static void scenario_enroll(void) {
    segap_why_t why;
    assert(status().state == SEGAP_AGENT_OFF && !status().enrolled);
    assert(segap_agent_enroll("nonsense", "K7Q2-M9XD-4H", &why) == ESP_ERR_INVALID_ARG && why.text[0]);
    refuse_all = true;                          // the public address isn't open yet
    assert(segap_agent_enroll("segap://mgmt/enroll?u=https%3A%2F%2Fmgmt.tail1234.ts.net&c=K7Q2-M9XD-4H", NULL, &why) == ESP_OK);
    assert(status().state == SEGAP_AGENT_ENROLLING && segap_agent_enroll("mgmt.tail1234.ts.net", "K7Q2-M9XD-4H", &why) == ESP_ERR_INVALID_STATE);
    usleep(150000);
    assert(!strcmp(dialled, "mgmt.tail1234.ts.net 0.0.0.0 8443") && has(status().message, "Can't reach"));
    refuse_all = false;
    take_connection();
    assert(has(head, "POST /api/v1/agent/enroll HTTP/1.1\r\nHost: mgmt.tail1234.ts.net:8443\r\n") && has(head, "\"needsTailnet\":true") && has(head, "K7Q2-M9XD-4H"));
    lookup = "100.64.0.1";      // a router on the tailnet answers with an address that leads nowhere from here
    reply("404 Not Found", "{}");
    take_connection();
    assert(has(dialled, "dns.google 8.8.8.8 443") || has(dialled, "cloudflare-dns.com 1.1.1.1 443"));
    assert(has(head, "name=mgmt.tail1234.ts.net&type=A HTTP/1.1") && !has(head, "K7Q2"));
    reply("200 OK", "{\"Status\":0,\"Answer\":[{\"type\":1,\"data\":\"203.0.113.7\"}]}");
    take_connection();
    assert(!strcmp(dialled, "mgmt.tail1234.ts.net 203.0.113.7 8443"));
    lookup = "203.0.113.5";
    reply("200 OK", ANSWER);
    wait_state(SEGAP_AGENT_TAILNET);
    for (int i = 0; i < 100 && !joins; i++) usleep(10000);
    assert(joins == 1 && !strcmp(joined_key, "tskey-auth-kTEST-0123456789") && !strcmp(joined_name, "segap-p4-0001") && joined_server == inet_addr("100.64.0.1"));
    assert(!strcmp(token, "T0KEN1") && nvs_find("server") >= 0 && status().enrolled && !strcmp(status().server, "mgmt.tail1234.ts.net"));
    for (int i = 0; i < 8; i++) assert(!memmem(nvs[i].v, sizeof nvs[i].v, "tskey", 5));
    expect_quiet(5000);
    ts = (segap_ts_status_t){ .state = SEGAP_TS_UP, .ip.addr = inet_addr("100.64.0.9") };
    event(SEGAP_EVENT_TAILNET_UP);
    session_up();
    wait_state(SEGAP_AGENT_CONNECTED);
    assert(!strcmp(dialled, "mgmt.tail1234.ts.net 100.64.0.1 443") && host_to == inet_addr("100.64.0.1") && connected_events == 1);
    assert(!strcmp(status().device_name, "Field P4") && !strcmp(status().server_name, "SegAP management"));
}

static void set_cfg(const char *ssid) {     // a change on the setup page
    pthread_mutex_lock(&cfg_lock);
    cJSON_ReplaceItemInObject(cfg, "ssid", cJSON_CreateString(ssid));
    snprintf(cfg_rev, sizeof cfg_rev, "rev%d", ++cfg_writes);
    pthread_mutex_unlock(&cfg_lock);
}
static void ask_put(const char *id, const char *ssid) {
    char t[400];
    snprintf(t, sizeof t, "{\"t\":\"req\",\"id\":\"%s\",\"op\":\"config.put\",\"args\":{\"config\":{\"ssid\":\"%s\"},\"baseRev\":\"%s\"},\"timeoutMs\":200000}", id, ssid, cfg_rev);
    say(t);
}
static void wait_confirms(int n) { for (int i = 0; i < 300 && trial_confirms < n; i++) { int op; if (i % 10 == 0) push(0x89, "k", 1); struct timeval tv = { 0, 10000 }; setsockopt(conn, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv); ssize_t k = recv(conn, inbox + inbox_n, sizeof inbox - inbox_n, MSG_PEEK); if (k > 0) hear(&op); } assert(trial_confirms == n); }

static atomic_bool applying_go;
static void slow_apply(void) { while (!applying_go) usleep(1000); }

static void scenario_config(void) {
    set_cfg("Local");
    char *t = hear_text("config.changed", NULL);
    assert(has(t, "\"rev\":\"rev1\"") && has(t, "Local"));
    // the server's own change: answered, confirmed by a sign of life, and never told back as a change
    ask_put("p1", "FromServer");
    t = hear_text("\"id\":\"p1\"", "config.changed");
    assert(has(t, "\"ok\":true") && has(t, "\"rev\":\"rev2\",\"config\":{\"ssid\":\"FromServer\"},\"applied\":true"));
    wait_confirms(1);
    say("{\"t\":\"req\",\"id\":\"q1\",\"op\":\"watch.set\",\"args\":{\"seconds\":30},\"timeoutMs\":5000}");
    hear_text("\"id\":\"q1\"", "config.changed");
    for (int i = 0; i < 3; i++) hear_text("\"t\":\"tel\"", "config.changed");
    // a server that doesn't answer our ping: not confirmed
    deaf = true;
    ask_put("p2", "Deaf");
    hear_text("\"id\":\"p2\"", "config.changed");
    usleep(100000);
    assert(trial_confirms == 1 && trial);
    // it is only confirmed once the next connection stands
    close(conn);
    deaf = false;
    session_up();
    for (int i = 0; i < 100 && trial_confirms < 2; i++) usleep(10000);
    assert(trial_confirms == 2 && lost_events == 1);
    // the change itself cuts the connection: welcome alone doesn't confirm while it is still being applied
    while_applying = slow_apply;
    ask_put("p3", "Cut");
    usleep(100000);
    close(conn);
    session_up();
    usleep(100000);
    assert(trial_confirms == 2 && trial);
    applying_go = true;
    wait_confirms(3);
    while_applying = NULL;
    applying_go = false;
    // the server still answers over what the change took away, but no uplink works any more: not confirmed until one does
    no_uplink = true;
    ask_put("p4", "NoWayOut");
    hear_text("\"id\":\"p4\"", "config.changed");
    for (int i = 0; i < 3; i++) hear_text("\"t\":\"tel\"", "config.changed");
    assert(trial_confirms == 3 && trial);
    no_uplink = false;
    wait_confirms(4);
}

static void scenario_busy(void) {
    while_applying = slow_apply;                // the worker for changes hangs: the connection must not
    char t[200];
    for (int i = 0; i < 12; i++) { snprintf(t, sizeof t, "b%d", i); ask_put(t, "Busy"); }
    int busy = 0;
    while (busy < 3) { char *m = hear_text("\"t\":\"res\"", NULL); assert(has(m, "\"code\":\"busy\"")); busy++; }
    say("{\"t\":\"req\",\"id\":\"q2\",\"op\":\"config.get\",\"timeoutMs\":5000}");
    hear_text("\"id\":\"q2\"", NULL);
    applying_go = true;
    for (int i = 0; i < 9; i++) hear_text("\"t\":\"res\"", NULL);
    while_applying = NULL;
}

static void scenario_reconnect(void) {
    hang_up(4004);
    session_up();
    int before = connected_events;
    close(conn);                                // lost: again after a while; an uplink event makes it at once
    wait_state(SEGAP_AGENT_WAITING);
    assert(status().retry_s <= 3 && status().message[0]);
    session_up();
    assert(connected_events == before + 1);
    for (int i = 0; i < 6; i++) {               // refused again and again: the pauses grow
        close(conn);
        take_connection();
        reply("502 Bad Gateway", "");
    }
    wait_state(SEGAP_AGENT_WAITING);
    assert(has(status().message, "HTTP 502") && status().retry_s >= 90);
    int64_t from = real_us();
    event(SEGAP_EVENT_UPLINK_CHANGED);
    session_up();
    assert(real_us() - from < 1000000);
}

static void scenario_tailnet_enroll(void) {
    segap_why_t why;
    resolves = inet_addr("100.64.0.1");
    assert(segap_agent_enroll("mgmt.tail1234.ts.net", "K7Q2-M9XD-4H", &why) == ESP_OK);
    int old = conn;
    take_connection();
    assert(has(head, "POST /agent/v1/enroll HTTP/1.1\r\nHost: mgmt.tail1234.ts.net\r\n") && !has(head, "needsTailnet"));
    reply("403 Forbidden", "{\"error\":{\"code\":\"forbidden\",\"message\":\"unknown, used or expired enrollment code\"}}");
    wait_state(SEGAP_AGENT_CONNECTED);          // the old connection is still there
    assert(has(status().message, "doesn't accept this code"));
    conn = old;
    hear_text("\"t\":\"tel\"", NULL);
    int j = joins;
    assert(segap_agent_enroll("mgmt.tail1234.ts.net", "K7Q2-M9XD-4H", &why) == ESP_OK);
    take_connection();
    reply("200 OK", "{\"deviceId\":\"d2\",\"token\":\"T0KEN2\",\"serverName\":\"New\"}");
    close(old);
    upgrade();
    assert(has(head, "Bearer T0KEN2\r\n") && joins == j);
    hear_text("\"t\":\"hello\"", NULL);
    say(welcome);
    wait_state(SEGAP_AGENT_CONNECTED);
    assert(!strcmp(status().device_id, "d2") && !status().message[0]);
}

static void scenario_removed(void) {
    hang_up(4001);
    wait_state(SEGAP_AGENT_REMOVED);
    event(SEGAP_EVENT_ONLINE);
    expect_quiet(20000);
    assert(((uint8_t *)nvs[nvs_find("server")].v)[1] == 1);         // remembered over a restart
    segap_agent_forget();
    wait_state(SEGAP_AGENT_OFF);
    assert(!token[0] && nvs_find("server") < 0 && !status().enrolled && !host_to);
    uint32_t seq_kept = 0;
    memcpy(&seq_kept, nvs[nvs_find("seq")].v, 4);
    assert(seq_kept >= 1000);
}

int main(void) {
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    socklen_t len = sizeof a;
    listen_fd = socket(AF_INET, SOCK_STREAM, 0);
    assert(!bind(listen_fd, (struct sockaddr *)&a, sizeof a) && !listen(listen_fd, 4));
    getsockname(listen_fd, (struct sockaddr *)&a, &len);
    server_port = ntohs(a.sin_port);
    default_config();
    assert(segap_agent_start() == ESP_OK);
    usleep(50000);
    scenario_enroll();
    puts("enroll ok");
    scenario_config();
    puts("config ok");
    scenario_busy();
    puts("busy ok");
    scenario_reconnect();
    puts("reconnect ok");
    scenario_tailnet_enroll();
    puts("tailnet enroll ok");
    scenario_removed();
    puts("agent run ok");
    fflush(stdout);
    _exit(0);       // the tasks still run
}
