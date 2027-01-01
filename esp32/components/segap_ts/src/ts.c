// The board's Tailscale node. The task sg_ts owns the library (MicroLink): it alone starts, stops and frees it; its stack is
// internal, because the library's start and stop read and write NVS. Other tasks see a copy of the state, and may use
// the library's handle only under `lib_lock`, for calls that don't wait.
#include <stdatomic.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lwip/def.h"
#include "mbedtls/platform_util.h"
#include "microlink.h"
#include "microlink_internal.h"
#include "nvs.h"
#include "segap_int.h"
#include "ts_rules.h"

#define NVS_SPACE       "segap_ts"
#define RETRY_REFUSED   600000
#define RETRY_FAILED    30000
#define KEY_PATIENCE    60000       // a login with a key is tried again by the library that long: an error may pass
#define STOP_TRIES      4           // microlink_stop() gives up after 30 s

// ---- what other tasks hand to sg_ts, under `lock`
typedef struct { char key[201], hostname[64]; esp_ip4_addr_t server; } login_t;
static SemaphoreHandle_t lock, lib_lock;
static TaskHandle_t task;
static login_t next_login;                  // waits for sg_ts
static bool login_waits, reset_waits;
static atomic_bool restart_waits;
static int watch;                           // segap_busy() before what the library may take its time for
#define LIB_S 400                           // STOP_TRIES * 30 s, then a start
static segap_ts_status_t shown;
static atomic_bool uplink_moved;
static atomic_llong wanted_ms;              // ts_facts_t.wanted_ms

// ---- sg_ts only
static microlink_t *ml;                     // written under lib_lock
static char hostname[64];
static char key[201];                       // the library reads it again at every login; wiped once connected
static esp_ip4_addr_t server;
static bool have_login, was_up;
static uint16_t home_relay;                 // forced, 0 = the nearest
static uint32_t used_ip;
static int64_t not_before_ms, moved_ms, relay_ms, refused_ms;
static segap_ts_state_t halted;             // REFUSED or FAILED while the library is off
static char error_text[120];

static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }

// ---------------------------------------------------------------- storage (sg_ts: internal stack)

static void load(void) {
    nvs_handle_t h;
    if (nvs_open(NVS_SPACE, NVS_READONLY, &h) != ESP_OK) return;
    size_t n = sizeof hostname;
    if (nvs_get_str(h, "host", hostname, &n) != ESP_OK) hostname[0] = 0;
    nvs_get_u32(h, "server", &server.addr);
    nvs_get_u16(h, "relay", &home_relay);
    nvs_close(h);
    have_login = ts_label_ok(hostname);
}

static esp_err_t save(void) {
    nvs_handle_t h;
    esp_err_t e = nvs_open(NVS_SPACE, NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    e = nvs_set_str(h, "host", hostname);
    if (e == ESP_OK) e = nvs_set_u32(h, "server", server.addr);
    if (e == ESP_OK) e = nvs_set_u16(h, "relay", home_relay);
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    return e;
}

static void erase(void) {
    nvs_handle_t h;
    if (nvs_open(NVS_SPACE, NVS_READWRITE, &h) != ESP_OK) return;
    nvs_erase_all(h);
    nvs_commit(h);
    nvs_close(h);
}

// ---------------------------------------------------------------- the library

// Runs in the library's task, whose stack is in PSRAM: no flash, no waiting. The key is read by that task only, so it can
// be wiped here without a race.
static void on_state(microlink_t *m, microlink_state_t state, void *arg) {
    if (state == ML_STATE_CONNECTED) mbedtls_platform_zeroize(key, sizeof key);
    if (task) xTaskNotifyGive(task);
}

static void lib_stop(void) {
    if (!ml) return;
    xSemaphoreTake(lib_lock, portMAX_DELAY);
    microlink_t *old = ml;
    ml = NULL;
    xSemaphoreGive(lib_lock);
    esp_err_t e = ESP_ERR_TIMEOUT;
    for (int i = 0; i < STOP_TRIES && e == ESP_ERR_TIMEOUT; i++) e = microlink_stop(old);
    if (e != ESP_OK) segap_log(ESP_LOG_ERROR, SEGAP_LOG_TS, "The Tailscale library did not stop: %s", esp_err_to_name(e));
    microlink_destroy(old);
    used_ip = 0;
}

static bool lib_start(void) {
    const segap_ident_t *id = segap_ident();
    microlink_config_t c = {
        .auth_key = key, .device_name = hostname, .app_name = "SegAP", .app_version = id->version,
        .enable_derp = true, .enable_stun = true, .enable_disco = true, .max_peers = CONFIG_ML_MAX_PEERS,
        .priority_peer_ip = lwip_ntohl(server.addr), .derp_home_region = home_relay,
    };
    microlink_t *m = microlink_init(&c);
    esp_err_t e = m ? ESP_OK : ESP_ERR_NO_MEM;
    if (m) {
        microlink_set_state_callback(m, on_state, NULL);
        e = microlink_start(m);
    }
    if (e != ESP_OK) {
        microlink_destroy(m);
        snprintf(error_text, sizeof error_text, "Tailscale could not start (%s)", e == ESP_ERR_NO_MEM ? "not enough memory" : esp_err_to_name(e));
        segap_log(ESP_LOG_ERROR, SEGAP_LOG_TS, "%s", error_text);
        halted = SEGAP_TS_FAILED;
        not_before_ms = now_ms() + RETRY_FAILED;
        return false;
    }
    xSemaphoreTake(lib_lock, portMAX_DELAY);
    ml = m;
    xSemaphoreGive(lib_lock);
    halted = SEGAP_TS_OFF;
    error_text[0] = 0;
    used_ip = 0;
    moved_ms = refused_ms = 0;
    atomic_store(&uplink_moved, false);
    return true;
}

static void refused(void) {
    const char *why = microlink_get_register_error(ml);
    if (why[0] && !strstr(why, "tskey")) snprintf(error_text, sizeof error_text, "Tailscale refused the login: %.80s", why);
    else strlcpy(error_text, "This board is no longer in the tailnet: enroll it again", sizeof error_text);
    segap_log(ESP_LOG_WARN, SEGAP_LOG_TS, "%s", error_text);
    lib_stop();
    mbedtls_platform_zeroize(key, sizeof key);  // it works once at most
    halted = SEGAP_TS_REFUSED;
    not_before_ms = now_ms() + RETRY_REFUSED;
}

// ---------------------------------------------------------------- facts and state

static bool peer_relay(uint32_t ip, uint16_t *region) {
    microlink_peer_info_t *p = heap_caps_malloc(sizeof *p, MALLOC_CAP_SPIRAM);
    bool found = false;
    for (int i = 0; p && !found && i < microlink_get_peer_count(ml); i++) {
        if (microlink_get_peer_info(ml, i, p) != ESP_OK || !p->active || p->vpn_ip != ip) continue;
        *region = p->derp_region;
        found = true;
    }
    free(p);
    return found;
}

static ts_lib_t lib_state(void) {
    if (!ml) return TS_LIB_OFF;
    microlink_state_t s = microlink_get_state(ml);
    if (s == ML_STATE_AUTH_FAILED || s == ML_STATE_NEEDS_LOGIN) {
        if (!refused_ms) refused_ms = now_ms();
        return s == ML_STATE_AUTH_FAILED && key[0] && now_ms() - refused_ms < KEY_PATIENCE ? TS_LIB_BUSY : TS_LIB_REFUSED;
    }
    refused_ms = 0;
    return s == ML_STATE_CONNECTED ? TS_LIB_UP : TS_LIB_BUSY;
}

static ts_facts_t facts(void) {
    int64_t now = now_ms();
    if (atomic_exchange(&uplink_moved, false)) moved_ms = now;      // each further change starts the wait again
    ts_facts_t f = { .login = have_login, .online = segap_net_current(NULL), .clock = segap_time_ms() > 0, .lib = lib_state(),
        .now_ms = now, .not_before_ms = not_before_ms, .moved_ms = moved_ms, .relay_ms = relay_ms };
    if (!ml) return f;
    f.ip = microlink_get_vpn_ip(ml);
    if (!used_ip) used_ip = f.ip;
    f.used_ip = used_ip;
    if (server.addr && ml_wg_mgr_peer_is_up(ml, lwip_ntohl(server.addr))) atomic_store(&wanted_ms, 0);
    f.wanted_ms = atomic_load(&wanted_ms);
    f.relay = microlink_get_derp_home(ml, NULL);
    if (f.wanted_ms) peer_relay(lwip_ntohl(server.addr), &f.server_relay);
    return f;
}

static void show(const ts_facts_t *f) {
    segap_ts_status_t s = { 0 };
    ts_lib_t lib = lib_state();
    if (!have_login) s.state = halted;                              // OFF, or FAILED to store a login
    else if (lib == TS_LIB_UP) s.state = SEGAP_TS_UP;
    else if (lib != TS_LIB_OFF) s.state = SEGAP_TS_STARTING;
    else s.state = halted != SEGAP_TS_OFF ? halted : SEGAP_TS_WAITING;
    strlcpy(s.hostname, hostname, sizeof s.hostname);
    strlcpy(s.error, error_text, sizeof s.error);
    if (s.state == SEGAP_TS_WAITING) strlcpy(s.error, !f->online ? "waits for an uplink" : !f->clock ? "waits for the clock" : "", sizeof s.error);
    if (ml) {
        s.ip.addr = lwip_htonl(microlink_get_vpn_ip(ml));
        strlcpy(s.name, microlink_get_self_name(ml), sizeof s.name);
        strlcpy(s.node_id, microlink_get_stable_id(ml), sizeof s.node_id);
        microlink_get_derp_home(ml, s.relay);
        s.peers = microlink_get_peer_count(ml);
    }
    xSemaphoreTake(lock, portMAX_DELAY);
    shown = s;
    xSemaphoreGive(lock);
    bool up = s.state == SEGAP_TS_UP;
    if (up == was_up) return;
    was_up = up;
    char ip[16];
    snprintf(ip, sizeof ip, IPSTR, IP2STR(&s.ip));
    if (up) segap_log(ESP_LOG_INFO, SEGAP_LOG_TS, "Connected to the tailnet as %s (%s)", s.name[0] ? s.name : hostname, ip);
    else segap_log(ESP_LOG_WARN, SEGAP_LOG_TS, "Not connected to the tailnet's control server");
    segap_emit(up ? SEGAP_EVENT_TAILNET_UP : SEGAP_EVENT_TAILNET_DOWN, up ? ip : NULL, 0, false);
}

// ---------------------------------------------------------------- sg_ts

static void leave(void) {
    lib_stop();
    mbedtls_platform_zeroize(key, sizeof key);
    microlink_factory_reset();
    erase();
    hostname[0] = 0;
    server.addr = 0;
    home_relay = 0;
    have_login = false;
    halted = SEGAP_TS_OFF;
    error_text[0] = 0;
    not_before_ms = moved_ms = relay_ms = 0;
    atomic_store(&wanted_ms, 0);
}

static void take_orders(void) {
    static login_t l;               // not on the stack, not on the heap: it holds the key
    xSemaphoreTake(lock, portMAX_DELAY);
    bool do_reset = reset_waits, do_login = login_waits;
    reset_waits = login_waits = false;
    if (do_login) {
        l = next_login;
        mbedtls_platform_zeroize(&next_login, sizeof next_login);
    }
    xSemaphoreGive(lock);
    if (do_reset || do_login) leave();
    if (!do_login) return;
    strlcpy(key, l.key, sizeof key);
    strlcpy(hostname, l.hostname, sizeof hostname);
    server = l.server;
    mbedtls_platform_zeroize(&l, sizeof l);
    esp_err_t e = save();
    if (e != ESP_OK) {              // it still runs until the next restart
        segap_log(ESP_LOG_ERROR, SEGAP_LOG_TS, "The Tailscale login could not be stored: %s", esp_err_to_name(e));
    }
    have_login = true;
    segap_log(ESP_LOG_INFO, SEGAP_LOG_TS, "Joining the tailnet as %s", hostname);
}

static void act(ts_do_t what, const ts_facts_t *f) {
    switch (what) {
    case TS_DO_NOTHING: return;
    case TS_DO_START: lib_start(); return;
    case TS_DO_STOP: lib_stop(); return;
    case TS_DO_REFUSED: refused(); return;
    case TS_DO_RESTART:
        segap_log(ESP_LOG_INFO, SEGAP_LOG_TS, "The board has a new Tailscale address, starting Tailscale again");
        lib_stop();
        return;                     // the next round starts it
    case TS_DO_REBIND: {
        moved_ms = 0;
        esp_err_t e = microlink_rebind(ml);
        segap_log(e == ESP_OK ? ESP_LOG_INFO : ESP_LOG_WARN, SEGAP_LOG_TS, "Another uplink, Tailscale connects again%s%s", e == ESP_OK ? "" : ": ", e == ESP_OK ? "" : esp_err_to_name(e));
        return;
    }
    case TS_DO_MOVE_RELAY:
        segap_log(ESP_LOG_INFO, SEGAP_LOG_TS, "No connection to the management server through our relay (%u), using its relay (%u)", f->relay, f->server_relay);
        relay_ms = f->now_ms;
        home_relay = f->server_relay;
        atomic_store(&wanted_ms, 0);
        save();
        lib_stop();
        return;
    }
}

static void ts_task(void *arg) {
    load();
    watch = segap_watch_add("sg_ts", SEGAP_WATCH_S);
    for (;;) {
        segap_busy(watch, LIB_S);
        take_orders();
        if (atomic_exchange(&restart_waits, false) && ml) {
            segap_log(ESP_LOG_INFO, SEGAP_LOG_TS, "Starting Tailscale again");
            lib_stop();                         // started again below, or when the uplink and the clock are there
        }
        ts_facts_t f = facts();
        show(&f);
        ts_do_t what = ts_next(&f);
        act(what, &f);
        if (what != TS_DO_NOTHING) {
            f = facts();
            show(&f);
        }
        segap_alive(watch);
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(what == TS_DO_NOTHING ? 1000 : 50));
    }
}

static void on_event(const segap_event_info_t *e, void *arg) {
    if (e->id == SEGAP_EVENT_UPLINK_CHANGED) atomic_store(&uplink_moved, true);
    if (e->id == SEGAP_EVENT_UPLINK_CHANGED || e->id == SEGAP_EVENT_ONLINE) xTaskNotifyGive(task);
}

// ---------------------------------------------------------------- the contract

esp_err_t segap_ts_start(void) {
    lock = xSemaphoreCreateMutex();
    lib_lock = xSemaphoreCreateMutex();
    if (!lock || !lib_lock || xTaskCreateWithCaps(ts_task, "sg_ts", 8192, NULL, 5, &task, MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT) != pdPASS) return ESP_ERR_NO_MEM;
    return segap_listen(on_event, NULL);
}

esp_err_t segap_ts_login(const segap_ts_login_t *l, segap_why_t *why) {
    if (!task) return segap_fail(why, ESP_ERR_INVALID_STATE, "Tailscale is not running");
    if (!l || !ts_key_ok(l->auth_key)) return segap_fail(why, ESP_ERR_INVALID_ARG, "The Tailscale key is not valid");
    if (!ts_label_ok(l->hostname)) return segap_fail(why, ESP_ERR_INVALID_ARG, "The name for the tailnet is not valid");
    xSemaphoreTake(lock, portMAX_DELAY);
    strlcpy(next_login.key, l->auth_key, sizeof next_login.key);
    strlcpy(next_login.hostname, l->hostname, sizeof next_login.hostname);
    next_login.server = l->server;
    login_waits = true;
    reset_waits = false;
    shown.state = SEGAP_TS_WAITING;     // so that a caller who asks at once doesn't see the old node
    shown.ip.addr = 0;
    shown.error[0] = 0;
    xSemaphoreGive(lock);
    xTaskNotifyGive(task);
    return ESP_OK;
}

void segap_ts_reset(void) {
    if (!task) return;
    xSemaphoreTake(lock, portMAX_DELAY);
    reset_waits = true;
    login_waits = false;
    mbedtls_platform_zeroize(&next_login, sizeof next_login);
    xSemaphoreGive(lock);
    xTaskNotifyGive(task);
}

void segap_ts_restart(void) {
    if (!task) return;
    atomic_store(&restart_waits, true);
    xTaskNotifyGive(task);
}

void segap_ts_status(segap_ts_status_t *out) {
    memset(out, 0, sizeof *out);
    if (!lock) return;
    xSemaphoreTake(lock, portMAX_DELAY);
    *out = shown;
    xSemaphoreGive(lock);
}

esp_err_t segap_ts_resolve(const char *name, esp_ip4_addr_t *out) {
    out->addr = 0;
    if (!lib_lock) return ESP_ERR_INVALID_STATE;
    xSemaphoreTake(lib_lock, portMAX_DELAY);
    if (ml) out->addr = lwip_htonl(microlink_resolve(ml, name));
    xSemaphoreGive(lib_lock);
    return out->addr ? ESP_OK : ESP_ERR_NOT_FOUND;
}

esp_err_t segap_ts_warm(esp_ip4_addr_t peer, uint32_t timeout_ms) {
    uint32_t ip = lwip_ntohl(peer.addr);
    int64_t end = now_ms() + timeout_ms, asked = 0;
    for (;;) {
        segap_ts_status_t s;
        segap_ts_status(&s);
        if (s.state == SEGAP_TS_OFF || s.state == SEGAP_TS_REFUSED || s.state == SEGAP_TS_FAILED || !lib_lock) return ESP_ERR_INVALID_STATE;
        bool up = false;
        xSemaphoreTake(lib_lock, portMAX_DELAY);
        if (ml) {
            up = ml_wg_mgr_peer_is_up(ml, ip);
            if (!up && now_ms() - asked >= 2000) {
                asked = now_ms();
                ml_wg_mgr_post_request(ml, ML_PEER_REQ_HANDSHAKE, ip);
            }
        }
        xSemaphoreGive(lib_lock);
        if (up) return ESP_OK;
        long long never = 0;        // since when it is missing: sg_ts may choose another relay
        if (s.state == SEGAP_TS_UP) atomic_compare_exchange_strong(&wanted_ms, &never, now_ms());
        if (now_ms() >= end) return ESP_ERR_TIMEOUT;
        vTaskDelay(pdMS_TO_TICKS(100));
    }
}

