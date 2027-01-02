// The world around the boards' code, for test_usb_boards.c: tasks that take turns, a clock that moves while all of them wait, HaLow boards
// with HaLowRouter's answers (rc32-*.json, xiao-*.json), and the rest of SegAP.
#pragma once
#include <assert.h>
#include <net/if.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ucontext.h>
#include <sanitizer/common_interface_defs.h>
#include "usb_boards.c"
#include "esp_http_client.h"
#include "nvs.h"
#include "fake_boards/plans.h"

#define STEP 20
static uint32_t now_ms = 0xFFFF0000u;       // the clock wraps after a minute
uint32_t usb_ms(void) { return now_ms; }
void usb_wipe(void *p, size_t n) { memset(p, 0, n); }

// ---------------------------------------------------------------- tasks

typedef struct { ucontext_t c; char *stack; void *fake; void (*fn)(void *); void *arg; bool notified, waits; uint32_t until; } co_t;
#define STACK (256 * 1024)
static co_t co[8];
static int n_co = 1, cur_co;        // 0: the test itself
static size_t main_size;
static void world(void);
struct sem { bool taken; };
static struct sem *first_lock;

static void jump(int to) {
    co_t *from = &co[cur_co], *t = &co[to];
    cur_co = to;
    const void *bottom; size_t size;
    __sanitizer_start_switch_fiber(&from->fake, to ? t->stack : co[0].stack, to ? STACK : main_size);
    swapcontext(&from->c, &t->c);
    __sanitizer_finish_switch_fiber(from->fake, &bottom, &size);
}
static void co_main(void) {
    const void *bottom; size_t size;
    __sanitizer_finish_switch_fiber(NULL, &bottom, &size);
    if (!co[0].stack) { co[0].stack = (char *)bottom; main_size = size; }
    co[cur_co].fn(co[cur_co].arg);
    abort();
}
// Everybody else runs until he waits, too; then the clock moves. The short lock is never held meanwhile.
static void yield(void) {
    assert(!first_lock || !first_lock->taken);
    if (cur_co) { jump(0); return; }
    for (int i = 1; i < n_co; i++) if (!co[i].waits || co[i].notified || (int32_t)(now_ms - co[i].until) >= 0) jump(i);
    now_ms += STEP;
    world();
}
void vTaskDelay(uint32_t ms) { for (uint32_t t0 = now_ms; now_ms - t0 < ms;) yield(); }
static void run(uint32_t ms) { vTaskDelay(ms); }

SemaphoreHandle_t xSemaphoreCreateMutex(void) { struct sem *s = calloc(1, sizeof *s); if (!first_lock) first_lock = s; return s; }
BaseType_t xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms) {
    for (uint32_t t0 = now_ms; s->taken; yield()) { assert(s != first_lock); if (now_ms - t0 >= ms) return 0; }
    s->taken = true;
    return pdTRUE;
}
void xSemaphoreGive(SemaphoreHandle_t s) { assert(s->taken); s->taken = false; }
void xTaskNotifyGive(TaskHandle_t t) { ((co_t *)t)->notified = true; }
uint32_t ulTaskNotifyTake(int clear, uint32_t ms) {
    (void)clear;
    co_t *me = &co[cur_co];
    me->until = now_ms + ms;
    me->waits = true;
    do yield(); while (!me->notified && (int32_t)(now_ms - me->until) < 0);
    me->waits = me->notified = false;
    return 1;
}
BaseType_t xTaskCreateWithCaps(void (*fn)(void *), const char *n, uint32_t s, void *a, int p, TaskHandle_t *out, int c) {
    (void)n; (void)s; (void)p; (void)c;
    co_t *t = &co[n_co++];
    assert(n_co <= 8);
    t->fn = fn; t->arg = a; t->stack = malloc(STACK);
    getcontext(&t->c);
    t->c.uc_stack.ss_sp = t->stack; t->c.uc_stack.ss_size = STACK;
    makecontext(&t->c, co_main, 0);
    *out = t;
    return pdPASS;
}

struct ring { char d[65536]; size_t n; };
StreamBufferHandle_t xStreamBufferCreateStatic(size_t size, size_t t, uint8_t *mem, StaticStreamBuffer_t *h) { (void)size; (void)t; (void)h; free(mem); return calloc(1, sizeof(struct ring)); }
size_t xStreamBufferSend(StreamBufferHandle_t r, const void *d, size_t n, uint32_t ms) { (void)ms; if (n > sizeof r->d - r->n) n = sizeof r->d - r->n; memcpy(r->d + r->n, d, n); r->n += n; return n; }
size_t xStreamBufferReceive(StreamBufferHandle_t r, void *d, size_t n, uint32_t ms) {
    for (uint32_t t0 = now_ms; !r->n && now_ms - t0 < ms;) yield();
    if (n > r->n) n = r->n;
    memcpy(d, r->d, n);
    memmove(r->d, r->d + n, r->n -= n);
    return n;
}

// ---------------------------------------------------------------- boards

typedef struct {
    char serial[13], version[6];
    cJSON *status, *channels;       // as its firmware tells them
    cJSON *saved, *runs, *before;   // settings: in its flash, in use, what a change that waits for its confirm replaced
    uint32_t rev, before_rev;
    uint32_t confirm_ms, confirm_at;    // the time runs from the start with the new settings; 0 = none
    bool plugged, on_usb;           // on_usb: shows itself now
    uint32_t id, boot_ms, leave_at, stub_at, back_at, link_at;
    int nif;
    bool mute, deaf, no_show, lost; // its console says nothing; its web server doesn't answer; never there as our client; its next answer to a change is lost
    bool sticks, stuck;             // its next command finds its console stuck: nothing goes in or out until USB starts anew, and the bus shows no fault
    bool console;                   // claimed
    char *say; uint32_t say_at;
    int wrong, wrong_most; uint32_t wrong_at;
    int restarts, posts, sets, refused, polls, exports, positions, channels_asked;
    uint32_t polled_ms, gap_ms;     // of its status: the longest time between two
    double lat;
    const char *clients;            // its GET /api/clients
} rc_t;
static rc_t rcs[6];
static int n_rc;
static uint32_t ids;
static struct { usb_fixed_t fixed; bool up; uint32_t up_ms; } nif[USB_NIFS];
static esp_netif_t netifs[USB_NIFS];
static bool port_full;              // no channel left for a console
static const uint8_t field[6] = { 0x0E, 0x5E, 0xA1, 0, 0, 0x77 };      // the access point of the network "Field", with internet

static void set_at(cJSON *j, const char *path, cJSON *v) {
    char t[80], *dot;
    strcpy(t, path);
    char *p = t;
    while ((dot = strchr(p, '.'))) { *dot = 0; cJSON *n = cJSON_GetObjectItem(j, p); j = n ? n : cJSON_AddObjectToObject(j, p); p = dot + 1; }
    cJSON_DeleteItemFromObject(j, p);
    cJSON_AddItemToObject(j, p, v);
}
static void set_text(cJSON *j, const char *path, const char *v) { set_at(j, path, cJSON_CreateString(v)); }
static void rev_text(uint32_t rev, char out[17]) { snprintf(out, 17, "%016x", (unsigned)rev); }
static uint32_t ip_at(const cJSON *j, const char *path) { return esp_netif_htonl(board_ip4(text(j, path))); }

static rc_t *new_rc(const char *board, const char *version, const char *serial) {
    rc_t *r = &rcs[n_rc++];
    memset(r, 0, sizeof *r);
    cJSON *f = fixture(board, version);
    strcpy(r->serial, serial);
    strcpy(r->version, version);
    r->status = cJSON_DetachItemFromObject(f, "status");
    r->channels = cJSON_DetachItemFromObject(f, "channels");
    r->runs = cJSON_DetachItemFromObject(f, "config");
    cJSON_Delete(f);
    set_at(r->status, "eth.link", cJSON_CreateFalse());
    set_text(r->runs, "usb.mode", "lan");
    char ip[16];
    const int third = 170 + atoi(serial + 8) % 50;
    for (int i = 0; i < 3; i++) { snprintf(ip, sizeof ip, "192.168.%d.%d", third, i ? i * 99 + 1 : 1); set_text(r->runs, i == 2 ? "usb.lan.dhcp_end" : i ? "usb.lan.dhcp_start" : "usb.lan.ip", ip); }
    r->saved = cJSON_Duplicate(r->runs, true);
    r->rev = 100;
    r->nif = -1;
    r->clients = "{\"units\":[],\"devices\":[]}";
    return r;
}

static bool joined(const rc_t *r) {     // its HaLow client, to "Field"
    const cJSON *b = at(r->runs, "halow.bases"), *x;
    if (strcmp(text(r->runs, "halow.mode"), "sta") || strcmp(text(r->runs, "halow.ssid"), "Field") || strcmp(text(r->runs, "halow.pass"), "field-pass") || now_ms - r->boot_ms < 12000) return false;
    if (!cJSON_IsTrue(at(r->runs, "halow.bases_only"))) return true;
    cJSON_ArrayForEach(x, b) { uint8_t m[6]; if (board_mac(x->valuestring, m) && !memcmp(m, field, 6)) return true; }
    return false;
}
static void link_down(rc_t *r) { if (r->nif >= 0) nif[r->nif].up = false; }
static void show(rc_t *r, bool whole) {
    usb_dev_info_t i = { .kind = USB_IS_BOARD, .console = true, .net = whole && strcmp(text(r->runs, "usb.mode"), "off") != 0 };
    strcpy(i.serial, r->serial);
    strcpy(i.where, "hub 1");
    r->id = ++ids;
    r->on_usb = true;
    r->nif = -1;
    r->link_at = 0;
    r->console = r->stuck = false;
    if (whole) r->boot_ms = now_ms;
    board_attached(r->id, &i);
}
static void hide(rc_t *r) {
    if (!r->on_usb) return;
    link_down(r);
    uint32_t id = r->id;
    r->id = 0; r->nif = -1; r->on_usb = false; r->say_at = 0;
    board_detached(id);
}
static void plug(rc_t *r) {             // it gets its power from there: a start
    r->plugged = true;
    cJSON_Delete(r->runs); r->runs = cJSON_Duplicate(r->saved, true);
    if (r->confirm_ms) r->confirm_at = (now_ms + r->confirm_ms) | 1;
    show(r, true);
}
static void unplug(rc_t *r) { r->plugged = false; r->leave_at = r->stub_at = r->back_at = 0; hide(r); }
static void restart(rc_t *r, uint32_t in) { if (!r->leave_at) { r->leave_at = (now_ms + in) | 1; r->restarts++; } }

static void save(rc_t *r, cJSON *config, uint32_t confirm_s) {
    if (confirm_s) { cJSON_Delete(r->before); r->before = r->saved; r->before_rev = r->rev; r->confirm_ms = confirm_s * 1000; r->confirm_at = 0; }
    else cJSON_Delete(r->saved);
    r->saved = config;
    static uint32_t revs = 1000;
    if (revs < r->rev) revs = r->rev;       // never the one before
    r->rev = ++revs;
}
static void go_back(rc_t *r) {
    cJSON_Delete(r->saved);
    r->saved = r->before; r->before = NULL;
    r->rev = r->before_rev; r->confirm_ms = 0;
}

static void world_one(rc_t *r) {
#define DUE(t) ((t) && (int32_t)(now_ms - (t)) >= 0)
    if (DUE(r->say_at)) { r->say_at = 0; if (r->id) board_printed(r->id, (uint8_t *)r->say, strlen(r->say)); free(r->say); r->say = NULL; }
    if (DUE(r->leave_at)) {
        r->leave_at = 0;
        hide(r);
        cJSON_Delete(r->runs); r->runs = cJSON_Duplicate(r->saved, true);
        r->wrong = 0;
        r->stub_at = (now_ms + 2000) | 1; r->back_at = (now_ms + 9000) | 1;
        if (r->confirm_ms) r->confirm_at = (now_ms + 9000 + r->confirm_ms) | 1;
    }
    if (DUE(r->stub_at)) { r->stub_at = 0; if (r->plugged) show(r, false); }
    if (DUE(r->back_at)) { r->back_at = 0; if (r->plugged) { hide(r); show(r, true); } else r->boot_ms = now_ms; }
    if (r->confirm_ms && DUE(r->confirm_at)) { go_back(r); restart(r, 1500); }
    if (DUE(r->link_at)) { r->link_at = 0; if (r->id && r->nif >= 0) { nif[r->nif].up = true; nif[r->nif].up_ms = now_ms; board_net(r->id, true, NULL); } }
}
static void world(void) { for (int i = 0; i < n_rc; i++) world_one(&rcs[i]); }

// The firmware's rules that matter here (fake_boards/against.mjs asks the real ones).
static const char *valid(const rc_t *r, const cJSON *c) {
    const bool xiao = !strcmp(text(r->status, "sys.board"), "xiao");
    const char *hm = text(c, "halow.mode"), *um = text(c, "usb.mode"), *wm = text(c, "wifi.mode");
    if (xiao && (strcmp(hm, "off") && strcmp(hm, "sta"))) return "This firmware's HaLow backend (Morse) supports only Disabled or Client / station";
    if (xiao && !strcmp(um, "wan")) return "USB uplink needs the Heltec HaLow backend";
    const int ups = !strcmp(um, "wan") + !strcmp(hm, "sta") + !strcmp(hm, "mesh_point") + !strcmp(wm, "sta") + !strcmp(text(c, "eth.mode"), "wan");
    if (ups > 1 && !cJSON_IsTrue(at(c, "sys.dns_proxy"))) return "Several uplinks need the DNS proxy (sys.dns_proxy)";
    if (!strcmp(wm, "ap") && (!text(c, "wifi.ap_ssid")[0] || (text(c, "wifi.ap_pass")[0] && strlen(text(c, "wifi.ap_pass")) < 8))) return "Wi-Fi AP password must be 8-63 characters (or empty for open)";
    if (strcmp(hm, "off") && strcmp(hm, "sta")) {
        const cJSON *x;
        bool found = false;
        cJSON_ArrayForEach(x, at(at(r->channels, text(c, "halow.region")), "channels")) found |= at(x, "ch")->valueint == at(c, "halow.channel")->valueint && at(x, "bw")->valueint == at(c, "halow.bw")->valueint;
        if (!found) return "HaLow channel does not exist in this region";
    }
    return NULL;
}

static cJSON *masked(const cJSON *c) {
    static const char *const keys[] = { "sys.admin_pass", "wifi.ap_pass", "wifi.sta_pass", "halow.pass" };
    cJSON *o = cJSON_Duplicate(c, true);
    for (int i = 0; i < 4; i++) { char t[40]; snprintf(t, sizeof t, "%s_set", keys[i]); if (i) set_at(o, t, cJSON_CreateBool(text(c, keys[i])[0] != 0)); set_text(o, keys[i], ""); }
    return o;
}
static cJSON *status_of(const rc_t *r) {
    cJSON *s = cJSON_Duplicate(r->status, true);
    char rev[17];
    rev_text(r->rev, rev);
    set_text(s, "sys.rev", rev);
    set_at(s, "sys.restart_pending", cJSON_CreateBool(!cJSON_Compare(r->saved, r->runs, true)));
    set_at(s, "sys.default_pass", cJSON_CreateBool(!strcmp(text(r->runs, "sys.admin_pass"), "admin")));
    if (r->confirm_ms) { set_at(s, "sys.config_pending", cJSON_CreateObject()); set_text(s, "sys.config_pending.rev", rev); rev_text(r->before_rev, rev); set_text(s, "sys.config_pending.prev_rev", rev); }
    set_text(s, "usb.mode", text(r->runs, "usb.mode"));
    const char *hm = text(r->runs, "halow.mode"), *wm = text(r->runs, "wifi.mode");
    char mac[18];
    snprintf(mac, sizeof mac, "%.2s:%.2s:%.2s:%.2s:%.2s:%.2s", r->serial, r->serial + 2, r->serial + 4, r->serial + 6, r->serial + 8, r->serial + 10);
    cJSON *h = cJSON_CreateObject(), *w = cJSON_CreateObject();
    set_text(w, "mode", wm);
    if (!strcmp(wm, "ap")) { set_text(w, "ap_mac", mac); set_at(w, "ap_channel", cJSON_Duplicate(at(r->runs, "wifi.ap_channel"), true)); set_at(w, "clients", cJSON_Parse("[{},{}]")); }
    set_text(h, "mode", hm);
    set_at(h, "started", cJSON_CreateBool(strcmp(hm, "off") != 0));
    if (!strcmp(hm, "ap") || !strcmp(hm, "mesh_gw")) { set_text(h, "bssid", mac); set_at(h, "channel", cJSON_Duplicate(at(r->runs, "halow.channel"), true)); set_at(h, "clients", cJSON_Parse("[{}]")); }
    if (!strcmp(hm, "sta")) { set_at(h, "connected", cJSON_CreateBool(joined(r))); if (joined(r)) { set_text(h, "bssid", "0E:5E:A1:00:00:77"); set_at(h, "freq_khz", cJSON_CreateNumber(926000)); set_at(h, "bw", cJSON_CreateNumber(4)); } }
    set_at(s, "wifi", w); set_at(s, "halow", h);
    return s;
}

static char *config_set(rc_t *r, const char *json, uint32_t confirm_s, int *code) {
    cJSON *j = cJSON_Parse(json), *n = cJSON_Duplicate(r->saved, true);
    assert(j);
    merge(n, j);
    cJSON_Delete(j);
    const char *e = valid(r, n);
    char *t = malloc(200);
    if (e) { cJSON_Delete(n); *code = 400; snprintf(t, 200, "{\"ok\":false,\"error\":\"%s\"}", e); r->refused++; return t; }
    save(r, n, confirm_s);
    restart(r, 1500);
    *code = 200;
    char rev[17];
    rev_text(r->rev, rev);
    snprintf(t, 200, "{\"ok\":true,\"reboot\":true,\"live\":false,\"rev\":\"%s\"}", rev);
    return t;
}

// ---------------------------------------------------------------- USB

static rc_t *rc_of(uint32_t id) { for (int i = 0; id && i < n_rc; i++) if (rcs[i].id == id) return &rcs[i]; return NULL; }
usb_counters_t usb_count;
esp_err_t usb_dev_start(void) { return ESP_OK; }
bool usb_dev_problem(char *o, size_t n) { (void)n; o[0] = 0; return false; }
static int replugs, link_restarts;
void usb_dev_console(uint32_t id, bool open) {
    rc_t *r = rc_of(id);
    if (!r || (open && port_full)) return;
    r->console = open;
    board_console(id, open);
}
static uint32_t think = 60;         // ms until a console answers
static void say(rc_t *r, char *t) {
    if (r->say_at) {                // it runs one command after the other: this one's answer comes behind the one before
        r->say = realloc(r->say, strlen(r->say) + strlen(t) + 1);
        strcat(r->say, t);
        free(t);
        return;
    }
    r->say = t;
    r->say_at = (now_ms + think) | 1;
}
static char *print(cJSON *j) { char *t = cJSON_PrintUnformatted(j); cJSON_Delete(j); return t; }
static char *line_of(char *json) { char *t = malloc(strlen(json) + 60); sprintf(t, "[12] usb: something\r\n%s\r\n", json); free(json); return t; }
esp_err_t usb_dev_say(uint32_t id, char *t, size_t n) {
    rc_t *r = rc_of(id);
    if (!r) { free(t); return ESP_ERR_NOT_FOUND; }
    assert(r->console && t[0] == '\n' && t[n - 1] == '\n');
    t[n - 1] = 0;
    const char *line = t + 1;
    if (r->sticks) { r->sticks = false; r->stuck = true; }
    if (r->mute || r->stuck) { free(t); return ESP_OK; }
    if (!strcmp(line, "status")) say(r, line_of(print(status_of(r))));
    else if (!strcmp(line, "config")) say(r, line_of(print(masked(r->runs))));
    else if (!strcmp(line, "config export")) { r->exports++; say(r, line_of(cJSON_PrintUnformatted(r->runs))); }
    else if (!strcmp(line, "reboot")) restart(r, 100);
    else if (!strncmp(line, "ping ", 5)) say(r, strdup("[13] usb: something\r\nOK {\"sent\":4,\"received\":4}\r\n"));
    else if (!strcmp(line, "gps diag")) say(r, strdup("pin 4: no data\r\npin 5: no data\r\n"));      // 1.11.0: no line with OK
    else if (!strcmp(line, "log")) say(r, strdup("[1] one\r\n[2] two\r\n"));
    else {
        assert(!strncmp(line, "config set ", 11));
        int code = 0;
        r->sets++;
        if (r->confirm_ms) say(r, strdup("ERR a config change waits for its confirm\r\n"));
        else {
            char *a = config_set(r, line + 11, 0, &code), *o = malloc(200);
            if (code == 200) strcpy(o, "OK saved, rebooting\r\n"); else { cJSON *j = cJSON_Parse(a); snprintf(o, 200, "ERR %s\r\n", text(j, "error")); cJSON_Delete(j); }
            free(a);
            say(r, o);
        }
    }
    free(t);
    return ESP_OK;
}
void usb_dev_net(uint32_t id, int n) {
    rc_t *r = rc_of(id);
    if (!r || n == r->nif) return;
    if (r->nif >= 0) { link_down(r); board_net(id, false, NULL); }
    r->nif = n;
    r->link_at = n >= 0 ? (now_ms + 300) | 1 : 0;
}
void usb_dev_net_restart(uint32_t id) {
    rc_t *r = rc_of(id);
    link_restarts++;
    if (!r || r->nif < 0) return;
    link_down(r);
    board_net(id, false, NULL);
    r->link_at = (now_ms + 300) | 1;
}
void usb_dev_replug(uint32_t id) { rc_t *r = rc_of(id); replugs++; if (r) { hide(r); show(r, true); } }

esp_err_t usb_nif_start(void) { return ESP_OK; }
esp_netif_t *usb_nif(int i) { return i >= 0 && i < USB_NIFS ? &netifs[i] : NULL; }
bool usb_nif_fixed(int i, const usb_fixed_t *f) {
    usb_fixed_t next = f ? *f : (usb_fixed_t){ 0 };
    bool other = memcmp(&next, &nif[i].fixed, sizeof next) != 0;
    nif[i].fixed = next;
    return other;
}
static rc_t *rc_on(int i) { for (int k = 0; k < n_rc; k++) if (rcs[k].id && rcs[k].nif == i && nif[i].up) return &rcs[k]; return NULL; }
static bool is_client(int i) {
    const rc_t *r = rc_on(i);
    return r && !r->no_show && nif[i].fixed.ip.addr && !strcmp(text(r->runs, "usb.mode"), "wan") && ip_at(r->runs, "wan.ifs.usb.ip") == nif[i].fixed.peer.addr && ip_at(r->runs, "wan.ifs.usb.gw") == nif[i].fixed.ip.addr;
}
bool usb_nif_lease(int i, usb_lease_t *o) {
    memset(o, 0, sizeof *o);
    const rc_t *r = rc_on(i);
    if (!r) return false;
    if (nif[i].fixed.ip.addr) { *o = (usb_lease_t){ nif[i].fixed.ip, nif[i].fixed.mask, nif[i].fixed.peer, nif[i].fixed.peer }; return true; }
    if (strcmp(text(r->runs, "usb.mode"), "lan") || now_ms - nif[i].up_ms < 1000) return false;
    const esp_ip4_addr_t gw = { ip_at(r->runs, "usb.lan.ip") };
    *o = (usb_lease_t){ { gw.addr + (99u << 24) }, ip4(255, 255, 255, 0), gw, gw };
    return true;
}
uint32_t usb_nif_peer_ms(int i) { return is_client(i) ? 10 : UINT32_MAX; }
void usb_nif_ask_peer(int i) { (void)i; }

// ---------------------------------------------------------------- HTTP

struct http { char path[120], user[200], *body, *answer; size_t sent, read; int code, timeout, nif; bool post, asked_with; };
static int nif_index(const char *name) { return atoi(name + 2); }
esp_err_t esp_netif_get_netif_impl_name(esp_netif_t *n, char *name) { sprintf(name, "us%d", (int)(n - netifs)); return ESP_OK; }
esp_http_client_handle_t esp_http_client_init(const esp_http_client_config_t *c) {
    struct http *h = calloc(1, sizeof *h);
    const char *p = strchr(c->url + 7, '/');
    snprintf(h->path, sizeof h->path, "%s", p);
    h->post = c->method == HTTP_METHOD_POST;
    h->timeout = c->timeout_ms;
    h->nif = nif_index(c->if_name->ifr_name);
    return h;
}
esp_err_t esp_http_client_set_header(esp_http_client_handle_t h, const char *k, const char *v) {
    if (!strcmp(k, "Authorization")) { assert(!strncmp(v, "Basic ", 6)); strcpy(h->user, v + 6); }
    if (!strcmp(k, "X-Requested-With")) h->asked_with = true;
    return ESP_OK;
}
esp_err_t esp_http_client_open(esp_http_client_handle_t h, int len) {
    run(40);
    usb_lease_t x;
    const rc_t *r = rc_on(h->nif);
    if (!r || r->deaf || !usb_nif_lease(h->nif, &x) || (nif[h->nif].fixed.ip.addr && !is_client(h->nif))) { run((uint32_t)h->timeout); return ESP_FAIL; }
    h->body = calloc(1, (size_t)len + 1);
    return ESP_OK;
}
int esp_http_client_write(esp_http_client_handle_t h, const char *d, int n) { memcpy(h->body + h->sent, d, (size_t)n); h->sent += (size_t)n; return n; }

static const char *arg(const char *path, const char *key, char out[40]) {
    char t[40];
    snprintf(t, sizeof t, "%s=", key);
    const char *p = strstr(path, t);
    out[0] = 0;
    if (p) { p += strlen(t); size_t n = strcspn(p, "&"); memcpy(out, p, n); out[n] = 0; }
    return out;
}
static char *page(rc_t *r, struct http *h) {
    char x[40], rev[17];
    const char *p = h->path;
    rev_text(r->rev, rev);
    h->code = 200;
    if (!strcmp(p, "/api/status")) {
        if (r->polls++ && now_ms - r->polled_ms > r->gap_ms) r->gap_ms = now_ms - r->polled_ms;
        r->polled_ms = now_ms;
        return print(status_of(r));
    }
    if (!strncmp(p, "/api/clients", 12)) return strdup(r->clients);
    if (!strncmp(p, "/api/config", 11) && !h->post) { cJSON *c = strstr(p, "export=1") ? cJSON_Duplicate(r->runs, true) : masked(r->runs); set_text(c, "rev", rev); return print(c); }
    if (!strncmp(p, "/api/channels", 13)) {
        r->channels_asked++;
        const cJSON *l = at(r->channels, arg(p, "region", x));
        if (!l) { h->code = 500; return strdup("{\"error\":\"busy\"}"); }
        return cJSON_PrintUnformatted(l);
    }
    if (!h->post) { h->code = 404; return strdup("not found"); }
    assert(h->asked_with);
    if (!strncmp(p, "/api/config/confirm", 19)) {
        if (!r->confirm_ms || strcmp(arg(p, "rev", x), rev)) { h->code = 409; return strdup("{\"ok\":false,\"error\":\"nothing with that rev waits\"}"); }
        r->confirm_ms = 0; cJSON_Delete(r->before); r->before = NULL;
        return strdup("{\"ok\":true}");
    }
    if (!strcmp(p, "/api/config/revert")) { if (!r->confirm_ms) { h->code = 409; return strdup("{}"); } go_back(r); restart(r, 1500); return strdup("{\"ok\":true,\"reboot\":true}"); }
    if (!strncmp(p, "/api/config?", 12)) {
        if (r->confirm_ms) { h->code = 409; return strdup("{\"ok\":false,\"error\":\"pending_confirm\",\"msg\":\"x\"}"); }
        if (strcmp(arg(p, "if_rev", x), rev)) { h->code = 409; return strdup("{\"ok\":false,\"error\":\"conflict\"}"); }
        r->posts++;
        const int s = atoi(arg(p, "confirm_s", x));
        assert(s >= 60 && s <= 900);
        char *a = config_set(r, h->body, (uint32_t)s, &h->code);
        if (r->lost) { r->lost = false; h->code = 0; }
        return a;
    }
    if (!strcmp(p, "/api/gps/position")) { cJSON *j = cJSON_Parse(h->body); r->positions++; r->lat = at(j, "lat") ? at(j, "lat")->valuedouble : 0; cJSON_Delete(j); return strdup("{\"ok\":true}"); }
    if (!strcmp(p, "/api/reboot")) { restart(r, 1000); return strdup("{\"ok\":true}"); }
    h->code = 404;
    return strdup("not found");
}
int64_t esp_http_client_fetch_headers(esp_http_client_handle_t h) {
    rc_t *r = rc_on(h->nif);
    if (!r) return -1;
    if (now_ms - r->wrong_at > 900000) r->wrong = 0;            // 15 quiet minutes
    char login[200];
    snprintf(login, sizeof login, "%s:%s", text(r->runs, "sys.admin_user"), text(r->runs, "sys.admin_pass"));
    if (r->wrong >= 5) { r->wrong_at = now_ms; h->code = 429; h->answer = strdup("{\"error\":\"too many failed logins\"}"); }
    else if (strcmp(h->user, login)) { r->wrong_at = now_ms; if (++r->wrong > r->wrong_most) r->wrong_most = r->wrong; h->code = 401; h->answer = strdup(""); }
    else { r->wrong = 0; h->answer = page(r, h); }
    return h->code ? 0 : -1;
}
int esp_http_client_get_status_code(esp_http_client_handle_t h) { return h->code; }
int esp_http_client_read(esp_http_client_handle_t h, char *d, int n) {
    size_t left = strlen(h->answer) - h->read;
    if ((size_t)n > left) n = (int)left;
    memcpy(d, h->answer + h->read, (size_t)n);
    h->read += (size_t)n;
    return n;
}
bool esp_http_client_is_complete_data_received(esp_http_client_handle_t h) { return h->read == strlen(h->answer); }
esp_err_t esp_http_client_close(esp_http_client_handle_t h) { (void)h; return ESP_OK; }
esp_err_t esp_http_client_cleanup(esp_http_client_handle_t h) { free(h->body); free(h->answer); free(h); return ESP_OK; }

// ---------------------------------------------------------------- the rest of SegAP

static segap_plan_t cur;            // the plan in force
static segap_event_fn listener;
static uint32_t step_done;
static bool trial_fw, hotspot_on = true, cfg_trial, clash_link, clash_behind;
static segap_safe_t safe_mode;
static struct { char name[SEGAP_NAME], label[49], problem[96]; bool up; uint32_t up_ms; } ups[USB_NIFS];
static bool wifi_up;                // the other uplink
static segap_side_t sides[4];
static size_t n_sides;
static uint32_t sides_number;
static struct { char on[SEGAP_NAME], problem[120]; bool up; uint8_t ch, clients; } notes[SEGAP_SEGS];
static struct { char key[16]; uint8_t d[700]; size_t n; } nvs[24];
static struct { char name[16], value[200]; } secrets[12];
static segap_location_t here;
static bool have_here;
static uint32_t dice = 1;

uint32_t esp_random(void) { return dice = dice * 1103515245u + 12345u, dice >> 8; }
const segap_board_t *segap_board(void) { static const segap_board_t b = { .usb_host = true }; return &b; }
segap_safe_t segap_safe_mode(void) { return safe_mode; }
bool segap_safe_allows(const char *part) { return !safe_mode || !strcmp(part, "usb") || !strcmp(part, "usb:u1"); }
int segap_watch_add(const char *t, uint32_t s) { (void)t; (void)s; return 0; }
void segap_alive(int n) { (void)n; }
esp_err_t segap_on_reset(const char *s) { assert(!strcmp(s, "segap_usb")); return ESP_OK; }
void segap_cfg_follower(segap_step_t s) { assert(s == SEGAP_STEP_BOARDS); }
uint32_t segap_cfg_steps(void) { return step_done == cur.number ? 0 : SEGAP_STEP_BOARDS; }
void segap_cfg_step_done(segap_step_t s, uint32_t n) { assert(s == SEGAP_STEP_BOARDS && n <= cur.number); step_done = n; }
void segap_update_status(segap_update_status_t *o) { memset(o, 0, sizeof *o); o->trial = trial_fw; }
void segap_ability_board_set(const segap_ability_board_t *b) { assert(b->kind[0] && b->client); }
bool segap_location(segap_location_t *o) { *o = here; return have_here; }
void segap_log(esp_log_level_t l, const char *tag, const char *f, ...) {
    va_list a;
    char t[400];
    va_start(a, f);
    vsnprintf(t, sizeof t, f, a);
    va_end(a);
    (void)l; (void)tag;
    assert(!strstr(t, "pass-") && !strstr(t, "field-pass") && !strstr(t, "N3wpass"));
    if (getenv("SHOW")) printf("%8.1f %s\n", (now_ms - 0xFFFF0000u) / 1000.0, t);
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
esp_err_t segap_flash_run(esp_err_t (*fn)(void *), void *arg) { assert(!first_lock->taken); return fn(arg); }
const char *esp_err_to_name(esp_err_t e) { (void)e; return "?"; }

static int secret_at(const char *n) { int free_one = -1; for (int i = 0; i < 12; i++) { if (!strcmp(secrets[i].name, n)) return i; if (!secrets[i].name[0]) free_one = i; } return free_one; }
esp_err_t segap_secret_set(const char *n, const char *v) {
    assert(strlen(n) < 16 && !first_lock->taken);
    const int i = secret_at(n);
    assert(i >= 0);
    if (!v || !v[0]) { secrets[i].name[0] = 0; return ESP_OK; }
    strcpy(secrets[i].name, n); strcpy(secrets[i].value, v);
    return ESP_OK;
}
esp_err_t segap_secret_get(const char *n, char *b, size_t s) { const int i = secret_at(n); if (i < 0 || strcmp(secrets[i].name, n)) return ESP_ERR_NOT_FOUND; assert(strlen(secrets[i].value) < s); strcpy(b, secrets[i].value); return ESP_OK; }
esp_err_t nvs_open(const char *s, int m, nvs_handle_t *h) { assert(!strcmp(s, "segap_usb")); (void)m; *h = 1; return ESP_OK; }
void nvs_close(nvs_handle_t h) { (void)h; }
esp_err_t nvs_commit(nvs_handle_t h) { (void)h; return ESP_OK; }
static int nvs_writes;
esp_err_t nvs_get_blob(nvs_handle_t h, const char *k, void *o, size_t *n) {
    (void)h;
    for (int i = 0; i < 24; i++) if (!strcmp(nvs[i].key, k)) { if (nvs[i].n > *n) return ESP_ERR_INVALID_SIZE; memcpy(o, nvs[i].d, *n = nvs[i].n); return ESP_OK; }
    return ESP_ERR_NOT_FOUND;
}
esp_err_t nvs_set_blob(nvs_handle_t h, const char *k, const void *in, size_t n) {
    (void)h;
    nvs_writes++;
    int at = -1;
    for (int i = 0; i < 24; i++) if (!strcmp(nvs[i].key, k) || (at < 0 && !nvs[i].key[0])) at = i;
    assert(at >= 0 && n <= sizeof nvs[0].d && strlen(k) < 16);
    strcpy(nvs[at].key, k); memcpy(nvs[at].d, in, nvs[at].n = n);
    return ESP_OK;
}

segap_plan_t *segap_plan_get(void) { segap_plan_t *p = malloc(sizeof *p); *p = cur; return p; }
void segap_plan_free(segap_plan_t *p) { free(p); }
static void changed(void) { cur.number++; segap_event_info_t e = { .id = SEGAP_EVENT_CONFIG, .flags = SEGAP_CFG_USB }; listener(&e, NULL); }
esp_err_t segap_cfg_edit(segap_cfg_edit_fn fn, void *a, segap_by_t by, segap_cfg_result_t *res) {
    assert(by == SEGAP_BY_BOARD && !first_lock->taken);
    memset(res, 0, sizeof *res);
    if (cfg_trial) return ESP_ERR_INVALID_STATE;
    cJSON *d = cJSON_CreateObject(), *l = cJSON_AddArrayToObject(d, "usbLinks");
    for (int i = 0; i < cur.n_link; i++) { cJSON *x = cJSON_CreateObject(); cJSON_AddStringToObject(x, "id", cur.link[i].id); cJSON_AddStringToObject(x, "serial", cur.link[i].serial); cJSON_AddItemToArray(l, x); }
    segap_why_t why = { "" };
    esp_err_t e = fn(d, a, &why);
    if (e == ESP_OK && cJSON_GetArraySize(l) > cur.n_link) {
        const cJSON *x = cJSON_GetArrayItem(l, cur.n_link);
        add_link(&cur, text(x, "serial"), text(x, "name"), true, cJSON_IsTrue(at(x, "internetSource")));
        changed();
    } else if (e != ESP_OK) { res->problems = cJSON_CreateArray(); cJSON_AddItemToArray(res->problems, cJSON_CreateString(why.text)); }
    cJSON_Delete(d);
    return e;
}

bool segap_net_clash(esp_ip4_addr_t ip, esp_ip4_addr_t mask, const esp_netif_t *own, segap_why_t *why) {
    (void)mask; (void)own;
    if (!(clash_link && (ip.addr & 0xFFFF) == (10 | 48 << 8)) && !(clash_behind && (ip.addr & 0xFFFFFF) == (192 | 168 << 8 | 9 << 16))) return false;
    segap_fail(why, ESP_FAIL, "The addresses are also those of the Wi-Fi uplink");
    return true;
}
static uint32_t blocked_ip[32];
static size_t n_blocked_ip;
void segap_net_blocked(const esp_ip4_addr_t *l, size_t n) { n_blocked_ip = n; for (size_t i = 0; i < n; i++) blocked_ip[i] = l[i].addr; }
void segap_net_sides(const segap_side_t *l, size_t n, uint32_t number) { memcpy(sides, l, n * sizeof *l); n_sides = n; sides_number = number; }
static int ups_at(const esp_netif_t *i) { return (int)(i - netifs); }
esp_err_t segap_net_uplink_add(const char *n, const char *label, esp_netif_t *i) {
    for (int k = 0; k < USB_NIFS; k++) assert(k == ups_at(i) || strcmp(ups[k].name, n));        // never the same name twice
    strcpy(ups[ups_at(i)].name, n); strcpy(ups[ups_at(i)].label, label);
    return ESP_OK;
}
void segap_net_uplink_remove(esp_netif_t *i) { memset(&ups[ups_at(i)], 0, sizeof ups[0]); }
void segap_net_uplink_update(esp_netif_t *i, bool up, const char *p) {
    const int k = ups_at(i);
    assert(ups[k].name[0] && up == !p);
    if (up && !ups[k].up) ups[k].up_ms = now_ms;
    ups[k].up = up;
    snprintf(ups[k].problem, sizeof ups[k].problem, "%s", p ? p : "");
}
size_t segap_net_uplinks(segap_uplink_t *o, size_t max) {
    size_t n = 0;
    bool current = false;
    assert(!first_lock->taken && max >= 5);
    for (int k = 0; k < USB_NIFS; k++) if (ups[k].name[0]) {
        const rc_t *r = rc_on(k);
        memset(&o[n], 0, sizeof o[n]);
        strcpy(o[n].name, ups[k].name);
        o[n].up = ups[k].up;
        o[n].internet = !ups[k].up || !r || now_ms - ups[k].up_ms < 3000 ? -1 : joined(r);
        o[n].current = !current && o[n].internet == 1;
        current |= o[n++].current;
    }
    memset(&o[n], 0, sizeof o[n]);
    strcpy(o[n].name, "wifi");
    o[n].up = wifi_up; o[n].internet = wifi_up; o[n].current = wifi_up && !current;
    return n + 1;
}
bool segap_net_hotspot_wanted(void) { return hotspot_on; }
static bool no_channel;             // the own radio has none yet
uint8_t segap_net_auto_channel(const char *on) { return no_channel ? 0 : strstr(on, "u2") ? 6 : 11; }
void segap_net_segment_note(const char *on, bool up, uint8_t ch, uint8_t clients, const char *p) {
    int at = -1;
    for (int i = 0; i < SEGAP_SEGS; i++) if (!strcmp(notes[i].on, on) || (at < 0 && !notes[i].on[0])) at = i;
    strcpy(notes[at].on, on); notes[at].up = up; notes[at].ch = ch; notes[at].clients = clients;
    snprintf(notes[at].problem, sizeof notes[at].problem, "%s", p ? p : "");
}
