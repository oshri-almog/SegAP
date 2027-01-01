// The commands on the board's USB port (or UART0): what the setup page offers, for a board without a network.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "core_int.h"
#include "driver/uart.h"
#include "driver/uart_vfs.h"
#include "driver/usb_serial_jtag.h"
#include "driver/usb_serial_jtag_vfs.h"
#include "line.h"
#include "text.h"

#define WORDS 6
typedef struct { const char *name, *usage; void (*run)(int n, char **w); } command_t;
static const command_t commands[];

static const char *jstr(const cJSON *o, const char *key) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    return cJSON_IsString(v) ? v->valuestring : "";
}
static int jint(const cJSON *o, const char *key) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    return cJSON_IsNumber(v) ? v->valueint : 0;
}
static const cJSON *jget(const cJSON *o, const char *key) { return cJSON_GetObjectItemCaseSensitive(o, key); }

static void usage(const char *name) {
    for (const command_t *c = commands; c->name; c++) if (!strcmp(c->name, name)) printf("Usage: %s\n", c->usage);
}

static void result(esp_err_t e, segap_cfg_result_t *res) {
    const cJSON *p;
    if (e == ESP_OK) printf(res->changed ? "Saved.\n" : "Nothing to change.\n");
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
        printf("  %-5s     %s%s%s%s%s%s%s\n", jstr(u, "name"), cJSON_IsTrue(jget(u, "up")) ? "up " : "down", jstr(u, "ip"), *jstr(u, "ssid") ? ", " : "", jstr(u, "ssid"),
               cJSON_IsTrue(net) ? ", internet works" : cJSON_IsFalse(net) ? ", no internet" : "", cJSON_IsTrue(jget(u, "current")) ? ", in use" : "",
               *jstr(u, "problem") ? ": " : "");
        if (*jstr(u, "problem")) printf("            %s\n", jstr(u, "problem"));
    }
}

static void cmd_status(int n, char **w) {
    cJSON *s = segap_status_json();
    if (!s) { printf("No state yet.\n"); return; }
    const cJSON *h = jget(s, "hotspot"), *t = jget(s, "tailscale"), *v = jget(s, "server"), *c = jget(s, "config"), *m = jget(s, "memory"), *x;
    printf("%s %s on %s, up %d s\nName:       %s\n", jstr(s, "product"), jstr(s, "version"), jstr(s, "model"), jint(s, "uptimeS"), jstr(s, "name"));
    show_uplinks(s);
    printf("Hotspot:    %s, \"%s\", channel %d, address %s, %d devices %s\n", jstr(h, "state"), jstr(h, "ssid"), jint(h, "channel"), jstr(h, "ip"),
           cJSON_GetArraySize(jget(h, "clients")), jstr(h, "reason"));
    cJSON_ArrayForEach(x, jget(s, "boards")) printf("RC32:       %s, serial %s, %s, address %s %s\n", jstr(x, "name"), jstr(x, "serial"), jstr(x, "state"), jstr(x, "ip"), jstr(x, "error"));
    printf("Tailscale:  %s %s %s %s\n", jstr(t, "state"), jstr(t, "ip"), jstr(t, "name"), jstr(t, "error"));
    printf("Server:     %s %s %s\n", jstr(v, "state"), jstr(v, "url"), jstr(v, "message"));
    printf("Settings:   revision %.8s", jstr(c, "rev"));
    if (jint(c, "trialS")) printf(", on trial for another %d s", jint(c, "trialS"));
    printf("\nMemory:     internal %d KB free (lowest %d KB), PSRAM %d KB\n", jint(m, "internalFree") / 1024, jint(m, "internalMin") / 1024, jint(m, "psramFree") / 1024);
    cJSON_ArrayForEach(x, jget(s, "warnings")) printf("Warning:    %s\n", x->valuestring);
    cJSON_Delete(s);
}

// ---------------------------------------------------------------- the others

static const cJSON *first_on(const cJSON *doc) {
    const cJSON *g;
    cJSON_ArrayForEach(g, jget(doc, "groups")) if (!cJSON_IsFalse(jget(g, "enabled"))) return g;
    return NULL;
}

// The one place that shows the hotspot's password: who reads this holds the board in the hand.
static void cmd_hotspot(int n, char **w) {
    cJSON *doc = segap_cfg_get(NULL);
    const cJSON *g = first_on(doc);
    printf("Network \"%s\", password %s, setup page http://%s\n", jstr(doc, "ssid"), jstr(g, "password"), jstr(g, "gateway"));
    cJSON_Delete(doc);
}

static void list_wifi(void) {
    cJSON *doc = segap_cfg_get(NULL);
    const cJSON *w, *list = jget(jget(doc, "esp32"), "wifi");
    if (!cJSON_GetArraySize(list)) printf("The board joins no Wi-Fi network yet.\n");
    cJSON_ArrayForEach(w, list) printf("  \"%s\"%s\n", jstr(w, "ssid"), *jstr(w, "password") ? "" : ", open");
    cJSON_Delete(doc);
}

static void cmd_wifi(int n, char **w) {
    segap_cfg_result_t res;
    if (n == 1) { list_wifi(); usage("wifi"); return; }
    if (n != 3) { usage("wifi"); return; }
    result(segap_cfg_set_wifi(w[1], w[2], SEGAP_BY_CONSOLE, &res), &res);
}

static void cmd_forget(int n, char **w) {
    segap_cfg_result_t res;
    if (n != 2) { usage("forget"); return; }
    result(segap_cfg_set_wifi(w[1], NULL, SEGAP_BY_CONSOLE, &res), &res);
}

static void cmd_enroll(int n, char **w) {
    segap_why_t why = { 0 };
    bool link = n == 2 && !strncmp(w[1], "segap://", 8);
    if (!link && n != 3) { usage("enroll"); return; }
    esp_err_t e = segap_agent_enroll(w[1], link ? NULL : w[2], &why);
    if (e == ESP_OK) printf("Started. \"status\" shows how far it is.\n");
    else printf("Not started: %s\n", why.text[0] ? why.text : esp_err_to_name(e));
}

static void cmd_log(int n, char **w) {
    int lines = n > 1 ? atoi(w[1]) : 50;
    char *t = segap_log_read(n > 2 ? w[2] : "app", lines);
    if (!t) { usage("log"); return; }
    core_console_print(t);
    free(t);
}

// One line for the console of the HaLow board on USB, everything it prints for 3 s. For finding faults: its "config export" and
// the like show its secrets, but whoever types here has the board in hand.
static void cmd_rc32(int n, char **w) {
    segap_usb_board_t b;
    char line[200] = "";
    if (n < 2) { usage("rc32"); return; }
    for (int i = 1; i < n; i++) { if (i > 1) strlcat(line, " ", sizeof line); strlcat(line, w[i], sizeof line); }
    if (!segap_usb_boards(&b, 1)) { puts("No HaLow board is plugged in"); return; }
    segap_why_t why = { "" };
    char *a = NULL;
    if (segap_usb_console(b.serial, line, SEGAP_ANSWER_TEXT, 3000, &a, &why) != ESP_OK) puts(why.text);
    else puts(a);
    free(a);
}

static void cmd_reset(int n, char **w) {
    if (n != 2 || strcmp(w[1], "yes")) {
        printf("This removes all settings, passwords, the enrollment and the Tailscale login. The firmware stays.\nTo do it, type: reset yes\n");
        return;
    }
    segap_factory_reset();
    printf("The board restarts as a new one.\n");
}

static void cmd_restart(int n, char **w) { segap_restart("asked for on the console", 300); }

static void cmd_help(int n, char **w) {
    printf("Names with blanks need quotes: wifi \"My network\" \"my password\"\n");
    for (const command_t *c = commands; c->name; c++) printf("  %s\n", c->usage);
}

static const command_t commands[] = {
    { "help", "help", cmd_help },
    { "status", "status", cmd_status },
    { "hotspot", "hotspot                           shows the hotspot's name and password", cmd_hotspot },
    { "wifi", "wifi <name> <password>            joins a Wi-Fi network; password \"\" = open network", cmd_wifi },
    { "forget", "forget <name>                     doesn't join that network any more", cmd_forget },
    { "enroll", "enroll <link>, or enroll <server> <code>", cmd_enroll },
    { "log", "log [lines] [app|radio|usb]", cmd_log },
    { "rc32", "rc32 <command>                    one command for the HaLow board on USB, e.g. rc32 status", cmd_rc32 },
    { "restart", "restart", cmd_restart },
    { "reset", "reset yes                         back to a new board", cmd_reset },
    { 0 } };

static void run(char *line) {
    char *w[WORDS];
    if (!sg_utf8_ok(line)) { printf("The terminal must send UTF-8.\n"); return; }
    int n = sg_split(line, w, WORDS);
    if (n == 0) return;
    if (n == -1) { printf("A quote is not closed.\n"); return; }
    if (n < 0) { printf("Too many words. Names with blanks need quotes.\n"); return; }
    for (const command_t *c = commands; c->name; c++) if (!strcmp(c->name, w[0])) { c->run(n, w); return; }
    printf("Unknown command. \"help\" lists them.\n");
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

static int read_port(uint8_t *b, size_t n) {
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
        printf("\nThis board is not set up yet. Join its Wi-Fi and open the setup page, or type \"help\" here.\n");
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
        int n = read_port(b, sizeof b);
        if (n < 0) vTaskDelay(pdMS_TO_TICKS(1000));
        for (int i = 0; i < n; i++) {
            line_event_t e = sg_line_feed(&line, b[i], echo);
            fputs(echo, stdout);
            if (e == LINE_MORE) continue;
            if (e == LINE_DONE) run(line.text);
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

// ---------------------------------------------------------------- from a distance, other ends

// stub: R21
bool segap_remote_allowed(void) { return false; }
esp_err_t segap_remote_allow(bool on) { return ESP_ERR_NOT_SUPPORTED; }
esp_err_t segap_console_run(const char *line, bool dangerous, uint32_t timeout_ms, char **out, segap_why_t *why) {
    *out = NULL;
    return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "The remote console is not in this version");
}

// stub: CORE
void segap_console_io(const segap_console_io_t *io) { }
