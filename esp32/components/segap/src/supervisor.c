// The timer that goes on when a task hangs. It only looks, notes down and restarts, without waiting for anybody. Behind it the chip's
// own watchdog in the RTC domain, for the case that this timer doesn't run either.
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include "core_int.h"
#include "esp_private/system_internal.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "hal/wdt_hal.h"
#include "soc/rtc.h"

#define START_S 120                 // for start_all()
#define PLANNED_S 20                // a planned restart: its handlers ask the radio, which may be dead
#define CHIP_START_MS 300000
#define CHIP_MS 60000               // everything has started. Set by tick(): with two writers a feeding could stay locked out

static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;
static guard_watches_t watches;     // under `lock`
static atomic_uint start_end = START_S, trial_end, restart_end;     // s since the start, 0 = none
static atomic_bool started;
static esp_timer_handle_t timer;

static int64_t now_s(void) { return esp_timer_get_time() / 1000000; }

// ---------------------------------------------------------------- the chip's watchdog

static void chip_feed(uint32_t ms) {        // ms: a new limit, 0 = the same. Not from two tasks at once
    wdt_hal_context_t w = RWDT_HAL_CONTEXT_DEFAULT();
    wdt_hal_write_protect_disable(&w);
    if (ms) {
        wdt_hal_init(&w, WDT_RWDT, 0, false);
        wdt_hal_write_protect_disable(&w);
        uint32_t ticks = (uint32_t)((uint64_t)ms * rtc_clk_slow_freq_get_hz() / 1000);
        wdt_hal_config_stage(&w, WDT_STAGE0, ticks, WDT_STAGE_ACTION_RESET_SYSTEM);     // leaves the RTC memory alone
        wdt_hal_config_stage(&w, WDT_STAGE1, ticks / 10, WDT_STAGE_ACTION_RESET_RTC);
        wdt_hal_enable(&w);
    }
    wdt_hal_feed(&w);
    wdt_hal_write_protect_enable(&w);
}

static void chip_stop(void) {
    wdt_hal_context_t w = RWDT_HAL_CONTEXT_DEFAULT();
    wdt_hal_write_protect_disable(&w);
    wdt_hal_disable(&w);
    wdt_hal_write_protect_enable(&w);
}

// ---------------------------------------------------------------- once a second

static void tick(void *arg) {
    static bool runs;
    bool before = runs;
    runs = atomic_load(&started);
    chip_feed(runs && !before ? CHIP_MS : 0);
    core_guard_second();
    int64_t now = now_s();
    uint32_t end;
    char why[96];
    if ((end = atomic_load(&restart_end)) && now >= end) core_restart_now("a planned restart did not come to its end", GUARD_BY_WISH);
    if (!runs) {
        if (now < atomic_load(&start_end)) return;
        char step[24];
        core_guard_doing(step);
        snprintf(why, sizeof why, "the start did not come to its end: %s", step);
        segap_restart_now(why);
    }
    if ((end = atomic_load(&trial_end)) && now >= end) segap_restart_now("nobody ended the new firmware's trial");
    taskENTER_CRITICAL(&lock);
    const guard_watch_t *w = guard_late(&watches, now);
    guard_watch_t late = { 0 };
    if (w) late = *w;
    taskEXIT_CRITICAL(&lock);
    if (!w) return;
    snprintf(why, sizeof why, "the task %s has been silent for %lld s", late.name, (long long)(now - late.last));
    segap_restart_now(why);
}

esp_err_t core_supervisor_start(void) {
    atomic_store(&start_end, (unsigned)now_s() + START_S);
    const esp_timer_create_args_t a = { .callback = tick, .name = "supervisor", .skip_unhandled_events = true };
    esp_err_t e = esp_timer_create(&a, &timer);
    if (e != ESP_OK) return e;
    chip_feed(CHIP_START_MS);       // only with somebody who feeds it: else the board would restart for ever
    e = esp_timer_start_periodic(timer, 1000000);
    if (e != ESP_OK) chip_stop();
    return e;
}

void core_supervisor_more(uint32_t seconds) { atomic_fetch_add(&start_end, seconds); }
void core_supervisor_trial(uint32_t end_s) { atomic_store(&trial_end, end_s); }
void core_supervisor_started(void) { atomic_store(&started, true); }

// ---------------------------------------------------------------- tasks

int segap_watch_add(const char *task, uint32_t limit_s) {
    int64_t now = now_s();
    taskENTER_CRITICAL(&lock);
    int n = guard_watch_add(&watches, task, limit_s, now);
    taskEXIT_CRITICAL(&lock);
    if (n < 0) segap_log(ESP_LOG_ERROR, SEGAP_LOG_CORE, "no room to watch the task %s", task);
    return n;
}

static void set(int n, uint32_t busy_s) {
    int64_t now = now_s();
    if (n < 0) return;
    taskENTER_CRITICAL(&lock);
    if (n < watches.n) {
        watches.w[n].last = now;
        watches.w[n].busy = busy_s ? now + busy_s : 0;
    }
    taskEXIT_CRITICAL(&lock);
}
void segap_alive(int n) { set(n, 0); }
void segap_busy(int n, uint32_t seconds) { set(n, seconds); }

size_t core_supervisor_text(char *out, size_t size) {
    size_t used = 0;
    int64_t now = now_s();
    taskENTER_CRITICAL(&lock);
    guard_watches_t w = watches;
    taskEXIT_CRITICAL(&lock);
    out[0] = 0;
    for (int i = 0; i < w.n && used < size; i++) {
        used += snprintf(out + used, size - used, "%s%s %llds", i ? ", " : "", w.w[i].name, (long long)(now - w.w[i].last));
        if (w.w[i].busy > now && used < size) used += snprintf(out + used, size - used, w.w[i].busy - now > 86400 ? " (idle)" : " (busy)");
    }
    return used;
}

bool core_supervisor_test(const char *task) {
    char name[16];
    snprintf(name, sizeof name, "sg_%s", task);
    TaskHandle_t t = xTaskGetHandle(name);
    if (!t) t = xTaskGetHandle(!strcmp(task, "lwip") ? "tiT" : task);
    if (!t) return false;
    vTaskSuspend(t);
    return true;
}

// ---------------------------------------------------------------- restarts

void core_restart_now(const char *why, guard_by_t by) {
    core_guard_note(why ? why : "", by);
    esp_rom_printf("\nrestart: %s\n", why ? why : "");
    segap_main_port_console();
    core_usb_reset();
    esp_restart_noos();
}
void segap_restart_now(const char *why) { core_restart_now(why, GUARD_BY_FAULT); }

// Every planned restart, whoever asks for it: the handlers run in the caller's task and may wait for a dead radio for ever.
void __real_esp_restart(void) __attribute__((noreturn));
void __wrap_esp_restart(void) __attribute__((noreturn));
void __wrap_esp_restart(void) {
    core_guard_note(NULL, GUARD_BY_PLAN);   // should only the chip's watchdog end it, it still is no crash
    atomic_store(&restart_end, (unsigned)now_s() + PLANNED_S);
    __real_esp_restart();
}
