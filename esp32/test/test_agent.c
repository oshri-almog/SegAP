// The agent's logic on a PC, in WSL: test/agent/build.sh compiles it, then
//   /tmp/test_agent                the tests
//   /tmp/test_agent print          messages for test/agent/schemas.mjs (the server's own zod schemas)
//   /tmp/test_agent connect PORT   one session over the TCP connection that test/agent/schemas.mjs opens to PORT
#include <arpa/inet.h>
#include <assert.h>
#include <math.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#include "arms.h"
#include "blob.h"
#include "boards.h"
#include "card.h"
#include "enroll.h"
#include "get.h"
#include "http.h"
#include "lane_wire.h"
#include "link.h"
#include "ops.h"
#include "pc.h"
#include "relay.h"
#include "release.h"
#include "segap_int.h"
#include "session.h"
#include "telbuf.h"
#include "text.h"
#include "ts_rules.h"
#include "updater.h"
#include "ws.h"

#define NOW 1798500000000LL
#define DOTS SEGAP_MASK
static bool has(const char *text, const char *part) { return text && strstr(text, part); }
static void one_board(void);

// ---------------------------------------------------------------- the other components, faked

static segap_ident_t ident = { .release_repo = "oshri-almog/SegAP", .release_tag = "esp32-v", .release_asset = "segap", .product = "p4", .version = "0.1.0-1", .mac_text = "0e:5e:a1:00:00:01", .suffix = "0001",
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
static const segap_board_t the_board = { .id = "firebeetle2-p4", .model = "DFRobot FireBeetle 2 ESP32-P4", .usb_main = true, .sd = { .clk = 43 } };
const segap_board_t *segap_board(void) { return &the_board; }
static segap_usb_board_t bd[SEGAP_USB_BOARDS];
static size_t bd_n;
static const char *bd_status, *bd_clients;
static segap_ts_status_t ts;
static cJSON *warnings, *project;
static segap_login_t login = { "admin", "s3cret" };
static esp_err_t next_error;            // what the next faked call that can fail returns
static char next_why[100];
static int watch_seconds = -1, board_port;
extern size_t ag_pc_psram;
extern const char *ag_pc_project;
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
// No secret ever reaches the log.
static char last_log[200];
void segap_log(esp_log_level_t level, const char *tag, const char *format, ...) {
    static const char *const secret[] = { "tskey", "T0KEN", "K7Q2", "sig=", "nonce=", "0123456789abcdef0123456789abcdef", "N3wAdm1n", "N3wApPass" };
    char t[400];
    va_list a;
    va_start(a, format);
    vsnprintf(t, sizeof t, format, a);
    va_end(a);
    (void)level; (void)tag;
    for (size_t i = 0; i < sizeof secret / sizeof *secret; i++) assert(!has(t, secret[i]));
    strncpy(last_log, t, sizeof last_log - 1);
    if (getenv("LOUD")) fprintf(stderr, "        %s\n", t);
}
static struct { char name[16], value[513]; } secrets[12];
static pthread_mutex_t secrets_lock = PTHREAD_MUTEX_INITIALIZER;
static bool no_flash;
static char *secret_of(const char *name) { for (int i = 0; i < 12; i++) if (!strcmp(secrets[i].name, name)) return secrets[i].value; return NULL; }
esp_err_t segap_secret_set(const char *name, const char *value) {
    if (no_flash) return ESP_FAIL;
    assert(strlen(name) >= 1 && strlen(name) <= 15 && (!value || strlen(value) <= 512));
    pthread_mutex_lock(&secrets_lock);
    char *v = secret_of(name);
    if (!v && (v = secret_of(""))) strcpy(v - sizeof secrets[0].name, name);
    assert(v);
    if (value && *value) strcpy(v, value);
    else memset(v - sizeof secrets[0].name, 0, sizeof secrets[0]);
    pthread_mutex_unlock(&secrets_lock);
    return ESP_OK;
}
esp_err_t segap_secret_get(const char *name, char *buf, size_t size) {
    pthread_mutex_lock(&secrets_lock);
    char *v = secret_of(name);
    if (v) { assert(strlen(v) < size); strcpy(buf, v); }
    pthread_mutex_unlock(&secrets_lock);
    return v ? ESP_OK : ESP_ERR_NOT_FOUND;
}
void esp_fill_random(void *p, size_t n) { for (size_t i = 0; i < n; i++) ((uint8_t *)p)[i] = rand(); }
static segap_update_status_t upd;
static char upd_url[300], upd_sum[65];
static int upd_fetches;
void segap_update_status(segap_update_status_t *out) { *out = upd; }
static esp_err_t fail_next(segap_why_t *why);
esp_err_t segap_update_fetch(const char *url, const char *version, const char *sum, segap_why_t *why) {
    esp_err_t e = fail_next(why);
    if (e != ESP_OK) return e;
    upd = (segap_update_status_t){ .state = SEGAP_UPDATE_LOADING, .size = 3000000 };
    strcpy(upd.version, version);
    strcpy(upd_url, url);
    strcpy(upd_sum, sum);
    upd_fetches++;
    return ESP_OK;
}
static struct { uint32_t size, hold_s; char sha[65]; int installs; } inst;
esp_err_t segap_update_image(const void *image, size_t size, const char *sha, uint32_t hold_s, segap_why_t *why) {
    assert(image && size && why);
    esp_err_t e = fail_next(why);
    if (e != ESP_OK) return e;
    inst.size = size; inst.hold_s = hold_s; strcpy(inst.sha, sha); inst.installs++;
    upd.state = SEGAP_UPDATE_READY;
    return ESP_OK;
}
static int kept, went_back_n;
esp_err_t segap_confirm_update(void) { esp_err_t e = fail_next(NULL); if (e == ESP_OK) { kept++; upd.trial = false; } return e; }
esp_err_t segap_update_back(segap_why_t *why) { esp_err_t e = fail_next(why); if (e == ESP_OK) went_back_n++; return e; }
// Looking after it from a distance
static atomic_bool remote_on = true;
static segap_safe_t safe_mode;
static segap_crash_t crash;
static uint8_t dump[300000];
static char console_line[700];
static size_t console_size;
static uint32_t console_ms;             // the time it gets; 0 = not asked
bool segap_remote_allowed(void) { return remote_on; }
segap_safe_t segap_safe_mode(void) { return safe_mode; }
bool segap_crash(segap_crash_t *out) { *out = crash; return crash.task[0]; }
esp_err_t segap_crash_read(uint32_t at, void *buf, size_t *n) {
    if (at >= crash.size) *n = 0;
    else if (*n > crash.size - at) *n = crash.size - at;
    memcpy(buf, dump + at, *n);
    return fail_next(NULL);
}
esp_err_t segap_crash_erase(void) { esp_err_t e = fail_next(NULL); if (e == ESP_OK) memset(&crash, 0, sizeof crash); return e; }
esp_err_t segap_console_run(const char *line, bool dangerous, uint32_t ms, char **out, segap_why_t *why) {
    *out = NULL;
    assert(ms >= 1000 && ms <= 30000);
    strcpy(console_line, line);
    console_ms = ms;
    if (!strcmp(line, "restart") && !dangerous) return segap_fail(why, ESP_ERR_NOT_ALLOWED, "This command can interrupt the device: send it with \"dangerous\"");
    esp_err_t e = fail_next(why);
    if (e != ESP_OK) return e;
    *out = malloc(console_size + 20);
    for (size_t i = 0; i < console_size; i++) (*out)[i] = i % 100 == 99 ? '\n' : 'a' + i / 100 % 26;
    strcpy(*out + console_size, "the end \xff\n");
    return ESP_OK;
}
int segap_watch_add(const char *task, uint32_t limit) { (void)task; assert(limit == 180); return 0; }
void segap_alive(int n) { (void)n; }
void segap_busy(int n, uint32_t s) { (void)n; assert(s > 100); }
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
static bool cfg_later;                  // safe mode 2: changes count after it
cJSON *segap_cfg_stored(char rev[SEGAP_REV_SIZE]) { return segap_cfg_get(rev); }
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
        trial = cfg_later ? 0 : SEGAP_CFG_TRIAL_S;
        res->later = cfg_later;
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
esp_err_t segap_net_ping(const char *t, const char *u, int count, int ms, segap_ping_t *out, segap_why_t *why) {
    (void)t; (void)u; (void)ms;
    *out = (segap_ping_t){ count, count - 1, 1.2345f, 2.5f, 30.0f };
    if (!strcmp(t, "10.9.9.9")) *out = (segap_ping_t){ count, 0, 0, 0, 0 };
    return fail_next(why);
}
size_t segap_usb_boards(segap_usb_board_t *out, size_t max) { assert(bd_n <= max); memcpy(out, bd, bd_n * sizeof *bd); return bd_n; }
esp_err_t segap_usb_board(const char *serial, segap_usb_board_t *out) {
    for (size_t i = 0; i < bd_n; i++) if (!strcmp(bd[i].serial, serial)) { *out = bd[i]; return ESP_OK; }
    return ESP_ERR_NOT_FOUND;
}
bool segap_usb_way(esp_ip4_addr_t ip, segap_usb_board_t *out, esp_netif_t **n) {
    for (size_t i = 0; i < bd_n; i++) if (bd[i].state == SEGAP_BOARD_READY && !((ip.addr ^ bd[i].ip.addr) & inet_addr("255.255.255.0"))) { *out = bd[i]; *n = &netif; return true; }
    return false;
}
esp_err_t esp_netif_get_netif_impl_name(esp_netif_t *n, char *name) { assert(n == &netif); strcpy(name, "us0"); return ESP_OK; }
#include "fake_03.h"
#include "fake_04.h"
// The board's console: what it answers, line by line; what it was asked.
static atomic_bool held;
static struct { const char *begins; esp_err_t e; const char *answer; } con[8];
static char asked[8][400];
static int asked_n;
static void (*while_talking)(void);
esp_err_t segap_usb_console(const char *serial, const char *line, segap_answer_t kind, uint32_t ms, char **answer, segap_why_t *why) {
    (void)kind;
    assert(held && !strcmp(serial, "0E5EA100DD60") && ms >= 1000 && ms <= 5000 && asked_n < 8 && strlen(line) < 400);
    *answer = NULL;
    int i = asked_n++;
    strcpy(asked[i], line);
    if (while_talking) while_talking();
    if (!con[i].begins || strncmp(line, con[i].begins, strlen(con[i].begins))) { printf("the console was asked %s\n", line); abort(); }
    if (con[i].e != ESP_OK) return segap_fail(why, con[i].e, "%s", con[i].answer);
    *answer = strdup(con[i].answer);
    return ESP_OK;
}
static int holds, restarts_told;
esp_err_t segap_usb_hold(const char *serial, segap_why_t *why) {
    segap_usb_board_t b;
    if (segap_usb_board(serial, &b) != ESP_OK) return segap_fail(why, ESP_ERR_NOT_FOUND, "This board isn't plugged in");
    if (b.state == SEGAP_BOARD_BUSY || atomic_exchange(&held, true)) return segap_fail(why, ESP_ERR_INVALID_STATE, "Wait until the board has finished its last change");
    holds++;
    return ESP_OK;
}
void segap_usb_release(const char *serial, bool restarts) {
    (void)serial;
    assert(atomic_exchange(&held, false));      // only one that was held
    restarts_told += restarts;
}
esp_netif_t *segap_usb_netif(const char *serial) { (void)serial; return &netif; }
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
    assert(enroll_answer(403, err, strlen(err), &a, text) == ENROLL_REFUSED && has(text, "expired") && has(text, "kind Router"));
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
    cJSON *details = NULL, *o = relay_run(a, 60000, e, why, &details);
    assert(!details);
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
    cJSON *no = NULL;
    cJSON *x = cJSON_Parse("{\"target\":{\"ip\":\"192.168.1.1\"},\"path\":\"/api/status\"}");
    assert(!relay_run(x, 1000, &e, &why, &no) && e == ESP_ERR_NOT_ALLOWED);
    cJSON_ReplaceItemInObject(cJSON_GetObjectItem(x, "target"), "ip", cJSON_CreateString("127.0.0.2"));
    assert(!relay_run(x, 1000, &e, &why, &no) && e == ESP_ERR_NOT_ALLOWED);      // this board itself
    cJSON_Delete(x);
    x = cJSON_Parse("{\"target\":{\"serial\":\"0E5EA1000001\"},\"path\":\"/api/status\"}");
    assert(!relay_run(x, 1000, &e, &why, &no) && e == ESP_ERR_NOT_FOUND);
    cJSON_ReplaceItemInObject(cJSON_GetObjectItem(x, "target"), "serial", cJSON_CreateString("0E5EA100DD60"));
    bd[0].state = SEGAP_BOARD_BUSY;
    assert(!relay_run(x, 1000, &e, &why, &no) && e == ESP_ERR_NOT_FOUND && has(why.text, "isn't up"));
    cJSON_Delete(x);
    bd_n = 0;
}

// ---------------------------------------------------------------- requests and sessions

static char *run_op(const char *op, const char *args, op_result_t *out) {
    static char t[400000];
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
    static const struct { const char *op, *args; op_lane_t lane; } lanes[] = { { "config.put", "{}", OP_CHANGE }, { "node.http", "{}", OP_RELAY },
        { "node.http", "{\"bodyBlob\":null}", OP_RELAY }, { "node.http", "{\"bodyBlob\":{}}", OP_UPLOAD }, { "config.get", "{}", OP_NOW }, { "nope", "{}", OP_NOW },
        { "app.x", "{}", OP_CHANGE }, { "usb.pair", "{}", OP_RELAY }, { "node.blob.put", "{}", OP_NOW }, { "segapd.upgrade", "{}", OP_RELAY }, { "segapd.upgrade.status", "{}", OP_NOW } };
    for (size_t i = 0; i < sizeof lanes / sizeof *lanes; i++) {
        request_t r = { .args = cJSON_Parse(lanes[i].args) };
        strcpy(r.op, lanes[i].op);
        assert(ops_lane(&r) == lanes[i].lane);
        cJSON_Delete((cJSON *)r.args);
    }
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
    char *hello = proto_hello(&ident, "DFRobot FireBeetle 2 ESP32-P4", cfg_rev, clock_ms, 3);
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
        "{\"t\":\"req\",\"id\":\"r4\",\"op\":\"logs.get\",\"args\":{\"kind\":\"usb\",\"lines\":100},\"timeoutMs\":15000}",
        "{\"t\":\"req\",\"id\":\"r5\",\"op\":\"node.confirm.arm\",\"args\":{\"armId\":\"a1\",\"downMs\":15000,\"validMs\":92000,\"confirms\":[{\"target\":{\"serial\":\"0E5EA100DD60\"},\"method\":\"POST\",\"path\":\"/api/config/confirm\",\"headers\":{\"X-HLR-Auth\":\"v1\"}}]},\"timeoutMs\":10000}",
        "{\"t\":\"req\",\"id\":\"r6\",\"op\":\"node.confirm.cancel\",\"args\":{\"armId\":\"a1\"},\"timeoutMs\":10000}",
        "{\"t\":\"req\",\"id\":\"r7\",\"op\":\"node.blob.put\",\"args\":{\"blobId\":\"b1\",\"size\":6,\"sha256\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\",\"offset\":0,\"data\":\"QUJD\"},\"timeoutMs\":30000}",
        "{\"t\":\"req\",\"id\":\"r8\",\"op\":\"usb.pair\",\"args\":{\"serial\":\"0E5EA1000002\",\"adminPass\":\"abcd\",\"setApPass\":false,\"autoUpdate\":null},\"timeoutMs\":60000}",
        "{\"t\":\"req\",\"id\":\"r9\",\"op\":\"node.http\",\"args\":{\"target\":{\"via\":{\"serial\":\"0E5EA1000002\",\"port\":8080,\"token\":\"0123456789abcdef0123456789abcdef\"},\"ip\":\"10.0.0.1\"},\"path\":\"/api/status\",\"headers\":{\"X-HLR-Auth\":\"v1\"}}}" };
    enum { SEEDS = sizeof seeds / sizeof *seeds };
    session_t s;
    one_board();                // arms are taken; the board on the console is another one
    begin(&s);
    in(&s, 0x81, welcome, 1200);
    for (int i = 0; i < 60000; i++) {
        char t[400];
        strcpy(t, seeds[rand() % SEEDS]);
        for (int k = rand() % 4; k >= 0; k--) t[rand() % strlen(t)] = rand() % 2 ? "{}[]\",:0-9ex\\"[rand() % 13] : 1 + rand() % 255;
        sent_n = 0;
        int before = requests;
        if (!in(&s, 0x81, t, 1300)) assert(!"the session ended");
        size_t at = 0;
        char *a;
        for (int k = before; k < requests; k++) assert(next_sent(&at, &a) == WS_OP_TEXT && has(a, "\"t\":\"res\"") && ag_utf8_ok(a, strlen(a)));
        assert(at == sent_n);
        if (i % 1000 == 0) default_config();
        if (i % 100 == 0) { arms_forget(); blob_forget(); }
    }
    arms_forget();
    blob_forget();
    bd_n = 0;
    session_free(&s);
}

// ---------------------------------------------------------------- tunnels, images, confirms, pairing, releases, kept reports

#define TOKEN "0123456789abcdef0123456789abcdef"
#define SIGNED "\"headers\":{\"X-HLR-Auth\":\"v1 kid=a nonce=b sig=c\"}"

static void one_board(void) {
    bd_n = 1;
    bd[0] = (segap_usb_board_t){ .serial = "0E5EA100DD60", .link_id = "u1", .mode = "lan", .state = SEGAP_BOARD_READY, .up = true,
        .ip.addr = inet_addr("127.0.0.1"), .own_ip.addr = inet_addr("127.0.0.2") };
}

static int listen_here(int *port) {
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    socklen_t len = sizeof a;
    int l = socket(AF_INET, SOCK_STREAM, 0);
    assert(!bind(l, (struct sockaddr *)&a, sizeof a) && !listen(l, 4));
    getsockname(l, (struct sockaddr *)&a, &len);
    *port = ntohs(a.sin_port);
    return l;
}

// A unit that takes one connection: a tunnel's line first (when hello is set), then a request whose body it hashes.
static struct {
    int listen, port;
    const char *hello, *answer;     // hello "silence": no answer line
    bool early;                     // answers after the head and closes: it doesn't want the body
    char line[200], head[2048], sum[65];
    size_t body_n;
} unit;

static void read_until(int fd, char *to, size_t size, const char *end) {
    size_t n = 0;
    memset(to, 0, size);
    while (n < size - 1 && !has(to, end) && recv(fd, to + n, 1, 0) == 1) n++;
}

static void *unit_thread(void *arg) {
    (void)arg;
    int fd = accept(unit.listen, NULL, NULL);
    static uint8_t buf[65536];
    if (unit.hello) {
        read_until(fd, unit.line, sizeof unit.line, "\n");
        if (!strcmp(unit.hello, "silence")) recv(fd, buf, 1, 0);
        else send(fd, unit.hello, strlen(unit.hello), MSG_NOSIGNAL);
        if (strcmp(unit.hello, "HLRT1 OK\r\n")) { close(fd); return NULL; }
    }
    read_until(fd, unit.head, sizeof unit.head, "\r\n\r\n");
    char *len = strstr(unit.head, "Content-Length: ");
    size_t want = len && !unit.early ? strtoul(len + 16, NULL, 10) : 0;
    ag_sha256_t s;
    ag_sha256_begin(&s);
    unit.body_n = 0;
    while (unit.body_n < want) {
        ssize_t k = recv(fd, buf, sizeof buf, 0);
        if (k <= 0) break;
        ag_sha256_add(&s, buf, k);
        unit.body_n += k;
    }
    ag_sha256_end(&s, unit.sum);
    if (!strcmp(unit.answer, "silence")) recv(fd, buf, 1, 0);
    else send(fd, unit.answer, strlen(unit.answer), MSG_NOSIGNAL);
    if (unit.early) { shutdown(fd, SHUT_WR); usleep(200000); }
    close(fd);
    return NULL;
}

static cJSON *call_unit(const char *args, esp_err_t *e, segap_why_t *why, cJSON **details) {
    pthread_t th;
    cJSON *a = cJSON_Parse(args);
    assert(a);
    *details = NULL;
    why->text[0] = 0;
    pthread_create(&th, NULL, unit_thread, NULL);
    cJSON *o = relay_run(a, 60000, e, why, details);
    pthread_join(th, NULL);
    cJSON_Delete(a);
    return o;
}

static const char ota_ok[] = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-HLR-RSig: s\r\nContent-Length: 11\r\n\r\n{\"ok\":true}";

static void test_small(void) {
    char hex[65], t[13];
    ag_sha256_t s;
    ag_sha256_begin(&s);
    ag_sha256_end(&s, hex);
    assert(!strcmp(hex, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"));
    ag_sha256_begin(&s);
    ag_sha256_add(&s, "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq", 56);
    ag_sha256_end(&s, hex);
    assert(!strcmp(hex, "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"));
    ag_sha256_begin(&s);
    for (int i = 0, n; i < 1000000; i += n) {           // a million "a" in odd pieces
        static char a[131];
        memset(a, 'a', sizeof a);
        n = i + 131 > 1000000 ? 1000000 - i : 131;
        ag_sha256_add(&s, a, n);
    }
    ag_sha256_end(&s, hex);
    assert(!strcmp(hex, "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"));
    for (int n = 0; n < 200; n++) {
        uint8_t in[200], back[200];
        char b[300];
        esp_fill_random(in, sizeof in);
        ag_b64_encode(in, n, b);
        assert(ag_b64_size(b) == n);
        ag_b64_decode(b, back);
        assert(!memcmp(in, back, n));
    }
    static const char *const bad[] = { "A", "AB", "ABC", "AB=C", "====", "A===", "AB==AB==", "AB*D", "ABC\n", "AB==\n", "Af==", "ABf=", "AB-_" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) assert(ag_b64_size(bad[i]) < 0);
    assert(ag_serial_ok("0e:5e-a1 00dd60", t) && !strcmp(t, "0E5EA100DD60") && !ag_serial_ok("0E5EA100DD6", t) && !ag_serial_ok("0E5EA100DD600", t) && !ag_serial_ok("0G5EA100DD60", t));
    assert(ag_id_ok("a.b_c:d-1", 9, "._:-") && !ag_id_ok("a.b_c:d-1", 8, "._:-") && !ag_id_ok("", 8, "") && !ag_id_ok("a b", 8, "._") && !ag_id_ok("a\"b", 8, "._"));
}

static void test_tunnel(void) {
    esp_err_t e;
    segap_why_t why;
    cJSON *d;
    char args[600], code[17];
    unit.listen = listen_here(&unit.port);
    one_board();
    snprintf(args, sizeof args, "{\"target\":{\"via\":{\"serial\":\"0E5EA100DD60\",\"port\":%d,\"token\":\"" TOKEN "\"},\"ip\":\"192.168.150.7\",\"port\":80},"
        "\"method\":\"POST\",\"path\":\"/api/config\",\"query\":{\"b\":\"2\",\"a\":\"1\"},\"body\":\"{}\"," SIGNED ",\"timeoutMs\":1500}", unit.port);
    unit.hello = "HLRT1 OK\r\n";
    unit.answer = ota_ok;
    cJSON *o = call_unit(args, &e, &why, &d);
    assert(o && !d && cJSON_GetObjectItem(o, "status")->valueint == 200 && !strcmp(ag_json_str(cJSON_GetObjectItem(o, "headers"), "X-HLR-RSig"), "s"));
    assert(!strcmp(unit.line, "HLRT1 " TOKEN " 192.168.150.7 80\r\n") && unit.body_n == 2);
    assert(has(unit.head, "POST /api/config?a=1&b=2 HTTP/1.1\r\nHost: 192.168.150.7\r\n") && has(unit.head, "X-HLR-Auth: v1 kid=a") && !has(unit.head, "Authorization") && !has(unit.head, TOKEN));
    cJSON_Delete(o);
    static const struct { const char *hello, *code, *text; } no[] = { { "HLRT1 ERR token no tunnel lease for this address (expired?)\r\n", "token", "no tunnel lease" },
        { "HLRT1 ERR busy this lease has 4 connections open\n", "busy", "4 connections" }, { "HLRT1 ERR connect\r\n", "connect", "refused (connect)" },
        { "HLRT1 ERR dest " TOKEN " \x01no\r\n", "dest", "******** no" }, { "HLRT1 ERR B@D x\r\n", "via", "isn't a tunnel's" }, { "HTTP/1.1 400 Bad\r\n", "via", "isn't a tunnel's" },
        { "", "via", "doesn't answer" }, { "HLRT1 OK", "via", "doesn't answer" }, { "silence", "via", "doesn't answer" } };
    for (size_t i = 0; i < sizeof no / sizeof *no; i++) {
        unit.hello = no[i].hello;
        assert(!call_unit(args, &e, &why, &d) && e == ESP_ERR_NOT_FOUND && !strcmp(ag_json_str(d, "tunnel"), no[i].code));
        if (!has(why.text, no[i].text) || has(why.text, TOKEN)) { printf("%s\n", why.text); abort(); }
        cJSON_Delete(d);
    }
    unit.hello = "HLRT1 OK\r\n";            // through, but the destination says nothing: a plain timeout
    unit.answer = "silence";
    assert(!call_unit(args, &e, &why, &d) && e == ESP_ERR_TIMEOUT && !d);
    close(unit.listen);
    cJSON *a = cJSON_Parse(args);
    assert(!relay_run(a, 5000, &e, &why, &d) && e == ESP_ERR_NOT_FOUND && !strcmp(ag_json_str(d, "tunnel"), "via"));     // nobody listens
    cJSON_Delete(d);
    bd[0].state = SEGAP_BOARD_BUSY;
    d = NULL;
    assert(!relay_run(a, 5000, &e, &why, &d) && e == ESP_ERR_NOT_FOUND && !strcmp(ag_json_str(d, "tunnel"), "via"));
    cJSON_Delete(d);
    cJSON_Delete(a);
    assert(relay_tunnel_answer("HLRT1 OK", TOKEN, code, &why) && !relay_tunnel_answer("HLRT1 ERR ", TOKEN, code, &why) && !relay_tunnel_answer("HLRT1 ERR waytoolongacodeforthis x", TOKEN, code, &why));
#define VIA(serial, port, token) "\"via\":{\"serial\":\"" serial "\",\"port\":" port ",\"token\":\"" token "\"}"
#define GOOD_VIA VIA("0E5EA100DD60", "8080", TOKEN)
    static const char *const bad[] = { "{\"target\":{" VIA("12", "8080", TOKEN) ",\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\"," SIGNED "}", "{\"target\":{" VIA("0E5EA100DD60", "0", TOKEN) ",\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\"," SIGNED "}",
        "{\"target\":{" VIA("0E5EA100DD60", "\"1\"", TOKEN) ",\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\"," SIGNED "}", "{\"target\":{" VIA("0E5EA100DD60", "80", "0123") ",\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\"," SIGNED "}",
        "{\"target\":{" VIA("0E5EA100DD60", "80", "0123456789ABCDEF0123456789ABCDEF") ",\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\"," SIGNED "}", "{\"target\":{" GOOD_VIA ",\"ip\":\"8.8.8.8\"},\"path\":\"/api/x\"," SIGNED "}",
        "{\"target\":{" GOOD_VIA ",\"ip\":\"172.32.0.1\"},\"path\":\"/api/x\"," SIGNED "}", "{\"target\":{" GOOD_VIA "},\"path\":\"/api/x\"," SIGNED "}", "{\"target\":{" GOOD_VIA ",\"ip\":\"10.0.0.1\",\"port\":8080},\"path\":\"/api/x\"," SIGNED "}",
        "{\"target\":{" GOOD_VIA ",\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\"}", "{\"target\":{" GOOD_VIA ",\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\",\"auth\":{\"user\":\"a\",\"pass\":\"b\"}}",
        "{\"target\":{" GOOD_VIA ",\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\"," SIGNED ",\"auth\":{\"user\":\"a\",\"pass\":\"b\"}}", "{\"target\":{\"via\":7,\"ip\":\"10.0.0.1\"},\"path\":\"/api/x\"," SIGNED "}" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) {
        relay_request_t r;
        a = cJSON_Parse(bad[i]);
        why.text[0] = 0;
        if (!a || relay_build(a, &r, &why) != ESP_ERR_INVALID_ARG || !why.text[0] || has(why.text, "0123")) { printf("%s: %s\n", bad[i], why.text); abort(); }
        cJSON_Delete(a);
    }
    bd_n = 0;
}

// node.blob.put with n bytes of `image` from `offset`.
static cJSON *put_piece(const char *id, const uint8_t *image, size_t size, const char *sum, size_t offset, size_t n, int64_t now, esp_err_t *e, cJSON **details) {
    segap_why_t why = { "" };
    char *b = malloc(n * 2 + 8);
    ag_b64_encode(image + offset, n, b);
    cJSON *a = cJSON_CreateObject();
    cJSON_AddStringToObject(a, "blobId", id);
    cJSON_AddNumberToObject(a, "size", size);
    cJSON_AddStringToObject(a, "sha256", sum);
    cJSON_AddNumberToObject(a, "offset", offset);
    cJSON_AddStringToObject(a, "data", b);
    *e = ESP_OK;
    *details = NULL;
    cJSON *o = blob_put(a, now, e, &why, details);
    assert(!o == (*e != ESP_OK) && !o == !!why.text[0]);
    cJSON_Delete(a);
    free(b);
    return o;
}
static int number(const cJSON *o, const char *key) { const cJSON *v = cJSON_GetObjectItem(o, key); return cJSON_IsNumber(v) ? v->valueint : -1; }
static bool expect_put(const uint8_t *image, const char *id, size_t size, const char *sum, size_t offset, size_t n, esp_err_t want, int received) {
    esp_err_t e;
    cJSON *d, *o = put_piece(id, image, size, sum, offset, n, 1000, &e, &d);
    bool ok = e == want && number(o ? o : d, "received") == received;
    if (!ok) printf("put %s at %zu: %d, received %d\n", id, offset, e, number(o ? o : d, "received"));
    cJSON_Delete(o);
    cJSON_Delete(d);
    return ok;
}
static bool dropped(const char *id) {
    esp_err_t e = ESP_OK;
    segap_why_t why;
    cJSON *a = cJSON_CreateObject();
    cJSON_AddStringToObject(a, "blobId", id);
    cJSON *o = blob_drop(a, &e, &why);
    bool yes = cJSON_IsTrue(cJSON_GetObjectItem(o, "dropped"));
    cJSON_Delete(a);
    cJSON_Delete(o);
    return yes;
}
static uint8_t *make_image(size_t size, char sum[65]) {
    uint8_t *image = calloc(1, size + 16);
    esp_fill_random(image, size);
    ag_sha256_t s;
    ag_sha256_begin(&s);
    ag_sha256_add(&s, image, size);
    ag_sha256_end(&s, sum);
    return image;
}

static void test_blob(void) {
    enum { SIZE = 700001, P = BLOB_PIECE_MAX };
    char sum[65], other[65], args[900];
    uint8_t *im = make_image(SIZE, sum);
    esp_err_t e;
    segap_why_t why;
    cJSON *d;
    memset(other, 'a', 64);
    other[64] = 0;
    assert(expect_put(im, "b1", SIZE, sum, 5, 100, ESP_ERR_INVALID_ARG, 0) && !dropped("b1"));       // has to start at 0
    assert(expect_put(im, "b1", SIZE, sum, 0, P, ESP_OK, P));
    assert(expect_put(im, "b1", SIZE, sum, 0, P, ESP_ERR_INVALID_ARG, P));          // the same piece again
    assert(expect_put(im, "b1", SIZE, sum, P + 1, 9, ESP_ERR_INVALID_ARG, P));
    assert(expect_put(im, "b1", SIZE, other, P, 9, ESP_ERR_INVALID_ARG, P) && expect_put(im, "b1", SIZE - 1, sum, P, 9, ESP_ERR_INVALID_ARG, P));
    assert(expect_put(im, "b1", SIZE, sum, P, 0, ESP_ERR_INVALID_ARG, P));          // no data
    snprintf(args, sizeof args, "{\"target\":{\"ip\":\"127.0.0.1\",\"port\":80},\"method\":\"POST\",\"path\":\"/api/ota\"," SIGNED ",\"bodyBlob\":{\"blobId\":\"b1\",\"field\":\"firmware\",\"filename\":\"rc32.bin\"}}");
    cJSON *a = cJSON_Parse(args);
    relay_request_t r;
    assert(relay_build(a, &r, &why) == ESP_ERR_INVALID_ARG && has(why.text, "complete"));
    for (size_t at = P; at < SIZE; at += P) assert(expect_put(im, "b1", SIZE, sum, at, SIZE - at < P ? SIZE - at : P, ESP_OK, at + P < SIZE ? at + P : SIZE));
    assert(expect_put(im, "b1", SIZE, sum, SIZE, 4, ESP_ERR_INVALID_ARG, SIZE));    // complete
    // the third one, no room, a wrong sum
    assert(expect_put(im, "b2", 100, sum, 0, 50, ESP_OK, 50) && expect_put(im, "b3", 100, sum, 0, 50, ESP_ERR_INVALID_STATE, -1) && dropped("b2") && !dropped("b2"));
    ag_pc_psram = 3u << 20;
    assert(expect_put(im, "b3", 100, sum, 0, 50, ESP_ERR_NO_MEM, -1));
    ag_pc_psram = 32u << 20;
    assert(expect_put(im, "b3", 100, sum, 0, 101, ESP_ERR_INVALID_ARG, 0) && !dropped("b3"));
    assert(expect_put(im, "b3", 100, sum, 0, 100, ESP_ERR_INVALID_ARG, -1) && !dropped("b3"));
    // the upload
    assert(relay_build(a, &r, &why) == ESP_OK && r.timeout_ms == 10000 && r.is_signed && !r.may_login && has(r.text, "X-HLR-Auth: v1") && !has(r.text, "application/json"));
    assert(has(r.text, "Content-Disposition: form-data; name=\"firmware\"; filename=\"rc32.bin\"\r\nContent-Type: application/octet-stream\r\n\r\n"));
    size_t form = strlen(strstr(r.text, "\r\n\r\n") + 4), whole = form + SIZE + strlen(r.tail);
    snprintf(args, sizeof args, "Content-Length: %zu\r\n", whole);
    assert(has(r.text, args));
    ag_sha256_t s;
    char want[65];
    ag_sha256_begin(&s);
    ag_sha256_add(&s, strstr(r.text, "\r\n\r\n") + 4, form);
    ag_sha256_add(&s, im, SIZE);
    ag_sha256_add(&s, r.tail, strlen(r.tail));
    ag_sha256_end(&s, want);
    assert(dropped("b1"));                          // while it is in use: it stays for the call
    size_t size;
    const char *x;
    assert(!memcmp(blob_data(r.blob, &size, &x), im, SIZE) && size == SIZE);
    relay_free(&r);
    assert(relay_build(a, &r, &why) == ESP_ERR_INVALID_ARG && has(why.text, "doesn't hold"));
    cJSON_Delete(a);
    for (size_t at = 0; at < SIZE; at += P) assert(expect_put(im, "b1", SIZE, sum, at, SIZE - at < P ? SIZE - at : P, ESP_OK, at + P < SIZE ? at + P : SIZE));
    one_board();
    unit.listen = listen_here(&unit.port);
    for (int round = 0; round < 3; round++) {       // directly, through a tunnel, refused after the head
        unit.hello = round == 1 ? "HLRT1 OK\r\n" : NULL;
        unit.early = round == 2;
        unit.answer = round == 2 ? "HTTP/1.1 413 Too Large\r\nContent-Length: 2\r\n\r\n{}" : ota_ok;
        char target[300];
        if (round == 1) snprintf(target, sizeof target, "\"via\":{\"serial\":\"0E5EA100DD60\",\"port\":%d,\"token\":\"" TOKEN "\"},\"ip\":\"192.168.150.7\"", unit.port);
        else snprintf(target, sizeof target, "\"ip\":\"127.0.0.1\",\"port\":%d", unit.port);
        snprintf(args, sizeof args, "{\"target\":{%s},\"method\":\"POST\",\"path\":\"/api/ota\",\"query\":{\"size\":\"700001\",\"sha256\":\"%s\"}," SIGNED ","
            "\"bodyBlob\":{\"blobId\":\"b1\",\"field\":\"firmware\",\"filename\":\"rc32.bin\"},\"timeoutMs\":300000}", target, sum);
        cJSON *o = call_unit(args, &e, &why, &d);
        assert(o && number(o, "status") == (round == 2 ? 413 : 200));
        if (round < 2) assert(unit.body_n == whole && !strcmp(unit.sum, want) && has(unit.head, "POST /api/ota?sha256="));
        cJSON_Delete(o);
    }
    unit.early = false;
    close(unit.listen);
    static const char *const bad[] = { "\"method\":\"POST\",\"path\":\"/api/ota\",\"bodyBlob\":{\"blobId\":\"b1\",\"field\":\"f\",\"filename\":\"a.bin\"}", "\"path\":\"/api/ota\"," SIGNED ",\"bodyBlob\":{\"blobId\":\"b1\",\"field\":\"f\",\"filename\":\"a.bin\"}",
        "\"method\":\"POST\",\"path\":\"/api/config\"," SIGNED ",\"bodyBlob\":{\"blobId\":\"b1\",\"field\":\"f\",\"filename\":\"a.bin\"}", "\"method\":\"POST\",\"path\":\"/api/ota\"," SIGNED ",\"bodyBlob\":{\"blobId\":\"b1\",\"field\":\"f\\\"\",\"filename\":\"a.bin\"}",
        "\"method\":\"POST\",\"path\":\"/api/ota\"," SIGNED ",\"bodyBlob\":{\"blobId\":\"b1\",\"field\":\"f\",\"filename\":\"a\\r\\nb\"}", "\"method\":\"POST\",\"path\":\"/api/ota\"," SIGNED ",\"bodyBlob\":{\"blobId\":\"b1\",\"field\":\"f\"}",
        "\"method\":\"POST\",\"path\":\"/api/ota\"," SIGNED ",\"bodyBlob\":{\"field\":\"f\",\"filename\":\"a\"}", "\"method\":\"POST\",\"path\":\"/api/ota\"," SIGNED ",\"body\":\"\",\"bodyBlob\":{\"blobId\":\"b1\",\"field\":\"f\",\"filename\":\"a.bin\"}",
        "\"method\":\"POST\",\"path\":\"/api/ota\"," SIGNED ",\"bodyBlob\":\"b1\"" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) {
        snprintf(args, sizeof args, "{\"target\":{\"serial\":\"0E5EA100DD60\"},%s}", bad[i]);
        a = cJSON_Parse(args);
        assert(a && relay_build(a, &r, &why) == ESP_ERR_INVALID_ARG && !r.blob);
        cJSON_Delete(a);
    }
    // forgotten after 15 minutes without use
    blob_sweep(1000);
    blob_sweep(1000 + BLOB_IDLE_MS - 1);
    assert(expect_put(im, "b1", SIZE, sum, SIZE, 4, ESP_ERR_INVALID_ARG, SIZE));    // still there (and used now, at 1000)
    blob_sweep(1000 + BLOB_IDLE_MS);
    assert(!dropped("b1"));
    assert(expect_put(im, "b4", 100, sum, 0, 50, ESP_OK, 50));
    blob_forget();
    assert(!dropped("b4"));
    static const char *const junk[] = { "{}", "{\"blobId\":\"a b\"}", "{\"blobId\":7,\"size\":1}", "{\"blobId\":\"b\",\"size\":0}", "{\"blobId\":\"b\",\"size\":8388609}", "{\"blobId\":\"b\",\"size\":1.5}",
        "{\"blobId\":\"b\",\"size\":3,\"sha256\":\"AA\",\"offset\":0,\"data\":\"QUJD\"}", "{\"blobId\":\"b\",\"size\":3,\"sha256\":\"%s\",\"offset\":-1,\"data\":\"QUJD\"}", "{\"blobId\":\"b\",\"size\":3,\"sha256\":\"%s\",\"data\":\"QUJD\"}",
        "{\"blobId\":\"b\",\"size\":3,\"sha256\":\"%s\",\"offset\":0,\"data\":\"QUJ\"}", "{\"blobId\":\"b\",\"size\":3,\"sha256\":\"%s\",\"offset\":0,\"data\":5}", "{\"blobId\":\"b\",\"size\":3,\"sha256\":\"%s\",\"offset\":0}" };
    for (size_t i = 0; i < sizeof junk / sizeof *junk; i++) {
        snprintf(args, sizeof args, junk[i], sum);
        a = cJSON_Parse(args);
        e = ESP_OK;
        d = NULL;
        assert(a && !blob_put(a, 1, &e, &why, &d) && e == ESP_ERR_INVALID_ARG && !d);
        cJSON_Delete(a);
    }
    uint8_t *big = calloc(1, P + 1);
    assert(expect_put(big, "b5", SIZE, sum, 0, P + 1, ESP_ERR_INVALID_ARG, -1) && !dropped("b5"));
    free(big);
    free(im);
    bd_n = 0;
}

static int64_t arm_clock;
static int64_t arm_now(void) { return arm_clock; }
static cJSON *arm(const char *id, int port, int n, int valid, esp_err_t *e, segap_why_t *why) {
    char t[400];
    cJSON *a = cJSON_CreateObject(), *list;
    cJSON_AddStringToObject(a, "armId", id);
    cJSON_AddNumberToObject(a, "downMs", 15000);
    cJSON_AddNumberToObject(a, "validMs", valid);
    list = cJSON_AddArrayToObject(a, "confirms");
    for (int i = 0; i < n; i++) {
        snprintf(t, sizeof t, "{\"target\":{\"ip\":\"127.0.0.1\",\"port\":%d},\"method\":\"POST\",\"path\":\"/api/config/confirm\",\"query\":{\"rev\":\"%d\"},\"contentType\":\"application/json\","
            "\"body\":\"\"," SIGNED ",\"timeoutMs\":1000}", port, i);
        cJSON_AddItemToArray(list, cJSON_Parse(t));
    }
    *e = ESP_OK;
    why->text[0] = 0;
    cJSON *o = arms_arm(a, arm_clock, e, why);
    cJSON_Delete(a);
    return o;
}
static void arm_ok(const char *id, int port, int n, int valid) {
    esp_err_t e;
    segap_why_t why;
    cJSON *o = arm(id, port, n, valid, &e, &why);
    if (!o) { puts(why.text); abort(); }
    assert(number(o, "armed") == n && !strcmp(ag_json_str(o, "armId"), id));
    cJSON_Delete(o);
}
// 1 cancelled, else -1 (unknown) or 100 + how many were sent
static int cancel(const char *id) {
    esp_err_t e = ESP_OK;
    segap_why_t why;
    cJSON *a = cJSON_CreateObject();
    cJSON_AddStringToObject(a, "armId", id);
    cJSON *o = arms_cancel(a, arm_clock, &e, &why);
    int r = cJSON_IsTrue(cJSON_GetObjectItem(o, "cancelled")) ? 1 : cJSON_IsNull(cJSON_GetObjectItem(o, "delivered")) ? -1 : 100 + number(o, "delivered");
    cJSON_Delete(a);
    cJSON_Delete(o);
    return r;
}
static cJSON *arm_event(void) {     // the data of the next event
    char *t = arms_event();
    cJSON *o = t ? cJSON_Parse(t) : NULL, *d = cJSON_DetachItemFromObject(o, "data");
    assert(!t || (!strcmp(ag_json_str(o, "kind"), "node.confirm.delivered") && !has(t, "sig=")));
    cJSON_Delete(o);
    free(t);
    return d;
}

static void test_arms(void) {
    esp_err_t e;
    segap_why_t why;
    pthread_t th;
    one_board();
    arm_clock = 1000000;
    board_listen = listen_here(&board_port);
    static const char ok[] = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-HLR-RSig: s\r\nX-HLR-Next: n\r\nContent-Length: 11\r\n\r\n{\"ok\":true}";
    const char *list[] = { ok, ok, "HTTP/1.1 409 No\r\nContent-Length: 0\r\n\r\n", "silence", NULL };
    memset(board_seen, 0, sizeof board_seen);
    memcpy(board_answers, list, sizeof list);
    pthread_create(&th, NULL, board_thread, NULL);
    assert(!arms_ping_ms() && !arms_silent(arm_clock));
    arm_ok("one", board_port, 2, 92000);
    assert(arms_ping_ms() == 5000);
    arm_clock += 14999;
    assert(!arms_silent(arm_clock));
    arms_heard(arm_clock);                          // a sign of life: all of it again
    arm_clock += 14999;
    assert(!arms_silent(arm_clock));
    arm_clock += 1;
    assert(arms_silent(arm_clock));
    arms_heard(arm_clock);                          // too late to stop it
    arms_deliver(arm_now);
    assert(has(board_seen[0], "POST /api/config/confirm?rev=0 HTTP/1.1\r\n") && has(board_seen[0], "X-HLR-Auth: v1 kid=a nonce=b sig=c\r\n") && has(board_seen[0], "Content-Type: application/json\r\nContent-Length: 0\r\n") &&
        !has(board_seen[0], "Authorization") && has(board_seen[1], "rev=1"));
    assert(cancel("one") == 102 && cancel("two") == -1 && !arms_ping_ms() && !arms_silent(arm_clock));
    cJSON *d = arm_event(), *r = cJSON_GetObjectItem(d, "results");
    assert(!strcmp(ag_json_str(d, "armId"), "one") && !strcmp(ag_json_str(d, "reason"), "silent") && cJSON_GetArraySize(r) == 2 && number(r->child->next, "index") == 1 && number(r->child, "status") == 200 &&
        !strcmp(ag_json_str(r->child, "body"), "{\"ok\":true}") && !strcmp(ag_json_str(cJSON_GetObjectItem(r->child, "headers"), "X-HLR-Next"), "n"));
    cJSON_Delete(d);
    assert(!arm_event());
    arm_ok("two", board_port, 3, 92000);            // the first is refused: the others are not sent
    arm_clock += 5;
    arm_ok("three", board_port, 2, 92000);          // no answer
    arm_clock += 15000;
    assert(arms_silent(arm_clock));
    arms_deliver(arm_now);
    pthread_join(th, NULL);
    d = arm_event();
    assert(!strcmp(ag_json_str(d, "armId"), "two") && cJSON_GetArraySize(cJSON_GetObjectItem(d, "results")) == 1 && cancel("two") == 101);
    cJSON_Delete(d);
    char *t = arms_event();
    assert(has(t, "\"armId\":\"three\"") && has(t, "{\"index\":0,\"status\":null,\"error\":{\"code\":\"timeout\",\"message\":\"") && !has(t, "\"index\":1"));
    arms_event_back(t);                             // it could not be sent
    t = arms_event();
    assert(has(t, "\"armId\":\"three\"") && !arms_event());
    free(t);
    close(board_listen);
    // over before the silence is long enough; replaced; cancelled; too many
    arm_ok("four", board_port, 1, 10000);
    arm_clock += 10000;
    assert(cancel("four") == -1);
    arm_ok("four", board_port, 1, 10000);
    arm_clock += 15000;
    assert(!arms_silent(arm_clock) && !arms_ping_ms() && !arms_event());
    for (int i = 0; i < ARMS; i++) { char id[3] = { 'x', '0' + i, 0 }; arm_ok(id, board_port, 1, 92000); }
    assert(!arm("ninth", board_port, 1, 92000, &e, &why) && e == ESP_ERR_INVALID_STATE);
    arm_ok("x3", board_port, ARM_CONFIRMS, 92000);
    assert(cancel("x3") == 1 && cancel("x3") == -1);
    arms_forget();
    arm_clock += 15000;
    assert(!arms_silent(arm_clock) && cancel("x0") == -1);
    // ten deliveries while the server is away: the newest eight are told
    for (int i = 0; i < 10; i++) {
        char id[3] = { 'y', '0' + i, 0 };
        arm_ok(id, board_port, 1, 92000);           // nobody listens there any more
        arm_clock += 15000;
        assert(arms_silent(arm_clock));
        arms_deliver(arm_now);
    }
    for (int i = 2; i < 10; i++) { d = arm_event(); assert(ag_json_str(d, "armId")[1] == '0' + i && has(ag_json_str(cJSON_GetObjectItem(cJSON_GetObjectItem(d, "results")->child, "error"), "code"), "unavailable")); cJSON_Delete(d); }
    assert(!arms_event());
    // one bad entry, and nothing is armed
    static const char *const bad[] = { "7", "{}", "{\"target\":{\"serial\":\"0E5EA100DD60\"},\"method\":\"GET\",\"path\":\"/api/config/confirm\"," SIGNED "}", "{\"target\":{\"serial\":\"0E5EA100DD60\"},\"method\":\"POST\",\"path\":\"/api/config\"," SIGNED "}",
        "{\"target\":{\"serial\":\"0E5EA100DD60\"},\"method\":\"POST\",\"path\":\"/api/config/confirm\"}", "{\"target\":{\"serial\":\"0E5EA100DD60\"},\"method\":\"POST\",\"path\":\"/api/config/confirm\"," SIGNED ",\"body\":\"x\"}",
        "{\"target\":{\"serial\":\"0E5EA100DD60\"},\"method\":\"POST\",\"path\":\"/api/config/confirm\"," SIGNED ",\"dangerous\":false}", "{\"target\":{\"serial\":\"0E5EA1000001\"},\"method\":\"POST\",\"path\":\"/api/fwup/confirm\"," SIGNED "}",
        "{\"target\":{\"ip\":\"192.168.9.9\"},\"method\":\"POST\",\"path\":\"/api/fwup/confirm\"," SIGNED "}", "{\"target\":{\"serial\":\"0E5EA100DD60\"},\"method\":\"POST\",\"path\":\"/api/config/confirm\"," SIGNED ",\"auth\":{\"user\":\"a\",\"pass\":\"b\"}}" };
    static const char good[] = "{\"target\":{\"serial\":\"0E5EA100DD60\"},\"method\":\"POST\",\"path\":\"/api/fwup/confirm\"," SIGNED ",\"auth\":null}";
    char args[900];
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) {
        snprintf(args, sizeof args, "{\"armId\":\"z\",\"downMs\":15000,\"validMs\":92000,\"confirms\":[%s,%s]}", good, bad[i]);
        cJSON *a = cJSON_Parse(args);
        e = ESP_OK;
        assert(a && !arms_arm(a, arm_clock, &e, &why) && e == ESP_ERR_INVALID_ARG && has(why.text, "confirms[1]: ") && !has(why.text, "sig=") && cancel("z") == -1);
        cJSON_Delete(a);
    }
    static const char *const junk[] = { "{}", "{\"armId\":\"z\",\"downMs\":999,\"validMs\":92000,\"confirms\":[]}", "{\"armId\":\"z\",\"downMs\":15000,\"validMs\":120001,\"confirms\":[]}", "{\"armId\":\"z\",\"downMs\":15000,\"validMs\":92000,\"confirms\":[]}",
        "{\"armId\":\"z\",\"downMs\":15000,\"validMs\":92000,\"confirms\":{\"a\":1}}", "{\"armId\":\"z z\",\"downMs\":15000,\"validMs\":92000,\"confirms\":[1]}" };
    for (size_t i = 0; i < sizeof junk / sizeof *junk; i++) {
        cJSON *a = cJSON_Parse(junk[i]);
        e = ESP_OK;
        assert(a && !arms_arm(a, arm_clock, &e, &why) && e == ESP_ERR_INVALID_ARG);
        cJSON_Delete(a);
    }
    bd_n = 0;
}

#define KEY "1cef34fc577dad9f1cef34fc577dad9f1cef34fc577dad9f1cef34fc577dad9f"
#define PAIR_OK "{\"ok\":true,\"pub\":\"" KEY "\",\"kid\":\"1cef34fc577dad9f\",\"fm\":\"0E5EA100DD60\",\"proof\":\"" KEY "\",\"more\":1}"
#define STATUS(caps) "{\"sys\":{\"fw\":\"1.9.0\",\"board\":\"rc32\",\"caps\":" caps "},\"usb\":{\"mode\":\"lan\"}}"
#define CONFIG "{\"sys\":{\"admin_user\":\"boss\"}}"

static void say_on_console(const char *status, const char *config, const char *pair, const char *set) {
    int n = 0;
    asked_n = 0;
    memset(con, 0, sizeof con);
#define ADD(b, a) do { con[n].begins = b; con[n].answer = (a) + (*(a) == '!' || *(a) == '?'); con[n++].e = *(a) == '!' ? ESP_FAIL : *(a) == '?' ? ESP_ERR_TIMEOUT : ESP_OK; } while (0)
    ADD("status", status);              // "!..." = refused, "?..." = no answer
    if (config) ADD("config", config);
    if (pair) ADD("mgmt pair " KEY, pair);
    if (set) ADD("config set {", set);
}

static void test_pair(void) {
    one_board();
    say_on_console(STATUS("{\"mgmt\":{},\"wifi\":true}"), CONFIG, PAIR_OK, "saved, rebooting");
    expect("usb.pair", "{\"serial\":\"0e:5e:a1:00:dd:60\",\"serverPub\":\"" KEY "\",\"adminPass\":\"N3wAdm1n\",\"apPass\":\"N3wApPass\"}",
        "\"data\":{\"serial\":\"0E5EA100DD60\",\"fw\":\"1.9.0\",\"board\":\"rc32\",\"mgmt\":true,\"pair\":" PAIR_OK ",\"pairSkipped\":null,\"config\":{\"keys\":[\"sys.auto_update\",\"sys.admin_pass\",\"wifi.ap_pass\"],"
        "\"applied\":true,\"reboot\":true,\"error\":null},\"login\":{\"user\":\"boss\",\"pass\":\"N3wAdm1n\"},\"apPass\":\"N3wApPass\",\"apSkipped\":null}");
    assert(!strcmp(asked[3], "config set {\"sys\":{\"auto_update\":true,\"admin_pass\":\"N3wAdm1n\"},\"wifi\":{\"ap_pass\":\"N3wApPass\"}}"));
    assert(!strcmp(login.user, "boss") && !strcmp(login.pass, "N3wAdm1n") && !secret_of("p.0E5EA100DD60"));
    assert(holds == 1 && restarts_told == 1 && !held);     // held for all of it; it restarts now
    // random passwords, no Wi-Fi, no key, applied without a restart, the user from the stored login
    say_on_console(STATUS("{\"wifi\":false}"), "{}", NULL, "saved, applied");
    op_result_t o;
    char *t = run_op("usb.pair", "{\"serial\":\"0E5EA100DD60\",\"serverPub\":null,\"autoUpdate\":false}", &o);
    assert(has(t, "\"mgmt\":false,\"pair\":null,\"pairSkipped\":\"no_server_pub\"") && has(t, "\"keys\":[\"sys.auto_update\",\"sys.admin_pass\"],\"applied\":true,\"reboot\":false") && has(t, "\"apPass\":null,\"apSkipped\":\"no_wifi\""));
    assert(has(asked[2], "\"auto_update\":false") && !strcmp(login.user, "boss") && strlen(login.pass) == 16 && strspn(login.pass, "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789") == 16 && has(t, login.pass));
    free(t);
    assert(holds == 2 && restarts_told == 1 && !held);
    // its Wi-Fi carries a network of this device: that password stays
    strcpy(bd[0].owns[0], "usb"); strcpy(bd[0].owns[1], "wifi");
    say_on_console(STATUS("{\"wifi\":true}"), CONFIG, NULL, "saved, rebooting");
    expect("usb.pair", "{\"serial\":\"0E5EA100DD60\",\"serverPub\":null,\"adminPass\":\"N3wAdm1n\",\"apPass\":\"N3wApPass\"}", "\"apPass\":null,\"apSkipped\":null");
    assert(!strcmp(asked[2], "config set {\"sys\":{\"auto_update\":true,\"admin_pass\":\"N3wAdm1n\"}}"));
    memset(bd[0].owns, 0, sizeof bd[0].owns);
    holds = 2; restarts_told = 1;
    // nothing to set
    say_on_console(STATUS("{}"), CONFIG, NULL, NULL);
    expect("usb.pair", "{\"serial\":\"0E5EA100DD60\",\"serverPub\":\"" KEY "\",\"setAdminPass\":false,\"setApPass\":false,\"autoUpdate\":null}",
        "\"pairSkipped\":\"unsupported\",\"config\":{\"keys\":[],\"applied\":false,\"reboot\":false,\"error\":null},\"login\":null,\"apPass\":null,\"apSkipped\":null");
    // the settings are refused after the pairing: the pairing is told all the same, the old login stays
    strcpy(login.pass, "0ld");
    say_on_console(STATUS("{\"mgmt\":{}}"), CONFIG, PAIR_OK, "!The board refused: a change awaits its confirmation");
    expect("usb.pair", "{\"serial\":\"0E5EA100DD60\",\"serverPub\":\"" KEY "\"}", "\"pair\":" PAIR_OK ",\"pairSkipped\":null,\"config\":{\"keys\":[\"sys.auto_update\",\"sys.admin_pass\",\"wifi.ap_pass\"],\"applied\":false,\"reboot\":false,"
        "\"error\":\"The board refused: a change awaits its confirmation\"},\"login\":null,\"apPass\":null");
    assert(!strcmp(login.pass, "0ld") && !secret_of("p.0E5EA100DD60"));
    say_on_console(STATUS("{}"), CONFIG, NULL, "!The board refused: no");
    expect("usb.pair", "{\"serial\":\"0E5EA100DD60\"}", "\"code\":\"failed\",\"message\":\"The board refused: no\"");
    assert(!secret_of("p.0E5EA100DD60"));
    // no answer to the settings: the new password is kept aside, and tried when the board refuses the old one
    say_on_console(STATUS("{}"), CONFIG, NULL, "?The board didn't answer on its USB console");
    expect("usb.pair", "{\"serial\":\"0E5EA100DD60\",\"adminPass\":\"N3wAdm1n\"}", "\"code\":\"failed\"");
    assert(!strcmp(login.pass, "0ld") && !strcmp(secret_of("p.0E5EA100DD60"), "boss\nN3wAdm1n"));
    boards_try_pending();
    assert(!strcmp(login.pass, "0ld"));
    strcpy(bd[0].error, "wrong RC32 password: enter the new one");
    boards_try_pending();
    assert(!strcmp(login.pass, "N3wAdm1n") && !secret_of("p.0E5EA100DD60"));
    boards_try_pending();
    bd[0].error[0] = 0;
    // it can't be kept: nothing is sent
    no_flash = true;
    say_on_console(STATUS("{}"), CONFIG, NULL, NULL);
    expect("usb.pair", "{\"serial\":\"0E5EA100DD60\"}", "nothing was changed");
    no_flash = false;
    // refused before anything changes
    static const struct { const char *status, *config, *pair, *want; } no[] = {
        { "?The board didn't answer on its USB console", NULL, NULL, "\"code\":\"unavailable\"" }, { "!The board's firmware doesn't know this command", NULL, NULL, "\"code\":\"unavailable\"" },
        { "{\"a\":1}", NULL, NULL, "doesn't answer like a HaLow board" }, { "{\"sys\":{\"fw\":\"1\"},\"usb\":{\"paused\":\"maintenance\"}}", NULL, NULL, "flashing or safe mode" }, { "nonsense", NULL, NULL, "can't be read" },
        { STATUS("{\"mgmt\":{}}"), "?no answer", NULL, "\"code\":\"unavailable\"" }, { STATUS("{\"mgmt\":{}}"), CONFIG, "!The board refused: no", "\"code\":\"failed\"" }, { STATUS("{\"mgmt\":{}}"), CONFIG, "?none", "\"code\":\"unavailable\"" },
        { STATUS("{\"mgmt\":{}}"), CONFIG, "{\"ok\":false,\"error\":\"busy\"}", "refused to pair: busy" }, { STATUS("{\"mgmt\":{}}"), CONFIG, "{\"ok\":true}", "lacks its key" },
        { STATUS("{\"mgmt\":{}}"), CONFIG, "{\"pub\":\"" KEY "\",\"kid\":\"1cef34fc577dad9f\",\"fm\":\"0E5EA1000002\",\"proof\":\"" KEY "\"}", "another unit (0E5EA1000002)" } };
    for (size_t i = 0; i < sizeof no / sizeof *no; i++) {
        say_on_console(no[i].status, no[i].config, no[i].pair, NULL);
        expect("usb.pair", "{\"serial\":\"0E5EA100DD60\",\"serverPub\":\"" KEY "\"}", no[i].want);
        assert(asked_n == 1 + !!no[i].config + !!no[i].pair);
    }
    asked_n = 0;
    static const char *const bad[] = { "{}", "{\"serial\":\"12\"}", "{\"serial\":\"0E5EA100DD60\",\"serverPub\":\"1CEF34FC577DAD9F1CEF34FC577DAD9F1CEF34FC577DAD9F1CEF34FC577DAD9F\"}", "{\"serial\":\"0E5EA100DD60\",\"serverPub\":5}",
        "{\"serial\":\"0E5EA100DD60\",\"adminPass\":\"abc\"}", "{\"serial\":\"0E5EA100DD60\",\"adminPass\":\"caf\\u00e9s\"}", "{\"serial\":\"0E5EA100DD60\",\"adminPass\":\"abcd\\n\"}", "{\"serial\":\"0E5EA100DD60\",\"apPass\":\"1234567\"}", "{\"serial\":\"0E5EA100DD60\",\"apPass\":7}",
        "{\"serial\":\"0E5EA100DD60\",\"adminPass\":\"abcd\",\"setAdminPass\":false}", "{\"serial\":\"0E5EA100DD60\",\"setApPass\":\"no\"}", "{\"serial\":\"0E5EA100DD60\",\"autoUpdate\":1}" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) expect("usb.pair", bad[i], "\"code\":\"invalid\"");
    expect("usb.pair", "{\"serial\":\"0E5EA1000002\"}", "\"code\":\"unavailable\"");
    bd[0].state = SEGAP_BOARD_BUSY;
    expect("usb.pair", "{\"serial\":\"0E5EA100DD60\"}", "\"code\":\"busy\"");
    assert(restarts_told == 1 && !held);         // a refusal, an answer that was lost, nothing to set: never a restart
    esp_err_t e = ESP_OK;
    segap_why_t why;
    cJSON *a = cJSON_Parse("{\"serial\":\"0E5EA100DD60\"}");
    assert(!boards_pair(a, 29999, 29999, &e, &why) && e == ESP_ERR_INVALID_ARG && !boards_pair(a, 60000, 5000, &e, &why) && e == ESP_ERR_INVALID_STATE && !asked_n);
    cJSON_Delete(a);

    // SegAP switches the board's USB mode: told once it is back
    one_board();
    int64_t now = 1000;
    bd[0].state = SEGAP_BOARD_CONSOLE;
    strcpy(bd[0].mode, "off");
    assert(!boards_switched(now));
    bd[0].state = SEGAP_BOARD_BUSY;
    assert(!boards_switched(now += 1000));
    bd_n = 0;
    assert(!boards_switched(now += 1000));
    bd_n = 1;
    bd[0].state = SEGAP_BOARD_STARTING;
    assert(!boards_switched(now += 9000));
    bd[0].state = SEGAP_BOARD_READY;            // it still says "off" from before
    cJSON *d = boards_switched(now += 9000);
    t = cJSON_PrintUnformatted(d);
    assert(!strcmp(t, "{\"serial\":\"0E5EA100DD60\",\"linkId\":\"u1\",\"via\":\"console\",\"keys\":[\"usb.mode\"],\"reboot\":true}"));
    free(t);
    cJSON_Delete(d);
    strcpy(bd[0].mode, "lan");
    assert(!boards_switched(now += 1000));
    bd[0].state = SEGAP_BOARD_BUSY;             // the other direction
    bd[0].link_id[0] = 0;
    assert(!boards_switched(now += 1000));
    bd[0].state = SEGAP_BOARD_READY;
    assert(!boards_switched(now += 1000));
    strcpy(bd[0].mode, "wan");
    d = boards_switched(now += 1000);
    assert(cJSON_IsNull(cJSON_GetObjectItem(d, "linkId")) && cJSON_GetArraySize(cJSON_GetObjectItem(d, "keys")) == 2);
    cJSON_Delete(d);
    bd[0].state = SEGAP_BOARD_BUSY;             // something else was changed, or it was refused; much later somebody else switches it
    assert(!boards_switched(now += 1000));
    bd[0].state = SEGAP_BOARD_READY;
    assert(!boards_switched(now += 1000));
    strcpy(bd[0].mode, "lan");
    assert(!boards_switched(now += 200000));

    // the configuration's settings went to the board: told once it is back with them, not when it refused them
    for (int failed = 0; failed < 2; failed++) {
        strcpy(bd[0].owns[0], "usb");
        strcpy(bd[0].owns[1], "wifi");
        bd[0].pending = true;
        bd[0].state = SEGAP_BOARD_BUSY;
        assert(!boards_switched(now += 1000));
        bd[0].state = SEGAP_BOARD_STARTING;
        assert(!boards_switched(now += 20000));
        bd[0].state = SEGAP_BOARD_READY;
        assert(!boards_switched(now += 1000));
        bd[0].pending = false;
        strcpy(bd[0].failed, failed ? "Channel 99 is not allowed" : "");
        d = boards_switched(now += 1000);
        assert((d == NULL) == failed && !boards_switched(now += 1000));
        t = cJSON_PrintUnformatted(d);
        assert(failed || has(t, "\"via\":\"api\",\"keys\":[\"usb\",\"wifi\"],\"reboot\":true}"));
        free(t);
        cJSON_Delete(d);
    }
    bd[0].failed[0] = bd[0].owns[0][0] = 0;

    // a new password that was set at this board: told once, when the board is back
    strcpy(bd[0].link_id, "u1");
    bd[0].passwords = 2;
    bd[0].state = SEGAP_BOARD_BUSY;
    assert(!boards_switched(now += 1000));
    bd[0].state = SEGAP_BOARD_STARTING;
    assert(!boards_switched(now += 1000));
    bd[0].state = SEGAP_BOARD_READY;
    d = boards_switched(now += 1000);
    t = cJSON_PrintUnformatted(d);
    assert(!strcmp(t, "{\"serial\":\"0E5EA100DD60\",\"linkId\":\"u1\",\"via\":\"console\",\"keys\":[\"sys.admin_pass\"],\"reboot\":true}"));
    free(t);
    cJSON_Delete(d);
    assert(!boards_switched(now += 1000));
    bd[0].passwords = 0;                        // its place was used by another board meanwhile
    assert(!boards_switched(now += 1000));
    bd[0].passwords = 1;
    cJSON_Delete(d = boards_switched(now += 1000));
    assert(d);
    const segap_usb_board_t keep = bd[0];       // more boards than places, one after the other
    for (int i = 0; i < 9; i++) {
        snprintf(bd[0].serial, sizeof bd[0].serial, "0E5EA1000%03d", i);
        cJSON_Delete(d = boards_switched(now += 1000));
        assert(d && !boards_switched(now += 1000));
    }
    bd[0] = keep;
    bd[0].passwords = 0;
    assert(!boards_switched(now += 1000));
    bd_n = 0;
}

static void test_telbuf(void) {
    int n;
    assert(!telbuf_batch(NOW, &n) && !n);
    for (int i = 0; i < 10; i++) { char t[60]; snprintf(t, sizeof t, "{\"seq\":%d}", i); telbuf_add(strdup(t), NOW + i * 60000); }
    char *t = telbuf_batch(NOW + 600000, &n);       // the newest of each 5 minutes
    assert(n == telbuf_count() && n <= 3 && has(t, "{\"t\":\"tel.batch\",\"items\":[{\"seq\":") && has(t, "{\"seq\":9}]}") && !has(t, "\"seq\":8"));
    free(t);
    telbuf_sent(1);
    assert(telbuf_count() == n - 1);
    telbuf_clear();
    telbuf_add(strdup("{}"), 0);                    // no clock
    telbuf_add(NULL, NOW);
    assert(!telbuf_count());
    for (int i = 0; i < 1000; i++) telbuf_add(strdup("{\"a\":1}"), NOW + i * (int64_t)TELBUF_WINDOW_MS);
    assert(telbuf_count() == TELBUF_ITEMS);
    t = telbuf_batch(NOW + 999 * (int64_t)TELBUF_WINDOW_MS + 12 * 3600000LL, &n);
    assert(n == TELBUF_ITEMS / 2);                  // half of them got older than a day meanwhile
    free(t);
    telbuf_clear();
    for (int i = 0; i < 200; i++) {                 // large ones: 2 MB in all, 128 KB per message, none lost or cut
        char *big = malloc(30001);
        memset(big, 'x', 30000);
        big[30000] = 0;
        telbuf_add(big, NOW + i * (int64_t)TELBUF_WINDOW_MS);
    }
    int left = telbuf_count(), batches = 0;
    assert(left == TELBUF_BYTES / 30000);
    for (; (t = telbuf_batch(0, &n)); left -= n, batches++) { assert(strlen(t) <= TELBUF_BATCH && strlen(t) == 26 + 30000u * n + n - 1 + 2); telbuf_sent(n); free(t); }
    assert(!left && batches > 10 && !telbuf_count());
    char *huge = malloc(200001);
    memset(huge, 'x', 200000);
    huge[200000] = 0;
    telbuf_add(huge, NOW);
    assert(!telbuf_count());
}

#define SUM_A "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
#define SUM_B "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
#define SUMS SUM_B "  segap_0.2.0-1_firebeetle2-p4-rev3.bin\n" SUM_A "  segap_0.2.0-1_firebeetle2-p4-rev1.bin\n"

static void test_release_rules(void) {
    static const char *const good[] = { "0.0.0-0", "1.2.3-4", "999.999.999-999" }, *const bad[] = { "", "1.2.3", "1.2.3-", "1.2.3-4 ", "1.2.3-4-5", "1.2.3.4", "v1.2.3-4", "1000.0.0-1", "1..3-4", "1.2.3-4/../x", "a.b.c-d" };
    for (size_t i = 0; i < 3; i++) assert(release_version_ok(good[i]));
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) assert(!release_version_ok(bad[i]));
    assert(release_compare("0.6.0-1", "0.5.0-12") > 0 && release_compare("0.5.0-12", "0.5.0-2") > 0 && release_compare("0.10.0-1", "0.9.9-9") > 0 && !release_compare("1.2.3-4", "1.2.3-4") && release_compare("0.1.0-1", "0.1.1-1") < 0);
    char f[RELEASE_FILE], hex[65];
    release_file(f, "0.2.0-1", "firebeetle2-p4", 103);
    assert(!strcmp(f, "segap_0.2.0-1_firebeetle2-p4-rev1.bin"));
    release_file(f, "0.2.0-1", "firebeetle2-p4", 301);
    assert(!strcmp(f, "segap_0.2.0-1_firebeetle2-p4-rev3.bin"));
    char s1[] = SUMS, s2[] = "junk\n\n" SUM_A "\nAAAA  x\n" SUM_A " *x\r\n", s3[] = "zz" SUM_A "  x\n", s4[] = "";
    assert(release_sum(s1, "segap_0.2.0-1_firebeetle2-p4-rev1.bin", hex) && !strcmp(hex, SUM_A) && release_sum(s2, "x", hex) && !release_sum(s3, "x", hex) && !release_sum(s4, "x", hex));
    cJSON *list = cJSON_CreateArray();
    static const char page[] = "[{\"tag_name\":\"openwrt-v0.9.9-1\"},{\"tag_name\":\"esp32-v0.2.0-1\",\"name\":\"SegAP 0.2.0\",\"draft\":false,\"prerelease\":true,\"published_at\":\"2027-01-01T00:00:00Z\",\"html_url\":\"https://x\"},"
        "{\"tag_name\":\"esp32-v0.10.0-1\"},{\"tag_name\":\"esp32-v0.3.0-1\",\"draft\":true},{\"tag_name\":\"esp32-vnext\"},{\"tag_name\":\"esp32-v0.2.0-1\"},{\"tag_name\":7},5,null,{\"tag_name\":\"esp32-v0.1.0-2\"}]";
    assert(release_read("esp32-v", page, strlen(page), list) == 10 && cJSON_GetArraySize(list) == 3);
    char *t = cJSON_PrintUnformatted(list);
    assert(has(t, "[{\"version\":\"0.10.0-1\",\"name\":null,\"prerelease\":false,") && has(t, "{\"version\":\"0.2.0-1\",\"name\":\"SegAP 0.2.0\",\"prerelease\":true,\"published\":\"2027-01-01T00:00:00Z\",\"url\":\"https://x\"},{\"version\":\"0.1.0-2\""));
    free(t);
    cJSON_Delete(list);
    list = cJSON_CreateArray();
    assert(release_read("v", "{}", 2, list) == -1 && release_read("v", "[", 1, list) == -1 && release_read("v", "[]", 2, list) == 0 && release_read("v", "", 0, list) == -1);
    // another project's repository: releases of another firmware are passed over, one without an image for this board is marked
    static const char mixed[] = "[{\"tag_name\":\"v3.0.0\"},{\"tag_name\":\"v2.1.0-1\",\"assets\":[{\"name\":\"segap_2.1.0-1_osptek-p4c5-rev1.bin\"},{\"name\":5},7]},"
        "{\"tag_name\":\"v2.0.0-1\",\"assets\":[{\"name\":\"SHA256SUMS\"},{\"name\":\"segap_2.0.0-1_firebeetle2-p4-rev1.bin\"}]},{\"tag_name\":\"v1.9.0-1\",\"assets\":[]},{\"tag_name\":\"v1.0.0\"},{\"tag_name\":\"v\"},{\"tag_name\":\"\"}]";
    assert(release_read("v", mixed, strlen(mixed), list) == 7 && cJSON_GetArraySize(list) == 3);
    t = cJSON_PrintUnformatted(list);
    assert(has(t, "[{\"version\":\"2.1.0-1\",\"name\":null,\"prerelease\":false,\"published\":null,\"url\":null,\"image\":false},{\"version\":\"2.0.0-1\",\"name\":null,\"prerelease\":false,\"published\":null,\"url\":null},"
        "{\"version\":\"1.9.0-1\",\"name\":null,\"prerelease\":false,\"published\":null,\"url\":null,\"image\":false}]"));
    free(t);
    cJSON_Delete(list);
}

#ifndef main        // run.c has the real thing over sockets
// The internet, page by page.
static struct { const char *url, *answer; } pages[6];
static char asked_url[6][400];
static int asked_urls;
static const char *page_now;
bool ag_link_open(link_t *l, const char *name, esp_ip4_addr_t ip, uint16_t port, uint32_t ms, char *why) {
    static esp_tls_t dummy;
    assert(!ip.addr && port == 443 && ms <= 20000 && asked_urls < 6);
    if (!strcmp(name, "down.example.com")) { snprintf(why, 160, "Can't reach %s: no connection", name); return false; }
    snprintf(asked_url[asked_urls], sizeof asked_url[0], "%s", name);
    l->tls = &dummy;
    return true;
}
bool ag_link_write(link_t *l, const void *data, size_t n) {
    (void)l;
    const char *p = data;
    assert(p[n] == 0 && !strncmp(p, "GET /", 5) && has(p, "\r\nUser-Agent: segap-esp32/0.1.0-1\r\n") && has(p, "\r\n\r\n"));
    char *to = asked_url[asked_urls++];
    size_t k = strcspn(p + 4, " ");
    snprintf(to + strlen(to), sizeof asked_url[0] - strlen(to), "%.*s", (int)k, p + 4);
    page_now = "HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\n\r\nNot Found";
    for (int i = 0; i < 6; i++) if (pages[i].url && !strcmp(pages[i].url, to)) page_now = pages[i].answer;
    return true;
}
const char *ag_link_answer(link_t *l, http_t *h, uint8_t *buf, size_t size, uint32_t ms, const uint8_t **left, size_t *left_n) {
    (void)l; (void)buf; (void)size; (void)ms; (void)left; (void)left_n;
    const uint8_t *in = (const uint8_t *)page_now;
    size_t n = strlen(page_now);
    http_result_t r = ag_http_feed(h, &in, &n);
    if (r == HTTP_MORE) r = ag_http_end(h);
    return r == HTTP_DONE ? NULL : "The server's answer can't be read";
}
void ag_link_close(link_t *l) { l->tls = NULL; }

static char *many_releases(const char *tag, int n) {
    char *t = malloc(n * 60 + 100), *p = t + sprintf(t, "HTTP/1.1 200 OK\r\n\r\n[");
    for (int i = 0; i < n; i++) p += sprintf(p, "%s{\"tag_name\":\"%s0.1.%d-1\"}", i ? "," : "", tag, i);
    strcpy(p, "]");
    return t;
}

#define API "api.github.com/repos/oshri-almog/SegAP/releases?per_page=30&page="
#define FILES "github.com/oshri-almog/SegAP/releases/download/esp32-v"

static void test_releases(void) {
    // redirects
    int status;
    size_t n;
    segap_why_t why = { "" };
    char *t;
    memset(pages, 0, sizeof pages);
    asked_urls = 0;
    pages[0].url = "a.example.com/x?y=1";
    pages[0].answer = "HTTP/1.1 302 Found\r\nLocation: https://b.example.com/z?sig=%20a&b=c\r\nContent-Length: 3\r\n\r\nabc";
    pages[1].url = "b.example.com/z?sig=%20a&b=c";
    pages[1].answer = "HTTP/1.1 307 X\r\nLocation: /end\r\n\r\n";
    pages[2].url = "b.example.com/end";
    pages[2].answer = "HTTP/1.1 200 OK\r\n\r\nhello";
    t = ag_get("https://a.example.com/x?y=1", "*/*", 100, 5000, &status, &n, &why);
    assert(t && status == 200 && n == 5 && !strcmp(t, "hello") && asked_urls == 3);
    free(t);
    pages[2].answer = "HTTP/1.1 302 Found\r\nLocation: http://b.example.com/end\r\n\r\n";       // never without TLS
    asked_urls = 0;
    assert(!ag_get("https://a.example.com/x?y=1", "*/*", 100, 5000, &status, &n, &why) && !status && has(why.text, "nowhere"));
    pages[2].answer = "HTTP/1.1 302 Found\r\nLocation: /end\r\n\r\n";                           // in circles
    asked_urls = 0;
    assert(!ag_get("https://a.example.com/x?y=1", "*/*", 100, 5000, &status, &n, &why) && !status && asked_urls == 6);
    asked_urls = 0;
    pages[2].answer = "HTTP/1.1 200 OK\r\n\r\nhello";
    assert(!ag_get("https://b.example.com/end", "*/*", 4, 5000, &status, &n, &why) && !status);     // more than wanted
    static const char *const bad[] = { "http://a.example.com/", "https://a.example.com", "https://user@a.example.com/", "https://a.example.com:8443/", "https:///x", "https://1.2.3.4/x", "" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) assert(!ag_get(bad[i], "*/*", 100, 5000, &status, &n, &why) && !status);
    assert(!ag_get("https://down.example.com/", "*/*", 100, 5000, &status, &n, &why) && has(why.text, "Can't reach down"));

    // the list: the repository is full of other releases
    char *others = many_releases("openwrt-v", 30), *ours = many_releases("esp32-v", 3);
    memset(pages, 0, sizeof pages);
    pages[0].url = API "1";
    pages[0].answer = others;
    pages[1].url = API "2";
    pages[1].answer = ours;
    asked_urls = 0;
    expect("segapd.releases", "{}", "\"data\":{\"current\":\"0.1.0-1\",\"edition\":\"esp32\",\"newer\":\"0.1.2-1\",\"releases\":[{\"version\":\"0.1.2-1\",");
    assert(asked_urls == 2);
    pages[0].answer = "HTTP/1.1 200 OK\r\n\r\n[]";              // as it is today: none yet
    asked_urls = 0;
    expect("segapd.releases", "{}", "\"data\":{\"current\":\"0.1.0-1\",\"edition\":\"esp32\",\"releases\":[]}");
    pages[0].answer = "HTTP/1.1 403 Forbidden\r\nContent-Length: 2\r\n\r\n{}";
    asked_urls = 0;
    expect("segapd.releases", "{}", "\"code\":\"unavailable\",\"message\":\"The releases' server answered HTTP 403\"");
    pages[0].answer = "HTTP/1.1 200 OK\r\n\r\n<html>";
    asked_urls = 0;
    expect("segapd.releases", "{}", "sent no list");
    pages[0].answer = others;                               // the second page fails: what there is
    pages[1].answer = "HTTP/1.1 500 X\r\n\r\n";
    asked_urls = 0;
    expect("segapd.releases", "{}", "\"releases\":[]");
    free(others);
    free(ours);

    // an upgrade; the release doesn't exist
    asked_urls = 0;
    expect("segapd.upgrade", "{\"version\":\"0.2.0-1\"}", "\"code\":\"unavailable\",\"message\":\"There is no release esp32-v0.2.0-1\"");
    assert(asked_urls == 1 && !strcmp(asked_url[0], FILES "0.2.0-1/SHA256SUMS") && !upd_fetches);
    expect("segapd.upgrade.status", "{}", "\"data\":{\"running\":false,\"current\":\"0.1.0-1\",\"edition\":\"esp32\"}");
    pages[0].url = FILES "0.2.0-1/SHA256SUMS";
    pages[0].answer = "HTTP/1.1 200 OK\r\n\r\n" SUM_A "  other.bin\n";
    asked_urls = 0;
    expect("segapd.upgrade", "{\"version\":\"0.2.0-1\"}", "The release has no segap_0.2.0-1_firebeetle2-p4-rev1.bin in its SHA256SUMS");
    pages[0].answer = "HTTP/1.1 200 OK\r\n\r\n" SUMS;
    next_error = ESP_ERR_INVALID_STATE;
    strcpy(next_why, "Another update is under way");
    asked_urls = 0;
    expect("segapd.upgrade", "{\"version\":\"0.2.0-1\"}", "\"code\":\"busy\",\"message\":\"Another update is under way\"");
    assert(!secret_of("agent.upgrade"));
    asked_urls = 0;
    expect("segapd.upgrade", "{\"version\":\"0.2.0-1\"}", "\"data\":{\"phase\":\"fetching\",\"version\":\"0.2.0-1\",\"from\":\"0.1.0-1\",\"edition\":\"esp32\",\"files\":[{\"name\":\"segap_0.2.0-1_firebeetle2-p4-rev1.bin\",\"role\":\"main\"}],\"done\":0}");
    assert(upd_fetches == 1 && !strcmp(upd_url, "https://" FILES "0.2.0-1/segap_0.2.0-1_firebeetle2-p4-rev1.bin") && !strcmp(upd_sum, SUM_A) && !strcmp(secret_of("agent.upgrade"), "0.1.0-1 0.2.0-1"));
    upd.done = 1500000;
    expect("segapd.upgrade.status", "{}", "\"running\":true,\"current\":\"0.1.0-1\",\"edition\":\"esp32\",\"fetch\":{\"phase\":\"fetching\",\"version\":\"0.2.0-1\"");
    expect("segapd.upgrade.status", "{}", "\"log\":[\"1464 of 2929 KB loaded\"]");
    asked_urls = 0;
    expect("segapd.upgrade", "{\"version\":\"0.2.0-1\"}", "\"code\":\"busy\"");
    upd.state = SEGAP_UPDATE_READY;
    expect("segapd.upgrade.status", "{}", "\"phase\":\"started\"");
    upd.state = SEGAP_UPDATE_FAILED;
    strcpy(upd.message, "The download broke off");
    expect("segapd.upgrade.status", "{}", "\"running\":false,\"current\":\"0.1.0-1\",\"edition\":\"esp32\",\"fetch\":{\"phase\":\"failed\",");
    expect("segapd.upgrade.status", "{}", "\"message\":\"The download broke off\"");
    expect("segapd.upgrade", "{\"version\":\"0.1.0-1\"}", "installed already");
    static const char *const no[] = { "{}", "{\"version\":5}", "{\"version\":\"latest\"}", "{\"version\":\"0.2.0-1/../../x\"}" };
    for (size_t i = 0; i < 4; i++) expect("segapd.upgrade", no[i], "\"code\":\"invalid\"");
    // after the restart: on trial, proven, given up (told at the first start only), never happened, something else runs
    upd = (segap_update_status_t){ .trial = true };
    strcpy(ident.version, "0.2.0-1");
    release_begin();
    expect("segapd.upgrade.status", "{}", "\"running\":true,\"current\":\"0.2.0-1\"");
    expect("segapd.upgrade", "{\"version\":\"0.3.0-1\"}", "\"code\":\"busy\"");
    upd.trial = false;
    expect("segapd.upgrade.status", "{}", "\"running\":false,\"current\":\"0.2.0-1\",\"edition\":\"esp32\",\"result\":{\"ok\":true,\"from\":\"0.1.0-1\",\"to\":\"0.2.0-1\",\"rolledBack\":false,\"message\":\"SegAP 0.2.0-1 runs\"}");
    strcpy(ident.version, "0.1.0-1");
    expect("segapd.upgrade.status", "{}", "\"ok\":false,\"from\":\"0.1.0-1\",\"to\":\"0.2.0-1\",\"rolledBack\":false,\"message\":\"The upgrade to 0.2.0-1 did not happen: 0.1.0-1 still runs\"");
    strcpy(upd.rolled_back, "0.2.0-1");
    release_begin();
    upd.rolled_back[0] = 0;
    release_begin();
    expect("segapd.upgrade.status", "{}", "\"rolledBack\":true,\"message\":\"SegAP 0.2.0-1 did not prove itself: 0.1.0-1 runs again\"");
    strcpy(ident.version, "0.3.0-1");
    expect("segapd.upgrade.status", "{}", "\"data\":{\"running\":false,\"current\":\"0.3.0-1\",\"edition\":\"esp32\"}");
    strcpy(ident.version, "0.1.0-1");
    segap_secret_set("agent.upgrade", NULL);
    // a project's own firmware with releases of its own, beside those of another firmware with tags that only look alike
    const segap_ident_t segap = ident;
    ag_pc_project = "my-sensor";
    strcpy(ident.release_repo, "ada/my_sensor.p4");
    strcpy(ident.release_tag, "v");
    strcpy(ident.release_asset, "sensor");
    char *alike = malloc(4000), *p = alike + sprintf(alike, "HTTP/1.1 200 OK\r\n\r\n[");
    for (int i = 0; i < 30; i++) p += sprintf(p, "%s{\"tag_name\":\"v9.%d.0\"}", i ? "," : "", i);
    strcpy(p, "]");
    memset(pages, 0, sizeof pages);
    pages[0].url = "api.github.com/repos/ada/my_sensor.p4/releases?per_page=30&page=1";
    pages[0].answer = alike;
    pages[1].url = "api.github.com/repos/ada/my_sensor.p4/releases?per_page=30&page=2";
    pages[1].answer = "HTTP/1.1 200 OK\r\n\r\n[{\"tag_name\":\"v0.2.0-1\"},{\"tag_name\":\"v1.0.0\"},{\"tag_name\":\"esp32-v0.9.0-1\"}]";
    asked_urls = 0;
    expect("segapd.releases", "{}", "\"newer\":\"0.2.0-1\",\"releases\":[{\"version\":\"0.2.0-1\",\"name\":null,\"prerelease\":false,\"published\":null,\"url\":null}]");
    assert(asked_urls == 2);
    pages[1].answer = "HTTP/1.1 200 OK\r\n\r\n[{\"tag_name\":\"v1.0.0\"}]";       // nothing but such ones: no error
    asked_urls = 0;
    expect("segapd.releases", "{}", "\"data\":{\"current\":\"0.1.0-1\",\"edition\":\"esp32\",\"releases\":[]}");
    free(alike);
    asked_urls = 0;
    expect("segapd.upgrade", "{\"version\":\"0.3.0-1\"}", "There is no release v0.3.0-1");
    pages[0].url = "github.com/ada/my_sensor.p4/releases/download/v0.2.0-1/SHA256SUMS";
    pages[0].answer = "HTTP/1.1 200 OK\r\n\r\n" SUM_B "  segap_0.2.0-1_firebeetle2-p4-rev1.bin\n" SUM_A "  sensor_0.2.0-1_firebeetle2-p4-rev1.bin\n";
    asked_urls = upd_fetches = 0;
    expect("segapd.upgrade", "{\"version\":\"0.2.0-1\"}", "\"name\":\"sensor_0.2.0-1_firebeetle2-p4-rev1.bin\"");
    assert(upd_fetches == 1 && !strcmp(upd_url, "https://github.com/ada/my_sensor.p4/releases/download/v0.2.0-1/sensor_0.2.0-1_firebeetle2-p4-rev1.bin") && !strcmp(upd_sum, SUM_A));
    upd = (segap_update_status_t){ 0 };
    segap_secret_set("agent.upgrade", NULL);
    // one that names none
    ident.release_repo[0] = ident.release_tag[0] = ident.release_asset[0] = 0;
    expect("segapd.releases", "{}", "a firmware of its own");
    expect("segapd.upgrade", "{\"version\":\"0.2.0-1\"}", "\"code\":\"unavailable\"");
    assert(!release_possible());
    ident = segap;
    ag_pc_project = "segap";
}
#endif

static void test_remote(void) {
    // the console
    console_size = 0;
    expect("diag.console", "{\"line\":\"status\"}", "\"data\":{\"output\":\"the end ?\\n\",\"truncated\":false}");
    assert(!strcmp(console_line, "status"));
    expect("diag.console", "{\"line\":\"restart\"}", "\"code\":\"forbidden\",\"message\":\"This command can interrupt the device");
    expect("diag.console", "{\"line\":\"restart\",\"dangerous\":true,\"timeoutMs\":30000}", "\"ok\":true");
    static const char *const no[] = { "{}", "{\"line\":5}", "{\"line\":\"\"}", "{\"line\":\"x\",\"timeoutMs\":999}", "{\"line\":\"x\",\"timeoutMs\":30001}" };
    for (size_t i = 0; i < sizeof no / sizeof *no; i++) expect("diag.console", no[i], "\"code\":\"invalid\"");
    // a request that waited behind others: only what is left of the server's patience, and nothing at all in its last second
    static const struct { int64_t waited; uint32_t ms; } late[] = { { 500, 10000 }, { 9000, 6000 }, { 14500, 0 } };
    for (size_t i = 0; i < sizeof late / sizeof *late; i++) {
        cJSON *m = cJSON_Parse("{\"t\":\"req\",\"id\":\"r-1\",\"op\":\"diag.console\",\"args\":{\"line\":\"restart\",\"dangerous\":true},\"timeoutMs\":15000}");
        request_t *r = proto_request(m, 1000);
        op_result_t w;
        console_ms = 0;
        ops_run(r, 1000 + late[i].waited, false, &w);
        assert(console_ms == late[i].ms && has(w.text, late[i].ms ? "\"ok\":true" : "\"code\":\"timeout\""));
        request_free(r);
        free(w.text);
    }
    console_size = 200000;                              // the end of it counts, from a whole line on
    op_result_t o;
    char *t = run_op("diag.console", "{\"line\":\"log 2000\"}", &o), *out = strstr(t, "\"output\":\"") + 10;
    assert(has(t, "\"truncated\":true") && has(t, "the end ?") && strlen(out) < 67000 && strlen(out) > 60000 && strcspn(out, "\\") == 99);
    free(t);
    console_size = 0;

    // a crash: nothing, only what the panic handler noted, a whole dump
    expect("diag.coredump", "{}", "\"data\":{\"size\":0,\"version\":null,\"elfSha\":null,\"task\":null,\"pc\":null,\"reason\":null}");
    crash = (segap_crash_t){ .task = "sg_usb", .sha = "0123456789abcdef", .version = "0.2.1-901", .pc = 0x4ff01234, .reason = "assert failed: x" };
    const char *what = "\"version\":\"0.2.1-901\",\"elfSha\":\"0123456789abcdef\",\"task\":\"sg_usb\",\"pc\":\"0x4ff01234\",\"reason\":\"assert failed: x\"}";
    expect("diag.coredump", "{\"offset\":0}", what);
    crash.size = sizeof dump;
    for (size_t i = 0; i < sizeof dump; i++) dump[i] = (uint8_t)(i * 7 + i / 256);
    expect("diag.coredump", "{}", what);
    size_t at = 0;
    while (at < crash.size) {
        char args[60];
        snprintf(args, sizeof args, "{\"offset\":%zu,\"length\":196608}", at);
        t = run_op("diag.coredump", args, &o);
        cJSON *m = cJSON_Parse(t);
        const char *b64 = ag_json_str(cJSON_GetObjectItem(m, "data"), "data");
        long n = ag_b64_size(b64);
        uint8_t *raw = malloc(n);
        ag_b64_decode(b64, raw);
        assert(n > 0 && at + n <= crash.size && !memcmp(raw, dump + at, n));
        at += n;
        free(raw); free(t); cJSON_Delete(m);
    }
    assert(at == crash.size);
    expect("diag.coredump", "{\"offset\":300000}", "\"data\":\"\"");
    expect("diag.coredump", "{\"length\":196609}", "\"code\":\"invalid\"");
    // the switch: no stacks, no console, no image; what crashed and the way back stay
    remote_on = false;
    expect("diag.coredump", "{\"offset\":0}", "\"code\":\"forbidden\",\"message\":\"Remote access for tests is switched off");
    expect("diag.coredump", "{}", what);
    expect("diag.console", "{\"line\":\"status\"}", "\"code\":\"forbidden\"");
    expect("segapd.install", "{}", "\"code\":\"forbidden\"");
    remote_on = true;
    expect("diag.coredump", "{\"erase\":true}", "\"ok\":true,\"data\":{}");
    assert(!crash.task[0]);

    // an image from the server
    enum { SIZE = 300000 };
    char sum[65], args[400];
    upd = (segap_update_status_t){ 0 };
    uint8_t *im = make_image(SIZE, sum);
    memset(im + 48, 0, 32);
    strcpy((char *)im + 48, "0.2.1-2");
    ag_sha256_t s;
    ag_sha256_begin(&s); ag_sha256_add(&s, im, SIZE); ag_sha256_end(&s, sum);
    assert(expect_put(im, "fw1", SIZE, sum, 0, 196608, ESP_OK, 196608));
#define INSTALL(v, size, more) (snprintf(args, sizeof args, "{\"blobId\":\"fw1\",\"size\":%d,\"sha256\":\"%s\",\"version\":\"%s\"%s}", size, sum, v, more), args)
    expect("segapd.install", INSTALL("0.2.1-2", SIZE, ""), "isn't complete");
    assert(expect_put(im, "fw1", SIZE, sum, 196608, SIZE - 196608, ESP_OK, SIZE));
    expect("segapd.install", INSTALL("0.2.1-3", SIZE, ""), "The image holds version '0.2.1-2', not 0.2.1-3");
    expect("segapd.install", INSTALL("0.2.1-2", SIZE - 1, ""), "another size or SHA-256");
    expect("segapd.install", INSTALL("0.2.1-2", SIZE, ",\"holdMin\":61"), "\"code\":\"invalid\"");
    expect("segapd.install", INSTALL("0.1.0-1", SIZE, ""), "installed already");
    expect("segapd.install", INSTALL("newest", SIZE, ""), "version must look like");
    upd.trial = true;
    expect("segapd.install", INSTALL("0.2.1-2", SIZE, ""), "\"code\":\"busy\"");
    upd.trial = false;
    // an upgrade from a release is under way: what is noted down of it stays
    segap_secret_set("agent.upgrade", "0.1.0-1 0.2.2-1");
    for (int i = 0; i < 2; i++) {
        upd.state = i ? SEGAP_UPDATE_READY : SEGAP_UPDATE_LOADING;
        expect("segapd.install", INSTALL("0.2.1-2", SIZE, ""), "\"code\":\"busy\",\"message\":\"An update is under way already\"");
        assert(!strcmp(secret_of("agent.upgrade"), "0.1.0-1 0.2.2-1") && !inst.installs);
    }
    upd.state = SEGAP_UPDATE_NONE;
    segap_secret_set("agent.upgrade", NULL);
    next_error = ESP_ERR_INVALID_ARG;
    strcpy(next_why, "This firmware is for another chip");
    expect("segapd.install", INSTALL("0.2.1-2", SIZE, ""), "This firmware is for another chip");
    assert(!secret_of("agent.upgrade") && !inst.installs);
    expect("segapd.install", INSTALL("0.2.1-2", SIZE, ",\"holdMin\":60"), "\"ok\":true,\"data\":{\"version\":\"0.2.1-2\"}");
    assert(inst.installs == 1 && inst.size == SIZE && inst.hold_s == 3600 && !strcmp(inst.sha, sum) && !strcmp(secret_of("agent.upgrade"), "0.1.0-1 0.2.1-2") && !dropped("fw1"));
    strcpy(upd.version, "0.2.1-2");
    expect("segapd.upgrade.status", "{}", "\"phase\":\"started\",\"version\":\"0.2.1-2\"");
    free(im);
    // after the restart: kept, then given back
    strcpy(ident.version, "0.2.1-2");
    upd = (segap_update_status_t){ .trial = true };
    expect("segapd.upgrade.status", "{}", "0.2.1-2 runs on trial: it stays once it has proven itself");
    upd.hold_s = 1800;
    expect("segapd.upgrade.status", "{}", "0.2.1-2 runs on trial: it goes back 30 minutes after its start unless somebody keeps it");
    expect("segapd.confirm", "{}", "\"ok\":true,\"data\":{}");
    assert(kept == 1 && !upd.trial);
    next_error = ESP_ERR_NOT_FOUND;
    strcpy(next_why, "There is no other firmware on this device that could run");
    expect("segapd.back", "{}", "\"code\":\"unavailable\",\"message\":\"There is no other firmware");
    expect("segapd.back", "{}", "\"ok\":true,\"data\":{}");
    assert(went_back_n == 1 && !strcmp(secret_of("agent.upgrade"), "0.1.0-1 0.2.1-2 back"));
    strcpy(ident.version, "0.1.0-1");
    expect("segapd.upgrade.status", "{}", "\"rolledBack\":true");
    segap_secret_set("agent.upgrade", NULL);
    upd = (segap_update_status_t){ 0 };
    // what the reports say
    safe_mode = SEGAP_SAFE_1;
    crash = (segap_crash_t){ .task = "sg_usb", .version = "0.2.1-901", .reason = "assert failed: x" };
    t = tel_message(7, false);
    assert(has(t, "\"safeMode\":1,\"crash\":\"0.2.1-901 in sg_usb: assert failed: x\""));
    free(t);
    safe_mode = SEGAP_SAFE_NO;
    memset(&crash, 0, sizeof crash);
    // safe mode 2: a change is stored, and nobody waits for a network that doesn't follow it
    default_config();
    cfg_later = true;
    waits = 0;
    expect("config.put", "{\"config\":{\"ssid\":\"later\"},\"baseRev\":\"rev0\"}", "\"applied\":false");
    assert(!waits && cfg_writes == 1 && !trial);
    cfg_later = false;
    default_config();
}

// The rig of the design: two networks on four radios, three boards, a module, a card
static void rig(void) {
    plan_now = (segap_plan_t){ .n_net = 2, .n_seg = 3, .net = { { .id = "g1" }, { .id = "g2" } }, .gps = { .share = true } };
    plan_now.seg[0] = (segap_plan_seg_t){ .name = "radio0", .net = 0, .first = true };
    plan_now.seg[1] = (segap_plan_seg_t){ .name = "wifi:u2", .net = 0 };
    plan_now.seg[2] = (segap_plan_seg_t){ .name = "halow:u2", .net = 1, .first = true };
#define IP(t) { .addr = inet_addr(t) }
    sg_n = 3;
    sg[0] = (segap_segment_t){ .on = "radio0", .net_id = "g1", .ssid = "SegAP", .up = true, .channel = 1, .ip = IP("10.192.8.1"), .mask = IP("255.255.255.0"), .clients = 2 };
    sg[1] = (segap_segment_t){ .on = "wifi:u2", .net_id = "g1", .ssid = "SegAP", .up = true, .channel = 3, .ip = IP("10.192.15.193"), .mask = IP("255.255.255.192"), .clients = 1 };
    sg[2] = (segap_segment_t){ .on = "halow:u2", .net_id = "g2", .ssid = "SegAP Cameras-HaLow", .ip = IP("10.192.9.1"), .mask = IP("255.255.255.0"), .problem = "RC32 A didn't come back as an access point" };
    pt_n = 2;
    pt[0] = (segap_port_t){ .name = "eth", .model = "W5500", .present = true, .up = true, .role = SEGAP_ROLE_WAN, .mbit = 100, .mac = { 0x0e, 0x5e, 0xa1, 0, 1, 0x10 } };
    pt[1] = (segap_port_t){ .name = "usbeth", .role = SEGAP_ROLE_LAN };
    port_state = SEGAP_USBPORT_BOARDS;
    card = (segap_store_state_t){ .state = SEGAP_CARD_READY, .name = "SD32G", .total_mb = 29810, .free_mb = 28904 };
    plan_now.storage.enabled = plan_now.storage.reports = true;
    up_n = 2;
    up[0] = (segap_uplink_t){ .name = "usb:u1", .label = "XIAO", .device = "us0", .state = SEGAP_UP_ACTIVE, .up = true, .internet = 1, .current = true, .metric = 10, .rtt_ms = 31, .since_s = 3600 };
    up[1] = (segap_uplink_t){ .name = "wifi", .label = "Wi-Fi", .state = SEGAP_UP_STANDBY, .up = true, .internet = 1, .pinned = true, .metric = 20 };
    cl_n = 1;
    cl[0] = (segap_client_t){ .mac = { 0x0e, 0x5e, 0xa1, 0, 0, 0x10 }, .ip = IP("10.192.8.100"), .on = "radio0", .net_id = "g1", .rssi = -52 };
    bd_n = 1;
    bd[0] = (segap_usb_board_t){ .serial = "0E5EA100DD60", .link_id = "u1", .state = SEGAP_BOARD_READY, .up = true, .where = "hub 2", .login = SEGAP_LOGIN_ASKED, .pending = true,
        .failed = "HaLow power 30 dBm: the board allows at most 24 dBm in US", .factory_login = true, .owns = { "usb", "halow" } };
    bd_status = "{\"sys\":{\"hostname\":\"rc32\"},\"gps\":{\"fix\":true,\"lat\":32.1234567,\"lon\":34.7654321,\"alt_m\":12,\"host\":{\"lat\":32.5,\"lon\":34.5,\"age_s\":3}}}";
    bd_clients = "{\"self\":\"rc32\",\"units\":[{\"name\":\"a\",\"lat\":32.123456,\"lon\":34.765432,\"fix_s\":4},{\"name\":\"b\",\"lat\":-33.9,\"lon\":18.4,\"fix_s\":4},{\"name\":\"c\"}]}";
    ts = (segap_ts_status_t){ .state = SEGAP_TS_UP, .ip = IP("100.64.0.9"), .n_routes = 2, .routes = { "10.192.8.0/21", "10.48.1.2/32" } };
    place = (segap_location_t){ .lat = 32.1234567, .lon = 34.7654321, .alt_m = 12.34f, .has_alt = true, .speed_kmh = 3.5f, .acc_m = 2.5f, .hdop = 0.9f, .sats = 11, .live = true, .age_ms = 1500,
        .time_ms = NOW - 1500, .source = "board", .serial = "0E5EA1000003" };
    has_place = true;
    gps_text = "{\"state\":\"no-fix\",\"sats\":3,\"error\":\"\"}";
}
static void no_rig(void) {
    sg_n = pt_n = up_n = cl_n = bd_n = 0;
    has_place = false;
    gps_text = "{\"state\":\"off\"}";
    bd_status = bd_clients = NULL;
    card = (segap_store_state_t){ 0 };
    port_state = SEGAP_USBPORT_CONSOLE;
    ts = (segap_ts_status_t){ 0 };
    plan_now = (segap_plan_t){ .gps = { .share = true } };
}

static void tel_has(const char *part, bool want) {
    char *t = tel_message(1, false);
    if (has(t, part) != want) { printf("%s\n  %s %s\n", t, want ? "lacks" : "has", part); abort(); }
    free(t);
}

static void test_reports(void) {
    default_config();
    rig();
    tel_has("\"segments\":[{\"group\":\"g1\",\"on\":\"radio0\",\"cidr\":\"10.192.8.0/24\",\"gateway\":\"10.192.8.1\",\"ssid\":\"SegAP\",\"channel\":1,\"up\":true,\"first\":true,\"clients\":2,\"problem\":null},"
        "{\"group\":\"g1\",\"on\":\"wifi:u2\",\"cidr\":\"10.192.15.192/26\",\"gateway\":\"10.192.15.193\",", true);
    tel_has("\"channel\":null,\"up\":false,\"first\":true,\"clients\":0,\"problem\":\"RC32 A didn't", true);
    tel_has("\"radios\":[{\"name\":\"radio0\",\"id\":\"radio0\",\"band\":\"2g\",\"channel\":6,\"sharedWithUplink\":true,\"up\":true,\"bands\":[\"2g\"],\"chip\":\"ESP32-C6\",\"fw\":\"2.13.1\",\"nets\":1},"
        "{\"name\":\"wifi:u2\",\"id\":\"wifi:u2\",\"band\":\"2g\",\"channel\":3,\"sharedWithUplink\":false,\"up\":true}]", true);
    tel_has("\"ports\":[{\"name\":\"eth\",\"model\":\"W5500\",\"present\":true,\"up\":true,\"role\":\"wan\",\"mbit\":100,\"mac\":\"0E:5E:A1:00:01:10\",\"error\":null},"
        "{\"name\":\"usbeth\",\"model\":null,\"present\":false,\"up\":false,\"role\":\"lan\",\"mbit\":null,\"error\":null},{\"name\":\"usbport\",\"present\":true,\"role\":\"off\",\"use\":\"boards\",\"error\":null}]", true);
    tel_has("\"storage\":{\"path\":\"/sd\",\"freeMB\":28904,\"totalMB\":29810,\"state\":\"READY\",\"error\":null}", true);
    tel_has("\"name\":\"usb.u1\",\"link\":\"u1\",\"label\":\"XIAO\",\"state\":\"ACTIVE\",\"current\":true,\"pinned\":false,\"rttMs\":31,\"sinceS\":3600", true);
    tel_has("\"name\":\"wifi\",\"label\":\"Wi-Fi\",\"state\":\"STANDBY\",\"current\":false,\"pinned\":true,\"rttMs\":null", true);
    tel_has("usb:u1", false);
    tel_has("\"groupId\":\"g1\",\"on\":\"radio0\"", true);
    tel_has("\"where\":\"hub 2\",\"owns\":[\"usb\",\"halow\"],\"login\":\"asked\",\"pending\":true,\"failed\":\"HaLow power 30 dBm", true);
    tel_has("\"factoryLogin\":true", true);
    tel_has("\"linkId\":\"\"", false);
    const size_t had = bd_n;            // one that no link names
    bd[bd_n++] = (segap_usb_board_t){ .serial = "0E5EA10000F5", .name = "HaLowRouter-00F5", .where = "hub 3", .state = SEGAP_BOARD_OFF, .up = true };
    tel_has("{\"linkId\":\"\",\"serial\":\"0E5EA10000F5\",\"name\":\"HaLowRouter-00F5\",\"up\":false,\"where\":\"hub 3\",\"error\":null}", true);
    bd_n = had;
    tel_has("\"routes\":[{\"cidr\":\"10.192.8.0/21\"},{\"cidr\":\"10.48.1.2/32\"}]", true);
    tel_has("\"gps\":{\"state\":\"no-fix\",\"sats\":3}", true);
    // the main port: kept as a console by a computer; a network port; broken
    port_state = SEGAP_USBPORT_HELD;
    tel_has("\"use\":\"console\",\"error\":\"A computer is plugged", true);
    pt[2] = (segap_port_t){ .name = "usbport", .present = true, .role = SEGAP_ROLE_LAN, .problem = "There is a router on this cable" };
    pt_n = 3;
    port_state = SEGAP_USBPORT_RUNNING;
    tel_has("\"role\":\"lan\",\"mbit\":null,\"mac\":\"00:00:00:00:00:00\",\"use\":\"network\",\"error\":\"There is a router", true);
    port_state = SEGAP_USBPORT_ERROR;
    plan_now.usbport.use = SEGAP_PORT_BOARDS;
    tel_has("\"use\":\"boards\"", true);
    eth_state = SEGAP_ETH_NONE;
    tel_has("\"error\":\"No module answers", true);
    eth_state = SEGAP_ETH_RUNNING;
    radio_now.band5 = sg[0].band5 = true;
    tel_has("\"band\":\"5g\",\"channel\":6,\"sharedWithUplink\":true,\"up\":true,\"bands\":[\"2g\",\"5g\"]", true);
    radio_now.band5 = false;
    safe_mode = SEGAP_SAFE_2;
    tel_has("\"safeMode\":2", true);
    safe_mode = SEGAP_SAFE_NO;
    no_rig();
    tel_has("\"segments\":[],\"ports\":[{\"name\":\"usbport\",\"present\":true,\"role\":\"off\",\"use\":\"console\",\"error\":null}],\"gps\":{\"state\":\"off\"}", true);
    tel_has("\"storage\":null", true);
}

static void test_places(void) {
    default_config();
    rig();
    const char *exact = "\"lat\":32.1234567,\"lon\":34.7654321,\"alt_m\":12,\"host\":{\"lat\":32.5,";
    tel_has("\"location\":{\"lat\":32.1234567,\"lon\":34.7654321,\"source\":\"board\",\"time\":1798499998500,\"from\":\"0E5EA1000003\",\"accM\":2.5,\"altM\":12.3,\"speedKmh\":3.5,\"hdop\":0.9,\"sats\":11}", true);
    tel_has(exact, true);
    place.time_ms = 0;                          // the receiver has no date: the time comes from its age, never none
    tel_has("\"source\":\"board\",\"time\":1798499998500", true);
    strcpy(place.source, "gps");
    place.serial[0] = 0;
    tel_has("\"gps\":{\"state\":\"no-fix\",\"sats\":11,\"hdop\":0.9,\"fixAgeS\":1}", true);
    // rounded: this device's by segap_gps, the boards' and their neighbours' here
    plan_now.gps.precision_m = 1000;
    char *t = tel_message(1, false);
    cJSON *o = cJSON_Parse(t), *b = cJSON_GetArrayItem(cJSON_GetObjectItem(o, "rc32"), 0), *g = cJSON_GetObjectItem(cJSON_GetObjectItem(b, "status"), "gps"),
        *u = cJSON_GetObjectItem(cJSON_GetObjectItem(b, "clients"), "units");
    cJSON *four[] = { g, cJSON_GetObjectItem(g, "host"), cJSON_GetArrayItem(u, 0), cJSON_GetArrayItem(u, 1) };
    const double was[][2] = { { 32.1234567, 34.7654321 }, { 32.5, 34.5 }, { 32.123456, 34.765432 }, { -33.9, 18.4 } };
    for (int i = 0; i < 4; i++) {
        double la = cJSON_GetObjectItem(four[i], "lat")->valuedouble, lo = cJSON_GetObjectItem(four[i], "lon")->valuedouble;
        double north = fabs(la - was[i][0]) * 111320, east = fabs(lo - was[i][1]) * 111320 * cos(la * 3.14159265 / 180), k = la / (1000 / 111320.0);
        assert(north <= 501 && east <= 501 && north + east > 1 && fabs(k - round(k)) < 1e-3);       // on the grid, and not where it was
    }
    assert(cJSON_GetObjectItem(four[0], "lat")->valuedouble == cJSON_GetObjectItem(four[2], "lat")->valuedouble);        // two reports of one place don't narrow it down
    cJSON_Delete(o);
    free(t);
    plan_now.gps.precision_m = 0;
    // switched off on the device, no plan at all, or the server doesn't want it: none leaves
    for (int i = 0; i < 3; i++) {
        plan_now.gps.share = i != 0;
        no_plan = i == 1;
        tel_live_places(i != 2);
        has_place = i == 2;                     // share is segap_location_public()'s business
        tel_has("\"gps\":{\"fix\":true,\"alt_m\":12,\"host\":{\"age_s\":3}}", true);
        tel_has("{\"name\":\"a\",\"fix_s\":4},{\"name\":\"b\",\"fix_s\":4}", true);
        tel_has("\"location\":{\"lat\":32.1,\"lon\":34.8,\"source\":\"fixed\"}", true);      // a setting: always
        tel_has("32.12345", false);
    }
    tel_live_places(false);
    place = (segap_location_t){ .lat = 1, .lon = 2, .source = "fixed" };
    has_place = true;
    tel_has("\"location\":{\"lat\":1,\"lon\":2,\"source\":\"fixed\"}", true);
    cJSON_DeleteItemFromObject(cfg, "location");
    strcpy(place.source, "gps");
    tel_has("\"location\":null", true);
    tel_live_places(true);
    place.lat = 91;
    tel_has("\"location\":null", true);
    no_rig();
    default_config();
}

static void test_ops_03(void) {
    default_config();
    rig();
    expect("uplink.use", "{\"name\":\"usb.u1\"}", "\"ok\":true,\"data\":{}");
    assert(!strcmp(used, "usb:u1"));
    expect("uplink.use", "{\"name\":\"auto\"}", "\"ok\":true");
    assert(!strcmp(used, "(auto)"));
    next_error = ESP_ERR_INVALID_STATE;
    strcpy(next_why, "Wi-Fi isn't connected");
    expect("uplink.use", "{\"name\":\"wifi\"}", "\"code\":\"busy\",\"message\":\"Wi-Fi isn't connected\"");
    expect("uplink.use", "{\"name\":\"a name that is far too long\"}", "\"code\":\"invalid\"");
    expect("uplink.fault", "{\"name\":\"usb:u1\",\"fault\":\"internet\",\"seconds\":60}", "\"ok\":true");
    assert(!strcmp(faulty, "usb:u1 3 60"));
    expect("uplink.fault", "{\"name\":\"wifi\",\"fault\":\"none\",\"seconds\":0}", "\"ok\":true");
    expect("uplink.fault", "{\"name\":\"wifi\",\"fault\":\"fire\",\"seconds\":5}", "fault must be none, link, gateway or internet");
    expect("uplink.fault", "{\"name\":\"wifi\",\"fault\":\"link\",\"seconds\":3601}", "\"code\":\"invalid\"");
    expect("port.look", "{}", "{\"state\":\"RUNNING\",\"model\":\"W5500\",\"error\":null}");
    eth_state = SEGAP_ETH_OFF;
    expect("port.look", "{}", "{\"state\":\"OFF\",\"model\":null,\"error\":\"Ethernet isn't in use");
    plan_now.n_uplink = 1; strcpy(plan_now.uplink[0].name, "eth");      // as it comes: an uplink without a module
    expect("port.look", "{}", "{\"state\":\"OFF\",\"model\":null,\"error\":\"No Ethernet module is set");
    plan_now.n_uplink = 0;
    eth_state = SEGAP_ETH_RUNNING;
    eth_looks = 0;
    expect("radio.survey", "{\"band\":\"5g\"}", "{\"channels\":[{\"channel\":36,\"networks\":0,\"strongest\":null,\"best\":false},{\"channel\":40,\"networks\":1,\"strongest\":-60,");
    expect("radio.survey", "{\"band\":\"6g\"}", "band must be 2g or 5g");
    next_error = ESP_ERR_NOT_SUPPORTED;
    strcpy(next_why, "The own radio (ESP32-C6) has 2.4 GHz only");
    expect("radio.survey", "{\"band\":\"5g\"}", "\"code\":\"unavailable\",\"message\":\"The own radio");
    expect("gps.look", "{}", "\"data\":{\"state\":\"no-fix\",\"sats\":3}");
    assert(gps_looks == 1);
    expect("usb.apply", "{}", "\"ok\":true");
    assert(!strcmp(tried_again, "all"));
    expect("usb.apply", "{\"serial\":\"0e:5e:a1:00:dd:60\"}", "\"ok\":true");
    assert(!strcmp(tried_again, "0E5EA100DD60"));
    expect("usb.apply", "{\"serial\":\"0E5EA1000009\"}", "\"code\":\"unavailable\",\"message\":\"The board 0E5EA1000009 isn't plugged in\"");
    expect("usb.apply", "{\"serial\":7}", "\"code\":\"invalid\"");
    expect("rc32.login.none", "{\"serial\":\"0E5EA100DD60\",\"code\":\"click\",\"message\":\"An admin has been asked\"}", "\"ok\":true");
    assert(!strcmp(none_told, "0E5EA100DD60 click An admin has been asked"));
    expect("rc32.login.none", "{\"serial\":\"0E5EA100DD60\"}", "code is missing");

    // somebody tries out settings on the page
    trial = 200;
    trial_by = SEGAP_BY_PAGE_TRIAL;
    next_error = ESP_ERR_INVALID_STATE;
    expect("config.put", "{\"config\":{\"a\":1},\"baseRev\":\"rev0\"}", "\"code\":\"busy\",\"message\":\"New settings are being tried out on the device's own page: try again in 200 s\"");
    trial = 0;
    trial_by = SEGAP_BY_SERVER;
    next_error = ESP_ERR_INVALID_STATE;             // not a trial: nobody waits 0 s for it
    expect("config.put", "{\"config\":{\"a\":1},\"baseRev\":\"rev0\"}", "\"code\":\"busy\",\"message\":\"The device's settings are being changed right now: try again in a moment\"");

    // the card
    char path[60], args[200];
    static uint8_t big[250000];
    for (size_t i = 0; i < sizeof big; i++) big[i] = i * 31 + i / 777;
    for (int i = 0; i < 17; i++) { snprintf(path, sizeof path, "logs/%d.log", i); assert(segap_store_put(path, big, i * 1000, NULL) == ESP_OK); }
    assert(segap_store_put("logs/big.log", big, sizeof big, NULL) == ESP_OK);
    expect("storage.list", "{\"dir\":\"logs\",\"max\":5}", "{\"files\":[{\"name\":\"0.log\",\"size\":0,\"time\":1798500000}");
    for (int from = 0, more = 1; more; ) {      // by pages, each at most as long as the card likes
        op_result_t r;
        snprintf(args, sizeof args, "{\"dir\":\"logs\",\"from\":%d}", from);
        char *t = run_op("storage.list", args, &r);
        cJSON *m = cJSON_Parse(t), *d = cJSON_GetObjectItem(m, "data");
        from += cJSON_GetArraySize(cJSON_GetObjectItem(d, "files"));
        more = cJSON_IsTrue(cJSON_GetObjectItem(d, "more"));
        assert(more == (from < 18));
        cJSON_Delete(m);
        free(t);
    }
    expect("storage.list", "{\"dir\":\"none\"}", "{\"files\":[],\"more\":false}");
    static uint8_t back[sizeof big];
    for (size_t at = 0; at < sizeof big; ) {
        op_result_t r;
        snprintf(args, sizeof args, "{\"path\":\"logs/big.log\",\"offset\":%zu,\"length\":100000}", at);
        char *t = run_op("storage.read", args, &r);
        cJSON *m = cJSON_Parse(t), *d = cJSON_GetObjectItem(m, "data");
        assert(number(d, "size") == (int)sizeof big);
        long n = ag_b64_size(ag_json_str(d, "data"));
        assert(n > 0 && at + n <= sizeof big);
        ag_b64_decode(ag_json_str(d, "data"), back + at);
        at += n;
        cJSON_Delete(m);
        free(t);
    }
    assert(!memcmp(big, back, sizeof big));
    expect("storage.read", "{\"path\":\"logs/0.log\"}", "{\"size\":0,\"data\":\"\"}");
    expect("storage.read", "{\"path\":\"logs/3.log\",\"offset\":5000}", "{\"size\":3000,\"data\":\"\"}");        // it became shorter
    expect("storage.read", "{\"path\":\"logs/3.log\",\"offset\":0,\"length\":3000}", "{\"size\":3000,");
    expect("storage.read", "{\"path\":\"logs/x.log\"}", "\"code\":\"unavailable\",\"message\":\"There is no file");
    expect("storage.read", "{\"path\":\"logs/3.log\",\"length\":196609}", "\"code\":\"invalid\"");
    expect("storage.delete", "{\"path\":\"logs/3.log\"}", "\"ok\":true,\"data\":{}");
    expect("storage.delete", "{\"path\":\"logs/3.log\"}", "\"code\":\"unavailable\"");
    expect("storage.format", "{}", "confirm must be");
    assert(!formats);
    expect("storage.format", "{\"confirm\":\"format\"}", "\"ok\":true");
    expect("storage.eject", "{}", "\"ok\":true");
    expect("storage.mount", "{}", "\"ok\":true");
    assert(formats == 1 && ejects == 1 && mounts == 1);
    card.state = SEGAP_CARD_NONE;
    expect("storage.list", "{\"dir\":\"logs\"}", "\"code\":\"unavailable\",\"message\":\"There is no card\"");
    for (int i = 0; i < 400; i++) { free(file[i].data); file[i].data = NULL; }
    no_rig();
}

// What came with 0.4: sensors and switches, updates
static void test_ops_04(void) {
    static const struct { const char *op; op_lane_t lane; } lanes[] = { { "updates.offer", OP_NOW }, { "updates.get", OP_NOW }, { "updates.check", OP_NOW },
        { "updates.install", OP_NOW }, { "updates.image", OP_UPLOAD }, { "things.list", OP_NOW }, { "things.pair", OP_NOW }, { "things.add", OP_CHANGE },
        { "things.set", OP_CHANGE }, { "things.send", OP_CHANGE }, { "things.forget", OP_CHANGE }, { "things.key", OP_NOW } };
    for (size_t i = 0; i < sizeof lanes / sizeof *lanes; i++) {
        request_t r = { 0 };
        strcpy(r.op, lanes[i].op);
        assert(ops_lane(&r) == lanes[i].lane);
    }
    default_config();
    rig();
    // the list: no frames, and of a position only what may leave this device
    things_text = THINGS(SENSOR("n:0e5ea1000051", "{\"name\":\"temp\",\"value\":21.5,\"unit\":\"\",\"ageS\":12},{\"name\":\"lat\",\"value\":32.1234567,\"unit\":\"\",\"ageS\":1},{\"name\":\"lon\",\"value\":34.7654321,\"unit\":\"\",\"ageS\":1}") ","
        SENSOR("n:0e5ea1000052", "{\"name\":\"lat\",\"value\":\"32.1234567\",\"unit\":\"\",\"ageS\":1}"));
    expect("things.list", "{}", "\"data\":{\"services\":[" SERVICE "],\"devices\":[{\"id\":\"n:0e5ea1000051\"");
    assert(things_asked == SEGAP_THINGS);
    expect("things.list", "{}", "{\"name\":\"lat\",\"value\":32.1234567,");
    for (int i = 0; i < 4; i++) {
        op_result_t o;
        plan_now.gps.precision_m = i == 1 ? 1000 : 0;
        plan_now.gps.share = i != 2;
        tel_live_places(i != 3);
        char *t = run_op("things.list", "{}", &o);
        assert(has(t, "\"ok\":true") && has(t, "\"more\":false") && !has(t, "\"raw\":\"") && has(t, "\"temp\",\"value\":21.5"));
        assert(has(t, "32.1234567") == !i && has(t, "34.7654321") == !i && has(t, "\"name\":\"lon\"") == (i < 2));
        free(t);
    }
    tel_live_places(true);
    plan_now.gps.share = true;
    // in the reports: fewer, and without their values while nobody looks; not at all in those for later
    char *t = tel_message(1, true);
    assert(things_asked == 64 && has(t, "\"things\":{\"services\":[" SERVICE "],\"devices\":[{") && has(t, "\"temp\",\"value\":21.5") && !has(t, "\"raw\":\"") && !has(t, "\"more\""));
    free(t);
    t = tel_message(1, false);
    assert(things_asked == -32 && has(t, "\"things\":{") && has(t, "n:0e5ea1000052") && !has(t, "\"values\""));
    free(t);
    things_asked = 0;
    t = tel_message_kept(7);
    assert(!things_asked && !has(t, "\"things\"") && has(t, "\"t\":\"tel\",\"seq\":7}") && has(t, "\"update\":{\"board\":\"osptek-p4c5-rev1\",\"radio\":{\"chip\":\"esp32c5\""));
    free(t);
    things_text = "{\"services\":[],\"devices\":[],\"more\":false}";
    tel_has("\"things\"", false);
    tel_has("\"newer\":\"0.4.1-1\"", true);

    static const char *const ops[] = { "pair", "add", "set", "send", "forget" };
    for (int i = 0; i < 5; i++) {
        char op[20], want[60];
        snprintf(op, sizeof op, "things.%s", ops[i]);
        snprintf(want, sizeof want, "%s {\"id\":\"n:0e5ea1000051\"}", ops[i]);
        expect(op, "{\"id\":\"n:0e5ea1000051\"}", "\"ok\":true,\"data\":{}");
        assert(!strcmp(things_done, want));
    }
    next_error = ESP_ERR_NOT_ALLOWED;
    strcpy(next_why, "Allow switching at the device itself");
    expect("things.set", "{\"id\":\"n:0e5ea1000051\",\"send\":true}", "\"code\":\"forbidden\",\"message\":\"Allow switching at the device itself\"");
    next_error = ESP_ERR_TIMEOUT;
    expect("things.send", "{}", "\"code\":\"timeout\"");
    *things_done = 0;                               // no request carries a key
    expect("things.key", "{\"id\":\"n:0e5ea1000051\",\"key\":\"00112233445566778899aabbccddeeff\"}", "\"code\":\"unknown_op\"");
    assert(!*things_done);

    expect("updates.get", "{}", "\"data\":{\"running\":{\"version\":\"0.4.0-1\"");
    expect("updates.check", "{\"source\":\"github\"}", "\"ok\":true,\"data\":{}");
    assert(looked == SEGAP_FROM_GITHUB);
    expect("updates.check", "{\"source\":\"server\"}", "\"ok\":true");
    assert(looked == SEGAP_FROM_SERVER);
    looked = -1;
    static const char *const no_source[] = { "{}", "{\"source\":\"file\"}", "{\"source\":1}", "{\"source\":\"\"}" };
    for (int i = 0; i < 4; i++) {
        expect("updates.check", no_source[i], "\"code\":\"invalid\",\"message\":\"source must be github or server\"");
        expect("updates.install", no_source[i], "\"code\":\"invalid\",\"message\":\"source must be github or server\"");
    }
    assert(looked == -1 && !picks);
    expect("updates.install", "{\"source\":\"github\",\"what\":\"device\",\"version\":\"0.4.1-1\"}", "\"ok\":true,\"data\":{}");
    assert(picks == 1 && picked.by_server && picked.from == SEGAP_FROM_GITHUB && picked.what == SEGAP_FW_DEVICE && !strcmp(picked.version, "0.4.1-1"));
    expect("updates.install", "{\"source\":\"github\",\"what\":\"radio\",\"version\":null}", "\"ok\":true");
    assert(picks == 2 && picked.by_server && picked.what == SEGAP_FW_RADIO && !picked.version[0]);
    expect("updates.install", "{\"source\":\"server\",\"what\":\"device\"}", "\"code\":\"forbidden\"");
    server_fw = true;
    expect("updates.install", "{\"source\":\"server\",\"what\":\"device\"}", "\"ok\":true");
    server_fw = false;
    assert(picks == 4 && picked.from == SEGAP_FROM_SERVER);
    static const char *const odd[] = { "{\"source\":\"github\"}", "{\"source\":\"github\",\"what\":\"r\"}", "{\"source\":\"github\",\"what\":\"device\",\"version\":7}",
        "{\"source\":\"github\",\"what\":\"device\",\"version\":\"0.4.1-1000000000000000\"}", "{\"source\":\"github\",\"what\":\"radio\",\"version\":\"0.4.1-1\"}" };
    for (int i = 0; i < 5; i++) expect("updates.install", odd[i], "\"code\":\"invalid\"");
    assert(picks == 4);
    expect("updates.offer", "{\"device\":null,\"radio\":null,\"utcOffsetMin\":120}", "\"ok\":true,\"data\":{}");
    assert(has(upd_offer, "\"utcOffsetMin\":120"));
    next_error = ESP_ERR_NOT_ALLOWED;
    strcpy(next_why, "This device hasn't asked for that");
    expect("updates.image", "{\"what\":\"radio\"}", "\"code\":\"forbidden\",\"message\":\"This device hasn't asked for that\"");
    no_rig();
}

static char *a_report(int i, size_t pad) {
    char *t = malloc(pad + 100);
    int k = sprintf(t, "{\"t\":\"tel\",\"seq\":%d,\"time\":%lld,\"pad\":\"", i, (long long)NOW + i * TELBUF_WINDOW_MS);
    memset(t + k, 'p', pad);
    strcpy(t + k + pad, "\"}");
    return t;
}

static void test_card(void) {
    enum { N = 40 };
    char tag[CARD_TAG];
    int64_t w[CARD_WINDOWS], first = NOW / TELBUF_WINDOW_MS;
    int n = 0;
    card_tag("5b1c-0f60-1234", tag);
    assert(!strcmp(tag, "5b1c0f60"));
    rig();
    for (int i = 0; i < N; i++) { char *t = a_report(i, 9000); card_write(tag, first + i, t); free(t); }
    assert(files_in("reports") == N);
    // what somebody else left there: not sent, and gone
    put_text("reports/5-5b1c0f60.json", "{\"t\":\"tel\",\"time\":1}]},{");
    put_text("reports/6-5b1c0f60.json", "{\"t\":\"hello\",\"time\":1}");
    put_text("reports/7-5b1c0f60.json", "");
    put_text("reports/8-otherone.json", "{\"t\":\"tel\",\"time\":1}");
    put_text("reports/notes.txt", "hello");
    int got = 0, messages = 0;
    bool seen[N] = { 0 };
    char *t;
    while ((t = card_batch(tag, w, &n))) {
        cJSON *o = cJSON_Parse(t), *items = cJSON_GetObjectItem(o, "items");
        assert(o && strlen(t) <= TELBUF_BATCH + 4 && n == cJSON_GetArraySize(items) && n >= 1 && n <= CARD_WINDOWS);
        for (int i = 0; i < n; i++) {
            int k = number(cJSON_GetArrayItem(items, i), "seq");
            assert(w[i] == first + k && !seen[k]);
            seen[k] = true;
        }
        got += n;
        messages++;
        assert(card_sent(tag, w, n));
        cJSON_Delete(o);
        free(t);
    }
    assert(got == N && messages >= 3 && !files_in("reports"));
    assert(card_sent(tag, w, 1));               // one that was never written
    // one file of 14 days before goes for each new one
    t = a_report(0, 10);
    card_write(tag, first, t);
    card_write(tag, first + 14 * 288, t);
    assert(files_in("reports") == 1);
    // a card that can't be written any more: the agent learns that it must stop
    card_readonly = true;
    card_write(tag, first + 1, t);
    free(t);
    assert(has(last_log, "can't be kept on the SD card") && (t = card_batch(tag, w, &n)) && !card_sent(tag, w, n));
    free(t);
    card_readonly = false;
    card_forget();
    assert(!files_in("reports"));
    // switched off, or no card
    plan_now.storage.reports = false;
    assert(!card_keeps_reports());
    plan_now.storage.reports = true;
    card.state = SEGAP_CARD_EJECTED;
    assert(!card_keeps_reports() && !card_batch(tag, w, &n));
    card.state = SEGAP_CARD_READY;

    // images: only used ones, each once, at most 8
    card_puts = 0;
    for (int i = 0; i < 11; i++) {
        char sum[65], path[90];
        segap_why_t why;
        srand(100 + i);
        uint8_t *im = make_image(20000, sum);
        assert(expect_put(im, "x1", 20000, sum, 0, 20000, ESP_OK, 20000));
        card_images();
        assert(card_puts == i);
        for (int k = 0; k < 2; k++) {
            blob_t *b = blob_take("x1", &why);
            blob_release(b);
            card_images();
        }
        snprintf(path, sizeof path, "images/%s.bin", sum);
        int at = file_at(path);
        assert(card_puts == i + 1 && at >= 0 && file[at].n == 20000 && !memcmp(file[at].data, im, 20000) && files_in("images") == (i < 8 ? i + 1 : 8));
        free(im);
        assert(dropped("x1"));
    }
    srand(1);
    for (int i = 0; i < 400; i++) { free(file[i].data); file[i].data = NULL; }
    no_rig();
}

static void test_caps(void) {
    char *yes = proto_hello(&ident, "m", "r", NOW, PROTO_CAN_HOLD_IMAGES | PROTO_CAN_REMOTE), *no_room = proto_hello(&ident, "m", "r", NOW, PROTO_CAN_REMOTE), *off = proto_hello(&ident, "m", "r", NOW, 3);
    assert(has(yes, "\"diag.console\"") && has(yes, "\"segapd.install\"") && has(no_room, "\"diag.console\"") && !has(no_room, "\"segapd.install\"") && !has(off, "\"diag.console\"") && !has(off, "\"segapd.install\""));
    assert(has(off, "\"diag.coredump\"") && has(off, "\"segapd.trial\""));
    static const char *const now[] = { "net.carriers", "uplink.use", "rc32.login.ask", "usb.apply", "gps" }, *const maybe[] = { "radio.5g", "radio.multinet", "ts.routes", "storage", "espnow", "things" };
    char *full = proto_hello(&ident, "m", "r", NOW, 0xFF), word[30];
    for (int i = 0; i < 5; i++) { snprintf(word, sizeof word, "\"%s\"", now[i]); assert(has(off, word)); }
    assert(has(off, "\"updates\""));
    for (int i = 0; i < 6; i++) { snprintf(word, sizeof word, "\"%s\"", maybe[i]); assert(!has(off, word) && has(full, word)); }
    free(full);
    welcome_t w;
    cJSON *m = cJSON_Parse("{\"t\":\"welcome\",\"name\":\"x\"}");
    assert(proto_welcome(m, &w) && w.live_places && !w.answers_logins && !w.has_updates);
    cJSON_Delete(m);
    m = cJSON_Parse("{\"t\":\"welcome\",\"telemetry\":{\"location\":false},\"server\":{\"version\":\"1\",\"features\":[5,\"segments\",\"login.ask\"]}}");
    assert(proto_welcome(m, &w) && !w.live_places && w.answers_logins && !w.has_updates);
    cJSON_Delete(m);
    m = cJSON_Parse("{\"t\":\"welcome\",\"server\":{\"version\":\"1\",\"features\":[\"updates\",null,\"updates2\"]}}");
    assert(proto_welcome(m, &w) && !w.answers_logins && w.has_updates);
    cJSON_Delete(m);
    free(yes); free(no_room); free(off);
    char *all = proto_hello(&ident, "m", "r", NOW, PROTO_CAN_HOLD_IMAGES | PROTO_CAN_UPGRADE), *few = proto_hello(&ident, "m", "r", NOW, 0);
    static const char *const always[] = { "\"node.sign\"", "\"node.tunnel\"", "\"node.confirm\"", "\"usb.pair\"", "\"addressing\"" }, *const sometimes[] = { "\"node.blob\"", "\"segapd.upgrade\"" };
    for (int i = 0; i < 5; i++) assert(has(all, always[i]) && has(few, always[i]));
    for (int i = 0; i < 2; i++) assert(has(all, sometimes[i]) && !has(few, sometimes[i]));
    free(all);
    free(few);
    // the address plan: the server repeats its put at every hello, with the keys in another order. Nothing changes.
    op_result_t o;
    default_config();
    free(run_op("config.put", "{\"config\":{\"ssid\":\"a\",\"addressing\":{\"managed\":true,\"block\":\"10.192.8.0/21\",\"prefix\":24}},\"baseRev\":\"rev0\"}", &o));
    trial = 0;
    for (int i = 0; i < 3; i++) {
        char *t = run_op("config.put", "{\"config\":{\"addressing\":{\"block\":\"10.192.8.0/21\",\"prefix\":24,\"managed\":true},\"ssid\":\"a\"},\"baseRev\":\"rev1\"}", &o);
        assert(has(t, "\"ok\":true,\"data\":{\"rev\":\"rev1\",\"config\":{") && has(t, "\"block\":\"10.192.8.0/21\"") && cfg_writes == 1 && !trial);
        free(t);
    }
    default_config();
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
    print("hello", proto_hello(&ident, "DFRobot FireBeetle 2 ESP32-P4", "", 0, 0));
    print("tel.bare", tel_message(1, false));
    clock_ms = NOW;
    hotspot_now = (segap_hotspot_t){ .state = SEGAP_AP_FAILED, .reason = "The subnet is used by the uplink", .ssid = "SegAP-P4", .group_id = "g1", .profile_id = "p1" };
    print("hello", proto_hello(&ident, "DFRobot FireBeetle 2 ESP32-P4", "9f2c", NOW, 3));
    print("tel", tel_message(2, true));
    rich_state();
    hotspot_now = (segap_hotspot_t){ .state = SEGAP_AP_RUNNING, .ssid = "Caf\xe9", .group_id = "g1", .profile_id = "p1", .channel = 6, .shared = true };
    print("tel.rich", tel_message(3000000000u, false));
    rig();
    plan_now.gps.precision_m = 100;
    print("hello", proto_hello(&ident, "DFRobot FireBeetle 2 ESP32-P4", "9f2c", NOW, 0xFF));
    print("tel.v03", tel_message(50, false));
    print_op("res.look", "port.look", "{}");
    print_op("res.survey", "radio.survey", "{\"band\":\"2g\"}");
    print_op("res.gps", "gps.look", "{}");
    print_op("res", "uplink.use", "{\"name\":\"usb.u1\"}");
    print_op("res", "rc32.login.none", "{\"serial\":\"0E5EA100DD60\",\"code\":\"click\",\"message\":\"An admin has been asked\"}");
    things_text = THINGS(SENSOR("n:0e5ea1000051", "{\"name\":\"temp\",\"value\":21.5,\"unit\":\"\xC2\xB0" "C\",\"ageS\":12},{\"name\":\"door\",\"value\":true,\"unit\":\"\",\"ageS\":3},{\"name\":\"mode\",\"value\":\"eco\",\"unit\":\"\",\"ageS\":3}"));
    print("tel.v04", tel_message(49, true));
    print("tel.v04", tel_message(49, false));
    print_op("res.things", "things.list", "{}");
    print_op("res.updates", "updates.get", "{}");
    print_op("res", "updates.offer", "{}");
    print_op("res", "updates.install", "{\"source\":\"github\",\"what\":\"radio\"}");
    print_op("res.error", "updates.install", "{\"source\":\"server\",\"what\":\"radio\"}");
    for (int i = 1; i <= 2; i++) {
        char kind[32];
        cJSON *data;
        upd_events = i;
        assert(updater_event(kind, &data));
        print(i == 1 ? "evt.look" : "evt.wanted", proto_event(kind, NOW, data));
    }
    things_text = "{\"services\":[],\"devices\":[],\"more\":false}";
    put_text("logs/a.log", "hello");
    put_text("logs/b.log", "you");
    cJSON *wanted = cJSON_CreateObject();       // as agent.c makes it
    cJSON_AddStringToObject(wanted, "serial", "0E5EA100DD60");
    cJSON_AddNullToObject(wanted, "linkId");
    cJSON_AddStringToObject(wanted, "tried", "default");
    print("evt.login", proto_event("rc32.login.wanted", NOW, wanted));
    print_op("res.files", "storage.list", "{\"dir\":\"logs\",\"max\":1}");
    print_op("res.file", "storage.read", "{\"path\":\"logs/a.log\"}");
    for (int c = SEGAP_CARD_OFF; c <= SEGAP_CARD_EJECTED; c++) { card.state = c; print("tel", tel_message(51 + c, false)); }
    for (int c = SEGAP_LOGIN_OK; c <= SEGAP_LOGIN_LOCKED; c++) { bd[0].login = c; print("tel", tel_message(60 + c, false)); }
    for (int c = SEGAP_UP_DOWN; c <= SEGAP_UP_REFUSED; c++) { up[0].state = c; print("tel", tel_message(70 + c, false)); }
    for (int c = 0; c < 400; c++) { free(file[c].data); file[c].data = NULL; }
    no_rig();
    cJSON_Delete(warnings);
    cJSON_Delete(project);
    rich_state();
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
    print("hello", proto_hello(&odd, model, "9f2c", NOW, 3));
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
    print_op("res.console", "diag.console", "{\"line\":\"status\"}");
    print_op("res.coredump", "diag.coredump", "{}");
    crash = (segap_crash_t){ .size = 1000, .task = "sg_usb", .sha = "0123456789abcdef", .version = "0.2.1-901", .pc = 0x4ff01234, .reason = "assert failed: x" };
    print_op("res.coredump", "diag.coredump", "{\"offset\":0}");
    print("tel", tel_message(40, false));
    memset(&crash, 0, sizeof crash);
    print_op("res", "segapd.confirm", "{}");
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
    // the second stage
    int port;
    pthread_t th;
    one_board();
    close(listen_here(&port));          // nobody listens there now
    char big[900];
    snprintf(big, sizeof big, "{\"armId\":\"job17-a\",\"downMs\":15000,\"validMs\":92000,\"confirms\":[{\"target\":{\"ip\":\"127.0.0.1\",\"port\":%d},\"method\":\"POST\",\"path\":\"/api/config/confirm\",\"query\":{\"rev\":\"1a\"}," SIGNED "}]}", port);
    print_op("res.arm", "node.confirm.arm", big);
    print_op("res.cancel", "node.confirm.cancel", "{\"armId\":\"job17-a\"}");
    print_op("res.cancel", "node.confirm.cancel", "{\"armId\":\"job17-a\"}");
    print_op("res.arm", "node.confirm.arm", big);
    arm_clock = 20000;
    assert(arms_silent(arm_clock));
    arms_deliver(arm_now);
    print("evt.confirm", arms_event());
    unit.listen = listen_here(&unit.port);
    char *long_answer = malloc(100200);
    int k = sprintf(long_answer, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-HLR-RSig: s\r\nContent-Length: 100000\r\n\r\n");
    memset(long_answer + k, 'a', 100000);
    long_answer[k + 100000] = 0;
    unit.answer = long_answer;
    snprintf(big, sizeof big, "{\"armId\":\"job17-b\",\"downMs\":15000,\"validMs\":92000,\"confirms\":[{\"target\":{\"ip\":\"127.0.0.1\",\"port\":%d},\"method\":\"POST\",\"path\":\"/api/fwup/confirm\"," SIGNED "}]}", unit.port);
    print_op("res.arm", "node.confirm.arm", big);
    arm_clock = 40000;
    assert(arms_silent(arm_clock));
    pthread_create(&th, NULL, unit_thread, NULL);
    arms_deliver(arm_now);
    pthread_join(th, NULL);
    free(long_answer);
    print("evt.confirm", arms_event());
    char sum[65], b64[16];
    uint8_t *im = make_image(9, sum);
    for (int at = 0; at < 9; at += 3) {
        ag_b64_encode(im + at, 3, b64);
        snprintf(big, sizeof big, "{\"blobId\":\"img:1\",\"size\":9,\"sha256\":\"%s\",\"offset\":%d,\"data\":\"%s\"}", sum, at, b64);
        print_op("res.blob.put", "node.blob.put", big);
    }
    print_op("res.received", "node.blob.put", big);
    free(im);
    print_op("res.blob.drop", "node.blob.drop", "{\"blobId\":\"img:1\"}");
    print_op("res.blob.drop", "node.blob.drop", "{\"blobId\":\"img:1\"}");
    print_op("res.tunnel", "node.http", "{\"target\":{\"via\":{\"serial\":\"0E5EA1000002\",\"port\":8080,\"token\":\"" TOKEN "\"},\"ip\":\"10.0.0.1\"},\"path\":\"/api/status\"," SIGNED "}");
    say_on_console(STATUS("{\"mgmt\":{}}"), CONFIG, PAIR_OK, "saved, rebooting");
    print_op("res.pair", "usb.pair", "{\"serial\":\"0E5EA100DD60\",\"serverPub\":\"" KEY "\"}");
    say_on_console(STATUS("{\"wifi\":false}"), CONFIG, NULL, "saved, applied");
    print_op("res.pair", "usb.pair", "{\"serial\":\"0E5EA100DD60\"}");
    say_on_console(STATUS("{\"mgmt\":{}}"), CONFIG, PAIR_OK, "!The board refused: no");
    print_op("res.pair", "usb.pair", "{\"serial\":\"0E5EA100DD60\",\"serverPub\":\"" KEY "\"}");
    strcpy(bd[0].mode, "lan");
    bd[0].state = SEGAP_BOARD_BUSY;
    assert(!boards_switched(1000));
    strcpy(bd[0].mode, "wan");
    bd[0].state = SEGAP_BOARD_READY;
    print("evt.switched", proto_event("rc32.config.changed", NOW, boards_switched(2000)));
    bd[0].passwords++;
    print("evt.switched", proto_event("rc32.config.changed", NOW, boards_switched(3000)));
    for (int i = 0; i < 3; i++) telbuf_add(tel_message(30 + i, false), NOW - (3 - i) * 600000);
    int n;
    print("tel.batch", telbuf_batch(NOW, &n));
    upd = (segap_update_status_t){ .state = SEGAP_UPDATE_LOADING, .version = "0.2.0-1", .done = 5000 };
    print_op("res", "segapd.upgrade.status", "{}");
    // node.http through a real socket
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    socklen_t len = sizeof a;
    board_listen = socket(AF_INET, SOCK_STREAM, 0);
    assert(!bind(board_listen, (struct sockaddr *)&a, sizeof a) && !listen(board_listen, 4));
    getsockname(board_listen, (struct sockaddr *)&a, &len);
    const char *list[] = { "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-HLR-RSig: sig1\r\nX-HLR-Next: n2\r\n\r\n{\"host\":\"r\"}", "HTTP/1.1 500 X\r\n\r\n\xff\xfe", NULL };
    memcpy(board_answers, list, sizeof list);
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
    char *hello = proto_hello(&ident, "DFRobot FireBeetle 2 ESP32-P4", cfg_rev, clock_ms, 3);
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
        test_small();
        test_tunnel();
        test_blob();
        test_arms();
        test_pair();
        test_telbuf();
        test_release_rules();
#ifndef main
        test_releases();
#endif
        test_ops();
        test_caps();
        test_remote();
        test_reports();
        test_places();
        test_ops_03();
        test_ops_04();
        test_card();
        test_session();
        test_noise();
        puts("test_agent ok");
    }
    cJSON_Delete(cfg);
    cJSON_Delete(warnings);
    cJSON_Delete(project);
    return 0;
}
