// segap_usb/src/usb_boards.c as a whole, against a pretended RC32, network and configuration: both directions, the way back when
// something goes wrong (no RC32 may stay in a mode in which it is out of reach), new passwords, and that the RC32 never locks
// this board out. One thread; time passes only while the code waits.
#include <assert.h>
#include <setjmp.h>
#include <stdarg.h>
#include <stdio.h>
#include "usb_boards.c"

#define SERIAL "0E5EA1000001"
static uint32_t now_ms = 1;
static void world(uint32_t ms);
uint32_t usb_ms(void) { return now_ms; }

// ---------------------------------------------------------------- FreeRTOS

struct sem { bool taken; };
struct ring { char d[65536]; size_t n; };
static int locks, link_restarts;
SemaphoreHandle_t xSemaphoreCreateMutex(void) { return calloc(1, sizeof(struct sem)); }
BaseType_t xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms) { (void)ms; assert(!s->taken); s->taken = true; locks++; return pdTRUE; }
void xSemaphoreGive(SemaphoreHandle_t s) { assert(s->taken); s->taken = false; locks--; }
StreamBufferHandle_t xStreamBufferCreateStatic(size_t size, size_t t, uint8_t *mem, StaticStreamBuffer_t *h) { (void)size; (void)t; (void)h; free(mem); return calloc(1, sizeof(struct ring)); }
size_t xStreamBufferSend(StreamBufferHandle_t r, const void *d, size_t n, uint32_t ms) { (void)ms; assert(r->n + n <= sizeof r->d); memcpy(r->d + r->n, d, n); r->n += n; return n; }
size_t xStreamBufferReceive(StreamBufferHandle_t r, void *d, size_t n, uint32_t ms) {
    for (; !r->n && ms; ms -= ms < 10 ? ms : 10) world(10);
    if (n > r->n) n = r->n;
    memcpy(d, r->d, n);
    memmove(r->d, r->d + n, r->n -= n);
    return n;
}
static bool woken;
static uint32_t stop_at;
static jmp_buf stop;
void xTaskNotifyGive(TaskHandle_t t) { (void)t; woken = true; }
uint32_t ulTaskNotifyTake(int clear, uint32_t ms) {
    (void)clear;
    assert(!locks);
    if (now_ms >= stop_at) longjmp(stop, 1);
    for (uint32_t i = 0; i < ms && !woken; i += 10) world(10);
    world(1);
    woken = false;
    return 1;
}
BaseType_t xTaskCreateWithCaps(void (*fn)(void *), const char *n, uint32_t s, void *a, int p, TaskHandle_t *out, int c) { (void)fn; (void)n; (void)s; (void)a; (void)p; (void)c; *out = &woken; return pdPASS; }
static void run(uint32_t ms) { stop_at = now_ms + ms; if (!setjmp(stop)) board_task(NULL); }

// ---------------------------------------------------------------- the RC32

static struct {
    char mode[4], pass[64], new_pass[64];
    bool can_wan, mute, deaf, refuses;  // mute: its console says nothing; deaf: takes "wan", but doesn't show up as a client
    uint32_t ip, gw;                    // of its USB uplink
    uint32_t id;                        // 0 = not on the bus
    uint32_t leave_at, jtag_at, back_at;
    int nif;                            // the network's interface, -1 = off
    uint32_t link_at;
    char say[4096];
    uint32_t say_at;
    uint32_t wrong_at;
    int wrong, wrong_most, polls, sets;
} rc;
static uint32_t ids, think = 60;        // ms until its console answers
static struct { usb_fixed_t fixed; bool up; uint32_t up_ms; } nif[USB_NIFS];
static esp_netif_t netifs[USB_NIFS];

static void link_down(void) { if (rc.nif >= 0 && nif[rc.nif].up) nif[rc.nif].up = false; }
static void attach(bool whole) {
    usb_dev_info_t i = { .halow = true, .console = true, .net = whole && strcmp(rc.mode, "off") != 0 };
    strcpy(i.serial, SERIAL);
    rc.id = ++ids;
    rc.nif = -1;
    rc.link_at = 0;
    board_attached(rc.id, &i);
}
static void detach(void) { link_down(); uint32_t id = rc.id; rc.id = 0; rc.nif = -1; rc.say_at = 0; board_detached(id); }
static void restart(uint32_t in) { rc.leave_at = now_ms + in; rc.jtag_at = rc.leave_at + 2000; rc.back_at = rc.jtag_at + 7000; }

static void world(uint32_t ms) {
    now_ms += ms;
    if (rc.say_at && now_ms >= rc.say_at) { rc.say_at = 0; board_printed(rc.id, (uint8_t *)rc.say, strlen(rc.say)); }
    if (rc.leave_at && now_ms >= rc.leave_at) { rc.leave_at = 0; if (rc.id) detach(); if (rc.new_pass[0]) strcpy(rc.pass, rc.new_pass); rc.new_pass[0] = 0; rc.wrong = 0; }
    if (rc.jtag_at && now_ms >= rc.jtag_at) { rc.jtag_at = 0; attach(false); }
    if (rc.back_at && now_ms >= rc.back_at) { rc.back_at = 0; detach(); attach(true); }
    if (rc.link_at && now_ms >= rc.link_at) {
        rc.link_at = 0;
        if (rc.id && rc.nif >= 0) { nif[rc.nif].up = true; nif[rc.nif].up_ms = now_ms; board_net(rc.id, true, NULL); }
    }
}

static uint32_t address(const cJSON *o, const char *key) {
    unsigned a[4];
    assert(sscanf(cJSON_GetStringValue(cJSON_GetObjectItem(o, key)), "%u.%u.%u.%u", a, a + 1, a + 2, a + 3) == 4);
    return esp_netif_htonl(a[0] << 24 | a[1] << 16 | a[2] << 8 | a[3]);
}

static void answer(const char *line, char *out) {
    if (!strcmp(line, "status")) {
        sprintf(out, "[12] usb: something\r\n{\"sys\":{\"fw\":\"1.10.1\",\"caps\":{\"usb_modes\":[\"off\",\"lan\"%s]}},\"usb\":{\"mode\":\"%s\"}}\r\n", rc.can_wan ? ",\"wan\"" : "", rc.mode);
        return;
    }
    if (!strcmp(line, "config")) {
        char a[16], g[16];
        const uint8_t *p = (uint8_t *)&rc.ip, *q = (uint8_t *)&rc.gw;
        sprintf(a, "%d.%d.%d.%d", p[0], p[1], p[2], p[3]); sprintf(g, "%d.%d.%d.%d", q[0], q[1], q[2], q[3]);
        sprintf(out, "{\"sys\":{\"admin_user\":\"boss\"},\"usb\":{\"mode\":\"%s\",\"wan_admin\":true},\"wan\":{\"ifs\":{\"usb\":{\"dhcp\":false,\"ip\":\"%s\",\"gw\":\"%s\",\"mask\":\"255.255.255.0\",\"dns1\":\"1.1.1.1\",\"dns2\":\"8.8.8.8\"}}}}\r\n", rc.mode, a, g);
        return;
    }
    if (!strncmp(line, "ping ", 5)) { strcpy(out, "[13] usb: something\r\nOK {\"sent\":4,\"received\":4}\r\n"); return; }
    if (!strcmp(line, "log")) { strcpy(out, "[1] one\r\n[2] two\r\n"); return; }
    assert(!strncmp(line, "config set ", 11));
    if (rc.refuses) { strcpy(out, "ERR a change awaits its confirmation\r\n"); return; }
    cJSON *j = cJSON_Parse(line + 11);
    const char *mode = cJSON_GetStringValue(cJSON_GetObjectItem(cJSON_GetObjectItem(j, "usb"), "mode")), *pass = cJSON_GetStringValue(cJSON_GetObjectItem(cJSON_GetObjectItem(j, "sys"), "admin_pass"));
    const cJSON *u = cJSON_GetObjectItem(cJSON_GetObjectItem(cJSON_GetObjectItem(j, "wan"), "ifs"), "usb");
    if (mode) { assert(strcmp(mode, "wan") || rc.can_wan); strcpy(rc.mode, mode); }
    if (u) { rc.ip = address(u, "ip"); rc.gw = address(u, "gw"); }
    if (pass) strcpy(rc.new_pass, pass);
    cJSON_Delete(j);
    rc.sets++;
    strcpy(out, "OK saved, rebooting\r\n");
    restart(1500);
}

esp_err_t usb_dev_start(void) { return ESP_OK; }
esp_err_t usb_dev_say(uint32_t id, char *t, size_t n) {
    esp_err_t e = id == rc.id ? ESP_OK : ESP_ERR_NOT_FOUND;
    if (e == ESP_OK && !rc.mute) {
        assert(t[0] == '\n' && t[n - 1] == '\n' && !rc.say_at);
        t[n - 1] = 0;
        answer(t + 1, rc.say);
        rc.say_at = now_ms + think;
    }
    free(t);
    return e;
}
void usb_dev_net(uint32_t id, int n) {
    if (id != rc.id || n == rc.nif) return;
    if (rc.nif >= 0) { link_down(); board_net(id, false, NULL); }
    rc.nif = n;
    rc.link_at = n >= 0 ? now_ms + 300 : 0;
}
void usb_dev_net_restart(uint32_t id) {
    link_restarts++;
    if (id != rc.id || rc.nif < 0) return;
    link_down();
    board_net(id, false, NULL);
    rc.link_at = now_ms + 300;
}
bool usb_dev_problem(char *o, size_t n) { (void)n; o[0] = 0; return false; }
void usb_wipe(void *p, size_t n) { memset(p, 0, n); }

// ---------------------------------------------------------------- the interfaces

esp_err_t usb_nif_start(void) { return ESP_OK; }
esp_netif_t *usb_nif(int i) { return i >= 0 && i < USB_NIFS ? &netifs[i] : NULL; }
bool usb_nif_fixed(int i, const usb_fixed_t *f) {
    usb_fixed_t next = f ? *f : (usb_fixed_t){ 0 };
    bool other = memcmp(&next, &nif[i].fixed, sizeof next) != 0;
    nif[i].fixed = next;
    return other;
}
static bool is_client(int i) { return rc.id && rc.nif == i && nif[i].up && !strcmp(rc.mode, "wan") && !rc.deaf && nif[i].fixed.ip.addr && rc.ip == nif[i].fixed.peer.addr && rc.gw == nif[i].fixed.ip.addr; }
bool usb_nif_lease(int i, usb_lease_t *o) {
    memset(o, 0, sizeof *o);
    if (!nif[i].up) return false;
    if (nif[i].fixed.ip.addr) { *o = (usb_lease_t){ nif[i].fixed.ip, nif[i].fixed.mask, nif[i].fixed.peer, nif[i].fixed.peer }; return true; }
    if (strcmp(rc.mode, "lan") || now_ms - nif[i].up_ms < 1000) return false;
    *o = (usb_lease_t){ net_ip(0xC0A8AA64), net_ip(0xFFFFFF00), net_ip(0xC0A8AA01), net_ip(0xC0A8AA01) };
    return true;
}
uint32_t usb_nif_peer_ms(int i) { return is_client(i) ? 10 : UINT32_MAX; }
void usb_nif_ask_peer(int i) { (void)i; }

int board_http_get(esp_netif_t *n, esp_ip4_addr_t ip, const char *path, const segap_login_t *l, char **body, size_t *len) {
    (void)ip;
    usb_lease_t x;
    int i = (int)(n - netifs);
    *body = NULL;
    *len = 0;
    world(20);
    if (!usb_nif_lease(i, &x) || (nif[i].fixed.ip.addr && !is_client(i))) { world(5000); return 0; }
    rc.polls++;
    if (now_ms - rc.wrong_at > 900000) rc.wrong = 0;            // 15 quiet minutes
    if (rc.wrong >= 5) { rc.wrong_at = now_ms; return 429; }
    if (strcmp(l->pass, rc.pass)) { rc.wrong_at = now_ms; if (++rc.wrong > rc.wrong_most) rc.wrong_most = rc.wrong; return 401; }
    rc.wrong = 0;
    *body = malloc(400);
    if (strstr(path, "status")) answer("status", *body); else strcpy(*body, "{\"clients\":[]}");
    char *j = strchr(*body, '{');
    memmove(*body, j, strlen(j) + 1);
    *len = strlen(*body);
    return 200;
}

// ---------------------------------------------------------------- the rest of SegAP

static cJSON *cfg;
static bool trial;
static segap_event_fn listener;
static struct { bool up; char problem[96]; } uplink;
static segap_halow_side_t sides[4];
static size_t sides_n;
static bool clash;
static uint8_t saved[16 * 13];
static size_t saved_n;
static char login_text[200];

const segap_board_t *segap_board(void) { static const segap_board_t b = { .usb_host = true }; return &b; }
void segap_log(esp_log_level_t l, const char *tag, const char *f, ...) {
    va_list a;
    char t[400];
    va_start(a, f);
    vsnprintf(t, sizeof t, f, a);
    va_end(a);
    (void)l; (void)tag;
    assert(!strstr(t, "N3wpass"));
    if (getenv("SHOW")) printf("%7u %s\n", (unsigned)now_ms, t);
}
esp_err_t segap_fail(segap_why_t *why, esp_err_t e, const char *f, ...) {
    va_list a;
    va_start(a, f);
    if (why) vsnprintf(why->text, sizeof why->text, f, a);
    va_end(a);
    return e;
}
void segap_emit(segap_event_t id, const char *t, uint32_t f, bool local) { (void)id; (void)t; (void)f; (void)local; }
esp_err_t segap_listen(segap_event_fn fn, void *arg) { (void)arg; listener = fn; return ESP_OK; }
esp_err_t segap_flash_run(esp_err_t (*fn)(void *), void *arg) { assert(!locks || locks == 1); return fn(arg); }
esp_err_t segap_secret_set(const char *n, const char *v) { assert(!strcmp(n, "b." SERIAL)); strcpy(login_text, v); return ESP_OK; }
esp_err_t segap_secret_get(const char *n, char *b, size_t s) { (void)n; if (!login_text[0]) return ESP_ERR_NOT_FOUND; assert(strlen(login_text) < s); strcpy(b, login_text); return ESP_OK; }
const char *esp_err_to_name(esp_err_t e) { (void)e; return "?"; }
esp_err_t nvs_open(const char *s, int m, nvs_handle_t *h) { (void)s; (void)m; *h = 1; return ESP_OK; }
void nvs_close(nvs_handle_t h) { (void)h; }
esp_err_t nvs_commit(nvs_handle_t h) { (void)h; return ESP_OK; }
esp_err_t nvs_get_blob(nvs_handle_t h, const char *k, void *o, size_t *n) { (void)h; (void)k; if (!saved_n) return ESP_ERR_NOT_FOUND; memcpy(o, saved, *n = saved_n); return ESP_OK; }
esp_err_t nvs_set_blob(nvs_handle_t h, const char *k, const void *i, size_t n) { (void)h; (void)k; memcpy(saved, i, saved_n = n); return ESP_OK; }

static bool newer, no_usb;                  // a newer firmware wrote the configuration
static segap_safe_t safe_mode;
bool segap_cfg_newer(void) { return newer; }
segap_safe_t segap_safe_mode(void) { return safe_mode; }
bool segap_safe_allows(const char *part) { assert(!strcmp(part, "usb")); return !no_usb; }
static uint32_t alive_at, silent_most;
int segap_watch_add(const char *task, uint32_t limit_s) { assert(!strcmp(task, "sg_board") && limit_s == 180); alive_at = now_ms; return 3; }
void segap_alive(int n) { assert(n == 3); if (now_ms - alive_at > silent_most) silent_most = now_ms - alive_at; alive_at = now_ms; }

cJSON *segap_cfg_get(char rev[SEGAP_REV_SIZE]) { (void)rev; return cJSON_Duplicate(cfg, true); }
static void cfg_changed(void) { segap_event_info_t e = { .id = SEGAP_EVENT_CONFIG, .flags = SEGAP_CFG_USB }; listener(&e, NULL); }
esp_err_t segap_cfg_edit(segap_cfg_edit_fn fn, void *arg, segap_by_t by, segap_cfg_result_t *res) {
    assert(by == SEGAP_BY_BOARD && !locks);
    res->problems = NULL;
    if (trial) return ESP_ERR_INVALID_STATE;
    cJSON *d = cJSON_Duplicate(cfg, true);
    segap_why_t why;
    esp_err_t e = fn(d, arg, &why);
    assert(e == ESP_OK);
    cJSON_Delete(cfg);
    cfg = d;
    cfg_changed();
    return ESP_OK;
}
bool segap_net_clash(esp_ip4_addr_t ip, esp_ip4_addr_t mask, const esp_netif_t *own, segap_why_t *why) {
    (void)mask; (void)own;
    if (!clash || ip.addr != net_ip(0x0A300101).addr) return false;
    segap_fail(why, ESP_FAIL, "The addresses are also those of the Wi-Fi uplink");
    return true;
}
void segap_net_halow_sides(const segap_halow_side_t *l, size_t n) { memcpy(sides, l, n * sizeof *l); sides_n = n; }
esp_err_t segap_net_uplink_add(const char *n, esp_netif_t *i) { assert(!strcmp(n, "usb") && i == &netifs[0]); return ESP_OK; }
void segap_net_uplink_update(esp_netif_t *i, bool up, const char *p) { assert(i == &netifs[0]); uplink.up = up; snprintf(uplink.problem, sizeof uplink.problem, "%s", p ? p : ""); }

// ---------------------------------------------------------------- the scenarios

static cJSON *the_link(void) { return cJSON_GetArrayItem(cJSON_GetObjectItem(cfg, "usbLinks"), 0); }
static const char *link_mode(void) { const char *m = cJSON_GetStringValue(cJSON_GetObjectItem(the_link(), "mode")); return m ? m : ""; }
static void set_link(const char *mode, bool source) {
    cJSON *l = the_link();
    cJSON_ReplaceItemInObject(l, "mode", cJSON_CreateString(mode));
    cJSON_ReplaceItemInObject(l, "internetSource", cJSON_CreateBool(source));
    if (!cJSON_GetObjectItem(l, "gateway")) { cJSON_AddStringToObject(l, "gateway", "10.48.1.1"); cJSON_AddStringToObject(l, "peerIp", "10.48.1.2"); }
    cfg_changed();
}
static segap_usb_board_t look(void) { segap_usb_board_t b; assert(segap_usb_board(SERIAL, &b) == ESP_OK); return b; }

// An RC32 that is the router and gives this board its internet
static void fresh(void) {
    if (rc.id) detach();
    run(1000);
    memset(&rc, 0, sizeof rc);
    rc.nif = -1;
    rc.can_wan = true;
    strcpy(rc.mode, "lan");
    strcpy(rc.pass, "admin");
    login_text[0] = 0;
    trial = clash = newer = false;
    safe_mode = SEGAP_SAFE_NO;
    memset(boards[0].serial, 0, sizeof boards[0].serial);       // as after a start of this board
    forget(&boards[0]);
    saved_n = 0;
    linked_n = 0;
    cJSON_Delete(cfg);
    cfg = cJSON_Parse("{\"groups\":[{\"id\":\"g1\",\"enabled\":true,\"canReach\":[]}],\"usbLinks\":[]}");
    cfg_changed();
    attach(true);
    run(40000);
    assert(!strcmp(link_mode(), "RC32_ROUTER") && uplink.up && look().state == SEGAP_BOARD_READY && sides_n == 1 && !sides[0].client && !rc.sets);
}
static void gives_again(void) { assert(!strcmp(rc.mode, "lan") && !strcmp(link_mode(), "RC32_ROUTER") && uplink.up && look().state == SEGAP_BOARD_READY); }

static void test_directions(void) {
    fresh();
    set_link("PHONE_ROUTER", false);
    run(1000);
    assert(!uplink.up);
    run(40000);
    segap_usb_board_t b = look();
    assert(!strcmp(rc.mode, "wan") && b.state == SEGAP_BOARD_READY && b.up && !b.error[0] && rc.sets == 1 && sides_n == 1 && sides[0].client && sides[0].internet && !uplink.up);
    restart(1);                                 // it, or this board, restarts: nothing is changed
    run(40000);
    memset(&boards[0].turn, 0, sizeof boards[0].turn);
    run(300000);
    assert(rc.sets == 1 && look().state == SEGAP_BOARD_READY);
    set_link("RC32_ROUTER", true);              // and back, as after a trial that failed
    run(60000);
    gives_again();
    assert(rc.sets == 2 && !rc.wrong_most);
}

static void test_way_back(void) {
    fresh();                                    // firmware that has no such mode: the uplink comes back as it was
    rc.can_wan = false;
    set_link("PHONE_ROUTER", false);
    run(30000);
    gives_again();
    assert(!rc.sets && strstr(look().error, "update it first"));
    fresh();                                    // it takes the settings and never shows up
    rc.deaf = true;
    set_link("PHONE_ROUTER", false);
    run(120000);
    gives_again();
    assert(rc.sets == 2);
    fresh();                                    // the same while the change is on trial: the RC32 at once, the config after it
    rc.deaf = trial = true;
    set_link("PHONE_ROUTER", true);
    run(110000);
    assert(!strcmp(rc.mode, "lan") && !strcmp(link_mode(), "PHONE_ROUTER"));
    trial = false;
    run(20000);
    gives_again();
    fresh();                                    // it refuses for now
    rc.refuses = true;
    set_link("PHONE_ROUTER", false);
    run(20000);
    rc.refuses = false;
    run(20000);
    gives_again();
}

static void test_silent_console(void) {
    fresh();
    set_link("PHONE_ROUTER", false);
    run(40000);
    rc.mute = true;                             // the change is taken back, and the RC32 doesn't listen for a while
    set_link("RC32_ROUTER", true);
    run(600000);
    assert(!strcmp(rc.mode, "wan") && !uplink.up);
    rc.mute = false;
    run(120000);
    gives_again();
}

static void test_clash(void) {
    fresh();
    clash = true;                               // the link's network is that of the Wi-Fi uplink: nothing happens to the RC32
    set_link("PHONE_ROUTER", false);
    run(400000);
    assert(!rc.sets && !strcmp(link_mode(), "PHONE_ROUTER") && strstr(look().error, "Wi-Fi uplink") && !sides_n);
    clash = false;
    run(40000);
    assert(rc.sets == 1 && look().state == SEGAP_BOARD_READY && !strcmp(rc.mode, "wan"));
    clash = true;                               // later, and for long: it stays as it is
    run(400000);
    assert(!sides_n);
    clash = false;
    run(20000);
    assert(rc.sets == 1 && look().state == SEGAP_BOARD_READY && !strcmp(link_mode(), "PHONE_ROUTER") && sides_n == 1);
}

static void test_passwords(void) {
    segap_why_t why;
    segap_login_t l;
    fresh();                                    // at the setup page
    assert(segap_usb_set_login(SERIAL, "N3wpass word", &why) == ESP_OK && look().state == SEGAP_BOARD_BUSY && look().passwords == 1);
    run(60000);
    gives_again();
    assert(!rc.wrong_most && !strcmp(rc.pass, "N3wpass word") && segap_usb_login_get(SERIAL, &l) == ESP_OK && !strcmp(l.user, "boss") && !strcmp(l.pass, rc.pass));

    // usb.pair: several commands, and nothing else on the RC32 meanwhile; the uplink stays
    char *a = NULL;
    assert(segap_usb_hold(SERIAL, &why) == ESP_OK && segap_usb_hold(SERIAL, &why) == ESP_ERR_INVALID_STATE);
    assert(segap_usb_set_login(SERIAL, "N3wpass three", &why) == ESP_ERR_INVALID_STATE && segap_usb_enable_network(SERIAL, &why) == ESP_ERR_INVALID_STATE);
    assert(segap_usb_console(SERIAL, "config set {\"sys\":{\"admin_pass\":\"N3wpass two\"}}", SEGAP_ANSWER_OK, 4000, &a, &why) == ESP_OK);
    free(a);
    assert(segap_usb_login_set(SERIAL, "boss", "N3wpass two", &why) == ESP_OK);
    int polls = rc.polls;
    segap_usb_release(SERIAL, true);
    run(1000);
    assert(uplink.up && rc.polls == polls);
    run(60000);
    gives_again();
    assert(!rc.wrong_most && rc.polls > polls && segap_usb_hold(SERIAL, &why) == ESP_OK);
    link_restarts = 0;
    run(100000);                                // whoever held it forgot to let go
    assert(!link_restarts && uplink.up);        // it wasn't asked meanwhile: no reason to start its link over
    assert(segap_usb_hold(SERIAL, &why) == ESP_OK);
    segap_usb_release(SERIAL, false);

    // somebody changes it at the RC32: one wrong try, then none until there is another login
    strcpy(rc.pass, "else");
    run(3600000);
    assert(rc.wrong == 1 && strstr(look().error, "wrong RC32 password") && uplink.up && segap_usb_login_get(SERIAL, &l) == ESP_ERR_NOT_ALLOWED);
    uint32_t age = 1u << 30;                    // the server still sees the unit: its status comes over the console meanwhile
    cJSON *j = segap_usb_board_json(SERIAL, SEGAP_BOARD_STATUS, &age);
    assert(j && age <= 65000);
    cJSON_Delete(j);
    for (int i = 0; i < 20; i++) { segap_usb_login_set(SERIAL, "boss", "N3wpass no", &why); run(20000); }
    assert(rc.wrong_most == 4);
    segap_usb_login_set(SERIAL, "boss", "else", &why);
    run(17 * 60000);
    assert(!rc.wrong && !look().error[0]);
    // four wrong ones, then the server pairs it: the new password is used after the restart, not a quarter of an hour later
    for (int i = 0; i < 4; i++) { segap_usb_login_set(SERIAL, "boss", "N3wpass no", &why); run(20000); }
    assert(segap_usb_hold(SERIAL, &why) == ESP_OK && segap_usb_console(SERIAL, "config set {\"sys\":{\"admin_pass\":\"N3wpass four\"}}", SEGAP_ANSWER_OK, 4000, &a, &why) == ESP_OK);
    free(a);
    assert(segap_usb_login_set(SERIAL, "boss", "N3wpass four", &why) == ESP_OK);
    segap_usb_release(SERIAL, true);
    run(60000);
    gives_again();
    assert(!look().error[0] && !rc.wrong && rc.wrong_most == 4);
}

// A configuration that a newer firmware wrote: what it says about this board isn't "repaired"
static void test_newer(void) {
    fresh();                                    // the board doesn't answer: board and document stay as they are
    newer = rc.mute = true;
    set_link("PHONE_ROUTER", false);
    run(3600000);
    assert(!rc.sets && !strcmp(rc.mode, "lan") && !strcmp(link_mode(), "PHONE_ROUTER"));
    fresh();                                    // it takes the settings and never shows up: no way back into the document
    newer = rc.deaf = true;
    set_link("PHONE_ROUTER", false);
    run(600000);
    assert(rc.sets == 1 && !strcmp(rc.mode, "wan") && !strcmp(link_mode(), "PHONE_ROUTER"));
    restart(1);
    run(600000);
    assert(rc.sets == 1 && !strcmp(link_mode(), "PHONE_ROUTER"));
    fresh();                                    // set up by the newer one, with an address we wouldn't choose: not touched
    newer = true;
    strcpy(rc.mode, "wan"); rc.ip = net_ip(0x0A300105).addr; rc.gw = net_ip(0x0A300101).addr;
    set_link("PHONE_ROUTER", false);
    run(600000);
    assert(!rc.sets && !strcmp(link_mode(), "PHONE_ROUTER"));
    fresh();                                    // a board without a link gets none
    newer = true;
    saved_n = 0; linked_n = 0;
    cJSON_Delete(cJSON_DetachItemFromArray(cJSON_GetObjectItem(cfg, "usbLinks"), 0));
    cfg_changed();
    run(900000);
    assert(!cJSON_GetArraySize(cJSON_GetObjectItem(cfg, "usbLinks")));
    fresh();                                    // several sources: the first one whose board is there
    newer = true;
    cJSON_InsertItemInArray(cJSON_GetObjectItem(cfg, "usbLinks"), 0, cJSON_Parse("{\"id\":\"u8\",\"name\":\"Away\",\"serial\":\"0E5EA1000008\",\"mode\":\"RC32_ROUTER\",\"enabled\":true,\"internetSource\":true}"));
    cfg_changed();
    run(20000);
    assert(uplink.up && look().state == SEGAP_BOARD_READY);
}

// Commands that take longer than somebody waits: their answer is never taken for that of the next one
static esp_err_t say(const char *line, segap_answer_t kind, uint32_t ms, char **a) { segap_why_t why = { "" }; return segap_usb_console(SERIAL, line, kind, ms, a, &why); }
static void test_late_answer(void) {
    static const char set[] = "config set {\"sys\":{\"admin_pass\":\"test-pass-9\"}}";
    char *a;
    fresh();
    run(20000);
    uint32_t t0 = now_ms;
    assert(say("ping 1.1.1.1 4", SEGAP_ANSWER_TEXT, 20000, &a) == ESP_OK && strstr(a, "OK {\"sent\":4") && now_ms - t0 < 1000);      // over when it is over
    free(a);
    think = 5000;
    assert(say("ping 1.1.1.1 4", SEGAP_ANSWER_TEXT, 3000, &a) == ESP_OK && !a[0]);
    free(a);
    think = 60;
    assert(say(set, SEGAP_ANSWER_OK, 4000, &a) == ESP_OK && !strcmp(a, "saved, rebooting") && !strcmp(rc.new_pass, "test-pass-9"));
    free(a);
    run(30000);
    // it never comes: half a minute, then the console is free again
    rc.mute = true;
    assert(say("ping 1.1.1.1 4", SEGAP_ANSWER_TEXT, 1000, &a) == ESP_OK);
    free(a);
    rc.mute = false;
    t0 = now_ms;
    assert(say("status", SEGAP_ANSWER_JSON, 4000, &a) == ESP_ERR_INVALID_STATE && !a && now_ms - t0 <= 5000);
    for (int i = 0; i < 2700; i++) world(10);
    assert(say("status", SEGAP_ANSWER_JSON, 4000, &a) == ESP_OK);
    free(a);
    // the log has no last line: nothing is owed
    assert(say("log", SEGAP_ANSWER_TEXT, 3000, &a) == ESP_OK && !strcmp(a, "[1] one\n[2] two\n"));
    free(a);
    t0 = now_ms;
    assert(say("status", SEGAP_ANSWER_JSON, 4000, &a) == ESP_OK && now_ms - t0 < 500);
    free(a);
    // the board restarts: what it owed is gone with it
    rc.mute = true;
    assert(say("ping 1.1.1.1 4", SEGAP_ANSWER_TEXT, 1000, &a) == ESP_OK);
    free(a);
    rc.mute = false;
    detach(); attach(true);
    assert(say("status", SEGAP_ANSWER_JSON, 4000, &a) == ESP_OK);
    free(a);
}

static void test_safe_mode(void) {
    fresh();                                    // its network works, its settings stay
    safe_mode = SEGAP_SAFE_1;
    run(20000);
    assert(uplink.up);
    set_link("PHONE_ROUTER", false);
    run(600000);
    assert(!rc.sets && !strcmp(rc.mode, "lan") && !strcmp(link_mode(), "PHONE_ROUTER"));
    safe_mode = SEGAP_SAFE_NO;                  // and count after it
    run(60000);
    assert(rc.sets == 1 && !strcmp(rc.mode, "wan") && look().state == SEGAP_BOARD_READY);
}

int main(void) {
    setvbuf(stdout, NULL, _IONBF, 0);
    no_usb = true;                              // safe mode, and the way to the server isn't USB
    assert(segap_usb_start() == ESP_OK && !listener && !task);
    for (int i = 0; i < BOARDS; i++) { free(boards[i].talk); free(boards[i].ring); }
    free(lock);
    lock = NULL;
    no_usb = false;
    rc.nif = -1;
    cfg = cJSON_Parse("{\"usbLinks\":[]}");
    assert(segap_usb_start() == ESP_OK && listener);
    test_directions();
    test_way_back();
    test_silent_console();
    test_clash();
    test_passwords();
    test_newer();
    test_late_answer();
    test_safe_mode();
    printf("longest silence of the task: %u s\n", (unsigned)(silent_most / 1000));
    assert(silent_most < 120000);               // it is restarted after 180
    puts("usb_boards: all scenarios passed");
    return 0;
}
