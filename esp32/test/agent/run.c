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

static char joined_key[201], joined_name[64];
static const char *token(void) { const char *t = secret_of(SEGAP_SECRET_SERVER); return t ? t : ""; }
static uint32_t joined_server, host_to, resolves;
static atomic_int trial_confirms, connected_events, lost_events, joins;
static segap_event_fn listener;
esp_err_t segap_listen(segap_event_fn fn, void *arg) { (void)arg; listener = fn; return ESP_OK; }
void segap_emit(segap_event_t id, const char *text, uint32_t flags, bool local) { (void)text; (void)flags; (void)local; if (id == SEGAP_EVENT_SERVER_CONNECTED) connected_events++; if (id == SEGAP_EVENT_SERVER_DISCONNECTED) lost_events++; }
static atomic_bool no_uplink;
bool segap_net_current(segap_uplink_t *out) { (void)out; return !no_uplink; }
esp_err_t segap_net_host_set(const char *name, esp_ip4_addr_t ip) { assert(!strcmp(name, "mgmt.tail1234.ts.net")); host_to = ip.addr; return ESP_OK; }
bool segap_time_wait(uint32_t ms) { (void)ms; return true; }
void segap_time_hint(int64_t ms) { assert(ms > 1600000000000LL); }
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
    assert(!strcmp(token(), "T0KEN1") && nvs_find("server") >= 0 && status().enrolled && !strcmp(status().server, "mgmt.tail1234.ts.net"));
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

// ---------------------------------------------------------------- the second stage: each request also with the server lost in the middle

static void ask(const char *id, const char *op, const char *args) {
    static char t[400000];
    snprintf(t, sizeof t, "{\"t\":\"req\",\"id\":\"%s\",\"op\":\"%s\",\"args\":%s,\"timeoutMs\":60000}", id, op, args);
    static uint8_t raw[400100];
    size_t k = frame(raw, 0x81, t, strlen(t));
    for (size_t at = 0; at < k; ) { ssize_t n = send(conn, raw + at, k - at, MSG_NOSIGNAL); assert(n > 0); at += n; }
}
// The next session; the first message with `part` after the welcome. What the last session asked for is never answered here.
static char *session_with(const char *part, const char *never) {
    upgrade();
    hear_text("\"t\":\"hello\"", NULL);
    say(welcome);
    return hear_text(part, never);
}
static void lose_server(void) { close(conn); usleep(60000); }
static void wait_for(bool (*done)(void), const char *what) {
    for (int i = 0; i < 1000; i++) { if (done()) return; usleep(10000); }
    printf("waited in vain for %s\n", what);
    abort();
}
static void hear_for(int ms) {      // listens and answers pings for that long (board time)
    int64_t end = real_us() + ms * 1000LL / SPEED;
    ask("idle", "config.get", "{}");
    while (real_us() < end) {
        fd_set s;
        FD_ZERO(&s);
        FD_SET(conn, &s);
        struct timeval t = { 0, 10000 };
        int op;
        if (select(conn + 1, &s, NULL, NULL, &t) > 0) assert(hear(&op));
        else if (!inbox_n) continue;
    }
}
// Serves one page of the internet next to the open session.
static void serve(const char *host, const char *path, const char *status, const char *body) {
    int old = conn;
    size_t kept = inbox_n;
    char want[300];
    take_connection();
    snprintf(want, sizeof want, "GET %s HTTP/1.1\r\nHost: %s\r\n", path, host);
    if (!has(head, want) || has(head, "T0KEN")) { printf("%s\n", head); abort(); }
    reply(status, body);
    conn = old;
    inbox_n = kept;
}

static atomic_int confirms_seen;
static int confirm_port;
static int confirm_status = 200;
static void *confirm_unit(void *arg) {      // answers any number of confirms
    int l = *(int *)arg;
    for (;;) {
        int fd = accept(l, NULL, NULL);
        char t[2048];
        read_until(fd, t, sizeof t, "\r\n\r\n");
        assert(has(t, "POST /api/config/confirm?rev=") && has(t, "X-HLR-Auth: v1 kid=a nonce=b sig=c"));
        int n = snprintf(t, sizeof t, "HTTP/1.1 %d X\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}", confirm_status);
        send(fd, t, n, MSG_NOSIGNAL);
        close(fd);
        confirms_seen++;
    }
    return NULL;
}
static void ask_arm(const char *id, int down, int n) {
    char t[2000];
    int k = snprintf(t, sizeof t, "{\"armId\":\"%s\",\"downMs\":%d,\"validMs\":120000,\"confirms\":[", id, down);
    for (int i = 0; i < n; i++) k += snprintf(t + k, sizeof t - k, "%s{\"target\":{\"ip\":\"127.0.0.1\",\"port\":%d},\"method\":\"POST\",\"path\":\"/api/config/confirm\",\"query\":{\"rev\":\"%d\"}," SIGNED ",\"timeoutMs\":5000}", i ? "," : "", confirm_port, i);
    strcpy(t + k, "]}");
    ask("arm", "node.confirm.arm", t);
    char want[60];
    snprintf(want, sizeof want, "\"armId\":\"%s\",\"armed\":%d", id, n);
    hear_text(want, NULL);
}
static bool two_confirms(void) { return confirms_seen >= 2; }

static void scenario_confirms(void) {
    static int l;
    pthread_t th;
    one_board();
    l = listen_here(&confirm_port);
    pthread_create(&th, NULL, confirm_unit, &l);
    // a quiet but healthy connection: the board's own pings keep it from delivering
    ask_arm("a1", 30000, 2);
    hear_for(80000);
    assert(!confirms_seen);
    ask("c1", "node.confirm.cancel", "{\"armId\":\"a1\"}");
    hear_text("\"id\":\"c1\",\"ok\":true,\"data\":{\"cancelled\":true}", NULL);
    // the server falls silent on an open connection
    ask_arm("a2", 15000, 2);
    wait_for(two_confirms, "the confirms");
    char *t = session_with("node.confirm.delivered", NULL);        // the silent connection was given up
    assert(has(t, "\"armId\":\"a2\",\"reason\":\"silent\",\"results\":[{\"index\":0,\"status\":200,\"body\":\"{}\",\"headers\":{}},{\"index\":1,"));
    ask("c2", "node.confirm.cancel", "{\"armId\":\"a2\"}");
    hear_text("\"id\":\"c2\",\"ok\":true,\"data\":{\"cancelled\":false,\"delivered\":2}", "node.confirm.delivered");
    // the connection is lost and the server can't be reached; the first unit refuses, the second hears nothing
    confirms_seen = 0;
    confirm_status = 401;
    ask_arm("a3", 15000, 2);
    refuse_all = true;
    lose_server();
    for (int i = 0; i < 500 && !confirms_seen; i++) usleep(10000);
    usleep(300000);
    assert(confirms_seen == 1);
    refuse_all = false;
    event(SEGAP_EVENT_ONLINE);
    t = session_with("node.confirm.delivered", NULL);
    assert(has(t, "\"armId\":\"a3\"") && has(t, "\"status\":401") && !has(t, "\"index\":1"));
    confirm_status = 200;
    // a short loss: the arm is still held and nothing is sent
    confirms_seen = 0;
    ask_arm("a4", 60000, 1);
    lose_server();
    session_with("\"t\":\"tel\"", NULL);
    ask("c4", "node.confirm.cancel", "{\"armId\":\"a4\"}");
    hear_text("\"id\":\"c4\",\"ok\":true,\"data\":{\"cancelled\":true}", NULL);
    assert(!confirms_seen);
}

static void scenario_kept(void) {
    // away for a while: one report per 5 minutes, sent before the first fresh one
    refuse_all = true;
    lose_server();
    int64_t start = clock_ms;
    for (int i = 0; i < 3; i++) { usleep((60000 / SPEED + 300) * 1000); clock_ms += 360000; }
    refuse_all = false;
    event(SEGAP_EVENT_ONLINE);
    upgrade();
    hear_text("\"t\":\"hello\"", NULL);
    lose_server();                              // lost again before the welcome: they are kept
    char *t = session_with("\"t\":\"tel", NULL);
    cJSON *o = cJSON_Parse(t), *items = cJSON_GetObjectItem(o, "items");
    assert(!strcmp(ag_json_str(o, "t"), "tel.batch") && cJSON_GetArraySize(items) >= 3 && cJSON_GetArraySize(items) <= 4);
    double seq = 0, time = 0;
    const cJSON *x;
    cJSON_ArrayForEach(x, items) {
        assert(cJSON_GetObjectItem(x, "seq")->valuedouble > seq && cJSON_GetObjectItem(x, "time")->valuedouble > time);
        seq = cJSON_GetObjectItem(x, "seq")->valuedouble;
        time = cJSON_GetObjectItem(x, "time")->valuedouble;
    }
    assert(cJSON_GetObjectItem(items->child, "time")->valuedouble == start);
    cJSON_Delete(o);
    t = hear_text("\"t\":\"tel", NULL);
    assert(!has(t, "tel.batch"));
    lose_server();
    session_with("\"t\":\"tel\"", "tel.batch");         // sent once, and not again
}

static atomic_bool talk_go, talking;
static void slow_talk(void) { if (asked_n == 4) { talking = true; while (!talk_go) usleep(1000); } }
static bool is_talking(void) { return talking; }
static bool new_login(void) { return !strcmp(login.pass, "N3wAdm1n"); }

static void scenario_pair(void) {
    one_board();
    strcpy(login.pass, "0ld");
    say_on_console(STATUS("{\"mgmt\":{}}"), CONFIG, PAIR_OK, "saved, rebooting");
    while_talking = slow_talk;
    ask("p1", "usb.pair", "{\"serial\":\"0E5EA100DD60\",\"serverPub\":\"" KEY "\",\"adminPass\":\"N3wAdm1n\"}");
    wait_for(is_talking, "the console");
    ask("q1", "status.get", "{}");
    hear_text("\"id\":\"q1\",\"ok\":true", "\"id\":\"p1\"");       // the connection doesn't wait for the board
    ask("p2", "usb.pair", "{\"serial\":\"0E5EA100DD60\"}");         // one at a time
    hear_text("\"id\":\"p2\",\"ok\":false,\"error\":{\"code\":\"busy\"", NULL);
    lose_server();
    talk_go = true;
    wait_for(new_login, "the login");                           // finished without the server
    session_with("\"t\":\"tel\"", "\"id\":\"p1\"");
    hear_for(3000);
    while_talking = NULL;
    say_on_console(STATUS("{\"mgmt\":{}}"), CONFIG, PAIR_OK, "saved, rebooting");
    ask("p3", "usb.pair", "{\"serial\":\"0E5EA100DD60\",\"serverPub\":\"" KEY "\",\"adminPass\":\"N3wAdm1n\"}");
    char *t = hear_text("\"id\":\"p3\"", "\"id\":\"p1\"");        // the server simply asks again
    assert(has(t, "\"ok\":true") && has(t, "\"kid\":\"1cef34fc577dad9f\"") && has(t, "\"login\":{\"user\":\"boss\",\"pass\":\"N3wAdm1n\"}"));
    // SegAP switches the board's USB mode
    strcpy(bd[0].mode, "off");
    bd[0].state = SEGAP_BOARD_BUSY;
    hear_for(4000);
    strcpy(bd[0].mode, "lan");
    bd[0].state = SEGAP_BOARD_READY;
    t = hear_text("rc32.config.changed", NULL);
    assert(has(t, "\"serial\":\"0E5EA100DD60\",\"linkId\":\"u1\",\"via\":\"console\",\"keys\":[\"usb.mode\"],\"reboot\":true"));
}

static char image_sum[65];
static uint8_t *image;
static void ask_piece(const char *id, int i) {
    enum { P = 150000 };
    static char t[300000];
    int k = snprintf(t, sizeof t, "{\"blobId\":\"img\",\"size\":%d,\"sha256\":\"%s\",\"offset\":%d,\"data\":\"", 2 * P, image_sum, i * P);
    k += ag_b64_encode(image + i * P, P, t + k);
    strcpy(t + k, "\"}");
    ask(id, "node.blob.put", t);
}
static void ask_upload(const char *id) {
    char t[700];
    snprintf(t, sizeof t, "{\"target\":{\"via\":{\"serial\":\"0E5EA100DD60\",\"port\":%d,\"token\":\"" TOKEN "\"},\"ip\":\"192.168.150.7\",\"port\":80},\"method\":\"POST\",\"path\":\"/api/ota\",\"query\":{\"size\":\"300000\",\"sha256\":\"%s\"}," SIGNED ","
        "\"bodyBlob\":{\"blobId\":\"img\",\"field\":\"firmware\",\"filename\":\"rc32.bin\"},\"timeoutMs\":60000}", unit.port, image_sum);
    ask(id, "node.http", t);
}

static bool one_image(void) { return files_in("images") == 1; }

static void scenario_image(void) {
    pthread_t th;
    card.state = SEGAP_CARD_READY;
    image = make_image(300000, image_sum);
    unit.listen = listen_here(&unit.port);
    unit.hello = "HLRT1 OK\r\n";
    unit.answer = ota_ok;
    ask_piece("i0", 0);
    hear_text("\"id\":\"i0\",\"ok\":true,\"data\":{\"blobId\":\"img\",\"received\":150000,\"complete\":false}", NULL);
    lose_server();                              // in the middle of the image: it goes on where it was
    session_with("\"t\":\"tel\"", NULL);
    ask_piece("i1", 0);
    assert(has(hear_text("\"id\":\"i1\"", NULL), "\"code\":\"invalid\"") );
    ask_upload("u0");
    assert(has(hear_text("\"id\":\"u0\"", NULL), "isn't complete"));
    ask_piece("i2", 1);
    hear_text("\"id\":\"i2\",\"ok\":true,\"data\":{\"blobId\":\"img\",\"received\":300000,\"complete\":true}", NULL);
    pthread_create(&th, NULL, unit_thread, NULL);
    ask_upload("u1");
    assert(has(hear_text("\"id\":\"u1\"", NULL), "\"ok\":true,\"data\":{\"status\":200"));
    pthread_join(th, NULL);
    assert(unit.body_n > 300000);
    wait_for(one_image, "the image on the card");
    card.state = SEGAP_CARD_OFF;
    // an upload hangs: other calls, and the confirms after the loss of the server, don't wait for it
    ask_upload("u2");                           // connected (the socket listens), but nobody answers for the tunnel yet
    ask("h1", "node.http", "{\"target\":{\"serial\":\"0E5EA1000002\"},\"path\":\"/api/status\"}");
    hear_text("\"id\":\"h1\",\"ok\":false,\"error\":{\"code\":\"unavailable\"", "\"id\":\"u2\"");
    confirms_seen = 0;
    ask_arm("a5", 15000, 2);
    lose_server();
    refuse_all = true;
    wait_for(two_confirms, "the confirms during an upload");
    refuse_all = false;
    pthread_create(&th, NULL, unit_thread, NULL);
    event(SEGAP_EVENT_ONLINE);
    session_with("node.confirm.delivered", "\"id\":\"u2\"");
    pthread_join(th, NULL);
    hear_for(2000);
    ask("d1", "node.blob.drop", "{\"blobId\":\"img\"}");
    hear_text("\"id\":\"d1\",\"ok\":true,\"data\":{\"dropped\":true}", "\"id\":\"u2\"");
    close(unit.listen);
    free(image);
}

static bool fetching(void) { return upd_fetches == 1; }

static void scenario_upgrade(void) {
    ask("r1", "segapd.releases", "{}");
    serve("api.github.com", "/repos/oshri-almog/SegAP/releases?per_page=30&page=1", "200 OK", "[{\"tag_name\":\"esp32-v0.2.0-1\"},{\"tag_name\":\"openwrt-v0.9.9-1\"}]");
    assert(has(hear_text("\"id\":\"r1\"", NULL), "\"newer\":\"0.2.0-1\""));
    ask("r2", "segapd.upgrade", "{\"version\":\"0.3.0-1\"}");         // not published
    serve("github.com", "/oshri-almog/SegAP/releases/download/esp32-v0.3.0-1/SHA256SUMS", "404 Not Found", "Not Found");
    assert(has(hear_text("\"id\":\"r2\"", NULL), "There is no release esp32-v0.3.0-1") && !upd_fetches);
    ask("r3", "segapd.upgrade", "{\"version\":\"0.2.0-1\"}");         // the server is lost while the board looks the release up
    int old = conn;
    take_connection();
    close(old);
    reply("200 OK", SUMS);
    wait_for(fetching, "the download");
    session_with("\"t\":\"tel\"", "\"id\":\"r3\"");
    ask("r4", "segapd.upgrade.status", "{}");
    assert(has(hear_text("\"id\":\"r4\"", "\"id\":\"r3\""), "\"running\":true") && upd_fetches == 1 && !strcmp(secret_of("agent.upgrade"), "0.1.0-1 0.2.0-1"));
    upd = (segap_update_status_t){ 0 };
}

// The switch "Remote access for tests": the server learns of it at once, by a new hello
static void scenario_switch(void) {
    for (int on = 0; on < 2; on++) {
        int old = conn;
        remote_on = on;
        upgrade();
        char *t = hear_text("\"t\":\"hello\"", NULL);
        assert(has(t, "\"diag.console\"") == on && has(t, "\"segapd.install\"") == on && has(t, "\"diag.coredump\"") && has(t, "\"segapd.trial\""));
        say(welcome);
        hear_text("\"t\":\"tel\"", NULL);
        close(old);
    }
    ask("s1", "diag.console", "{\"line\":\"status\"}");
    hear_text("\"id\":\"s1\",\"ok\":true", NULL);
}

// What came with 0.3. The welcome of a server that knows it:
static const char welcome_03[] = "{\"t\":\"welcome\",\"deviceId\":\"d2\",\"name\":\"Field P4\",\"time\":1798500000123,\"telemetry\":{\"intervalS\":60,\"watchIntervalS\":5,\"location\":false},"
    "\"server\":{\"version\":\"1.9\",\"features\":[\"login.ask\",\"segments\",\"esp32.v03\"]}}";
static uint32_t nvs_u32(const char *key) { uint32_t v = 0; int i = nvs_find(key); if (i >= 0) memcpy(&v, nvs[i].v, 4); return v; }
static bool no_reports(void) { return !files_in("reports"); }
static bool three_reports(void) { return files_in("reports") >= 3; }

static void scenario_trials(void) {
    // the page tries something out: the server hears nothing and its own changes are refused, until the end
    int confirmed_before = trial_confirms;
    trial_by = SEGAP_BY_PAGE_TRIAL;
    trial = 200;
    usleep(40000);
    set_cfg("Trying");
    for (int i = 0; i < 2; i++) { ask("t0", "gps.look", "{}"); hear_text("\"id\":\"t0\"", "config.changed"); hear_for(2000); }
    assert(trial_confirms == confirmed_before && trial);        // and the agent doesn't confirm it
    trial = 0;
    assert(has(hear_text("config.changed", NULL), "Trying"));
    // undone: the same configuration as before, told all the same, for a change of the server's that was refused meanwhile
    trial = 200;
    hear_for(3000);
    trial = 0;
    assert(has(hear_text("config.changed", NULL), "Trying"));
    hear_text("\"t\":\"tel\"", "config.changed");
    // the server's change counts only when everything has followed it
    trial_by = SEGAP_BY_SERVER;
    steps = SEGAP_STEP_BOARDS;
    ask_put("t1", "WithBoards");
    hear_text("\"id\":\"t1\"", "config.changed");
    hear_for(20000);
    assert(trial_confirms == confirmed_before && trial);
    steps = 0;
    wait_confirms(confirmed_before + 1);
    assert(!trial);
}

static void scenario_features(void) {
    assert(server_says == 1 && !nvs_u32("noplaces"));           // connected, a server from before 0.3
    wanting = 2;
    hear_for(3000);
    assert(wanting == 2);                                       // it isn't asked
    lose_server();
    for (int i = 0; i < 100 && server_says; i++) usleep(10000);
    assert(!server_says);
    upgrade();
    hear_text("\"t\":\"hello\"", NULL);
    say(welcome_03);
    char *t = hear_text("rc32.login.wanted", NULL);
    assert(server_says == 3 && has(t, "\"data\":{\"serial\":\"0E5EA1000002\",\"linkId\":null,\"tried\":\"default\"}"));
    assert(has(hear_text("rc32.login.wanted", NULL), "\"serial\":\"0E5EA100DD60\",\"linkId\":\"u1\"") && wanting == 0);
    assert(nvs_u32("noplaces") == 1);                           // also for the reports before the next welcome
    // another radio: the server learns it by a new hello
    int old = conn;
    ability = (segap_ability_t){ .band5 = true, .radio_nets = 8 };
    upgrade();
    t = hear_text("\"t\":\"hello\"", NULL);
    assert(has(t, "\"radio.5g\"") && has(t, "\"radio.multinet\"") && has(t, "\"storage\"") && !has(t, "\"ts.routes\""));
    say(welcome);
    hear_text("\"t\":\"tel\"", NULL);
    assert(!nvs_u32("noplaces"));
    close(old);
    // a port or the card changes: a report at once
    for (int i = 0; i < 2; i++) {
        hear_for(1000);
        int64_t from = real_us();
        event(i ? SEGAP_EVENT_PORT : SEGAP_EVENT_STORAGE);
        hear_text("\"t\":\"tel\"", NULL);
        assert((real_us() - from) * SPEED < 30000000);
    }
}

// What came with 0.4. The welcome of a server that can hand out firmware:
static const char welcome_04[] = "{\"t\":\"welcome\",\"deviceId\":\"d2\",\"name\":\"Field P4\",\"time\":1798500000123,\"telemetry\":{\"intervalS\":60,\"watchIntervalS\":5},"
    "\"server\":{\"version\":\"1.10\",\"features\":[\"login.ask\",\"updates\"]}}";
static atomic_bool install_go, installing;
static void slow_install(void) { installing = true; while (!install_go) usleep(1000); }
static bool is_installing(void) { return installing; }
static bool session_over(void) { return !upd_session; }

static void scenario_updates(void) {
    assert(upd_session == 1);                                   // connected, a server that can't
    // the radio announces what it can: a new hello, and the server hears what this device would like to know
    int old = conn;
    lane_up = true;
    upgrade();
    char *t = hear_text("\"t\":\"hello\"", "updates.look");
    assert(has(t, "\"espnow\"") && has(t, "\"things\"") && has(t, "\"updates\""));
    say(welcome_04);
    t = hear_text("updates.look", NULL);
    assert(upd_session == 3 && has(t, "\"t\":\"evt\"") && has(t, "\"kind\":\"updates.look\",\"data\":{\"board\":\"osptek-p4c5-rev1\",\"project\":\"segap\""));
    close(old);
    ask("u1", "updates.offer", "{\"device\":null,\"radio\":{\"build\":1},\"utcOffsetMin\":0}");
    hear_text("\"id\":\"u1\",\"ok\":true,\"data\":{}", "updates.look");
    upd_events = 2;
    hear_text("\"kind\":\"updates.wanted\",\"data\":{\"what\":\"radio\",\"sha256\":\"0123", "updates.look");
    // the image comes as a blob; while it is written the connection goes on
    image = make_image(300000, image_sum);
    ask_piece("i0", 0);
    hear_text("\"id\":\"i0\",\"ok\":true", NULL);
    ask_piece("i1", 1);
    hear_text("\"id\":\"i1\",\"ok\":true", NULL);
    while_installing = slow_install;
    ask("u2", "updates.image", "{\"what\":\"radio\",\"blobId\":\"img\",\"size\":300000,\"build\":1}");
    wait_for(is_installing, "the image");
    ask("u3", "updates.get", "{}");
    hear_text("\"id\":\"u3\",\"ok\":true", "\"id\":\"u2\"");
    install_go = true;
    hear_text("\"id\":\"u2\",\"ok\":true,\"data\":{}", NULL);
    assert(has(upd_image, "\"blobId\":\"img\""));
    while_installing = NULL;
    ask("d2", "node.blob.drop", "{\"blobId\":\"img\"}");
    hear_text("\"id\":\"d2\",\"ok\":true", NULL);
    free(image);
    // the radio restarts: nobody signs in again for that. Once it stays away the server learns it
    lane_up = false;
    hear_for(40000);
    lane_up = true;
    hear_for(3000);
    lane_up = false;
    old = conn;
    upgrade();
    t = hear_text("\"t\":\"hello\"", NULL);
    assert(!has(t, "\"espnow\"") && !has(t, "\"things\"") && has(t, "\"updates\""));
    say(welcome);
    hear_text("\"t\":\"tel\"", "updates.look");
    close(old);
    assert(upd_session == 1);
    int before = upd_sessions;
    refuse_all = true;
    lose_server();
    wait_for(session_over, "the end of the session");
    assert(upd_sessions == before + 1);
    refuse_all = false;
    event(SEGAP_EVENT_ONLINE);
    session_up();
}

static void scenario_card(void) {
    plan_now.storage.enabled = plan_now.storage.reports = true;
    card.state = SEGAP_CARD_READY;
    things_text = THINGS(SENSOR("n:0e5ea1000051", ""));
    // away: each report also goes to the card, and leaves it once the server has it
    refuse_all = true;
    lose_server();
    for (int i = 0; i < 3; i++) { usleep((60000 / SPEED + 300) * 1000); clock_ms += 360000; }
    wait_for(three_reports, "reports on the card");
    assert(telbuf_count() >= 3);
    refuse_all = false;
    event(SEGAP_EVENT_ONLINE);
    char *t = session_with("tel.batch", NULL);
    assert(has(t, "\"t\":\"tel\"") && !has(t, "\"things\"") && has(t, "\"update\":{"));
    wait_for(no_reports, "the end of the reports that were sent");
    assert(has(hear_text("\"t\":\"tel\"", "tel.batch"), "\"things\":{"));
    // after a restart only the card has them; another server's are not sent
    put_text("reports/5990000-d2.json", "{\"t\":\"tel\",\"seq\":7,\"time\":1797000000000}");
    put_text("reports/5990001-d2.json", "{\"t\":\"tel\",\"seq\":8,\"time\":1797000300000}");
    put_text("reports/5990002-5b1c0f60.json", "{\"t\":\"tel\",\"seq\":9,\"time\":1797000600000}");
    event(SEGAP_EVENT_STORAGE);
    assert(has(hear_text("tel.batch", NULL), "{\"t\":\"tel.batch\",\"items\":[{\"t\":\"tel\",\"seq\":7,\"time\":1797000000000},{\"t\":\"tel\",\"seq\":8,\"time\":1797000300000}]}"));
    wait_for(no_reports, "the end of the files");
    // one that can't be removed isn't sent for ever
    put_text("reports/5990003-d2.json", "{\"t\":\"tel\",\"seq\":10,\"time\":1797000900000}");
    card_readonly = true;
    event(SEGAP_EVENT_STORAGE);
    hear_text("tel.batch", NULL);
    hear_for(3000);
    ask("k1", "gps.look", "{}");
    hear_text("\"id\":\"k1\"", "tel.batch");
    hear_for(5000);
    ask("k2", "gps.look", "{}");
    hear_text("\"id\":\"k2\"", "tel.batch");
    card_readonly = false;                      // it stays for scenario_removed()
}

static void scenario_removed(void) {
    confirms_seen = 0;
    int forgets = upd_forgets;
    ask_arm("a6", 15000, 2);
    hang_up(4001);                              // removed: the confirms are dropped, too
    wait_state(SEGAP_AGENT_REMOVED);
    event(SEGAP_EVENT_ONLINE);
    expect_quiet(20000);
    assert(!confirms_seen && !telbuf_count());
    wait_for(no_reports, "the reports on the card to go");
    assert(upd_forgets == forgets + 1 && !upd_session);
    assert(((uint8_t *)nvs[nvs_find("server")].v)[1] == 1);         // remembered over a restart
    segap_agent_forget();
    wait_state(SEGAP_AGENT_OFF);
    assert(!token()[0] && nvs_find("server") < 0 && !status().enrolled && !host_to);
    uint32_t seq_kept = 0;
    memcpy(&seq_kept, nvs[nvs_find("seq")].v, 4);
    assert(seq_kept >= 1000);
}

int main(void) {
    setvbuf(stdout, NULL, _IOLBF, 0);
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
    scenario_confirms();
    puts("confirms ok");
    scenario_kept();
    puts("kept reports ok");
    scenario_pair();
    puts("pair ok");
    scenario_image();
    puts("images ok");
    scenario_upgrade();
    puts("upgrade ok");
    scenario_switch();
    puts("switch ok");
    scenario_trials();
    puts("trials ok");
    scenario_features();
    puts("features ok");
    scenario_updates();
    puts("updates ok");
    scenario_card();
    puts("card ok");
    scenario_removed();
    puts("agent run ok");
    fflush(stdout);
    _exit(0);       // the tasks still run
}
