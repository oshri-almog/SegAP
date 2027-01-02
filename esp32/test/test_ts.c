// Tailscale's routes: the rules, segap_ts/src/ts.c as a whole against a pretended library, network and configuration, and the library's
// own packet filter with our routes. One thread; time passes only between two rounds of sg_ts.
#include <arpa/inet.h>
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
void vTaskDelay(uint32_t ms);
#include "ts.c"
#include "cJSON.h"
#include "ml_filter.h"

#define A(a, b, c, d) ((uint32_t)(a) << 24 | (b) << 16 | (c) << 8 | (d))
#define P(len) (0xFFFFFFFFu << (32 - (len)))
#define N(a, b, c, d, len) ((ts_net_t){ A(a, b, c, d), P(len) })
static const ts_net_t none;

// ---------------------------------------------------------------- the world

static int64_t clock_ms = 1000;
static int locks, starts, stops, rebinds, warnings;
static char last_log[300];
int64_t esp_timer_get_time(void) { return clock_ms * 1000; }
struct sem { bool taken; };
SemaphoreHandle_t xSemaphoreCreateMutex(void) { return calloc(1, sizeof(struct sem)); }
BaseType_t xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms) { assert(!s->taken); s->taken = true; locks++; return pdTRUE; }
void xSemaphoreGive(SemaphoreHandle_t s) { assert(s->taken); s->taken = false; locks--; }
void xTaskNotifyGive(TaskHandle_t t) { }
uint32_t ulTaskNotifyTake(int clear, uint32_t ms) { abort(); }
void vTaskDelay(uint32_t ms) { clock_ms += ms; }
BaseType_t xTaskCreateWithCaps(void (*fn)(void *), const char *n, uint32_t s, void *a, int p, TaskHandle_t *out, int c) { *out = &clock_ms; return pdPASS; }

static char nv_host[64];
esp_err_t nvs_open(const char *s, int m, nvs_handle_t *h) { assert(!locks); *h = 1; return ESP_OK; }
void nvs_close(nvs_handle_t h) { }
esp_err_t nvs_commit(nvs_handle_t h) { return ESP_OK; }
esp_err_t nvs_erase_all(nvs_handle_t h) { nv_host[0] = 0; return ESP_OK; }
esp_err_t nvs_get_str(nvs_handle_t h, const char *k, char *out, size_t *n) { snprintf(out, *n, "%s", nv_host); return nv_host[0] ? ESP_OK : ESP_ERR_NOT_FOUND; }
esp_err_t nvs_get_u32(nvs_handle_t h, const char *k, uint32_t *out) { *out = htonl(A(100, 64, 0, 9)); return ESP_OK; }
esp_err_t nvs_get_u16(nvs_handle_t h, const char *k, uint16_t *out) { return ESP_ERR_NOT_FOUND; }
esp_err_t nvs_set_str(nvs_handle_t h, const char *k, const char *v) { snprintf(nv_host, sizeof nv_host, "%s", v); return ESP_OK; }
esp_err_t nvs_set_u32(nvs_handle_t h, const char *k, uint32_t v) { return ESP_OK; }
esp_err_t nvs_set_u16(nvs_handle_t h, const char *k, uint16_t v) { return ESP_OK; }
const char *esp_err_to_name(esp_err_t e) { return "error"; }

// ---- the library: connected `lib_needs_ms` after its start, when `control` answers
static microlink_t *lib;
static int64_t lib_since, lib_needs_ms = 4000;
static bool control = true, napt_broken;
static char lib_routes_text[200], lib_key[201];
static microlink_state_cb_t lib_cb;
microlink_t *microlink_init(const microlink_config_t *c) {
    assert(!lib && c->advertise_routes);
    lib = calloc(1, sizeof *lib);
    int n = ml_routes_parse(c->advertise_routes, lib->routes, ML_MAX_ROUTES);       // the real one
    assert(n >= 0 && !ml_routes_is_exit_node(lib->routes, n));
    lib->route_count = n;
    strcpy(lib_routes_text, c->advertise_routes);
    strcpy(lib_key, c->auth_key);
    return lib;
}
esp_err_t microlink_start(microlink_t *m) { starts++; lib_since = clock_ms; if (napt_broken) m->route_count = 0; return ESP_OK; }
esp_err_t microlink_stop(microlink_t *m) { assert(!locks); stops++; clock_ms += 1500; return ESP_OK; }
void microlink_destroy(microlink_t *m) { assert(m == lib); free(m); lib = NULL; }
esp_err_t microlink_rebind(microlink_t *m) { rebinds++; return ESP_OK; }
esp_err_t microlink_factory_reset(void) { return ESP_OK; }
void microlink_set_state_callback(microlink_t *m, microlink_state_cb_t cb, void *arg) { lib_cb = cb; }
microlink_state_t microlink_get_state(const microlink_t *m) {
    bool up = control && clock_ms - lib_since >= lib_needs_ms;
    if (up && lib->state != ML_STATE_CONNECTED) { lib->state = ML_STATE_CONNECTED; lib_cb(lib, ML_STATE_CONNECTED, NULL); }
    return up ? ML_STATE_CONNECTED : ML_STATE_IDLE;
}
uint32_t microlink_get_vpn_ip(const microlink_t *m) { return A(100, 64, 0, 20); }
const char *microlink_get_register_error(const microlink_t *m) { return ""; }
const char *microlink_get_self_name(const microlink_t *m) { return "p4.example.ts.net"; }
const char *microlink_get_stable_id(const microlink_t *m) { return "nTEST"; }
int microlink_get_peer_count(const microlink_t *m) { return 0; }
esp_err_t microlink_get_peer_info(const microlink_t *m, int i, microlink_peer_info_t *p) { return ESP_ERR_NOT_FOUND; }
uint16_t microlink_get_derp_home(const microlink_t *m, char code[8]) { if (code) strcpy(code, "fra"); return 4; }
uint32_t microlink_resolve(const microlink_t *m, const char *n) { return 0; }
void microlink_peer_text(microlink_t *m, uint32_t ip, char *out, size_t size) { snprintf(out, size, "peer %lx", (unsigned long)ip); }
bool ml_wg_mgr_peer_is_up(microlink_t *m, uint32_t ip) { return true; }
esp_err_t ml_wg_mgr_post_request(microlink_t *m, int what, uint32_t ip) { return ESP_OK; }

// ---- the other components
static segap_ident_t ident = { .version = "0.3.0-1" };
static segap_event_fn listener;
static segap_plan_t plan;
static bool plan_there = true;
static uint32_t steps, closed;              // the store's: open steps, the number TAILNET was closed for last
static int closings;
static segap_cidr_t running[SHARES];
static size_t running_n;
static segap_safe_t safe;
static bool online = true;
const segap_ident_t *segap_ident(void) { return &ident; }
void segap_log(esp_log_level_t l, const char *t, const char *f, ...) {
    va_list a;
    va_start(a, f);
    vsnprintf(last_log, sizeof last_log, f, a);
    va_end(a);
    warnings += l <= ESP_LOG_WARN;
    assert(!strstr(last_log, "tskey"));
}
void segap_emit(segap_event_t id, const char *t, uint32_t flags, bool local) { }
esp_err_t segap_listen(segap_event_fn fn, void *arg) { listener = fn; return ESP_OK; }
esp_err_t segap_fail(segap_why_t *why, esp_err_t e, const char *f, ...) { return e; }
bool segap_net_current(segap_uplink_t *out) { return online; }
int64_t segap_time_ms(void) { return 1; }
int segap_watch_add(const char *t, uint32_t s) { return 0; }
static bool busy;
void segap_busy(int n, uint32_t s) { assert(!busy && s > STOP_TRIES * 30); busy = true; }
void segap_alive(int n) { assert(busy); busy = false; }
segap_safe_t segap_safe_mode(void) { return safe; }
size_t segap_net_shared(segap_cidr_t *out, size_t max) { assert(running_n <= max); memcpy(out, running, running_n * sizeof *out); return running_n; }
segap_plan_t *segap_plan_get(void) { return plan_there ? memcpy(malloc(sizeof plan), &plan, sizeof plan) : NULL; }
void segap_plan_free(segap_plan_t *p) { free(p); }
void segap_cfg_follower(segap_step_t s) { assert(s == SEGAP_STEP_TAILNET); }
uint32_t segap_cfg_steps(void) { return steps; }
void segap_cfg_step_done(segap_step_t s, uint32_t number) {
    assert(s == SEGAP_STEP_TAILNET);
    closings++;
    closed = number;
    if (number == plan.number) steps &= ~(uint32_t)s;
}

static void run(int seconds) {
    for (int64_t end = clock_ms + seconds * 1000; clock_ms < end;) clock_ms += ts_round() == TS_DO_NOTHING ? 1000 : 50;
    assert(!locks);
}
static void event(segap_event_t id) { listener(&(segap_event_info_t){ .id = id }, NULL); }
static void new_plan(uint32_t net_step) {
    plan.number++;
    steps = SEGAP_STEP_TAILNET | net_step;
    event(SEGAP_EVENT_CONFIG);
}
static void seg(int i, int net, ts_net_t n) { plan.seg[i] = (segap_plan_seg_t){ .net = net, .ip.addr = htonl(n.ip), .mask.addr = htonl(n.mask) }; }
static segap_cidr_t cidr(ts_net_t n) { return (segap_cidr_t){ { htonl(n.ip) }, { htonl(n.mask) } }; }

// ---------------------------------------------------------------- the rules

static void test_make(void) {
    ts_routes_t r;
    ts_net_t left, block = N(10, 192, 8, 0, 21);
    char text[200];
    assert(ts_routes_make(NULL, 0, block, &r, &left) == 0 && r.n == 0);
    ts_routes_text(&r, text, sizeof text);
    assert(!strcmp(text, "nothing"));
    // the gateway's address is given; the network is what counts. All in the block: the block, and a board outside of it
    ts_net_t a[] = { N(10, 48, 1, 2, 32), N(10, 192, 8, 1, 24), N(10, 192, 15, 129, 26), N(10, 192, 15, 200, 32) };
    assert(ts_routes_make(a, 4, block, &r, &left) == 0);
    ts_routes_text(&r, text, sizeof text);
    assert(!strcmp(text, "10.192.8.0/21, 10.48.1.2/32"));
    // no block; the board's address lies in none of the networks any more: networks first
    assert(ts_routes_make(a, 4, none, &r, &left) == 0);
    ts_routes_text(&r, text, sizeof text);
    assert(!strcmp(text, "10.192.8.0/24, 10.192.15.128/26, 10.48.1.2/32, 10.192.15.200/32"));
    // one network outside: one by one. Boards alone: never the block
    a[2] = N(10, 49, 128, 1, 26);
    assert(ts_routes_make(a, 4, block, &r, &left) == 0 && r.n == 4 && r.net[0].mask == P(24));
    assert(ts_routes_make(a, 1, N(10, 48, 0, 0, 16), &r, &left) == 0 && r.n == 1 && r.net[0].ip == A(10, 48, 1, 2));
    // segap_net may give the block itself; the same twice; no address yet; never everything
    ts_net_t b[] = { N(10, 192, 8, 0, 21), N(10, 192, 8, 1, 24), N(10, 192, 8, 1, 24), { 0, P(24) }, { 0, UINT32_MAX }, { A(1, 2, 3, 4), 0 }, { 0, 0 } };
    assert(ts_routes_make(b, 7, block, &r, &left) == 0 && r.n == 1 && r.net[0].mask == P(21));
    // ten networks and a board: eight find room, the board isn't the one
    ts_net_t c[11];
    c[0] = N(10, 48, 1, 2, 32);
    for (int i = 1; i < 11; i++) c[i] = N(10, 50, i, 1, 24);
    assert(ts_routes_make(c, 11, none, &r, &left) == 3 && r.n == 8 && r.net[0].ip == A(10, 50, 1, 0) && left.ip == A(10, 50, 9, 0));
    ts_routes_text(&r, text, 30);
    assert(strlen(text) == 29);

    // the order means nothing when two are compared
    ts_routes_t x, y;
    ts_net_t p[] = { N(10, 1, 1, 0, 24), N(10, 1, 2, 0, 24) }, q[] = { p[1], p[0] };
    ts_routes_make(p, 2, none, &x, &left);
    ts_routes_make(q, 2, none, &y, &left);
    assert(ts_routes_same(&x, &y));
    ts_routes_make(q, 1, none, &y, &left);
    assert(!ts_routes_same(&x, &y) && ts_routes_cover(&x, &y) && !ts_routes_cover(&y, &x));
}

static void test_random(void) {
    srand(1);
    for (int t = 0; t < 50000; t++) {
        ts_net_t s[24], left, block = rand() % 2 ? N(10, 192, 8, 0, 21) : none;
        int n = rand() % 25;
        for (int i = 0; i < n; i++) {
            int len = rand() % 4 ? 24 + rand() % 5 : 32;
            s[i] = (ts_net_t){ (rand() % 8 ? A(10, 192, 8, 0) : A(10, 49, 120, 0)) + rand() % 2048, P(len) };
        }
        ts_routes_t r;
        int over = ts_routes_make(s, n, block, &r, &left);
        assert(r.n <= TS_ROUTES && (!over || r.n == TS_ROUTES));
        for (int i = 0; i < n && !over; i++) {                                  // everything shared is offered
            bool there = false;
            for (int k = 0; k < r.n; k++) there |= (s[i].ip & r.net[k].mask) == r.net[k].ip && s[i].mask >= r.net[k].mask;
            assert(there);
        }
        for (int i = 0; i < r.n; i++) {                                         // and nothing else, but for the block
            bool ok = r.net[i].ip == block.ip && r.net[i].mask == block.mask;
            for (int k = 0; k < n && !ok; k++) ok = s[k].mask == r.net[i].mask && (s[k].ip & s[k].mask) == r.net[i].ip;
            assert(ok);
        }
        char text[TS_ROUTES * 21];
        ml_route_t m[ML_MAX_ROUTES];
        ts_routes_text(&r, text, sizeof text);
        if (r.n) assert(ml_routes_parse(text, m, ML_MAX_ROUTES) == r.n && m[r.n - 1].net == r.net[r.n - 1].ip && m[r.n - 1].len == __builtin_popcount(r.net[r.n - 1].mask));
    }
}

// ---------------------------------------------------------------- ts.c

static segap_ts_status_t now(void) { segap_ts_status_t s; segap_ts_status(&s); return s; }

static void test_node(void) {
    assert(segap_ts_start() == ESP_OK && listener);
    // not enrolled: a change must not wait for a tailnet that isn't there
    plan = (segap_plan_t){ .number = 1, .n_net = 2, .n_seg = 1, .net = { { .share = false }, { .share = true } } };
    seg(0, 0, N(10, 49, 1, 1, 24));
    steps = SEGAP_STEP_TAILNET;
    run(3);
    assert(!steps && closed == 1 && !starts);

    // the first login: starts once, without routes
    assert(segap_ts_login(&(segap_ts_login_t){ .auth_key = "tskey-auth-kTEST-0123", .hostname = "segap-p4" }, NULL) == ESP_OK);
    run(3);
    assert(starts == 1 && !lib_routes_text[0] && !strcmp(lib_key, "tskey-auth-kTEST-0123"));
    // a change during it: the login isn't cut short, the change isn't held up; the routes follow
    plan.net[0].share = true;
    new_plan(0);
    run(1);
    assert(!steps && starts == 1);
    run(5);
    assert(starts == 2 && !strcmp(lib_routes_text, "10.49.1.0/24") && !lib_key[0]);
    run(10);
    segap_ts_status_t s = now();
    assert(s.state == SEGAP_TS_UP && s.n_routes == 1 && !strcmp(s.routes[0], "10.49.1.0/24") && !s.error[0]);
    char text[40];
    segap_ts_server_text(text, sizeof text);
    assert(!strcmp(text, "no server"));          // this login named none

    // other settings: nothing happens, the step closes at once
    clock_ms += 600000;
    new_plan(0);
    run(2);
    assert(!steps && closed == plan.number && starts == 2);

    // a second network: waits for segap_net (NET), restarts once, and the step stays open until the node is back
    plan.n_seg = 2;
    seg(1, 1, N(10, 49, 2, 1, 24));
    new_plan(SEGAP_STEP_NET);
    run(5);
    assert(starts == 2 && steps & SEGAP_STEP_TAILNET);
    steps &= ~SEGAP_STEP_NET;
    int c = closings;
    run(2);
    assert(starts == 3 && steps == SEGAP_STEP_TAILNET && closings == c);
    run(5);
    assert(!steps && now().n_routes == 2 && starts == 3);

    // another one at once: not before a minute is over, and the step waits for it
    plan.net[1].share = false;
    new_plan(0);
    run(30);
    assert(starts == 3 && steps == SEGAP_STEP_TAILNET);
    run(40);
    assert(starts == 4 && !steps && now().n_routes == 1);

    // there and back within the minute: no restart at all
    plan.net[1].share = true;
    new_plan(0);
    run(5);
    plan.net[1].share = false;
    new_plan(0);
    run(100);
    assert(starts == 4 && !steps);

    // the control server doesn't answer after the restart: 60 s, then the change goes on without it
    control = false;
    plan.net[1].share = true;
    new_plan(0);
    run(50);
    assert(starts == 5 && steps == SEGAP_STEP_TAILNET);
    run(15);
    assert(!steps && now().state == SEGAP_TS_STARTING);
    control = true;
    run(5);
    assert(now().state == SEGAP_TS_UP);

    // the event got lost: the open step is noticed
    plan.number++;
    steps = SEGAP_STEP_TAILNET;
    run(2);
    assert(!steps && closed == plan.number);
    // no memory for the plan: again in the next round
    plan_there = false;
    new_plan(0);
    run(5);
    assert(steps);
    plan_there = true;
    run(2);
    assert(!steps && starts == 5);
}

static void test_boards(void) {
    clock_ms += 600000;
    int s0 = starts;
    // a board that gives internet, its page shared: its address is known to segap_net only, when it is there
    running[0] = cidr(N(192, 168, 170, 1, 32));
    running_n = 1;
    event(SEGAP_EVENT_BOARD_ATTACHED);
    run(10);
    assert(starts == s0 + 1 && strstr(lib_routes_text, "192.168.170.1/32"));
    // it restarts, every five minutes: Tailscale doesn't
    for (int i = 0; i < 5; i++) {
        running_n = 0;
        event(SEGAP_EVENT_BOARD_DETACHED);
        run(300);
        running_n = 1;
        event(SEGAP_EVENT_BOARD_ATTACHED);
        run(300);
    }
    assert(starts == s0 + 1 && now().n_routes == 3);
    // a board whose router we are is known from the plan, plugged in or not; switched off it isn't shared
    plan.n_link = 3;
    plan.link[0] = (segap_plan_link_t){ .enabled = true, .share = true, .peer.addr = htonl(A(10, 48, 1, 2)) };
    plan.link[1] = (segap_plan_link_t){ .enabled = false, .share = true, .peer.addr = htonl(A(10, 48, 2, 2)) };
    plan.link[2] = (segap_plan_link_t){ .enabled = true, .share = true, .router = true, .peer.addr = htonl(A(10, 48, 3, 2)) };
    new_plan(0);
    run(20);
    assert(starts == s0 + 2 && !strcmp(lib_routes_text, "10.49.1.0/24, 10.49.2.0/24, 10.48.1.2/32, 192.168.170.1/32"));
    // not shared any more: gone with the new plan
    running_n = 0;
    plan.n_link = 0;
    new_plan(0);
    clock_ms += 60000;
    run(20);
    assert(starts == s0 + 3 && !strcmp(lib_routes_text, "10.49.1.0/24, 10.49.2.0/24"));
}

static void test_block(void) {
    clock_ms += 600000;
    int s0 = starts;
    plan.block.addr = htonl(A(10, 192, 8, 0));
    plan.block_mask.addr = htonl(P(21));
    seg(0, 0, N(10, 192, 8, 1, 24));
    seg(1, 1, N(10, 192, 9, 1, 24));
    new_plan(0);
    run(20);
    assert(starts == s0 + 1 && !strcmp(lib_routes_text, "10.192.8.0/21") && now().n_routes == 1);
    // more networks, radios and shares inside of it: never again
    for (int i = 2; i < SEGAP_SEGS; i++) seg(i, i % 2, (ts_net_t){ A(10, 192, 15, 1) - 64 * (i - 2), P(26) });
    plan.n_seg = SEGAP_SEGS;
    new_plan(0);
    run(100);
    plan.net[0].share = false;
    new_plan(0);
    run(100);
    assert(starts == s0 + 1 && !steps);
    // without a block there is no room for all of them, and that is said, once
    plan.net[0].share = true;
    plan.block.addr = plan.block_mask.addr = 0;
    warnings = 0;
    new_plan(0);
    run(30);
    segap_ts_status_t s = now();
    assert(s.state == SEGAP_TS_UP && s.n_routes == 8 && !strncmp(s.error, "Only 8 networks and boards can be shared with the tailnet, 12 too many (", 60) && strlen(s.error) < sizeof s.error - 1);
    int w = warnings;
    run(300);
    assert(warnings == w && starts == s0 + 2);
    printf("  %s\n", s.error);
    plan.n_seg = 1;
    new_plan(0);
    run(100);
    assert(!now().error[0] && now().n_routes == 1);
}

static void test_rest(void) {
    clock_ms += 600000;
    // the supervisor's restart: once, with the same routes; and never without a library
    int s0 = starts;
    segap_ts_restart();
    run(10);
    assert(starts == s0 + 1 && !strcmp(lib_routes_text, "10.192.8.0/24") && now().state == SEGAP_TS_UP);
    // offline: the library stays; a change of routes takes it down, and it comes back with the uplink
    online = false;
    plan.net[0].share = false;
    new_plan(0);
    run(70);
    assert(!lib && starts == s0 + 1 && !steps && now().state == SEGAP_TS_WAITING && !now().n_routes);
    plan.net[0].share = true;                       // changed again while it is off: nothing to wait for
    new_plan(0);
    run(2);
    assert(!steps);
    online = true;
    run(10);
    assert(starts == s0 + 2 && now().n_routes == 1);
    // the address translation failed in the library: it withdrew the routes, and we say so
    napt_broken = true;
    segap_ts_restart();
    run(10);
    assert(now().n_routes == 0 && strstr(now().error, "can't be shared"));
    napt_broken = false;
    // safe mode: no routes
    safe = SEGAP_SAFE_1;
    clock_ms += 60000;
    new_plan(0);
    run(10);
    assert(!lib_routes_text[0] && now().state == SEGAP_TS_UP && !now().error[0]);
    safe = SEGAP_SAFE_NO;
    // leaving the tailnet
    segap_ts_reset();
    run(3);
    assert(!lib && now().state == SEGAP_TS_OFF && !nv_host[0]);
    plan.net[0].share = false;
    new_plan(0);
    run(2);
    assert(!steps);
}

// ---------------------------------------------------------------- the library's filter: what of the tailnet may pass to a route

static bool pass(uint32_t src, uint32_t dst, int proto, int sport, int dport, int flags, bool out) {
    uint8_t p[40] = { 0x45, 0, 0, 40, 0, 0, 0, 0, 64, (uint8_t)proto };
    uint32_t s = htonl(src), d = htonl(dst);
    memcpy(p + 12, &s, 4);
    memcpy(p + 16, &d, 4);
    p[20] = sport >> 8; p[21] = sport; p[22] = dport >> 8; p[23] = dport;
    p[33] = flags;
    if (out) { ml_filter_note_outbound(p, sizeof p, 5000); return true; }
    return ml_filter_check_inbound(p, sizeof p, 5000);
}

static void test_filter(void) {
    uint32_t pc = A(100, 64, 0, 7), other = A(100, 64, 0, 8), us = A(100, 64, 0, 20), phone = A(10, 192, 8, 50);
    ml_route_t r[ML_MAX_ROUTES];
    int n = ml_routes_parse("10.192.8.0/21, 10.48.1.2/32", r, ML_MAX_ROUTES);
    ml_filter_init(ML_FILTER_MODE_ENFORCE);
    ml_filter_set_local(us, r, n);
    cJSON *map = cJSON_Parse("{\"PacketFilter\":[{\"SrcIPs\":[\"100.64.0.7\"],\"DstPorts\":[{\"IP\":\"10.192.8.0/21\",\"Ports\":{\"First\":80,\"Last\":80}},"
                             "{\"IP\":\"10.48.1.2\",\"Ports\":{\"First\":0,\"Last\":65535}}]}]}");
    assert(ml_filter_update_from_map(map));
    cJSON_Delete(map);
    enum { SYN = 2, ACK = 16 };
    assert(pass(pc, phone, 6, 5555, 80, SYN, false) && !pass(pc, phone, 6, 5555, 22, SYN, false) && !pass(other, phone, 6, 5555, 80, SYN, false));
    assert(pass(pc, A(10, 48, 1, 2), 6, 5555, 443, SYN, false) && !pass(pc, A(10, 48, 1, 3), 6, 5555, 443, SYN, false));
    assert(!pass(pc, A(192, 168, 1, 1), 6, 5555, 80, SYN, false) && !pass(pc, A(192, 168, 1, 1), 6, 5555, 80, ACK, false));     // never further than our routes
    assert(!pass(pc, us, 17, 53, 40000, 0, false));
    pass(us, pc, 17, 40000, 53, 0, true);                   // a device of ours asked, translated to our address
    assert(pass(pc, us, 17, 53, 40000, 0, false));
    ml_filter_reset();
}

static void test_person(void) {
    const char *own = "p4.tail1.ts.net";
    assert(ts_is_person("ada@example.com", "laptop.tail1.ts.net", own) && ts_is_person("ada@github", "laptop.tail1.ts.net.", own));
    assert(!ts_is_person("tagged-devices", "segap.tail1.ts.net", own));         // other SegAPs, and the devices behind them
    assert(!ts_is_person("eve@example.com", "laptop.tail2.ts.net", own));       // shared from another tailnet
    assert(!ts_is_person("eve@example.com", "x.tail1.ts.net.evil.org", own) && !ts_is_person("eve@example.com", "xtail1.ts.net", own));
    assert(!ts_is_person("", "laptop.tail1.ts.net", own) && !ts_is_person("@", "laptop.tail1.ts.net", own) && !ts_is_person("ada@", "laptop.tail1.ts.net", own));
    assert(!ts_is_person("ada@example.com", "laptop", own) && !ts_is_person("ada@example.com", "laptop.", "p4.") && !ts_is_person("ada@example.com", "laptop.tail1.ts.net", ""));
}

int main(void) {
    test_person();
    test_make();
    test_random();
    test_node();
    test_boards();
    test_block();
    test_rest();
    test_filter();
    printf("ts: all passed (%d starts of the library, %d steps closed)\n", starts, closings);
}
