// The agent's logic on a PC, in WSL: test/agent/build.sh compiles it, then
//   /tmp/test_agent                the tests
//   /tmp/test_agent print          messages for test/agent/schemas.mjs (the server's own zod schemas)
//   /tmp/test_agent connect PORT   one session over the TCP connection that test/agent/schemas.mjs opens to PORT
#include <arpa/inet.h>
#include <assert.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#include "enroll.h"
#include "http.h"
#include "ops.h"
#include "relay.h"
#include "segap_int.h"
#include "session.h"
#include "text.h"
#include "ts_rules.h"
#include "ws.h"

#define NOW 1798500000000LL
#define DOTS SEGAP_MASK
static bool has(const char *text, const char *part) { return text && strstr(text, part); }

// ---------------------------------------------------------------- the other components, faked

static segap_ident_t ident = { .product = "p4", .version = "0.1.0-1", .mac_text = "0e:5e:a1:00:00:01", .suffix = "0001",
    .hostname = "p4-0001", .os = "SegAP-ESP32 / ESP-IDF v5.5.5" };
static int64_t clock_ms = NOW;
static cJSON *cfg;
static char cfg_rev[SEGAP_REV_SIZE] = "rev0";
static int cfg_writes, waits;
static uint32_t trial;
static segap_hotspot_t hotspot_now = { .state = SEGAP_AP_RUNNING, .ssid = "SegAP-P4", .group_id = "g1", .profile_id = "p1", .channel = 6, .shared = true };
static segap_uplink_t up[SEGAP_UPLINKS];
static size_t up_n;
static segap_client_t cl[SEGAP_CLIENTS];
static size_t cl_n;
static segap_usb_board_t bd[SEGAP_USB_BOARDS];
static size_t bd_n;
static const char *bd_status, *bd_clients;
static segap_ts_status_t ts;
static cJSON *warnings, *project;
static segap_login_t login = { "admin", "s3cret" };
static esp_err_t next_error;            // what the next faked call that can fail returns
static char next_why[100];
static int watch_seconds = -1, board_port;
static esp_netif_t netif;

static esp_err_t fail_next(segap_why_t *why) {
    esp_err_t e = next_error;
    next_error = ESP_OK;
    if (e != ESP_OK && why) snprintf(why->text, sizeof why->text, "%s", next_why);
    return e;
}
const segap_ident_t *segap_ident(void) { return &ident; }
int64_t segap_time_ms(void) { return clock_ms; }
const char *segap_err_code(esp_err_t e) {
    switch (e) {
    case ESP_ERR_INVALID_ARG: return "invalid";
    case ESP_ERR_INVALID_VERSION: return "conflict";
    case ESP_ERR_INVALID_STATE: return "busy";
    case ESP_ERR_NOT_FOUND: case ESP_ERR_NOT_SUPPORTED: case ESP_ERR_NO_MEM: return "unavailable";
    case ESP_ERR_TIMEOUT: return "timeout";
    case ESP_ERR_NOT_ALLOWED: return "forbidden";
    default: return "failed";
    }
}
esp_err_t segap_fail(segap_why_t *why, esp_err_t e, const char *format, ...) {
    if (!why) return e;
    va_list a;
    va_start(a, format);
    vsnprintf(why->text, sizeof why->text, format, a);
    va_end(a);
    return e;
}
cJSON *segap_warnings(void) { return warnings ? cJSON_Duplicate(warnings, true) : cJSON_CreateArray(); }
cJSON *segap_project_telemetry(void) { return project ? cJSON_Duplicate(project, true) : NULL; }
esp_err_t segap_project_op(const char *name, const cJSON *args, cJSON *answer, segap_why_t *why) {
    if (!strcmp(name, "app.echo")) { cJSON_AddItemToObject(answer, "args", cJSON_Duplicate(args, true)); return ESP_OK; }
    if (!strcmp(name, "app.empty")) return segap_fail(why, ESP_ERR_NOT_FOUND, "Nothing there");
    return ESP_ERR_NOT_FOUND;
}
static pthread_mutex_t cfg_lock = PTHREAD_MUTEX_INITIALIZER;
cJSON *segap_cfg_get(char rev[SEGAP_REV_SIZE]) {
    pthread_mutex_lock(&cfg_lock);
    if (rev) strcpy(rev, cfg_rev);
    cJSON *c = cJSON_Duplicate(cfg, true);
    pthread_mutex_unlock(&cfg_lock);
    return c;
}
void segap_cfg_rev(char rev[SEGAP_REV_SIZE]) {
    pthread_mutex_lock(&cfg_lock);
    strcpy(rev, cfg_rev);
    pthread_mutex_unlock(&cfg_lock);
}
static esp_err_t store_locked(cJSON *doc, segap_cfg_result_t *res) {
    memset(res, 0, sizeof *res);
    esp_err_t e = fail_next(NULL);
    if (e == ESP_ERR_INVALID_ARG) {
        res->problems = cJSON_CreateArray();
        cJSON_AddItemToArray(res->problems, cJSON_CreateString("Home: Password must be at least 8 characters"));
        cJSON_AddItemToArray(res->problems, cJSON_CreateString("This board has 2.4 GHz only"));
    }
    res->changed = e == ESP_OK && !cJSON_Compare(doc, cfg, true);
    if (res->changed) {
        cJSON_Delete(cfg);
        cfg = cJSON_Duplicate(doc, true);
        snprintf(cfg_rev, sizeof cfg_rev, "rev%d", ++cfg_writes);
        trial = SEGAP_CFG_TRIAL_S;
    }
    strcpy(res->rev, cfg_rev);
    return e;
}
static esp_err_t store(cJSON *doc, segap_cfg_result_t *res) {
    pthread_mutex_lock(&cfg_lock);
    esp_err_t e = store_locked(doc, res);
    pthread_mutex_unlock(&cfg_lock);
    return e;
}
esp_err_t segap_cfg_put(const cJSON *doc, const char *base_rev, segap_by_t by, segap_cfg_result_t *res) {
    assert(by == SEGAP_BY_SERVER);
    memset(res, 0, sizeof *res);
    if (base_rev && strcmp(base_rev, cfg_rev)) { strcpy(res->rev, cfg_rev); return ESP_ERR_INVALID_VERSION; }
    return store((cJSON *)doc, res);
}
esp_err_t segap_cfg_select_profile(const char *id, segap_by_t by, segap_cfg_result_t *res) { (void)id; (void)by; return store(cfg, res); }
esp_err_t segap_cfg_enable_network(const char *id, bool on, segap_by_t by, segap_cfg_result_t *res) { (void)id; (void)on; (void)by; return store(cfg, res); }
static void (*while_applying)(void);
bool segap_net_wait_applied(const char *rev, uint32_t ms) {
    assert(!strcmp(rev, cfg_rev) && ms <= 60000);
    waits++;
    if (while_applying) while_applying();
    return hotspot_now.state == SEGAP_AP_RUNNING;
}
void segap_net_hotspot(segap_hotspot_t *out) { *out = hotspot_now; }
esp_err_t segap_net_hotspot_set(bool on, uint32_t ms, segap_why_t *why) {
    (void)ms;
    esp_err_t e = fail_next(why);
    if (e == ESP_OK) hotspot_now.state = on ? SEGAP_AP_RUNNING : SEGAP_AP_STOPPED;
    return e;
}
size_t segap_net_clients(segap_client_t *out, size_t max) { assert(cl_n <= max); memcpy(out, cl, cl_n * sizeof *cl); return cl_n; }
size_t segap_net_uplinks(segap_uplink_t *out, size_t max) { assert(up_n <= max); memcpy(out, up, up_n * sizeof *up); return up_n; }
segap_radio_state_t segap_net_radio(char version[20], segap_why_t *why) { (void)version; (void)why; return SEGAP_RADIO_UP; }
esp_err_t segap_net_ping(const char *t, const char *u, int count, int ms, segap_ping_t *out, segap_why_t *why) {
    (void)t; (void)u; (void)ms;
    *out = (segap_ping_t){ count, count - 1, 1.2345f, 2.5f, 30.0f };
    if (!strcmp(t, "10.9.9.9")) *out = (segap_ping_t){ count, 0, 0, 0, 0 };
    return fail_next(why);
}
size_t segap_usb_boards(segap_usb_board_t *out, size_t max) { assert(bd_n <= max); memcpy(out, bd, bd_n * sizeof *bd); return bd_n; }
esp_netif_t *segap_usb_netif(const char *serial) { (void)serial; return &netif; }
esp_err_t esp_netif_get_ip_info(esp_netif_t *n, esp_netif_ip_info_t *out) {
    (void)n;
    out->ip.addr = inet_addr("127.0.0.2");
    out->netmask.addr = inet_addr("255.255.255.0");
    return ESP_OK;
}
cJSON *segap_usb_board_json(const char *serial, segap_board_json_t what, uint32_t *age) {
    (void)serial;
    *age = 2000;
    const char *s = what == SEGAP_BOARD_STATUS ? bd_status : bd_clients;
    return s ? cJSON_Parse(s) : NULL;
}
void segap_usb_watch(uint32_t s) { watch_seconds = s; }
esp_err_t segap_usb_login_get(const char *serial, segap_login_t *out) { (void)serial; *out = login; return ESP_OK; }
esp_err_t segap_usb_login_set(const char *serial, const char *user, const char *pass, segap_why_t *why) {
    (void)serial;
    esp_err_t e = fail_next(why);
    if (e == ESP_OK) { strcpy(login.user, user); strcpy(login.pass, pass); }
    return e;
}
void segap_ts_status(segap_ts_status_t *out) { *out = ts; }
char *segap_log_read(const char *kind, int lines) {
    if (strcmp(kind, "app")) return strdup("2026-12-29 18:00:01 W net: \"quoted\" \xff text\n");
    size_t n = (size_t)lines * 300, i;
    char *s = malloc(n + 1);
    for (i = 0; i < n; i++) s[i] = i % 300 == 299 ? '\n' : 'a' + i % 26;
    s[n] = 0;
    return s;
}

// ---------------------------------------------------------------- text, WebSocket, HTTP

static void test_text(void) {
    char t[64];
    strcpy(t, "a\xC3\xA9\xFF\xE2\x82z\xED\xA0\x80");
    ag_utf8_clean(t);
    assert(!strcmp(t, "a\xC3\xA9??" "?z???"));
    ag_clip(t, "ab\xC3\xA9", 3);
    assert(!strcmp(t, "ab"));
    ag_clip(t, "ab\xC3\xA9", 4);
    assert(!strcmp(t, "ab\xC3\xA9"));
    ag_clip(t, "\xFF\xFF\xFF", 2);
    assert(!strcmp(t, "??"));
    assert(ag_utf8_ok(DOTS, 18) && !ag_utf8_ok(DOTS, 17) && !ag_utf8_ok("\xC0\x80", 2) && !ag_utf8_ok("\xF5\x80\x80\x80", 4));
    ag_b64_encode((uint8_t *)"admin:admin", 11, t);
    assert(!strcmp(t, "YWRtaW46YWRtaW4="));
    ag_ws_accept("dGhlIHNhbXBsZSBub25jZQ==", t);       // RFC 6455, 1.3
    assert(!strcmp(t, "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="));
    uint8_t h[20], ip[4];
    char long_text[200];
    memset(long_text, 'a', sizeof long_text);
    ag_sha1((uint8_t *)long_text, 56, h);              // the length needs a second block
    assert(h[0] == 0xc2 && h[1] == 0xdb && h[19] == 0x99);
    assert(ag_ipv4_parse("100.64.0.9", ip) && ip[0] == 100 && ip[3] == 9);
    static const char *const bad[] = { "", "1.2.3", "1.2.3.4.", "1.2.3.256", "01.2.3.4", "1.2.3.4 ", "1..3.4", "1.2.3.4444", "a.b.c.d" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) assert(!ag_ipv4_parse(bad[i], ip));
    assert(ag_host_ok("mgmt.tail1234.ts.net") && !ag_host_ok("mgmt") && !ag_host_ok("-a.b") && !ag_host_ok("a..b") && !ag_host_ok("a.b.") && !ag_host_ok("a b.c") && !ag_host_ok("1.2.3.4"));
    char deep[5000];
    memset(deep, '[', sizeof deep);
    assert(!ag_json_parse(deep, sizeof deep) && !ag_json_parse("[1]", 3) && !ag_json_parse("", 0) && !ag_json_parse("{\"a\":", 5));
    cJSON *o = ag_json_parse("{\"a\":\"[[[[\\\"[[[\"}", 17);
    assert(o && !strcmp(ag_json_str(o, "a"), "[[[[\"[[[") && !*ag_json_str(o, "b") && !*ag_json_str(NULL, "a"));
    cJSON_Delete(o);
}

// A server's frame (not masked); returns its length.
static size_t frame(uint8_t *out, int first, const void *data, size_t n) {
    size_t h = 2;
    out[0] = first;
    if (n < 126) out[1] = n;
    else if (n < 65536) { out[1] = 126; out[2] = n >> 8; out[3] = n; h = 4; }
    else { out[1] = 127; for (int i = 0; i < 8; i++) out[2 + i] = (uint64_t)n >> (56 - 8 * i); h = 10; }
    if (n) memcpy(out + h, data, n);
    return h + n;
}

static ws_event_t feed_all(ws_rx_t *w, const uint8_t *p, size_t n) {
    ws_event_t e = WS_MORE;
    while (n && e == WS_MORE) e = ag_ws_feed(w, &p, &n);
    return e;
}

static void test_ws(void) {
    static uint8_t raw[400000], big[300000];
    ws_rx_t w = { 0 };
    for (size_t i = 0; i < sizeof big; i++) big[i] = 'a' + i % 26;
    size_t sizes[] = { 0, 1, 125, 126, 65535, 65536, sizeof big };
    for (size_t s = 0; s < sizeof sizes / sizeof *sizes; s++) for (size_t step = 1; step <= sizeof raw; step = step * 7 + 1) {
        if (step < 50 && sizes[s] > 1000) continue;
        size_t n = frame(raw, 0x81, big, sizes[s]), at = 0;
        ws_event_t e = WS_MORE;
        while (at < n) {            // in pieces of any size
            assert(e == WS_MORE);
            size_t k = n - at < step ? n - at : step, left = k;
            const uint8_t *p = raw + at;
            e = ag_ws_feed(&w, &p, &left);
            assert(!left);
            at += k;
        }
        assert(e == WS_TEXT && w.len == sizes[s] && !memcmp(w.data, big, w.len) && !w.data[w.len]);
    }
    // fragments with a ping between them
    size_t n = frame(raw, 0x01, "{\"a\"", 4);
    n += frame(raw + n, 0x89, "hi", 2);
    n += frame(raw + n, 0x80, ":1}", 3);
    const uint8_t *p = raw;
    assert(ag_ws_feed(&w, &p, &n) == WS_PING && w.len == 2 && !strcmp(w.data, "hi"));
    assert(ag_ws_feed(&w, &p, &n) == WS_TEXT && !strcmp(w.data, "{\"a\":1}") && !n);
    n = frame(raw, 0x88, "\x0F\xA1revoked", 9);
    assert(feed_all(&w, raw, n) == WS_CLOSE && w.code == 4001 && !strcmp(w.data, "revoked"));
    n = frame(raw, 0x88, "", 0);
    assert(feed_all(&w, raw, n) == WS_CLOSE && w.code == 1005);
    n = frame(raw, 0x88, "\x03", 1);
    assert(feed_all(&w, raw, n) == WS_CLOSE && w.code == 1005);
    // broken ones
    struct { const char *b; size_t n; uint16_t code; } bad[] = {
        { "\xC1\x00", 2, 1002 }, { "\x81\x80", 2, 1002 }, { "\x80\x00", 2, 1002 }, { "\x83\x00", 2, 1002 }, { "\x8B\x00", 2, 1002 },
        { "\x09\x00", 2, 1002 }, { "\x89\x7E\x00\x80", 4, 1002 }, { "\x81\x7F\x00\x00\x00\x00\x00\x10\x00\x01", 10, 1009 },
        { "\x81\x7F\xFF\xFF\xFF\xFF\xFF\xFF\xFF\xFF", 10, 1009 }, { "\x01\x00\x81\x00", 4, 1002 } };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) {
        ag_ws_free(&w);
        assert(feed_all(&w, (const uint8_t *)bad[i].b, bad[i].n) == WS_BAD && w.code == bad[i].code);
    }
    ag_ws_free(&w);
    for (int i = 0; i < 200000; i++) {      // noise
        uint8_t r[24];
        for (size_t k = 0; k < sizeof r; k++) r[k] = rand() % 3 ? rand() : "\x81\x01\x88\x00\x7E"[rand() % 5];
        const uint8_t *q = r;
        size_t left = sizeof r;
        ws_event_t e;
        while (left && (e = ag_ws_feed(&w, &q, &left)) != WS_BAD) assert(w.len <= WS_MAX_MESSAGE);
        if (rand() % 4 == 0 || w.code) ag_ws_free(&w);
    }
    ag_ws_free(&w);
}

static http_result_t http_all(http_t *h, const char *text, size_t max, size_t step, bool close_it) {
    size_t n = strlen(text), at = 0;
    http_result_t r = HTTP_MORE;
    memset(h, 0, sizeof *h);
    h->max_body = max;
    while (at < n && r == HTTP_MORE) {
        size_t k = n - at < step ? n - at : step, left = k;
        const uint8_t *p = (const uint8_t *)text + at;
        r = ag_http_feed(h, &p, &left);
        at += k - left;
    }
    return r == HTTP_MORE && close_it ? ag_http_end(h) : r;
}

static void test_http(void) {
    http_t h;
    for (size_t step = 1; step < 300; step += 13) {
        assert(http_all(&h, "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nx-hlr-rsig: abc\r\nX-HLR-Next:  n1 \r\n"
            "X-HLR-Other: \x01\r\nX-Hlr-Foo: 1\r\nX-HLR-Foo: 2\r\nContent-Length: 11\r\n\r\n{\"ok\":true}HTTP", 100, step, false) == HTTP_DONE);
        assert(h.status == 200 && h.body_n == 11 && !strcmp(h.body, "{\"ok\":true}") && !strncmp(h.content_type, "application/json", 16));
        assert(h.hlr_n == 3 && !strcmp(h.hlr[0].name, "X-HLR-RSig") && !strcmp(h.hlr[1].value, "n1") && !strcmp(h.hlr[2].name, "x-hlr-foo") && !strcmp(h.hlr[2].value, "2"));
        ag_http_free(&h);
        assert(http_all(&h, "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 401 No\r\nTransfer-Encoding: chunked\r\n\r\n5;x=1\r\nhello\r\n6\r\n world\r\n0\r\nT: 1\r\n\r\n", 100, step, false) == HTTP_DONE);
        assert(h.status == 401 && !strcmp(h.body, "hello world"));
        ag_http_free(&h);
        assert(http_all(&h, "HTTP/1.0 200 OK\n\nto the end", 100, step, true) == HTTP_DONE && !strcmp(h.body, "to the end"));
        ag_http_free(&h);
        assert(http_all(&h, "HTTP/1.1 204 No Content\r\n\r\n", 0, step, false) == HTTP_DONE && !h.body);
        ag_http_free(&h);
    }
    static const char *const broken[] = { "HTTP/2 200 OK\r\n\r\n", "SSH-2.0-x\r\n\r\n", "HTTP/1.1 20 OK\r\n\r\n", "HTTP/1.1 2000\r\n\r\n", "\r\n\r\n",
        "HTTP/1.1 200 OK\r\nno colon\r\n\r\n", "HTTP/1.1 200 OK\r\nContent-Length: -1\r\n\r\n", "HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n",
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n\r\n", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n",
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nabcd\r\n", "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nabc", "HTTP/1.1 200 OK\r\n",
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nFFFFFFFFF\r\n" };
    for (size_t i = 0; i < sizeof broken / sizeof *broken; i++) {
        assert(http_all(&h, broken[i], 100, 7, true) == HTTP_BROKEN);
        ag_http_free(&h);
    }
    static const char *const large[] = { "HTTP/1.1 200 OK\r\nContent-Length: 101\r\n\r\n", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n65\r\n" };
    for (size_t i = 0; i < 2; i++) {
        assert(http_all(&h, large[i], 100, 7, false) == HTTP_TOO_LARGE);
        ag_http_free(&h);
    }
    char head[HTTP_MAX_HEAD + 100];
    memset(head, 'a', sizeof head);
    memcpy(head, "HTTP/1.1 200 OK\r\nA: ", 20);
    head[sizeof head - 1] = 0;
    assert(http_all(&h, head, 100, 1000, false) == HTTP_BROKEN);
    ag_http_free(&h);
}

// ---------------------------------------------------------------- enrollment

static void test_enroll(void) {
    enroll_target_t t;
    segap_why_t why;
    assert(enroll_parse(" segap://mgmt/enroll?u=https%3A%2F%2FMgmt.tail1234.ts.net&c=K7Q2-M9XD-4H&p=https%3A%2F%2Fmgmt.tail1234.ts.net%3A8443%2Fapi%2Fv1%2Fagent%2Fenroll\n", NULL, &t, &why) == ESP_OK);
    assert(!strcmp(t.host, "mgmt.tail1234.ts.net") && !strcmp(t.code, "K7Q2-M9XD-4H") && t.pub_port == 8443 && !strcmp(t.pub_path, PUBLIC_ENROLL_PATH));
    assert(enroll_parse("mgmt.tail1234.ts.net", " k7q2m9xd4h ", &t, &why) == ESP_OK && t.pub_port == 8443 && !strcmp(t.code, "k7q2m9xd4h") && !strcmp(t.pub_host, t.host));
    assert(enroll_parse("https://mgmt.tail1234.ts.net/", "K7Q2", &t, &why) == ESP_OK && !strcmp(t.pub_path, PUBLIC_ENROLL_PATH));
    assert(enroll_parse("https://mgmt.tail1234.ts.net:8443/api/v1/agent/enroll", "K7Q2", &t, &why) == ESP_OK && t.pub_port == 8443);
    assert(enroll_parse("segap://mgmt/enroll/?c=K7Q2&x=1&u=mgmt.tail1234.ts.net", NULL, &t, &why) == ESP_OK && !strcmp(t.code, "K7Q2"));
    static const char *const bad[][2] = { { "", "K7Q2" }, { "mgmt", "K7Q2" }, { "http://mgmt.tail1234.ts.net", "K7Q2" }, { "https://user@mgmt.ts.net", "K7Q2" },
        { "https://100.64.0.1", "K7Q2" }, { "mgmt.ts.net:0", "K7Q2" }, { "mgmt.ts.net:99999", "K7Q2" }, { "mgmt.ts.net:8a", "K7Q2" }, { "mgmt.ts.net/?a=1", "K7Q2" },
        { "mgmt.ts.net", "K7" }, { "mgmt.ts.net", NULL }, { "mgmt.ts.net", "K7Q2\"}" }, { "mgmt.ts.net", "----" }, { "mgmt.ts.net\r\nX: 1", "K7Q2" },
        { "segap://mgmt/enroll", NULL }, { "segap://mgmt/enroll?u=mgmt.ts.net", NULL }, { "segap://other/enroll?u=mgmt.ts.net&c=K7Q2", NULL },
        { "segap://mgmt/enroll?u=%zz&c=K7Q2", NULL }, { "segap://mgmt/enroll?u=mgmt.ts.net%0d%0a&c=K7Q2", NULL }, { "segap://mgmt/enroll?u=mgmt.ts.net%0", NULL },
        { "segap://mgmt/enroll?u=mgmt.ts.net&c=K7Q2&p=http%3A%2F%2Fevil", NULL }, { NULL, "K7Q2" } };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) {
        why.text[0] = 0;
        assert(enroll_parse(bad[i][0], bad[i][1], &t, &why) == ESP_ERR_INVALID_ARG && why.text[0] && !t.code[0] && !has(why.text, "K7Q2"));
    }
    char *big = malloc(5000);
    memset(big, 'a', 4999);
    big[4999] = 0;
    assert(enroll_parse(big, "K7Q2", &t, &why) == ESP_ERR_INVALID_ARG && enroll_parse("mgmt.ts.net", big, &t, &why) == ESP_ERR_INVALID_ARG);
    free(big);

    enroll_answer_t a;
    char text[160];
    static const char good[] = "{\"deviceId\":\"5b1c0f60-0000-4000-8000-000000000001\",\"token\":\"abcDEF_-0123456789012345678901234567890123\",\"serverName\":\"SegAP management\","
        "\"tailscale\":{\"authKey\":\"tskey-auth-kTEST-0123456789\",\"tags\":[\"tag:segap-node\"],\"expiresAt\":\"2026-12-22T21:00:00.000Z\",\"hostname\":\"segap-p4-0001\","
        "\"server\":{\"name\":\"mgmt.tail1234.ts.net\",\"ips\":[\"fd7a:115c:a1e0::1\",\"100.64.0.1\"]}}}";
    assert(enroll_answer(200, good, strlen(good), &a, text) == ENROLL_OK);
    assert(has(a.key, "tskey-auth-k") && !strcmp(a.hostname, "segap-p4-0001") && a.ip[0] == 100 && a.ip[3] == 1 && !strcmp(a.host, "mgmt.tail1234.ts.net"));
    static const char none[] = "{\"deviceId\":\"d\",\"token\":\"t0ken\",\"serverName\":\"S\",\"tailscale\":null,\"tailscaleReason\":\"no keys\"}";
    assert(enroll_answer(200, none, strlen(none), &a, text) == ENROLL_OK && !a.key[0] && !strcmp(a.no_key, "no keys") && !a.ip[0]);
    static const char *const junk[] = { "", "null", "[]", "{", "{}", "{\"deviceId\":1,\"token\":\"x\"}", "{\"deviceId\":\"d\",\"token\":\"a b\"}", "{\"deviceId\":\"d\",\"token\":\"a\\r\\nX: 1\"}",
        "{\"deviceId\":\"d\",\"token\":\"\"}", "<html>" };
    for (size_t i = 0; i < sizeof junk / sizeof *junk; i++) assert(enroll_answer(200, junk[i], strlen(junk[i]), &a, text) == ENROLL_REFUSED && text[0]);
    static const char odd[] = "{\"deviceId\":\"d\",\"token\":\"t\",\"tailscale\":{\"authKey\":7,\"hostname\":[],\"server\":{\"name\":\"x\\ny\",\"ips\":[1,\"::1\",\"300.1.1.1\"]}}}";
    assert(enroll_answer(200, odd, strlen(odd), &a, text) == ENROLL_OK && !a.key[0] && !a.host[0] && !a.ip[0]);
    // a public resolver's answer: only public IPv4 addresses count
    uint8_t ip[8][4];
    const char *r1 = "{\"Status\":0,\"Answer\":[{\"name\":\"x.\",\"type\":5,\"data\":\"y.\"},{\"type\":1,\"data\":\"100.106.0.1\"},{\"type\":1,\"data\":\"192.168.1.1\"},"
        "{\"type\":1,\"data\":\"203.0.113.7\"},{\"type\":1,\"data\":\"203.0.113.8x\"},{\"type\":1,\"data\":\"300.1.1.1\"},{\"type\":1},{\"type\":1,\"data\":\"198.51.100.9\"}]}";
    assert(enroll_resolver_answer(r1, strlen(r1), ip, 8) == 2 && !memcmp(ip[0], "\xcb\x00\x71\x07", 4) && !memcmp(ip[1], "\xc6\x33\x64\x09", 4));
    assert(enroll_resolver_answer(r1, strlen(r1), ip, 1) == 1);
    const char *none_of[] = { "", "{", "[]", "{\"Status\":3}", "{\"Answer\":{}}", "{\"Answer\":[1,null,\"x\",{\"type\":\"1\",\"data\":\"9.9.9.9\"}]}" };
    for (size_t i = 0; i < sizeof none_of / sizeof *none_of; i++) assert(enroll_resolver_answer(none_of[i], strlen(none_of[i]), ip, 8) == 0);
    const uint8_t priv[][4] = { {10,1,1,1}, {100,64,0,1}, {100,127,9,9}, {172,16,0,1}, {172,31,0,1}, {192,168,0,1}, {127,0,0,1}, {0,0,0,0}, {169,254,1,1}, {224,0,0,1} };
    for (size_t i = 0; i < sizeof priv / sizeof *priv; i++) assert(!enroll_ip_public(priv[i]));
    const uint8_t pub[][4] = { {100,63,0,1}, {100,128,0,1}, {172,32,0,1}, {8,8,8,8}, {185,40,234,55} };
    for (size_t i = 0; i < sizeof pub / sizeof *pub; i++) assert(enroll_ip_public(pub[i]));
    static const char err[] = "{\"error\":{\"code\":\"forbidden\",\"message\":\"unknown, used or expired enrollment code\"}}";
    assert(enroll_answer(403, err, strlen(err), &a, text) == ENROLL_REFUSED && has(text, "expired"));
    assert(enroll_answer(404, "", 0, &a, text) == ENROLL_AGAIN && enroll_answer(429, "x", 1, &a, text) == ENROLL_AGAIN);
    assert(enroll_answer(400, "{\"message\":\"bad\"}", 17, &a, text) == ENROLL_REFUSED && has(text, "bad"));
}

// ---------------------------------------------------------------- Tailscale's rules

static void test_ts(void) {
    ts_facts_t f = { .now_ms = 1000000 };
    assert(ts_next(&f) == TS_DO_NOTHING);
    f.lib = TS_LIB_UP;
    assert(ts_next(&f) == TS_DO_STOP);
    f.login = true;
    f.lib = TS_LIB_OFF;
    assert(ts_next(&f) == TS_DO_NOTHING);
    f.online = true;
    assert(ts_next(&f) == TS_DO_NOTHING);           // no clock: certificates can't be checked
    f.clock = true;
    assert(ts_next(&f) == TS_DO_START);
    f.not_before_ms = f.now_ms + 1;
    assert(ts_next(&f) == TS_DO_NOTHING);
    f.lib = TS_LIB_REFUSED;
    assert(ts_next(&f) == TS_DO_REFUSED);
    f.lib = TS_LIB_UP;
    f.ip = f.used_ip = 0x64400009;
    assert(ts_next(&f) == TS_DO_NOTHING);
    f.ip = 0x64400010;
    assert(ts_next(&f) == TS_DO_RESTART);
    f.used_ip = f.ip;
    f.moved_ms = f.now_ms - 100;
    assert(ts_next(&f) == TS_DO_NOTHING);
    f.now_ms += TS_SETTLE_MS;
    assert(ts_next(&f) == TS_DO_REBIND);
    f.online = false;
    assert(ts_next(&f) == TS_DO_NOTHING);
    f.online = true;
    f.moved_ms = 0;
    f.wanted_ms = f.now_ms - TS_NO_SESSION_MS;
    f.relay = 4;
    assert(ts_next(&f) == TS_DO_NOTHING);           // the server's relay isn't known
    f.server_relay = 9;
    assert(ts_next(&f) == TS_DO_MOVE_RELAY);
    f.relay_ms = f.now_ms - 1000;
    assert(ts_next(&f) == TS_DO_NOTHING);
    f.relay_ms = 0;
    f.server_relay = 4;
    assert(ts_next(&f) == TS_DO_NOTHING);
    assert(ts_key_ok("tskey-auth-kTEST-01234") && !ts_key_ok("tskey-auth-k\n0123456") && !ts_key_ok("auth-key-0123456789") && !ts_key_ok(NULL) && !ts_key_ok("tskey-"));
    assert(ts_label_ok("segap-p4-0001") && !ts_label_ok("") && !ts_label_ok("a.b") && !ts_label_ok("-a") && !ts_label_ok("a_b"));
}

// ---------------------------------------------------------------- node.http

static void test_relay_build(void) {
    segap_why_t why;
    relay_request_t r;
    cJSON *a = cJSON_Parse("{\"target\":{\"serial\":\"0e:5e:a1:00:dd:60\"},\"method\":\"POST\",\"path\":\"/api/config\",\"query\":{\"b\":\"x y&\",\"a\":1,\"B\":true},"
        "\"body\":\"{\\\"k\\\":1}\",\"headers\":{\"x-hlr-auth\":\"v1 kid=a nonce=b sig=c\"},\"timeoutMs\":99999999}");
    assert(relay_build(a, &r, &why) == ESP_OK && !strcmp(r.serial, "0E5EA100DD60") && r.port == 80 && r.timeout_ms == 60000 && !r.may_login);
    assert(!strcmp(r.text, "POST /api/config?B=true&a=1&b=x%20y%26 HTTP/1.1\r\nConnection: close\r\nX-Requested-With: SegAP\r\nCache-Control: no-cache\r\n"
        "Accept-Encoding: identity\r\nX-HLR-Auth: v1 kid=a nonce=b sig=c\r\nContent-Type: application/json\r\nContent-Length: 7\r\n\r\n{\"k\":1}"));
    relay_free(&r);
    cJSON_Delete(a);
    a = cJSON_Parse("{\"target\":{\"ip\":\"192.168.200.1\",\"port\":8080},\"path\":\"/api/status\",\"auth\":{\"user\":\"admin\",\"pass\":\"admin\"},\"body\":\"ignored\"}");
    assert(relay_build(a, &r, &why) == ESP_OK && r.port == 8080 && has(r.text, "Authorization: Basic YWRtaW46YWRtaW4=\r\n") && !has(r.text, "Content-") && !has(r.text, "ignored"));
    relay_free(&r);
    cJSON_Delete(a);
    static const char *const bad[] = { "{}", "{\"target\":5,\"path\":\"/api/x\"}", "{\"target\":{},\"path\":\"/api/x\"}", "{\"target\":{\"serial\":\"12\"},\"path\":\"/api/x\"}",
        "{\"target\":{\"serial\":7},\"path\":\"/api/x\"}", "{\"target\":{\"ip\":\"1.2.3\"},\"path\":\"/api/x\"}", "{\"target\":{\"ip\":\"10.0.0.1\",\"port\":0},\"path\":\"/api/x\"}",
        "{\"target\":{\"ip\":\"10.0.0.1\",\"port\":80.5},\"path\":\"/api/x\"}", "{\"target\":{\"via\":{},\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\"}",
        "{\"target\":{\"ip\":\"10.0.0.1\"}}", "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/x\"}", "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/../x\"}",
        "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api//x\"}", "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x?a=1\"}", "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\\r\\nA: b\"}",
        "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"method\":\"PUT\"}", "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"method\":1}",
        "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"query\":[1]}", "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"query\":{\"a\":{}}}",
        "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"query\":{\"a\":1,\"a\":2}}", "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"query\":{\"\":1}}",
        "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"body\":{}}", "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"contentType\":\"a\\nb\"}",
        "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"headers\":{\"Host\":\"x\"}}", "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"headers\":{\"X-HLR-Auth\":\"a\\r\\nb\"}}",
        "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"headers\":{\"X-HLR-Auth\":\"a\",\"x-hlr-auth\":\"b\"}}", "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"headers\":{\"X-HLR-Auth\":\"a\"},\"auth\":{\"user\":\"a\",\"pass\":\"b\"}}",
        "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"auth\":{\"user\":\"a:b\",\"pass\":\"b\"}}", "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"auth\":\"x\"}",
        "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"dangerous\":1}", "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"timeoutMs\":-1}",
        "{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"bodyBlob\":{}}" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) {
        a = cJSON_Parse(bad[i]);
        why.text[0] = 0;
        assert(a && relay_build(a, &r, &why) == ESP_ERR_INVALID_ARG && why.text[0] && !r.text);
        cJSON_Delete(a);
    }
    a = cJSON_Parse("{\"target\":{\"ip\":\"10.0.0.1\"},\"path\":\"/API/x\",\"method\":\"POST\"}");
    cJSON_ReplaceItemInObject(a, "path", cJSON_CreateString("/api/Factory/"));
    assert(relay_build(a, &r, &why) == ESP_ERR_NOT_ALLOWED);
    cJSON_AddTrueToObject(a, "dangerous");
    assert(relay_build(a, &r, &why) == ESP_OK);
    relay_free(&r);
    cJSON_Delete(a);
}

// A board: takes one connection per answer, remembers the request.
static const char *board_answers[8];
static char board_seen[8][2048];
static int board_listen;
static void *board_thread(void *arg) {
    (void)arg;
    for (int i = 0; i < 8 && board_answers[i]; i++) {
        int fd = accept(board_listen, NULL, NULL);
        size_t n = 0;
        while (n < sizeof board_seen[i] - 1 && !has(board_seen[i], "\r\n\r\n")) {
            ssize_t k = recv(fd, board_seen[i] + n, sizeof board_seen[i] - 1 - n, 0);
            if (k <= 0) break;
            n += k;
        }
        if (!strcmp(board_answers[i], "silence")) usleep(1300000);
        else for (const char *s = board_answers[i]; *s; s += strnlen(s, 9)) {      // in small pieces
            if (send(fd, s, strnlen(s, 9), MSG_NOSIGNAL) < 0) break;
        }
        close(fd);
    }
    return NULL;
}

static cJSON *call_board(const char *more, esp_err_t *e, segap_why_t *why) {
    char t[600];
    snprintf(t, sizeof t, "{\"target\":{\"ip\":\"127.0.0.1\",\"port\":%d},\"path\":\"/api/status\"%s}", board_port, more);
    cJSON *a = cJSON_Parse(t);
    assert(a);
    why->text[0] = 0;
    cJSON *o = relay_run(a, 60000, e, why);
    cJSON_Delete(a);
    return o;
}

static void test_relay_run(void) {
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    socklen_t len = sizeof a;
    board_listen = socket(AF_INET, SOCK_STREAM, 0);
    assert(!bind(board_listen, (struct sockaddr *)&a, sizeof a) && !listen(board_listen, 4));
    getsockname(board_listen, (struct sockaddr *)&a, &len);
    board_port = ntohs(a.sin_port);
    const char *list[] = { "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-HLR-RSig: sig1\r\nContent-Length: 13\r\n\r\n{\"host\":\"r\"}\n",
        "HTTP/1.1 401 Unauthorized\r\nContent-Type: image/png\r\n\r\n\x89PNG", "HTTP/1.1 200 OK\r\nContent-Length: 900000\r\n\r\n",
        "HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nabc", "silence", NULL };
    memcpy(board_answers, list, sizeof list);
    pthread_t th;
    pthread_create(&th, NULL, board_thread, NULL);
    bd_n = 1;
    bd[0] = (segap_usb_board_t){ .serial = "0E5EA100DD60", .link_id = "u1", .state = SEGAP_BOARD_READY, .up = true,
        .ip.addr = inet_addr("127.0.0.1"), .own_ip.addr = inet_addr("127.0.0.2") };
    esp_err_t e;
    segap_why_t why;
    cJSON *o = call_board("", &e, &why);
    assert(e == ESP_OK && has(cJSON_GetObjectItem(o, "body")->valuestring, "host") && !strcmp(ag_json_str(cJSON_GetObjectItem(o, "headers"), "X-HLR-RSig"), "sig1"));
    assert(has(board_seen[0], "GET /api/status HTTP/1.1\r\nHost: 127.0.0.1:") && !has(board_seen[0], "Authorization"));     // not port 80: no kept login
    cJSON_Delete(o);
    o = call_board("", &e, &why);
    assert(e == ESP_OK && cJSON_GetObjectItem(o, "status")->valueint == 401 && !strcmp(ag_json_str(o, "bodyB64"), "iVBORw==") && !cJSON_GetObjectItem(o, "body"));
    cJSON_Delete(o);
    assert(!call_board("", &e, &why) && e == ESP_FAIL && has(why.text, "256 KB"));
    assert(!call_board("", &e, &why) && e == ESP_ERR_NOT_FOUND);
    assert(!call_board(",\"timeoutMs\":1000", &e, &why) && e == ESP_ERR_TIMEOUT);
    pthread_join(th, NULL);
    close(board_listen);
    assert(!call_board("", &e, &why) && e == ESP_ERR_NOT_FOUND && has(why.text, "refused"));
    // who may be called
    cJSON *x = cJSON_Parse("{\"target\":{\"ip\":\"192.168.1.1\"},\"path\":\"/api/status\"}");
    assert(!relay_run(x, 1000, &e, &why) && e == ESP_ERR_NOT_ALLOWED);
    cJSON_ReplaceItemInObject(cJSON_GetObjectItem(x, "target"), "ip", cJSON_CreateString("127.0.0.2"));
    assert(!relay_run(x, 1000, &e, &why) && e == ESP_ERR_NOT_ALLOWED);      // this board itself
    cJSON_Delete(x);
    x = cJSON_Parse("{\"target\":{\"serial\":\"0E5EA1000001\"},\"path\":\"/api/status\"}");
    assert(!relay_run(x, 1000, &e, &why) && e == ESP_ERR_NOT_FOUND);
    cJSON_ReplaceItemInObject(cJSON_GetObjectItem(x, "target"), "serial", cJSON_CreateString("0E5EA100DD60"));
    bd[0].state = SEGAP_BOARD_BUSY;
    assert(!relay_run(x, 1000, &e, &why) && e == ESP_ERR_NOT_FOUND && has(why.text, "isn't up"));
    cJSON_Delete(x);
    bd_n = 0;
}

// ---------------------------------------------------------------- requests and sessions

static char *run_op(const char *op, const char *args, op_result_t *out) {
    char t[2000];
    snprintf(t, sizeof t, "{\"t\":\"req\",\"id\":\"r-1\",\"op\":\"%s\",\"args\":%s,\"timeoutMs\":200000}", op, args);
    cJSON *m = cJSON_Parse(t);
    assert(m);
    request_t *r = proto_request(m, 1000);
    ops_run(r, 1500, false, out);
    request_free(r);
    assert(out->text && has(out->text, "\"id\":\"r-1\""));
    return out->text;
}

static void expect(const char *op, const char *args, const char *part) {
    op_result_t o;
    char *t = run_op(op, args, &o);
    if (!has(t, part)) { printf("%s %s\n  gave %.300s\n  not  %s\n", op, args, t, part); abort(); }
    free(t);
}

static void default_config(void) {
    cJSON_Delete(cfg);
    cfg = cJSON_Parse("{\"activeProfile\":\"p1\",\"ssid\":\"SegAP-P4\",\"channel\":6,\"groups\":[{\"id\":\"g1\",\"name\":\"Home\",\"password\":\"correct horse\"}],"
        "\"usbLinks\":[{\"id\":\"u1\",\"name\":\"RC32 DD60\",\"serial\":\"0E5EA100DD60\",\"mode\":\"RC32_ROUTER\",\"enabled\":true},{\"id\":\"u2\",\"name\":\"Other\",\"serial\":\"0E5EA1000002\"}],"
        "\"location\":{\"lat\":32.1,\"lon\":34.8},\"esp32\":{\"wifi\":[{\"ssid\":\"Office\",\"password\":\"" DOTS "\"}]}}");
    assert(cfg);
    strcpy(cfg_rev, "rev0");
    cfg_writes = 0;
}

static void test_ops(void) {
    op_result_t o;
    default_config();
    free(run_op("config.get", "{}", &o));
    assert(o.changed && !strcmp(o.rev, "rev0"));
    free(run_op("config.put", "{\"config\":{\"groups\":[]},\"baseRev\":\"rev0\"}", &o));
    assert(o.changed && !strcmp(o.rev, "rev1") && cfg_writes == 1 && waits == 1);
    free(run_op("config.put", "{\"config\":{\"groups\":[]},\"baseRev\":\"rev1\"}", &o));       // the same content
    assert(o.changed && !strcmp(o.rev, "rev1") && cfg_writes == 1);
    expect("config.put", "{\"config\":{\"groups\":[]},\"baseRev\":\"rev0\"}", "\"code\":\"conflict\",\"message\":\"The configuration on the board has changed meanwhile\",\"details\":{\"rev\":\"rev1\",\"config\":{");
    free(run_op("config.put", "{\"config\":{\"groups\":[]},\"baseRev\":\"rev0\"}", &o));
    assert(!o.changed);
    next_error = ESP_ERR_INVALID_ARG;
    expect("config.put", "{\"config\":{\"a\":1},\"baseRev\":\"rev1\"}", "\"code\":\"invalid\",\"message\":\"Home: Password must be at least 8 characters\",\"details\":[\"Home:");
    next_error = ESP_FAIL;
    expect("config.put", "{\"config\":{\"a\":1},\"baseRev\":\"rev1\"}", "\"code\":\"failed\"");
    expect("config.put", "{\"config\":[],\"baseRev\":\"rev1\"}", "config is missing");
    expect("config.put", "{\"config\":{}}", "baseRev is missing");
    expect("config.put", "{\"config\":{},\"baseRev\":5}", "baseRev is missing");
    expect("config.put", "[]", "config is missing");
    default_config();
    expect("profile.select", "{\"id\":\"p1\"}", "\"ok\":true,\"data\":{\"rev\":\"rev0\",\"config\":{");
    expect("profile.select", "{}", "id is missing");
    expect("network.enable", "{\"groupId\":\"g1\",\"on\":true}", "\"ok\":true");
    expect("network.enable", "{\"groupId\":\"g1\",\"on\":\"yes\"}", "on must be true or false");
    expect("hotspot.stop", "{}", "{\"state\":\"STOPPED\"}");
    expect("hotspot.start", "{}", "{\"state\":\"RUNNING\"}");
    next_error = ESP_ERR_NOT_SUPPORTED;
    strcpy(next_why, "This board has no radio");
    expect("hotspot.start", "{}", "\"code\":\"unavailable\",\"message\":\"This board has no radio\"");
    free(run_op("watch.set", "{\"seconds\":120}", &o));
    assert(o.watch_s == 120 && watch_seconds == 120 && !o.changed);
    expect("watch.set", "{\"seconds\":301}", "\"code\":\"invalid\"");
    expect("watch.set", "{\"seconds\":1.5}", "whole number");
    expect("watch.set", "{}", "seconds is missing");
    expect("logs.get", "{\"kind\":\"usb\",\"lines\":10}", "\\\"quoted\\\" ? text");
    expect("logs.get", "{\"kind\":\"kernel\"}", "kind must be app, radio or usb");
    char *t = run_op("logs.get", "{\"kind\":\"app\",\"lines\":2000}", &o);
    assert(strlen(t) < 300000 && strlen(t) > 200000);
    free(t);
    expect("diag.ping", "{\"target\":\"1.1.1.1\"}", "\"sent\":4,\"received\":3,\"lossPct\":25,\"rttMinMs\":1.235,");
    expect("diag.ping", "{\"target\":\"10.9.9.9\",\"count\":1}", "\"lossPct\":100,\"rttMinMs\":null");
    expect("diag.ping", "{\"target\":\"a b\"}", "\"code\":\"invalid\"");
    expect("diag.ping", "{\"target\":\"999.1.1.1\"}", "\"code\":\"invalid\"");
    expect("rc32.login.set", "{\"serial\":\"0E5EA100DD60\",\"user\":\"admin\",\"pass\":\"n3w\"}", "\"data\":{}");
    assert(!strcmp(login.pass, "n3w"));
    expect("rc32.login.set", "{\"serial\":\"0E5EA100DD60\",\"user\":\"a:b\",\"pass\":\"n3w\"}", "not valid");
    expect("rc32.login.set", "{\"serial\":\"0E5EA100DD60\",\"user\":\"a\"}", "pass is missing");
    expect("app.echo", "{\"x\":1}", "\"data\":{\"args\":{\"x\":1}}");
    expect("app.empty", "{}", "\"code\":\"unavailable\",\"message\":\"Nothing there\"");
    expect("app.none", "{}", "\"code\":\"unknown_op\"");
    expect("ts.authkey", "{}", "\"code\":\"unknown_op\"");
    expect("", "{}", "\"code\":\"unknown_op\"");
    assert(ops_lane("config.put") == OP_CHANGE && ops_lane("node.http") == OP_RELAY && ops_lane("config.get") == OP_NOW && ops_lane("nope") == OP_NOW && ops_lane("app.x") == OP_CHANGE);
    // waited longer than the server does: not run any more
    request_t *r = proto_request(cJSON_Parse("{\"id\":\"r9\",\"op\":\"config.put\",\"args\":{\"config\":{},\"baseRev\":\"rev0\"},\"timeoutMs\":1000}"), 0);
    ops_run(r, 1000, false, &o);
    assert(has(o.text, "\"code\":\"timeout\"") && cfg_writes == 0);
    free(o.text);
    request_free(r);
    assert(!proto_request(cJSON_Parse("{\"op\":\"x\"}"), 0) && !proto_request(cJSON_Parse("{\"id\":7}"), 0) && !proto_request(cJSON_Parse("{\"id\":\"\"}"), 0));
    assert(!proto_request(cJSON_Parse("{\"id\":\"01234567890123456789012345678901234567890123456789012345678901234\"}"), 0));
}

// What a session sent, frame by frame.
static uint8_t sent[1 << 20];
static size_t sent_n;
static int welcomes, confirmed, requests;
static bool line_dead;
static session_t *the_session;
static bool cb_send(void *arg, const void *d, size_t n) { (void)arg; if (line_dead) return false; assert(sent_n + n <= sizeof sent); memcpy(sent + sent_n, d, n); sent_n += n; return true; }
static uint32_t cb_random(void) { return rand() * 2654435761u; }
static void cb_welcome(void *arg, const welcome_t *w) { (void)arg; (void)w; welcomes++; }
static void cb_confirmed(void *arg) { (void)arg; confirmed++; }
static void cb_request(void *arg, request_t *r) {
    (void)arg;
    op_result_t o;
    requests++;
    ops_run(r, r->came_ms + 1, false, &o);
    session_send(the_session, o.text);
    if (o.watch_s >= 0) session_watch(the_session, o.watch_s, r->came_ms);
    request_free(r);
}
static const session_io_t io = { cb_send, cb_random, cb_welcome, cb_request, cb_confirmed, NULL };

// Takes the next frame the session sent: its op; the unmasked content in *text (ends with 0).
static int next_sent(size_t *at, char **text) {
    static char buf[1 << 20];
    if (*at == sent_n) return -1;
    const uint8_t *p = sent + *at;
    uint64_t n = p[1] & 0x7F;
    size_t h = 2;
    assert(p[0] & 0x80 && p[1] & 0x80);
    if (n == 126) { n = p[2] << 8 | p[3]; h = 4; }
    else if (n == 127) { n = 0; for (int i = 0; i < 8; i++) n = n << 8 | p[2 + i]; h = 10; }
    for (size_t i = 0; i < n; i++) buf[i] = p[h + 4 + i] ^ p[h + (i & 3)];
    buf[n] = 0;
    *text = buf;
    *at += h + 4 + n;
    assert(*at <= sent_n);
    return p[0] & 0x0F;
}

static bool in(session_t *s, int first, const char *text, int64_t now) {
    static uint8_t raw[1 << 20];
    return session_input(s, raw, frame(raw, first, text, strlen(text)), now);
}

static const char welcome[] = "{\"t\":\"welcome\",\"deviceId\":\"d\",\"name\":\"Field P4\",\"time\":1798500000123,\"telemetry\":{\"intervalS\":60,\"watchIntervalS\":5,\"location\":true}}";

static void begin(session_t *s) {
    sent_n = welcomes = confirmed = requests = 0;
    line_dead = false;
    the_session = s;
    char *hello = proto_hello(&ident, "DFRobot FireBeetle 2 ESP32-P4", cfg_rev, clock_ms);
    assert(session_begin(s, &io, hello, cfg_rev, 1000));
    free(hello);
}

static void test_session(void) {
    session_t s;
    size_t at = 0;
    char *t;
    default_config();
    begin(&s);
    assert(next_sent(&at, &t) == WS_OP_TEXT && has(t, "\"t\":\"hello\"") && !has(t, "null"));
    assert(in(&s, 0x81, "{\"t\":\"req\",\"id\":\"early\",\"op\":\"config.get\"}", 1100) && !requests);     // before the welcome
    assert(!session_tel_due(&s, 1100));
    assert(in(&s, 0x81, welcome, 1200) && welcomes == 1 && s.welcome.interval_s == 60 && !strcmp(s.welcome.name, "Field P4"));
    assert(session_tel_due(&s, 1200) && !s.watched && !session_tel_due(&s, 1201) && session_tel_due(&s, 61200));
    assert(in(&s, 0x81, "{\"t\":\"req\",\"id\":\"r1\",\"op\":\"watch.set\",\"args\":{\"seconds\":20},\"timeoutMs\":5000}", 61300) && requests == 1);
    assert(next_sent(&at, &t) == WS_OP_TEXT && has(t, "\"id\":\"r1\",\"ok\":true"));
    assert(session_tel_due(&s, 61300) && s.watched && session_tel_due(&s, 66300) && s.watched && session_tel_due(&s, 81400) && !s.watched && !session_tel_due(&s, 90000));
    assert(in(&s, 0x89, "p1", 90000) && next_sent(&at, &t) == WS_OP_PONG && !strcmp(t, "p1"));
    // malformed messages change nothing
    static const char *const junk[] = { "", "nonsense", "[]", "{}", "{\"t\":5}", "{\"t\":\"req\"}", "{\"t\":\"req\",\"id\":{}}", "{\"t\":\"welcome\"}", "{\"t\":\"new\",\"x\":1}", "null", "{\"t\":\"req\",\"id\":\"\"}" };
    for (size_t i = 0; i < sizeof junk / sizeof *junk; i++) assert(in(&s, 0x81, junk[i], 90000));
    assert(in(&s, 0x82, "binary", 90000) && welcomes == 1 && requests == 1 && at == sent_n);
    char *deep = malloc(100001);
    memset(deep, '[', 100000);
    memcpy(deep, "{\"t\":", 5);
    deep[100000] = 0;
    assert(in(&s, 0x81, deep, 90000) && at == sent_n);
    free(deep);
    static const char *const odd[] = { "{\"t\":\"req\",\"id\":\"a\"}", "{\"t\":\"req\",\"id\":\"a\",\"op\":7,\"args\":[1],\"timeoutMs\":\"x\"}", "{\"t\":\"req\",\"id\":\"a\",\"op\":\"config.put\",\"args\":null}" };
    for (size_t i = 0; i < 3; i++) assert(in(&s, 0x81, odd[i], 90000) && next_sent(&at, &t) == WS_OP_TEXT && has(t, "\"ok\":false") && at == sent_n);
    // confirmed only by the pong to our own ping
    assert(session_confirm(&s) && next_sent(&at, &t) == WS_OP_PING);
    char mine[30];
    strcpy(mine, t);
    assert(in(&s, 0x8A, "segap-999", 90000) && in(&s, 0x8A, "", 90000) && !confirmed && in(&s, 0x8A, mine, 90000) && confirmed == 1 && in(&s, 0x8A, mine, 90000) && confirmed == 1);
    // silence, and a probe after an uplink change
    assert(session_probe(&s, 100000) && session_tick(&s, 119000) && in(&s, 0x89, "", 119500) && session_tick(&s, 121000));
    assert(session_probe(&s, 122000) && !session_tick(&s, 142000) && s.end == END_LOST && has(s.end_text, "silent"));
    session_free(&s);
    begin(&s);
    assert(session_tick(&s, 30999) && !session_tick(&s, 31000) && has(s.end_text, "sign-in"));
    session_free(&s);
    begin(&s);
    assert(in(&s, 0x81, welcome, 1200) && session_tick(&s, 91199) && !session_tick(&s, 91200));
    session_free(&s);
    struct { int code; session_end_t end; } closes[] = { { 4000, END_REPLACED }, { 4001, END_REMOVED }, { 4002, END_LOST }, { 4003, END_LOST }, { 4004, END_SOON }, { 1001, END_LOST }, { 1011, END_LOST } };
    for (size_t i = 0; i < sizeof closes / sizeof *closes; i++) {
        char p[] = { closes[i].code >> 8, closes[i].code, 'w', 'h', 'y', '\n', '\xFF', 0 };
        uint8_t raw[20];
        begin(&s);
        assert(!session_input(&s, raw, frame(raw, 0x88, p, 7), 1300) && s.end == closes[i].end && s.end_text[0] && ag_utf8_ok(s.end_text, strlen(s.end_text)) && !strchr(s.end_text, '\n'));
        assert(!session_send(&s, strdup("{}")));
        session_free(&s);
    }
    begin(&s);
    assert(!in(&s, 0xC1, "x", 1300) && s.end == END_LOST);
    session_free(&s);
    begin(&s);
    line_dead = true;
    assert(!session_send(&s, strdup("{}")) && s.end == END_LOST && !session_tick(&s, 1300) && !session_tel_due(&s, 1300));
    session_free(&s);
    begin(&s);                                  // a long answer in pieces arrives whole
    at = 0;
    next_sent(&at, &t);
    char *big = malloc(300001);
    for (int i = 0; i < 300000; i++) big[i] = 'a' + i % 23;
    big[300000] = 0;
    assert(session_send(&s, strdup(big)) && next_sent(&at, &t) == WS_OP_TEXT && !strcmp(t, big) && at == sent_n);
    free(big);
    session_free(&s);
    for (int i = 0; i < 8; i++) for (uint32_t r = 0; r < 5; r++) {
        uint32_t ms = proto_backoff_ms(i, r * 0x33333333u), base = i > 7 ? 300000 : 2000u << i;
        assert(ms >= base / 10 * 8 && ms <= base / 10 * 12 && ms <= 300000);
    }
    assert(proto_backoff_ms(1000, 0) == 240000 && proto_backoff_ms(-1, 0) == 1600);
}

// Random damage to messages of the server: nothing may crash, every request with a good id gets one answer.
static void test_noise(void) {
    static const char *const seeds[] = { welcome, "{\"t\":\"req\",\"id\":\"r1\",\"op\":\"config.put\",\"args\":{\"config\":{\"groups\":[]},\"baseRev\":\"rev0\"},\"timeoutMs\":200000}",
        "{\"t\":\"req\",\"id\":\"r2\",\"op\":\"diag.ping\",\"args\":{\"target\":\"1.1.1.1\",\"count\":4,\"timeoutS\":2},\"timeoutMs\":15000}",
        "{\"t\":\"req\",\"id\":\"r3\",\"op\":\"node.http\",\"args\":{\"target\":{\"serial\":\"0E5EA100DD60\"},\"method\":\"GET\",\"path\":\"/api/status\",\"query\":{\"watch\":\"1\"}},\"timeoutMs\":15000}",
        "{\"t\":\"req\",\"id\":\"r4\",\"op\":\"logs.get\",\"args\":{\"kind\":\"usb\",\"lines\":100},\"timeoutMs\":15000}" };
    session_t s;
    begin(&s);
    in(&s, 0x81, welcome, 1200);
    for (int i = 0; i < 60000; i++) {
        char t[400];
        strcpy(t, seeds[rand() % 5]);
        for (int k = rand() % 4; k >= 0; k--) t[rand() % strlen(t)] = rand() % 2 ? "{}[]\",:0-9ex\\"[rand() % 13] : 1 + rand() % 255;
        sent_n = 0;
        int before = requests;
        if (!in(&s, 0x81, t, 1300)) assert(!"the session ended");
        size_t at = 0;
        char *a;
        for (int k = before; k < requests; k++) assert(next_sent(&at, &a) == WS_OP_TEXT && has(a, "\"t\":\"res\"") && ag_utf8_ok(a, strlen(a)));
        assert(at == sent_n);
        if (i % 1000 == 0) default_config();
    }
    session_free(&s);
}

// ---------------------------------------------------------------- for the server's schemas

static void print(const char *kind, char *text) {
    assert(text && !strchr(text, '\n'));
    printf("%s\t%s\n", kind, text);
    free(text);
}

static void print_op(const char *kind, const char *op, const char *args) { op_result_t o; print(kind, run_op(op, args, &o)); }

static void rich_state(void) {
    up_n = 3;
    up[0] = (segap_uplink_t){ .name = "usb", .device = "us1", .up = true, .internet = 1, .current = true, .metric = 10, .ip.addr = inet_addr("192.168.200.2"), .gateway.addr = inet_addr("192.168.200.1") };
    up[1] = (segap_uplink_t){ .name = "wifi", .device = "st0", .up = true, .internet = 0, .metric = 20, .ip.addr = inet_addr("192.168.1.50"), .ssid = "Office", .rssi = -60 };
    up[2] = (segap_uplink_t){ .name = "eth", .internet = -1, .metric = 30 };
    cl_n = 2;
    cl[0] = (segap_client_t){ .mac = { 0x0e, 0x5e, 0xa1, 0, 0, 0x10 }, .ip.addr = inet_addr("192.168.4.100"), .hostname = "lap\xfftop", .rssi = -52, .connected_s = 77 };
    cl[1] = (segap_client_t){ .mac = { 0x0e, 0x5e, 0xa1, 0, 0, 0x11 } };
    bd_n = 1;
    bd[0] = (segap_usb_board_t){ .serial = "0E5EA100DD60", .link_id = "u1", .state = SEGAP_BOARD_READY, .up = true, .ip.addr = inet_addr("192.168.200.1"), .own_ip.addr = inet_addr("192.168.200.2") };
    bd_status = "{\"sys\":{\"hostname\":\"rc32\"},\"n\":null}";
    bd_clients = "{\"units\":[]}";
    ts = (segap_ts_status_t){ .state = SEGAP_TS_UP, .ip.addr = inet_addr("100.64.0.9"), .name = "segap-p4-0001.tail1234.ts.net", .hostname = "segap-p4-0001", .node_id = "nTEST11CNTRL", .relay = "fra", .peers = 3 };
    warnings = cJSON_CreateArray();
    char *w = malloc(3000);
    memset(w, 'w', 2999);
    w[2999] = 0;
    for (int i = 0; i < 40; i++) cJSON_AddItemToArray(warnings, cJSON_CreateString(i % 2 ? w : "This board doesn't enforce the access policy"));
    free(w);
    project = cJSON_Parse("{\"temperature\":21.5}");
}

static void print_messages(void) {
    enroll_target_t t;
    enroll_parse("mgmt.tail1234.ts.net", "K7Q2-M9XD-4H", &t, NULL);
    print("enroll", enroll_body(&t, &ident, "DFRobot FireBeetle 2 ESP32-P4", true));
    print("enroll", enroll_body(&t, &ident, NULL, false));
    default_config();
    clock_ms = 0;                               // no clock, nothing known, no board
    hotspot_now = (segap_hotspot_t){ 0 };
    print("hello", proto_hello(&ident, "DFRobot FireBeetle 2 ESP32-P4", "", 0));
    print("tel.bare", tel_message(1, false));
    clock_ms = NOW;
    hotspot_now = (segap_hotspot_t){ .state = SEGAP_AP_FAILED, .reason = "The subnet is used by the uplink", .ssid = "SegAP-P4", .group_id = "g1", .profile_id = "p1" };
    print("hello", proto_hello(&ident, "DFRobot FireBeetle 2 ESP32-P4", "9f2c", NOW));
    print("tel", tel_message(2, true));
    rich_state();
    hotspot_now = (segap_hotspot_t){ .state = SEGAP_AP_RUNNING, .ssid = "Caf\xe9", .group_id = "g1", .profile_id = "p1", .channel = 6, .shared = true };
    print("tel.rich", tel_message(3000000000u, false));
    bd_status = "[1,2]";                        // what isn't an object must not cost the whole report
    bd_clients = "\"x\"";
    strcpy(bd[0].error, "wrong RC32 password");
    cJSON_ReplaceItemInObject(cfg, "location", cJSON_Parse("{\"lat\":\"x\",\"lon\":500}"));
    for (int s = SEGAP_TS_OFF; s <= SEGAP_TS_FAILED; s++) {
        ts.state = s;
        print("tel", tel_message(4 + s, false));
    }
    for (int s = SEGAP_BOARD_STARTING; s <= SEGAP_BOARD_ERROR; s++) {
        bd[0].state = s;
        bd[0].error[0] = 0;
        print("tel", tel_message(20 + s, false));
    }
    segap_ident_t odd = ident;                  // the longest and worst texts
    memset(odd.os, 0xE9, sizeof odd.os - 1);
    memset(odd.version, '9', sizeof odd.version - 1);
    char model[300];
    memset(model, 'm', sizeof model - 1);
    model[sizeof model - 1] = 0;
    print("hello", proto_hello(&odd, model, "9f2c", NOW));
    print_op("res.config.get", "config.get", "{}");
    print_op("res.config.put", "config.put", "{\"config\":{\"groups\":[]},\"baseRev\":\"rev0\"}");
    print_op("res.error", "config.put", "{\"config\":{\"groups\":[]},\"baseRev\":\"old\"}");
    next_error = ESP_ERR_INVALID_ARG;
    print_op("res.invalid", "config.put", "{\"config\":{\"x\":[]},\"baseRev\":\"rev1\"}");
    print_op("res.change", "profile.select", "{\"id\":\"p1\"}");
    print_op("res.change", "network.enable", "{\"groupId\":\"g1\",\"on\":true}");
    print_op("res.hotspot", "hotspot.stop", "{}");
    print_op("res.hotspot", "hotspot.start", "{}");
    print_op("res.status", "status.get", "{}");
    print_op("res.watch", "watch.set", "{\"seconds\":0}");
    print_op("res.watch", "watch.set", "{\"seconds\":300}");
    print_op("res.logs", "logs.get", "{\"kind\":\"usb\"}");
    print_op("res.ping", "diag.ping", "{\"target\":\"example.com\"}");
    print_op("res.ping", "diag.ping", "{\"target\":\"10.9.9.9\"}");
    print_op("res", "rc32.login.set", "{\"serial\":\"0E5EA100DD60\",\"user\":\"\",\"pass\":\"x\"}");
    print_op("res", "app.echo", "{\"x\":[1,null]}");
    print_op("res.error", "nope", "{}");
    print_op("res.error", "node.http", "{\"target\":{\"serial\":\"0E5EA1000001\"},\"path\":\"/api/status\"}");
    cJSON *d = cJSON_CreateObject();
    cJSON_AddStringToObject(d, "rev", cfg_rev);
    cJSON_AddItemToObject(d, "config", cJSON_Duplicate(cfg, true));
    print("evt", proto_event("config.changed", NOW, d));
    d = cJSON_CreateObject();
    cJSON_AddStringToObject(d, "state", "RUNNING");
    cJSON_AddNullToObject(d, "reason");
    print("evt", proto_event("hotspot.state", 0, d));
    // node.http through a real socket
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    socklen_t len = sizeof a;
    board_listen = socket(AF_INET, SOCK_STREAM, 0);
    assert(!bind(board_listen, (struct sockaddr *)&a, sizeof a) && !listen(board_listen, 4));
    getsockname(board_listen, (struct sockaddr *)&a, &len);
    const char *list[] = { "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-HLR-RSig: sig1\r\nX-HLR-Next: n2\r\n\r\n{\"host\":\"r\"}", "HTTP/1.1 500 X\r\n\r\n\xff\xfe", NULL };
    memcpy(board_answers, list, sizeof list);
    pthread_t th;
    pthread_create(&th, NULL, board_thread, NULL);
    bd[0].state = SEGAP_BOARD_READY;
    bd[0].ip.addr = inet_addr("127.0.0.1");
    char args[200];
    snprintf(args, sizeof args, "{\"target\":{\"ip\":\"127.0.0.1\",\"port\":%d},\"path\":\"/api/status\",\"headers\":{\"X-HLR-Auth\":\"v1\"}}", ntohs(a.sin_port));
    print_op("res.http", "node.http", args);
    print_op("res.http", "node.http", args);
    pthread_join(th, NULL);
    close(board_listen);
}

// ---------------------------------------------------------------- against the `ws` library the server uses

static int peer;
static bool tcp_send(void *arg, const void *d, size_t n) { (void)arg; for (const char *p = d; n; ) { ssize_t k = send(peer, p, n, MSG_NOSIGNAL); if (k <= 0) return false; p += k; n -= k; } return true; }
static int64_t mono(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000LL + t.tv_nsec / 1000000; }
static void tcp_confirmed(void *arg) { (void)arg; confirmed++; fprintf(stderr, "confirmed\n"); }

static int connect_mode(int port) {
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_ANY), .sin_port = htons(port) };
    int l = socket(AF_INET, SOCK_STREAM, 0), one = 1;
    setsockopt(l, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    assert(!bind(l, (struct sockaddr *)&a, sizeof a) && !listen(l, 1));
    fprintf(stderr, "listening\n");
    peer = accept(l, NULL, NULL);
    default_config();
    char req[600], accept_text[29];
    ag_ws_accept("AAECAwQFBgcICQoLDA0ODw==", accept_text);
    snprintf(req, sizeof req, "GET /agent/v1/ws HTTP/1.1\r\nHost: mgmt.tail1234.ts.net\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: AAECAwQFBgcICQoLDA0ODw==\r\n"
        "Sec-WebSocket-Version: 13\r\nAuthorization: Bearer test-token\r\n\r\n");
    assert(tcp_send(NULL, req, strlen(req)));
    http_t h = { .head_only = true };
    uint8_t buf[4096];
    const uint8_t *p = buf;
    size_t n = 0;
    http_result_t r = HTTP_MORE;
    while (r == HTTP_MORE) {
        ssize_t k = recv(peer, buf, sizeof buf, 0);
        assert(k > 0);
        p = buf;
        n = k;
        r = ag_http_feed(&h, &p, &n);
    }
    assert(r == HTTP_DONE && h.status == 101 && !strcmp(h.accept, accept_text));
    ag_http_free(&h);
    session_t s;
    session_io_t tcp = io;
    tcp.send = tcp_send;
    tcp.on_confirmed = tcp_confirmed;
    the_session = &s;
    char *hello = proto_hello(&ident, "DFRobot FireBeetle 2 ESP32-P4", cfg_rev, clock_ms);
    assert(session_begin(&s, &tcp, hello, cfg_rev, mono()));
    free(hello);
    session_input(&s, p, n, mono());
    bool asked = false;
    while (session_tick(&s, mono())) {
        struct timeval tv = { 0, 50000 };
        setsockopt(peer, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
        if (session_tel_due(&s, mono())) session_send(&s, tel_message(1, s.watched));
        if (s.welcomed && !asked) asked = session_confirm(&s);
        ssize_t k = recv(peer, buf, sizeof buf, 0);
        if (k == 0) session_lost(&s);
        else if (k > 0) session_input(&s, buf, k, mono());
    }
    fprintf(stderr, "ended %d %s\n", s.end, s.end_text);
    int end = s.end;
    session_free(&s);
    close(peer);
    close(l);
    return end == END_REMOVED && confirmed == 1 ? 0 : 1;
}

int main(int argc, char **argv) {
    srand(1);
    if (argc > 2 && !strcmp(argv[1], "connect")) return connect_mode(atoi(argv[2]));
    if (argc > 1) print_messages();
    else {
        test_text();
        test_ws();
        test_http();
        test_enroll();
        test_ts();
        test_relay_build();
        test_relay_run();
        test_ops();
        test_session();
        test_noise();
        puts("test_agent ok");
    }
    cJSON_Delete(cfg);
    cJSON_Delete(warnings);
    cJSON_Delete(project);
    return 0;
}
