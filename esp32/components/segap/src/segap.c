// The start, the task "segap" (trial times, LED, button, restart) and the small calls of core.h.
#include <stdarg.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "core_int.h"
#include "bootloader_random.h"
#include "driver/gpio.h"
#include "esp_app_desc.h"
#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_idf_version.h"
#include "esp_littlefs.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_system.h"
#include "line.h"
#include "sdkconfig.h"
#include "text.h"

static segap_ident_t ident;
static const segap_board_t *board;
static char hotspot_name[33];
static TaskHandle_t main_task;

static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;
static int64_t restart_at;              // ms, 0 = none
static char restart_why[64];
static atomic_bool reset_wanted;

const segap_ident_t *segap_ident(void) { return &ident; }
const segap_board_t *segap_board(void) { return board; }

// ---------------------------------------------------------------- start

static bool begin(const char *name, esp_err_t e) {
    if (e != ESP_OK) segap_log(ESP_LOG_ERROR, SEGAP_LOG_CORE, "%s did not start: %s", name, esp_err_to_name(e));
    return e == ESP_OK;
}

static esp_err_t mount_storage(void) {
    esp_vfs_littlefs_conf_t c = { .base_path = "/sg", .partition_label = "storage", .grow_on_mount = true };
    esp_err_t e = esp_vfs_littlefs_register(&c);
    if (e == ESP_OK) return e;
    segap_log(ESP_LOG_ERROR, SEGAP_LOG_CORE, "the storage can't be read (%s): it is formatted", esp_err_to_name(e));
    core_supervisor_more(120);
    c.format_if_mount_failed = true;
    return esp_vfs_littlefs_register(&c);
}

static esp_err_t start_network_stack(void) {        // the project may have done it already
    esp_err_t e = esp_netif_init();
    if (e != ESP_OK && e != ESP_ERR_INVALID_STATE) return e;
    e = esp_event_loop_create_default();
    return e == ESP_ERR_INVALID_STATE ? ESP_OK : e;
}

static void start_storage(void) {
    // The boot loader switches the random number generator's noise source (the ADC) off, and this chip has no radio to take its
    // place: without it esp_random() is only pseudo-random. The passwords, sessions, Tailscale keys and TLS rely on it.
    bootloader_random_enable();
    cJSON_InitHooks(&(cJSON_Hooks){ .malloc_fn = core_psram, .free_fn = free });
    core_guard_step("log");
    begin("log", segap_log_start());
    segap_log(ESP_LOG_INFO, SEGAP_LOG_CORE, "%s %s on %s, %s, last start: %s", ident.product, ident.version, board->model, ident.os, segap_last_start());
    if (!board->tested) segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "this device's profile was written from its schematic and never tested");
    const char *built = esp_app_get_description()->version;
    if (strcmp(built, ident.version)) segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "PROJECT_VER in CMakeLists.txt (%s) is not the version given to segap_start(): updates by the server will be refused", built);
    core_guard_step("storage");
    begin("storage for keys", core_flash_start());
    core_guard_flash();
    bool files = begin("storage", mount_storage());
    bool reset = core_reset_asked();
    if (reset) {
        if (files) core_cfg_remove();
        core_reset_done();
    }
    core_log_files();
    core_crash_start();
    core_remote_start(reset);
    segap_update_start();
    core_guard_step("configuration");
    begin("configuration", segap_cfg_start(hotspot_name[0] ? hotspot_name : NULL));
    if (segap_safe_mode() == SEGAP_SAFE_2)
        segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, segap_cfg_previous() == ESP_OK ? "safe mode 2: the configuration before the last change is in use. The last one is stored and counts after safe mode"
            : "safe mode 2: there is no older configuration than the one in use");
}

static void start(const char *name, esp_err_t (*fn)(void)) {
    core_guard_step(name);      // what hangs is named
    begin(name, fn());
}

static void start_all(void) {
    start_storage();
    start("events", core_events_start);
    start("network stack", start_network_stack);
    start("network", segap_net_start);
    start("main USB port", segap_usbport_start);
    start("USB", segap_usb_start);
    start("Ethernet", segap_eth_start);
    start("Tailscale", segap_ts_start);
    start("agent", segap_agent_start);
    start("web server", segap_web_start);
    if (!(ident.flags & SEGAP_FLAG_NO_CONSOLE)) start("console", segap_console_start);
    start("MQTT", segap_mqtt_start);
    start("GPS", segap_gps_start);
    start("SD card", segap_store_start);
    segap_starting(NULL);       // for a driver that forgot to say so: it stays suspected for a minute, not for good
    core_guard_step(NULL);
    core_supervisor_started();
}

// ---------------------------------------------------------------- LED, button, restart

static bool uses_led(void) { return board->led >= 0 && !(ident.flags & SEGAP_FLAG_NO_LED); }
static bool uses_button(void) { return board->button >= 0 && !(ident.flags & SEGAP_FLAG_NO_BUTTON); }

static void init_pins(void) {
    if (uses_led()) {
        gpio_config_t c = { .pin_bit_mask = 1ULL << board->led, .mode = GPIO_MODE_OUTPUT };
        begin("LED", gpio_config(&c));
    }
    if (uses_button()) {
        gpio_config_t c = { .pin_bit_mask = 1ULL << board->button, .mode = GPIO_MODE_INPUT, .pull_up_en = GPIO_PULLUP_ENABLE };
        begin("button", gpio_config(&c));
    }
}

static led_t led_state(void) {          // once a second
    segap_update_status_t u;
    segap_agent_status_t a;
    segap_update_status(&u);
    segap_agent_status(&a);
    if (u.state == SEGAP_UPDATE_LOADING) return LED_BUSY;
    return !core_online() ? LED_OFFLINE : !a.enrolled ? LED_SETUP : !core_connected() ? LED_WAITING : LED_FINE;
}

static void look_after_pins(int64_t now, led_t state) {
    static button_t button;
    if (uses_button()) switch (sg_button_step(&button, gpio_get_level(board->button) == 0, now)) {
        case BUTTON_DOWN: state = LED_BUSY; break;
        case BUTTON_READY: state = LED_LET_GO; break;
        case BUTTON_RESET:
            segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "the button was held for %d s", BUTTON_RESET_MS / 1000);
            segap_factory_reset();
            break;
        default: break;
    }
    if (uses_led()) gpio_set_level(board->led, sg_led_on(state, now) != board->led_low);
}

static void look_after_restart(int64_t now) {
    if (atomic_exchange(&reset_wanted, false)) {
        if (begin("the reset", core_reset_ask())) segap_restart("reset to a new device", 1000);
    }
    taskENTER_CRITICAL(&lock);
    bool due = restart_at && now >= restart_at;
    taskEXIT_CRITICAL(&lock);
    if (!due) return;
    segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "restart: %s", restart_why);
    core_log_save();
    vTaskDelay(pdMS_TO_TICKS(100));     // for the console
    esp_restart();
}

static void segap_task(void *arg) {
    core_guard_start();
    init_pins();
    start_all();
    int watch = segap_watch_add("segap", SEGAP_WATCH_S);
    TickType_t step = pdMS_TO_TICKS(uses_led() || uses_button() ? 50 : 500);
    led_t state = LED_OFFLINE;
    int64_t next = 0;
    for (;; ulTaskNotifyTake(pdTRUE, step)) {
        int64_t now = core_ms();
        if (now >= next) {
            next = now + 1000;
            segap_alive(watch);
            segap_cfg_tick();
            segap_update_tick();
            core_guard_tick();
            state = led_state();
        }
        look_after_pins(now, state);
        look_after_restart(now);
    }
}

void segap_restart(const char *why, uint32_t delay_ms) {
    taskENTER_CRITICAL(&lock);
    if (!restart_at) {
        restart_at = core_ms() + delay_ms + 1;
        strlcpy(restart_why, why ? why : "", sizeof restart_why);
    }
    taskEXIT_CRITICAL(&lock);
}

// Asked by the Arduino core, if there is one: without this it calls every new firmware good at its first start, before the trial.
bool verifyRollbackLater(void) { return true; }

void segap_factory_reset(void) {
    reset_wanted = true;
    if (main_task) xTaskNotifyGive(main_task);
}

static bool product_ok(const char *s) {
    size_t n = s ? strlen(s) : 0;
    return n >= 1 && n <= 24 && strspn(s, "abcdefghijklmnopqrstuvwxyz0123456789-") == n && s[0] != '-' && s[n - 1] != '-';
}

// "owner/name" on GitHub, a tag's beginning, an image's: all three or none
static bool word_ok(const char *s, size_t max, int slashes) {
    size_t n = s ? strlen(s) : 0;
    if (n < 1 || n > max || strspn(s, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-/") != n) return false;
    for (const char *p = s; *p; p++) slashes -= *p == '/';
    return !slashes && s[0] != '/' && s[n - 1] != '/';
}
static bool release_ok(const segap_config_t *c) {
    if (!c->release_repo && !c->release_tag && !c->release_asset) return true;
    return word_ok(c->release_repo, sizeof ident.release_repo - 1, 1) && word_ok(c->release_tag, sizeof ident.release_tag - 1, 0) &&
           word_ok(c->release_asset, sizeof ident.release_asset - 1, 0);
}

esp_err_t segap_start(const segap_config_t *c) {
    static atomic_bool started;
    const segap_board_t *b = c ? segap_board_find(c->board ? c->board : CONFIG_SEGAP_BOARD) : NULL;
    if (!b || !product_ok(c->product) || !sg_version_ok(c->version) || (c->hotspot_name && strlen(c->hotspot_name) > 32) || !release_ok(c)) return ESP_ERR_INVALID_ARG;
    if (atomic_exchange(&started, true)) return ESP_ERR_INVALID_STATE;
    core_caps_close();
    esp_err_t watched = core_supervisor_start(), port = core_main_port_start();
    board = b;
    strlcpy(ident.product, c->product, sizeof ident.product);
    strlcpy(ident.version, c->version, sizeof ident.version);
    strlcpy(hotspot_name, c->hotspot_name ? c->hotspot_name : "", sizeof hotspot_name);
    ident.flags = c->flags;
    if (c->release_repo) {
        strlcpy(ident.release_repo, c->release_repo, sizeof ident.release_repo);
        strlcpy(ident.release_tag, c->release_tag, sizeof ident.release_tag);
        strlcpy(ident.release_asset, c->release_asset, sizeof ident.release_asset);
    }
    esp_err_t e = esp_read_mac(ident.mac, ESP_MAC_BASE);
    const uint8_t *m = ident.mac;
    snprintf(ident.mac_text, sizeof ident.mac_text, "%02x:%02x:%02x:%02x:%02x:%02x", m[0], m[1], m[2], m[3], m[4], m[5]);
    snprintf(ident.suffix, sizeof ident.suffix, "%02x%02x", m[4], m[5]);
    snprintf(ident.hostname, sizeof ident.hostname, "%s-%s", ident.product, ident.suffix);
    snprintf(ident.os, sizeof ident.os, "SegAP-ESP32 / ESP-IDF %s", esp_get_idf_version());
    // Its own task at once: app_main's stack may lie in the SPM, where flash writes assert.
    if (e == ESP_OK) e = core_task(segap_task, "segap", 8192, NULL, 5, true, &main_task);
    if (e != ESP_OK) { started = false; core_supervisor_started(); }    // nothing comes: no reason to restart
    begin("supervisor", watched);       // the board runs without them, too
    begin("main USB port", port);
    return e;
}

// ---------------------------------------------------------------- errors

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
    sg_utf8_trim(why->text);
    return e;
}
