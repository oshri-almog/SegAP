// The commands on the board's USB port (or UART0): what the setup page offers, for a board without a network. Some of them, and a few
// for looking after the board, also run for the server and the setup page (segap_console_run, console_rules.h).
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "core_int.h"
#include "driver/uart.h"
#include "driver/uart_vfs.h"
#include "driver/usb_serial_jtag.h"
#include "driver/usb_serial_jtag_vfs.h"
#include "console_rules.h"
#include "esp_heap_caps.h"
#include "freertos/semphr.h"
#include "line.h"
#include "text.h"

#define WORDS 8
typedef struct { const char *name, *usage; void (*run)(int n, char **w); } command_t;
static const command_t commands[];
static SemaphoreHandle_t lock;      // one command at a time: `raw` and `patience`
static const char *raw;             // the line as it was typed, for the HaLow boards: they have their own rules for quotes
#define PATIENCE 20000
static uint32_t patience = PATIENCE;        // ms that a HaLow board's command may take

static const char *jstr(const cJSON *o, const char *key) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    return cJSON_IsString(v) ? v->valuestring : "";
}
static int jint(const cJSON *o, const char *key) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    return cJSON_IsNumber(v) ? v->valueint : 0;
}
static const cJSON *jget(const cJSON *o, const char *key) { return cJSON_GetObjectItemCaseSensitive(o, key); }

void core_usage(const char *name) {
    for (const command_t *c = commands; c->name; c++) if (!strcmp(c->name, name)) printf("Usage: %s\n", c->usage);
}

static void result(esp_err_t e, segap_cfg_result_t *res) {
    const cJSON *p;
    if (e == ESP_OK) printf(!res->changed ? "Nothing to change.\n" : res->later ? "Saved. It counts after safe mode (\"safe off\").\n" : "Saved.\n");
    else if (!res->problems) printf("Not saved: %s\n", esp_err_to_name(e));
    cJSON_ArrayForEach(p, res->problems) printf("Not saved: %s\n", p->valuestring);
    cJSON_Delete(res->problems);
}

// ---------------------------------------------------------------- status

static void show_uplinks(const cJSON *s) {
    const cJSON *u;
    printf("Internet:   %s\n", cJSON_IsTrue(jget(s, "online")) ? "yes" : "no");
    cJSON_ArrayForEach(u, jget(s, "uplinks")) {
        const cJSON *net = jget(u, "internet");
        printf("  %-9s %s%s%s%s%s%s%s\n", jstr(u, "name"), cJSON_IsTrue(jget(u, "up")) ? "up " : "down", jstr(u, "ip"), *jstr(u, "ssid") ? ", " : "", jstr(u, "ssid"),
               cJSON_IsTrue(net) ? ", internet works" : cJSON_IsFalse(net) ? ", no internet" : "", cJSON_IsTrue(jget(u, "current")) ? ", in use" : "",
               *jstr(u, "problem") ? ": " : "");
        if (*jstr(u, "problem")) printf("            %s\n", jstr(u, "problem"));
    }
}

static void show_networks(const cJSON *s) {
    const cJSON *x;
    cJSON_ArrayForEach(x, jget(s, "segments")) if (strcmp(jstr(x, "on"), "radio0"))
        printf("Network:    %s on %s, %s, address %s, %d devices %s\n", jstr(x, "net"), jstr(x, "on"), cJSON_IsTrue(jget(x, "up")) ? "up" : "down", jstr(x, "ip"), jint(x, "clients"), jstr(x, "problem"));
    cJSON_ArrayForEach(x, jget(s, "ports"))
        printf("Port:       %s, %s %s, %s %s\n", jstr(x, "name"), jstr(x, "role"), jstr(x, "model"), cJSON_IsTrue(jget(x, "up")) ? "up" : "down", jstr(x, "problem"));
}

static void cmd_status(int n, char **w) {
    cJSON *s = segap_status_json();
    if (!s) { printf("No state yet.\n"); return; }
    const cJSON *h = jget(s, "hotspot"), *t = jget(s, "tailscale"), *v = jget(s, "server"), *c = jget(s, "config"), *m = jget(s, "memory"), *x;
    printf("%s %s on %s, up %d s\nName:       %s\n", jstr(s, "product"), jstr(s, "version"), jstr(s, "model"), jint(s, "uptimeS"), jstr(s, "name"));
    show_uplinks(s);
    printf("Hotspot:    %s, \"%s\", channel %d, address %s, %d devices %s\n", jstr(h, "state"), jstr(h, "ssid"), jint(h, "channel"), jstr(h, "ip"),
           cJSON_GetArraySize(jget(h, "clients")), jstr(h, "reason"));
    show_networks(s);
    cJSON_ArrayForEach(x, jget(s, "boards")) printf("RC32:       %s, serial %s, %s, address %s %s\n", jstr(x, "name"), jstr(x, "serial"), jstr(x, "state"), jstr(x, "ip"), jstr(x, "error"));
    if (segap_safe_mode()) printf("SAFE MODE %d: only what is needed to reach the device runs. \"safe off\" ends it\n", segap_safe_mode());
    printf("Tailscale:  %s %s %s %s\n", jstr(t, "state"), jstr(t, "ip"), jstr(t, "name"), jstr(t, "error"));
    printf("Server:     %s %s %s\n", jstr(v, "state"), jstr(v, "url"), jstr(v, "message"));
    printf("Settings:   revision %.8s", jstr(c, "rev"));
    if (jint(c, "trialS")) printf(", on trial for another %d s", jint(c, "trialS"));
    printf("\nMemory:     internal %d KB free (lowest %d KB), PSRAM %d KB\n", jint(m, "internalFree") / 1024, jint(m, "internalMin") / 1024, jint(m, "psramFree") / 1024);
    cJSON_ArrayForEach(x, jget(s, "warnings")) printf("Warning:    %s\n", x->valuestring);
    cJSON_Delete(s);
}

// ---------------------------------------------------------------- the others

static void print_on(const cJSON *on) {         // no list: this device's own radio
    const cJSON *x;
    const char *comma = "";
    if (!cJSON_IsArray(on)) printf("radio0");
    cJSON_ArrayForEach(x, on) if (cJSON_IsString(x)) { printf("%s%s", comma, x->valuestring); comma = ", "; }
}

// The one place that shows the networks' passwords: who reads this holds the device in the hand.
static void cmd_hotspot(int n, char **w) {
    cJSON *doc = segap_cfg_get(NULL);
    const cJSON *g;
    cJSON_ArrayForEach(g, jget(doc, "groups")) {
        if (cJSON_IsFalse(jget(g, "enabled"))) continue;
        printf("Network \"%s\", password %s, setup page http://%s, on ", *jstr(g, "ssid") ? jstr(g, "ssid") : jstr(doc, "ssid"), jstr(g, "password"), jstr(g, "gateway"));
        print_on(jget(g, "on"));
        printf("\n");
    }
    cJSON_Delete(doc);
}

static void list_wifi(void) {
    cJSON *doc = segap_cfg_stored(NULL);
    const cJSON *w, *list = jget(jget(doc, "esp32"), "wifi");
    if (!cJSON_GetArraySize(list)) printf("The device joins no Wi-Fi network yet.\n");
    cJSON_ArrayForEach(w, list) printf("  \"%s\"%s\n", jstr(w, "ssid"), *jstr(w, "password") ? "" : ", open");
    cJSON_Delete(doc);
}

static void cmd_wifi(int n, char **w) {
    segap_cfg_result_t res;
    if (n == 1) { list_wifi(); core_usage("wifi"); return; }
    if (n != 3) { core_usage("wifi"); return; }
    result(segap_cfg_set_wifi(w[1], w[2], SEGAP_BY_CONSOLE, &res), &res);
}

static void cmd_forget(int n, char **w) {
    segap_cfg_result_t res;
    if (n != 2) { core_usage("forget"); return; }
    result(segap_cfg_set_wifi(w[1], NULL, SEGAP_BY_CONSOLE, &res), &res);
}

static void cmd_enroll(int n, char **w) {
    segap_why_t why = { 0 };
    bool link = n == 2 && !strncmp(w[1], "segap://", 8);
    if (!link && n != 3) { core_usage("enroll"); return; }
    esp_err_t e = segap_agent_enroll(w[1], link ? NULL : w[2], &why);
    if (e == ESP_OK) printf("Started. \"status\" shows how far it is.\n");
    else printf("Not started: %s\n", why.text[0] ? why.text : esp_err_to_name(e));
}

static void log_level(int n, char **w) {
    static const char *const names[] = { "none", "error", "warn", "info", "debug" };
    int level = -1;
    for (int i = 0; n == 4 && i < 5; i++) if (!strcmp(w[3], names[i])) level = i;
    if (level < 0 || segap_log_level(w[2], (esp_log_level_t)level) != ESP_OK) printf("Usage: log level <net|usb|ts|...> <none|error|warn|info|debug>\n");
    else printf("The level of \"%s\" is \"%s\" until the next restart.\n", w[2], w[3]);
}

static void cmd_log(int n, char **w) {
    if (n > 1 && !strcmp(w[1], "level")) { log_level(n, w); return; }
    if (n > 1 && !strcmp(w[1], "prev")) {
        char *t = segap_log_previous();
        core_console_print(t ? t : "Nothing is left of the log before the last start.\n");
        free(t);
        return;
    }
    int lines = n > 1 ? atoi(w[1]) : 50;
    char *t = segap_log_read(n > 2 ? w[2] : "app", lines);
    if (!t) { core_usage("log"); return; }
    core_console_print(t);
    free(t);
}

// One line for the console of a HaLow board on USB. For finding faults: its "config export" and the like show its secrets, but whoever
// types here has the board in hand; from a distance console_rules.c lets only some pass.
static void cmd_rc32(int n, char **w) {
    segap_usb_board_t b;
    char serial[13];
    const char *line = console_rc32(raw, serial);
    if (!line || !*line) { core_usage("rc32"); return; }
    if (serial[0] ? segap_usb_board(serial, &b) != ESP_OK : !segap_usb_boards(&b, 1)) { puts(serial[0] ? "This board isn't plugged in" : "No HaLow board is plugged in"); return; }
    segap_why_t why = { "" };
    char *a = NULL;
    bool json = !strcmp(line, "status") || !strcmp(line, "clients") || !strcmp(line, "config");      // over when the object is
    uint32_t most = json ? 5000 : !strcmp(line, "log") ? 3000 : UINT32_MAX;     // nobody knows when a log is complete
    if (segap_usb_console(b.serial, line, json ? SEGAP_ANSWER_JSON : SEGAP_ANSWER_TEXT, patience < most ? patience : most, &a, &why) != ESP_OK) puts(why.text);
    else puts(a);
    free(a);
}

// ---------------------------------------------------------------- for looking after it

static int by_time(const void *a, const void *b) {
    const TaskStatus_t *x = a, *y = b;
    return x->ulRunTimeCounter < y->ulRunTimeCounter ? 1 : x->ulRunTimeCounter > y->ulRunTimeCounter ? -1 : 0;
}

static void cmd_tasks(int n, char **w) {        // the load of the last second
    UBaseType_t max = uxTaskGetNumberOfTasks() + 8, have, now;
    TaskStatus_t *a = core_psram(max * sizeof *a), *b = core_psram(max * sizeof *b);
    configRUN_TIME_COUNTER_TYPE t0, t1;
    char *silent = core_psram(600);
    if (a && b && silent) {
        have = uxTaskGetSystemState(a, max, &t0);
        vTaskDelay(pdMS_TO_TICKS(1000));
        now = uxTaskGetSystemState(b, max, &t1);
        for (UBaseType_t i = 0; i < now; i++) {
            UBaseType_t k = 0;
            while (k < have && a[k].xHandle != b[i].xHandle) k++;
            b[i].ulRunTimeCounter -= k < have ? a[k].ulRunTimeCounter : 0;
        }
        qsort(b, now, sizeof *b, by_time);
        printf("%u tasks. CPU: %% of one core in the last second; stack: bytes never used; state: X runs, R ready, B blocked, S suspended\n", (unsigned)now);
        for (UBaseType_t i = 0; i < now; i++) printf("%-16s %5.1f %%  prio %2u  stack %5lu  %c\n", b[i].pcTaskName, b[i].ulRunTimeCounter * 100.0 / (t1 - t0 ? t1 - t0 : 1),
                                                     (unsigned)b[i].uxCurrentPriority, (unsigned long)b[i].usStackHighWaterMark, "XRBSDI"[b[i].eCurrentState < 5 ? b[i].eCurrentState : 5]);
        core_supervisor_text(silent, 600);
        printf("Watched, silent for: %s\n", silent);
    }
    free(a);
    free(b);
    free(silent);
}

static void memory(const char *name, uint32_t caps) {
    printf("%-22s %7u KB free, lowest %7u, largest block %7u\n", name, (unsigned)(heap_caps_get_free_size(caps) / 1024),
           (unsigned)(heap_caps_get_minimum_free_size(caps) / 1024), (unsigned)(heap_caps_get_largest_free_block(caps) / 1024));
}
static void cmd_mem(int n, char **w) {
    memory("internal, for DMA", MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA);
    memory("internal", MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    memory("PSRAM", MALLOC_CAP_SPIRAM);
}

// ---- crashes, shown and made

typedef enum { TEST_PANIC, TEST_HANG } test_t;
static struct { test_t what; char task[17]; } test;

static void test_task(void *arg) {              // stack in PSRAM, as half of the real ones: the dump has to cope with that
    vTaskDelay(pdMS_TO_TICKS(2000));            // so that the answer still goes out
    if (test.what == TEST_PANIC) abort();
    bool there = core_supervisor_test(test.task);
    segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, there ? "test: the task %s stands still now" : "test: there is no task %s", test.task);
    vTaskDeleteWithCaps(NULL);
}

static void show_crash(void) {
    segap_crash_t c;
    guard_rec_t r;
    printf("Last start: %s\n", segap_last_start());
    core_guard_get(&r);
    printf("Bad starts in a row: %u, way to the server: %s%s%s%s\n", r.bad, r.way[0] ? r.way : "none yet", r.no_way ? " (left out for now)" : "", r.off[0] ? ", left out: " : "", r.off);
    if (!segap_crash(&c)) { printf("No crash is stored.\n"); return; }
    printf("Last crash: task %s, firmware %s (ELF %s), PC 0x%08lx, %s\n", c.task, c.version, c.sha, (unsigned long)c.pc, c.reason);
    if (c.size) printf("Its dump has %lu bytes.\n", (unsigned long)c.size);
    else printf("There is no dump of it.\n");
}

static void cmd_crash(int n, char **w) {
    const char *what = n == 2 ? w[1] : "";
    if (!strcmp(what, "show")) { show_crash(); return; }
    if (!strcmp(what, "erase")) { printf(segap_crash_erase() == ESP_OK ? "Removed.\n" : "The flash can't be written.\n"); return; }
    if (!strcmp(what, "radio")) { segap_net_radio_kill(); printf("The radio is held in reset until the next restart.\n"); return; }
    bool hang = !strncmp(what, "hang-", 5) && what[5];
    if (!hang && strcmp(what, "panic")) { core_usage("crash"); return; }
    test.what = hang ? TEST_HANG : TEST_PANIC;
    strlcpy(test.task, hang ? what + 5 : "", sizeof test.task);
    if (core_task(test_task, "sg_test", 4096, NULL, 3, false, NULL) == ESP_OK) printf(hang ? "The task stops in 2 s.\n" : "The device crashes in 2 s.\n");
}

static void cmd_safe(int n, char **w) {
    int mode = n < 2 ? -1 : !strcmp(w[1], "off") ? 0 : !strcmp(w[1], "on") || !strcmp(w[1], "1") ? 1 : !strcmp(w[1], "2") ? 2 : -1;
    if (mode < 0) { printf("Safe mode: %d\n", segap_safe_mode()); core_usage("safe"); return; }
    core_guard_mode(mode);
    segap_restart(mode ? "safe mode was asked for" : "leaving safe mode", 1500);
    printf("The device restarts in %s.\n", mode ? "safe mode" : "normal mode");
}

static void cmd_fw(int n, char **w) {
    segap_why_t why = { "" };
    if (n != 2 || strcmp(w[1], "back")) { core_usage("fw"); return; }
    printf("%s\n", segap_update_back(&why) == ESP_OK ? "The device restarts with the other firmware." : why.text);
}

static void cmd_remote(int n, char **w) {
    if (n == 2 && (!strcmp(w[1], "on") || !strcmp(w[1], "off"))) {
        if (segap_remote_allow(w[1][1] == 'n') != ESP_OK) printf("The flash can't be written.\n");
    } else if (n != 1) { core_usage("remote"); return; }
    printf("Remote access for tests is %s.\n", segap_remote_allowed() ? "on: whoever controls the management server can run any firmware on this device" : "off");
}

static void cmd_reset(int n, char **w) {
    if (n != 2 || strcmp(w[1], "yes")) {
        printf("This removes all settings, passwords, the enrollment and the Tailscale login. The firmware stays.\nTo do it, type: reset yes\n");
        return;
    }
    segap_factory_reset();
    printf("The device restarts as a new one. Files on the SD card stay.\n");
}

static void cmd_flash(int n, char **w) {
    segap_usbport_state_t s = segap_usbport_state(NULL);
    if (s == SEGAP_USBPORT_CONSOLE || s == SEGAP_USBPORT_HELD || s == SEGAP_USBPORT_ERROR) { printf("The main USB port is the console already: start the flashing tool.\n"); return; }
    printf("The device restarts with the console on its main USB port, once. Then start the flashing tool.\n");
    segap_usbport_flash();
}

static void cmd_restart(int n, char **w) { segap_restart("asked for on the console", 300); }

static void cmd_mqtt(int n, char **w) {
    segap_mqtt_status_t s;
    segap_mqtt_names_t m;
    segap_mqtt_status(&s);
    bool on = segap_mqtt_names(&m);
    static const char *const words[] = { "off", "waiting", "connecting", "connected" };
    printf("MQTT:       %s%s%s for %lu s\n", s.state <= SEGAP_MQTT_CONNECTED ? words[s.state] : "?", s.broker[0] ? ", broker " : "", s.broker, (unsigned long)s.since_s);
    if (s.broker[0]) printf("            %s\n", s.tls ? "with TLS, the certificate checked" : "without TLS");
    if (s.error[0]) printf("            %s\n", s.error);
    if (on) printf("Topics:     %s/%s/status, state, location, ...%s%s%s\n", m.base, m.device, m.prefix[0] ? "; Home Assistant discovery under " : "; no discovery",
                   m.prefix, m.location ? "; the position too" : "");
    printf("Messages:   %lu sent, %lu dropped, %u waiting; %lu connections since the start\n", (unsigned long)s.published, (unsigned long)s.dropped, (unsigned)s.queued, (unsigned long)s.connects);
    if (!on && s.state == SEGAP_MQTT_OFF && !s.error[0]) printf("Switched on with esp32.mqtt.enabled: the setup page, MQTT / Home Assistant.\n");
}

static void print_update(void) {
    cJSON *s = segap_status_json();
    const cJSON *u = jget(s, "update"), *c = jget(u, "checked"), *l = jget(u, "last"), *src = jget(u, "source"), *x;
    printf("Firmware:   %s %s%s\n", jstr(s, "product"), jstr(s, "version"), cJSON_IsTrue(jget(u, "trial")) ? ", on trial" : "");
    if (!cJSON_IsObject(src)) printf("Releases:   none: this firmware has no source of releases; only images (setup page) can be installed\n");
    else printf("Releases:   github.com/%s, tags %s<version>, files %s_<version>_<board>-rev<n>.bin\n", jstr(src, "repo"), jstr(src, "tag"), jstr(src, "asset"));
    printf("By itself:  %s", jstr(u, "auto"));
    if (jget(u, "nextCheckS") && cJSON_IsNumber(jget(u, "nextCheckS"))) printf(", the next look in %d min", jint(u, "nextCheckS") / 60);
    if (cJSON_IsObject(jget(u, "window"))) printf(", installs only %s-%s", jstr(jget(u, "window"), "from"), jstr(jget(u, "window"), "to"));
    printf("%s\n", cJSON_IsTrue(jget(u, "pre")) ? ", pre-releases count" : "");
    if (*jstr(u, "busy")) printf("Now:        %s\n", jstr(u, "busy"));
    if (strcmp(jstr(u, "state"), "NONE")) printf("Loading:    %s %s, %d of %d KB %s\n", jstr(u, "state"), jstr(u, "version"), jint(u, "done") / 1024, jint(u, "size") / 1024, jstr(u, "message"));
    if (cJSON_IsObject(c)) {
        if (*jstr(c, "error")) printf("GitHub:     %s\n", jstr(c, "error"));
        else printf("GitHub:     the newest is %s%s %s\n", *jstr(c, "newest") ? jstr(c, "newest") : "none", cJSON_IsTrue(jget(c, "newer")) ? ", newer than this one:" : "", jstr(c, "url"));
    }
    if (cJSON_IsObject(l)) printf("Last:       %s%s: %s\n", jstr(l, "version"), cJSON_IsTrue(jget(l, "auto")) ? " (by itself)" : "", jstr(l, "message"));
    if (cJSON_GetArraySize(jget(u, "refused"))) {
        printf("Went back:  ");
        cJSON_ArrayForEach(x, jget(u, "refused")) printf("%s ", x->valuestring);
        printf("(never installed by itself again)\n");
    }
    cJSON_Delete(s);
}

static void cmd_update(int n, char **w) {
    segap_why_t why = { "" };
    if (n == 1 || (n == 2 && !strcmp(w[1], "status"))) { print_update(); return; }
    if (n == 2 && !strcmp(w[1], "check")) {
        if (segap_release_check(&why) != ESP_OK) { printf("%s\n", why.text); return; }
        printf("SegAP looks for the releases on GitHub; \"update status\" shows what it found.\n");
        return;
    }
    if ((n == 2 || n == 3) && !strcmp(w[1], "install")) {
        if (segap_release_install(n == 3 ? w[2] : NULL, &why) != ESP_OK) { printf("%s\n", why.text); return; }
        printf("%s %s is looked up and loaded; then the device restarts and tries it. \"update status\" follows it.\n", n == 3 ? "Version" : "The newest release", n == 3 ? w[2] : "");
        return;
    }
    core_usage("update");
}

static void cmd_help(int n, char **w) {
    printf("Names with blanks need quotes: wifi \"My network\" \"my password\"\n");
    for (const command_t *c = commands; c->name; c++) printf("  %s\n", c->usage);
}

static const command_t commands[] = {
    { "help", "help", cmd_help },
    { "status", "status", cmd_status },
    { "hotspot", "hotspot                           shows the networks' names and passwords", cmd_hotspot },
    { "wifi", "wifi <name> <password>            joins a Wi-Fi network; password \"\" = open network", cmd_wifi },
    { "forget", "forget <name>                     doesn't join that network any more", cmd_forget },
    { "enroll", "enroll <link>, or enroll <server> <code>", cmd_enroll },
    { "log", "log [lines] [app|radio|usb], log prev (before the last start), log level <tag> <level>", cmd_log },
    { "rc32", "rc32 [serial] <command>           one command for a HaLow board on USB, e.g. rc32 status", cmd_rc32 },
    { "restart", "restart", cmd_restart },
    { "net", "net                               uplinks, radio, networks and devices in detail", core_cmd_net },
    { "ts", "ts                                Tailscale, and how the management server is reached", core_cmd_ts },
    { "plan", "plan                              what the settings mean: networks, addresses, boards, uplinks", core_cmd_plan },
    { "settings", "settings [keep|undo]              a change on trial: keep it, or take it back", core_cmd_settings },
    { "ports", "ports [look]                      Ethernet and the main USB port; look: for the Ethernet module again", core_cmd_ports },
    { "usb", "usb [again [serial]]              the boards on USB; again: send settings that failed once more", core_cmd_usb },
    { "survey", "survey [5g]                       how full the Wi-Fi channels are; takes 25 s", core_cmd_survey },
    { "gps", "gps [look|raw|play [file]|stop]   receiver and position", segap_gps_command },
    { "card", "card [list [folder]|eject|mount]  the SD card", core_cmd_card },
    { "pins", "pins                              who uses which GPIO", core_cmd_pins },
    { "tasks", "tasks                             load and stacks", cmd_tasks },
    { "mem", "mem", cmd_mem },
    { "crash", "crash show|erase; for tests: crash panic|radio|hang-<task>, e.g. crash hang-agent", cmd_crash },
    { "safe", "safe on|2|off                     safe mode, from the next start on (restarts)", cmd_safe },
    { "fw", "fw back                           the other firmware again (restarts)", cmd_fw },
    { "flash", "flash                             one start with the main USB port as the console, for flashing by cable", cmd_flash },
    { "uplink", "uplink use <name>|auto, for tests: uplink fault <name> <none|link|gateway|internet> [seconds]", core_cmd_uplink },
    { "remote", "remote [on|off]                   remote access for tests", cmd_remote },
    { "mqtt", "mqtt                              the MQTT broker, topics, messages sent and dropped", cmd_mqtt },
    { "update", "update [status|check|install [version]]  releases on GitHub: look, install (restarts)", cmd_update },
    { "reset", "reset yes                         back to a new device", cmd_reset },
    { 0 } };

static void run(char *line) {       // with `lock` held
    char *w[WORDS], serial[13];
    if (!sg_utf8_ok(line)) { printf("The terminal must send UTF-8.\n"); return; }
    if (console_rc32(line, serial)) { raw = line; cmd_rc32(0, NULL); return; }
    int n = sg_split(line, w, WORDS);
    if (n == 0) return;
    if (n == -1) { printf("A quote is not closed.\n"); return; }
    if (n < 0) { printf("Too many words. Names with blanks need quotes.\n"); return; }
    for (const command_t *c = commands; c->name; c++) if (!strcmp(c->name, w[0])) { c->run(n, w); return; }
    printf("Unknown command. \"help\" lists them.\n");
}

// ---------------------------------------------------------------- from a distance

#define REMOTE "remote"             // secret store: "1" on, "0" off
static atomic_bool remote;

// Off without a stored value. 0.2.1 has written "on" at its first start: a device that is looked after from a distance must not lose
// these tools with the update that needs them most. After a factory reset it is off: somebody gives the device away, or wants it as it came.
void core_remote_start(bool after_reset) {
    static StaticSemaphore_t mem;
    char v[4];
    lock = xSemaphoreCreateMutexStatic(&mem);
    if (after_reset) segap_secret_set(REMOTE, "0");     // also when the reset was not complete
    atomic_store(&remote, segap_secret_get(REMOTE, v, sizeof v) == ESP_OK && v[0] == '1');
}

bool segap_remote_allowed(void) { return atomic_load(&remote); }

esp_err_t segap_remote_allow(bool on) {
    esp_err_t e = segap_secret_set(REMOTE, on ? "1" : "0");
    if (e != ESP_OK) return e;
    atomic_store(&remote, on);
    segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "remote access for tests is %s", on ? "on" : "off");
    return ESP_OK;
}

static esp_err_t catch(const char *line, uint32_t timeout_ms, char **out, segap_why_t *why) {
    size_t size = 0;
    char *copy = strdup(line);
    FILE *f = copy ? open_memstream(out, &size) : NULL, *was = stdout;
    if (!f) { free(copy); return segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory"); }
    patience = timeout_ms > 2000 ? timeout_ms - 1000 : 1000;
    stdout = f;                     // this task's own: what the command prints goes into the memory
    run(copy);
    stdout = was;
    patience = PATIENCE;
    sg_wipe(copy, strlen(copy));
    free(copy);
    if (fclose(f) != 0 || !*out) return segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
    sg_scrub_text(*out);
    return ESP_OK;
}

esp_err_t segap_console_run(const char *line, bool dangerous, uint32_t timeout_ms, char **out, segap_why_t *why) {
    *out = NULL;
    size_t n = line ? strlen(line) : 0;
    if (!n || n > 600 || strpbrk(line, "\r\n")) return segap_fail(why, ESP_ERR_INVALID_ARG, "A command is one line of 1 to 600 characters");
    console_class_t c = console_class(line);
    if (c == CONSOLE_LOCAL) return segap_fail(why, ESP_ERR_NOT_ALLOWED, "This command works only on the device's own USB console");
    if (c == CONSOLE_DANGEROUS && !dangerous) return segap_fail(why, ESP_ERR_NOT_ALLOWED, "This command can interrupt the device: send it with \"dangerous\"");
    // A short wait, and it counts: nobody may be there any more when a command that restarts something finally runs, and the agent's workers
    // are needed for other requests
    if (timeout_ms < 1000 || timeout_ms > 30000) timeout_ms = timeout_ms < 1000 ? 1000 : 30000;
    uint32_t wait = timeout_ms / 4 < 2000 ? timeout_ms / 4 : 2000;
    int64_t t0 = core_ms();
    if (!lock || xSemaphoreTake(lock, pdMS_TO_TICKS(wait)) != pdTRUE) return segap_fail(why, ESP_ERR_INVALID_STATE, "Another command is still running, try again when it is over");
    segap_log(ESP_LOG_INFO, SEGAP_LOG_CORE, "console from a distance: %.60s", line);
    esp_err_t e = catch(line, timeout_ms - (uint32_t)(core_ms() - t0), out, why);
    xSemaphoreGive(lock);
    return e;
}

// ---------------------------------------------------------------- the port

static esp_err_t open_port(void) {
    if (segap_board()->console == SEGAP_CONSOLE_USB_JTAG) {
        usb_serial_jtag_driver_config_t c = { .tx_buffer_size = 1024, .rx_buffer_size = 1024 };
        esp_err_t e = usb_serial_jtag_is_driver_installed() ? ESP_OK : usb_serial_jtag_driver_install(&c);
        if (e == ESP_OK) usb_serial_jtag_vfs_use_driver();
        return e;
    }
    esp_err_t e = uart_is_driver_installed(UART_NUM_0) ? ESP_OK : uart_driver_install(UART_NUM_0, 1024, 0, 0, NULL, 0);
    if (e == ESP_OK) uart_vfs_dev_use_driver(UART_NUM_0);
    return e;
}

// The main port as a network adapter has a serial port of its own: then the console and the log's lines are there.
static const segap_console_io_t *_Atomic other;

void segap_console_io(const segap_console_io_t *io) { atomic_store(&other, io); }

bool core_other_end(const char *text, size_t n) {
    const segap_console_io_t *io = atomic_load(&other);
    if (!io) return false;
    for (size_t at = 0, line; at < n; at += line) {         // terminals want CR and LF
        const char *end = memchr(text + at, '\n', n - at);
        size_t part = end ? (size_t)(end - text) - at : n - at;
        if (part) io->write(text + at, part);
        if (end) io->write("\r\n", 2);
        line = part + (end != NULL);
    }
    return true;
}

static ssize_t write_other(void *cookie, const char *data, size_t n) { core_other_end(data, n); return (ssize_t)n; }

// This task's stdout goes where the console is.
static bool moved(void) {
    static const segap_console_io_t *now;
    static FILE *own, *there;
    const segap_console_io_t *io = atomic_load(&other);
    if (io == now) return false;
    if (!own) own = stdout;
    fflush(stdout);
    if (io && !there) there = fopencookie(NULL, "w", (cookie_io_functions_t){ .write = write_other });
    stdout = io && there ? there : own;
    now = io;
    return true;
}

static int read_port(uint8_t *b, size_t n) {
    const segap_console_io_t *io = atomic_load(&other);
    if (io) return io->read(b, n, 1000);
    if (segap_board()->console == SEGAP_CONSOLE_USB_JTAG) return usb_serial_jtag_read_bytes(b, n, pdMS_TO_TICKS(1000));
    int got = uart_read_bytes(UART_NUM_0, b, 1, pdMS_TO_TICKS(1000));      // the first one, then what else is there
    if (got < 1) return got;
    int more = uart_read_bytes(UART_NUM_0, b + 1, n - 1, 0);
    return more > 0 ? got + more : got;
}

// A board that nobody set up yet says how to begin.
static void welcome(void) {
    cJSON *doc = segap_cfg_get(NULL);
    segap_agent_status_t a;
    segap_agent_status(&a);
    if (doc && !a.enrolled && !cJSON_GetArraySize(jget(jget(doc, "esp32"), "wifi"))) {
        printf("\nThis device is not set up yet. Join its Wi-Fi and open the setup page, or type \"help\" here.\n");
        cmd_hotspot(0, NULL);
    }
    cJSON_Delete(doc);
}

static void console_loop(void *arg) {
    static line_t line;
    uint8_t b[64];
    char echo[8];
    welcome();
    for (;;) {
        if (moved()) { sg_line_reset(&line); fputs("> ", stdout); fflush(stdout); }
        int n = read_port(b, sizeof b);
        if (n < 0) vTaskDelay(pdMS_TO_TICKS(1000));
        for (int i = 0; i < n; i++) {
            line_event_t e = sg_line_feed(&line, b[i], echo);
            fputs(echo, stdout);
            if (e == LINE_MORE) continue;
            if (e == LINE_DONE) {
                xSemaphoreTake(lock, portMAX_DELAY);
                run(line.text);
                xSemaphoreGive(lock);
            }
            sg_line_reset(&line);
            fputs("> ", stdout);
        }
        fflush(stdout);
        sg_wipe(b, sizeof b);
    }
}

esp_err_t segap_console_start(void) {
    esp_err_t e = open_port();
    return e == ESP_OK ? core_task(console_loop, "sg_console", 6144, NULL, 3, false, NULL) : e;
}
