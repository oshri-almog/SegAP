// The record over restarts in RTC memory with its copy in NVS, and safe mode. What follows from what: guard_rules.h.
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "core_int.h"
#include "esp_app_desc.h"
#include "esp_attr.h"
#include "esp_ota_ops.h"
#include "esp_private/panic_internal.h"
#include "esp_system.h"
#include "nvs.h"
#include "riscv/rvruntime-frames.h"

#define SPACE "segap_guard"             // NVS
#define SOON_S 60                       // a driver that has started counts as the cause for that long
#define TAKE_TICKS 20000                // for the lock in a restart that may not wait, CPU cycles

static RTC_NOINIT_ATTR guard_rec_t rec;
static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;
static bool survived;                   // rec did
static bool by_us, planned;             // the supervisor caused this start: rec.why; somebody wanted it
static guard_reset_t reset;
static uint8_t image[8];
static segap_safe_t mode;
static atomic_uint todo;                // GUARD_SAVE, GUARD_LEAVE
static atomic_bool enrolled;
static guard_run_t run;
static char uplink[24];                 // under `lock`
static bool on_main;                    // it hangs on the main USB port
static uint32_t driver_since;           // rec.uptime_s when segap_starting() said "done", 0 = one is starting or none

static void take(void) { taskENTER_CRITICAL(&lock); }
static void give(void) { taskEXIT_CRITICAL(&lock); }

// ---------------------------------------------------------------- what the panic handler notes down
// The core dump says more, if it gets that far: this works with the stack anywhere and needs no flash.

typedef struct {
    uint32_t magic;
    char task[17], text[96];
    uint32_t pc, ra, cause, value;
    uint32_t sum;
} note_t;
#define NOTE 0x53474332u
static RTC_NOINIT_ATTR note_t note;

static inline __attribute__((always_inline)) uint32_t note_sum(void) {
    uint32_t s = NOTE;
    const volatile uint8_t *p = (const volatile uint8_t *)&note;
    for (size_t i = 0; i < offsetof(note_t, sum); i++) s = s * 31 + p[i];
    return s;
}

static inline __attribute__((always_inline)) void note_text(char *to, size_t size, const char *from) {
    size_t i = 0;
    for (; from && i + 1 < size && from[i]; i++) to[i] = from[i];
    for (; i < size; i++) ((volatile char *)to)[i] = 0;
}

// Only the first of a chain of panics counts. Weak: the Arduino core wraps the same function; its own one then wins, and only the dump is left.
void __real_esp_panic_handler(panic_info_t *info);
void __attribute__((weak)) __wrap_esp_panic_handler(panic_info_t *info);
void IRAM_ATTR __wrap_esp_panic_handler(panic_info_t *info) {
    static DRAM_ATTR bool noted;
    if (!noted) {
        noted = true;
        const RvExcFrame *f = info->frame;
        TaskHandle_t t = xTaskGetCurrentTaskHandleForCore(info->core);
        note.magic = NOTE;
        note_text(note.task, sizeof note.task, t ? pcTaskGetName(t) : NULL);
        note_text(note.text, sizeof note.text, g_panic_abort ? g_panic_abort_details : info->reason);
        note.pc = f ? f->mepc : 0;
        note.ra = f ? f->ra : 0;
        note.cause = f ? f->mcause : 0;
        note.value = f ? f->mtval : 0;
        note.sum = note_sum();
    }
    __real_esp_panic_handler(info);
}

static void take_note(guard_rec_t *r) { // into the record, whose version is still the one that crashed
    if (note.magic == NOTE && note.sum == note_sum() && reset == GUARD_RESET_CRASH) {
        strlcpy(r->crash.task, note.task[0] ? note.task : "?", sizeof r->crash.task);
        strlcpy(r->crash.version, r->version, sizeof r->crash.version);
        note.text[sizeof note.text - 1] = 0;
        if (note.text[0]) strlcpy(r->crash.text, note.text, sizeof r->crash.text);
        else snprintf(r->crash.text, sizeof r->crash.text, "exception %lu at 0x%08lx", (unsigned long)note.cause, (unsigned long)note.value);
        r->crash.pc = note.pc;
        r->crash.ra = note.ra;
        r->crash.cause = note.cause;
        r->crash.value = note.value;
        guard_seal(r);
    }
    note.magic = 0;
}

// ---------------------------------------------------------------- the start

static guard_reset_t reset_kind(void) {
    switch (esp_reset_reason()) {
    case ESP_RST_PANIC: case ESP_RST_INT_WDT: case ESP_RST_TASK_WDT: case ESP_RST_WDT: case ESP_RST_CPU_LOCKUP: return GUARD_RESET_CRASH;
    case ESP_RST_SW: return GUARD_RESET_RESTART;
    default: return GUARD_RESET_OTHER;
    }
}

// What the run before this one leads to. Afterwards the board may be on its way to the other firmware.
static void act(guard_start_t what) {
    if (what == GUARD_BACK) {
        guard_rec_t before;
        memcpy(&before, &rec, sizeof rec);          // not by assignment: the checksum covers the gaps too
        guard_given_up(&rec);
        segap_log(ESP_LOG_ERROR, SEGAP_LOG_CORE, "this firmware has crashed %d times in a row: back to the one before it", rec.bad);
        if (esp_ota_mark_app_invalid_rollback() == ESP_OK) segap_restart_now("the firmware before this one is to run");
        memcpy(&rec, &before, sizeof rec);
        guard_stay(&rec);
    }
    mode = rec.mode > 2 ? SEGAP_SAFE_2 : (segap_safe_t)rec.mode;
    strlcpy(run.way, rec.way, sizeof run.way);
    run.main = guard_way_main(&rec);
}

void core_guard_start(void) {
    const esp_app_desc_t *d = esp_app_get_description();
    memcpy(image, d->app_elf_sha256, sizeof image);
    reset = reset_kind();
    // After the power was off the memory holds anything; the few bits that a check might miss don't matter then
    survived = guard_valid(&rec) && esp_reset_reason() != ESP_RST_POWERON;
    if (survived) {
        by_us = reset != GUARD_RESET_OTHER && (rec.by == GUARD_BY_FAULT || rec.by == GUARD_BY_WISH);
        planned = reset != GUARD_RESET_OTHER && rec.by == GUARD_BY_PLAN;
        take_note(&rec);
        act(guard_start(&rec, image, segap_ident()->version, reset));
        return;
    }
    // Until the copy can be read: a whole record, should the board not get that far
    memset(&rec, 0, sizeof rec);
    guard_start(&rec, image, segap_ident()->version, GUARD_RESET_OTHER);
    rec.early = 1;
    guard_seal(&rec);
}

static esp_err_t f_load(void *arg) {
    nvs_handle_t h;
    size_t n = sizeof(guard_rec_t);
    esp_err_t e = nvs_open(SPACE, NVS_READONLY, &h);
    if (e != ESP_OK) return e;
    e = nvs_get_blob(h, "rec", arg, &n);
    nvs_close(h);
    return e == ESP_OK && n != sizeof(guard_rec_t) ? ESP_ERR_INVALID_SIZE : e;
}

static esp_err_t f_save(void *arg) {
    nvs_handle_t h;
    esp_err_t e = nvs_open(SPACE, NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    e = nvs_set_blob(h, "rec", arg, sizeof(guard_rec_t));
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    return e;
}

void core_guard_get(guard_rec_t *out) {
    take();
    memcpy(out, &rec, sizeof rec);
    give();
}

static void save(void) {
    guard_rec_t c;
    core_guard_get(&c);
    esp_err_t e = segap_flash_run(f_save, &c);
    if (e != ESP_OK) segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "the guard's record can't be stored: %s", esp_err_to_name(e));
}

void core_guard_flash(void) {
    if (rec.early) {        // also one that survived: the board crashed before it got here
        guard_rec_t c;
        memset(&c, 0, sizeof c);
        if (segap_flash_run(f_load, &c) != ESP_OK) memset(&c, 0, sizeof c);
        if (!survived && guard_valid(&c)) take_note(&c);
        guard_start_t what = guard_merge(&c, &rec, image, segap_ident()->version, survived ? GUARD_RESET_OTHER : reset);
        take();
        memcpy(&rec, &c, sizeof rec);
        give();
        act(what);
    }
    save();
    char since[24] = "";            // a start that somebody wanted: the mode was asked for, or goes on
    if (!planned) snprintf(since, sizeof since, " after %d bad starts", rec.bad);
    if (mode) segap_log(ESP_LOG_ERROR, SEGAP_LOG_CORE, "safe mode %d%s: only what is needed to reach the device runs%s%s", mode, since,
                        !rec.way[0] ? "" : rec.no_way ? ", for now without the way to the server, which may be what crashes: " : ", and the way to the server: ", rec.way);
    if (rec.off[0]) segap_log(ESP_LOG_ERROR, SEGAP_LOG_CORE, "\"%s\" stays off: the device crashed three times with it", rec.off);
    if (by_us) segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "the device restarted by itself: %s", rec.why);
}

const char *segap_last_start(void) {
    static char text[120];
    if (by_us && !text[0]) snprintf(text, sizeof text, "by itself: %s", rec.why);
    if (by_us) return text;
    if (planned) return "restart";      // also when only a watchdog could end it
    switch (esp_reset_reason()) {
    case ESP_RST_POWERON: return "power on";
    case ESP_RST_SW: return "restart";
    case ESP_RST_PANIC: case ESP_RST_CPU_LOCKUP: return "crash";
    case ESP_RST_INT_WDT: case ESP_RST_TASK_WDT: case ESP_RST_WDT: return "watchdog";
    case ESP_RST_BROWNOUT: return "the supply voltage broke down";
    case ESP_RST_USB: return "reset over USB";
    default: return "reset";
    }
}

// ---------------------------------------------------------------- while it runs

segap_safe_t segap_safe_mode(void) { return mode; }

bool segap_safe_allows(const char *part) {
    guard_rec_t c;
    core_guard_get(&c);
    return part && guard_allows(&c, mode, part);
}

static void set_text(char *to, size_t size, const char *from) {
    take();
    strlcpy(to, from ? from : "", size);
    guard_seal(&rec);
    give();
}

void segap_starting(const char *driver) {
    if (driver) {
        driver_since = 0;
        set_text(rec.driver, sizeof rec.driver, driver);
    } else driver_since = rec.uptime_s + 1;
}

void core_guard_step(const char *part) { set_text(rec.step, sizeof rec.step, part); }
void core_guard_doing(char part[24]) {
    take();
    memcpy(part, rec.step, sizeof rec.step);
    give();
}

void core_guard_second(void) {
    take();
    unsigned what = guard_second(&rec, &run, enrolled, core_connected(), core_online(), uplink, on_main);
    if (driver_since && rec.uptime_s > driver_since + SOON_S) { driver_since = 0; rec.driver[0] = 0; guard_seal(&rec); }
    give();
    if (what) atomic_fetch_or(&todo, what);
}

void core_guard_confirmed(void) {
    take();
    guard_confirmed(&rec);
    give();
    atomic_fetch_or(&todo, GUARD_SAVE);
}

void core_guard_note(const char *why, guard_by_t by) {
    bool mine = portTRY_ENTER_CRITICAL_SAFE(&lock, TAKE_TICKS) == pdPASS;     // its owner may be what hangs
    if (why) strlcpy(rec.why, why, sizeof rec.why);
    rec.by = (uint8_t)by;
    guard_seal(&rec);
    if (mine) portEXIT_CRITICAL_SAFE(&lock);
}

void core_guard_mode(int m) {
    take();
    guard_mode(&rec, m);
    give();
    save();
}

void core_guard_forget(void) {
    take();
    memset(&rec, 0, sizeof rec);
    guard_start(&rec, image, segap_ident()->version, GUARD_RESET_OTHER);
    give();
    mode = SEGAP_SAFE_NO;
}

void core_guard_no_crash(void) {
    take();
    memset(&rec.crash, 0, sizeof rec.crash);
    guard_seal(&rec);
    give();
    save();
}

const char *core_guard_image(void) {
    static char text[17];
    for (int i = 0; i < 8 && !text[15]; i++) snprintf(text + 2 * i, 3, "%02x", esp_app_get_description()->app_elf_sha256[i]);
    return text;
}

// ---------------------------------------------------------------- once a second in the task segap

// Whether that uplink's board hangs on the main port. Nobody knows which port an adapter is on: with boards on the main port, perhaps there.
static bool main_port(const char *name) {
    static segap_usb_board_t *b;
    if (!strcmp(name, "usbeth")) return segap_usbport_state(NULL) == SEGAP_USBPORT_BOARDS;
    if (strncmp(name, "usb:", 4) || (!b && !(b = core_psram(SEGAP_USB_BOARDS * sizeof *b)))) return false;
    for (size_t i = segap_usb_boards(b, SEGAP_USB_BOARDS); i--;) if (!strcmp(b[i].link_id, name + 4)) return !strcmp(b[i].where, "main");
    return false;
}

static int devices(void) {              // on all networks, those of the HaLow boards too
    segap_segment_t *s = core_psram(SEGAP_SEGS * sizeof *s);
    segap_client_t c;
    int all = (int)segap_net_clients(&c, 1);
    for (size_t i = s ? segap_net_segments(s, SEGAP_SEGS) : 0; i--;) all += s[i].clients;
    free(s);
    return all;
}

// What only a restart repairs.
static bool our_fault(void) {
    segap_why_t why = { 0 };
    return segap_net_radio(NULL, NULL) == SEGAP_RADIO_FAILED || (segap_usb_problem(&why) && !strncmp(why.text, "The USB port hangs", 18));
}

// Work that a restart would spoil
static bool hands_off(const segap_agent_status_t *a) {
    return core_update_busy() || segap_net_radio(NULL, NULL) == SEGAP_RADIO_UPDATING || a->state == SEGAP_AGENT_ENROLLING;
}

static void look(const segap_agent_status_t *a) {
    static guard_look_state_t state;
    guard_look_t in = { .enrolled = enrolled, .connected = core_connected(), .online = core_online(), .our_fault = our_fault(),
        .hands_off = hands_off(a), .clients = core_connected() ? 0 : devices() };
    take();
    guard_do_t what = guard_look(&rec, &state, &in);
    give();
    if (what == LOOK_FINE) return;
    if (what == LOOK_TAILSCALE) {
        segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "the internet works, but the server has been away for %lu minutes: starting Tailscale again", (unsigned long)(state.silent_s / 60));
        segap_ts_restart();
        return;
    }
    const char *why = what == LOOK_SERVER ? "the internet works, but the server was away for two hours" : "no internet for 30 minutes, and a restart can help";
    segap_log(ESP_LOG_ERROR, SEGAP_LOG_CORE, "restart: %s", why);
    save();
    core_log_save();
    core_restart_now(why, GUARD_BY_WISH);
}

void core_guard_tick(void) {
    static int64_t noted_wifi;
    segap_agent_status_t a;
    segap_uplink_t u;
    segap_agent_status(&a);
    atomic_store(&enrolled, a.enrolled && a.state != SEGAP_AGENT_REMOVED);
    bool on = segap_net_current(&u);
    bool here = on && main_port(u.name);
    take();
    strlcpy(uplink, on ? u.name : "", sizeof uplink);
    on_main = here;
    give();
    unsigned what = atomic_exchange(&todo, 0);
    if (what & GUARD_SAVE) save();
    // Both come again every second: a firmware on its way and a change on trial are finished first
    if (what & (GUARD_LEAVE | GUARD_WAY) && !hands_off(&a) && !segap_cfg_trial_left()) {
        bool leave = what & GUARD_LEAVE;
        segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, leave && !mode ? "nobody is reached, and a port was left out because of crashes: trying it again" : leave ? "6 hours in safe mode: trying a normal start once"
            : "nobody was reached for 30 minutes without the last way to the server: trying it again");
        if (leave) core_guard_mode(0);
        else { take(); guard_way_again(&rec); give(); save(); }
        segap_restart(leave && !mode ? "trying a port again that was left out" : leave ? "leaving safe mode" : "trying the last way to the server again", 1000);
    }
    // The network over which the server was reached for 10 minutes
    if (!core_connected() || !on || strcmp(u.name, "wifi") || a.since_s < GUARD_HEALTHY_S) noted_wifi = 0;
    else if (!noted_wifi) { noted_wifi = 1; segap_cfg_note_wifi(u.ssid); }
    look(&a);
}
