// Console, settings and the choice of the role.
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_console.h"
#include "esp_chip_info.h"
#include "esp_idf_version.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "nvs_flash.h"
#include "esp_zigbee_version.h"
#include "partner.h"

role_t g_role;
uint8_t g_channel;
static const char *const NAMES[ROLE_COUNT] = { "none", "lamp", "lamp end", "sensor", "coordinator", "sniff" };

void say(const char *fmt, ...) {
    char b[320];
    int64_t ms = esp_timer_get_time() / 1000;
    int n = snprintf(b, sizeof b, "\r* %lld.%03d ", ms / 1000, (int)(ms % 1000));
    va_list a;
    va_start(a, fmt);
    int m = vsnprintf(b + n, sizeof b - n - 1, fmt, a);
    va_end(a);
    n = m < 0 ? n : m < (int)sizeof b - n - 1 ? n + m : (int)sizeof b - 2;
    b[n++] = '\n';
    fwrite(b, 1, n, stdout);      // one call: lines of two tasks don't mix
    fflush(stdout);
}

bool number(const char *s, long lo, long hi, long *out) {
    char *e;
    long v = strtol(s, &e, 0);
    if (e == s || *e || v < lo || v > hi) {
        say("\"%s\": a number from %ld to %ld is needed", s, lo, hi);
        return false;
    }
    *out = v;
    return true;
}

void command(const char *name, const char *help, int (*fn)(int, char **)) {
    esp_console_cmd_t c = { .command = name, .help = help, .func = fn };
    ESP_ERROR_CHECK(esp_console_cmd_register(&c));
}

uint32_t saved(const char *key, uint32_t otherwise) {
    nvs_handle_t h;
    uint32_t v = otherwise;
    if (nvs_open("partner", NVS_READONLY, &h) == ESP_OK) {
        nvs_get_u32(h, key, &v);
        nvs_close(h);
    }
    return v;
}

void save(const char *key, uint32_t value) {
    nvs_handle_t h;
    esp_err_t e = nvs_open("partner", NVS_READWRITE, &h);
    if (e == ESP_OK) {
        e = nvs_set_u32(h, key, value);
        if (e == ESP_OK) e = nvs_commit(h);
        nvs_close(h);
    }
    if (e != ESP_OK) say("saving \"%s\" failed: %s", key, esp_err_to_name(e));
}

static void restart(void) {
    say("restarting");
    vTaskDelay(pdMS_TO_TICKS(300));
    esp_restart();
}

// The network's data is erased at the next start, before the stack runs: it can't write it back.
static void forget_and_restart(void) {
    save("wipe", 1);
    restart();
}

static int cmd_role(int n, char **v) {
    if (n < 2) {
        say("role: %s", NAMES[g_role]);
        return 0;
    }
    role_t r = ROLE_COUNT;
    if (!strcmp(v[1], "none")) r = ROLE_NONE;
    else if (!strcmp(v[1], "lamp")) r = n > 2 && !strcmp(v[2], "end") ? ROLE_LAMP_END : ROLE_LAMP;
    else if (!strcmp(v[1], "sensor")) r = ROLE_SENSOR;
    else if (!strncmp(v[1], "coord", 5)) r = ROLE_COORD;
    else if (!strcmp(v[1], "sniff")) r = ROLE_SNIFF;
    if (r == ROLE_COUNT) {
        say("role none | lamp | lamp end | sensor | coordinator | sniff");
        return 0;
    }
    if (r == g_role) {
        say("role is %s already", NAMES[r]);
        return 0;
    }
    save("role", r);
    say("role: %s. The old role's network data is erased", NAMES[r]);
    forget_and_restart();
    return 0;
}

static int cmd_channel(int n, char **v) {
    long c = 0;
    if (n > 1) {
        if (strcmp(v[1], "auto") && !number(v[1], 11, 26, &c)) return 0;
        save("channel", c);
        g_channel = c;
    }
    if (g_channel) say("channel for forming and joining: %u%s", g_channel, n > 1 ? " (from the next start on: type restart)" : "");
    else say("channel for forming and joining: auto%s", n > 1 ? " (from the next start on: type restart)" : "");
    return 0;
}

static int cmd_reset(int n, char **v) {
    if (g_role != ROLE_NONE && g_role != ROLE_SNIFF) zb_leave();
    say("network data erased; role and channel stay");
    forget_and_restart();
    return 0;
}

static int cmd_restart(int n, char **v) {
    restart();
    return 0;
}

static void part(const char *name, bool wipe) {
    esp_err_t e = wipe ? nvs_flash_erase_partition(name) : ESP_OK;
    if (e == ESP_OK) e = nvs_flash_init_partition(name);
    if (e != ESP_OK) {        // left over from the firmware before this one
        nvs_flash_erase_partition(name);
        e = nvs_flash_init_partition(name);
    }
    ESP_ERROR_CHECK(e);
}

void app_main(void) {
    part("nvs", false);
    bool wipe = saved("wipe", 0);
    part("zbnet", wipe);
    if (wipe) save("wipe", 0);
    g_role = saved("role", ROLE_NONE);
    if (g_role >= ROLE_COUNT) g_role = ROLE_NONE;
    g_channel = saved("channel", 0);

    esp_console_repl_t *repl;
    esp_console_repl_config_t rc = ESP_CONSOLE_REPL_CONFIG_DEFAULT();
    rc.prompt = "partner>";
    rc.task_stack_size = 6144;
    esp_console_dev_usb_serial_jtag_config_t hw = ESP_CONSOLE_DEV_USB_SERIAL_JTAG_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_console_new_repl_usb_serial_jtag(&hw, &rc, &repl));
    command("role", "role [none | lamp | lamp end | sensor | coordinator | sniff]: show or change (erases the network data, restarts)", cmd_role);
    command("channel", "channel [11-26 | auto]: for forming, joining and listening", cmd_channel);
    command("reset", "leave the network, erase all network data, restart. Role and channel stay", cmd_reset);
    command("restart", "restart the board, keep everything", cmd_restart);

    esp_chip_info_t ci;
    esp_chip_info(&ci);
    char ch[8] = "auto";
    if (g_channel) snprintf(ch, sizeof ch, "%u", g_channel);
    say("SegAP test partner. ESP32-C5 v%d.%d, ESP-IDF %s, esp-zigbee-lib %d.%d.%d, role %s, channel %s", ci.revision / 100, ci.revision % 100,
        esp_get_idf_version(), ESP_ZIGBEE_VER_MAJOR, ESP_ZIGBEE_VER_MINOR, ESP_ZIGBEE_VER_PATCH, NAMES[g_role], ch);
    if (wipe) say("the network data was erased");
    if (g_role == ROLE_NONE) say("nothing is on the air. Choose: role lamp | lamp end | sensor | coordinator | sniff");
    else if (g_role == ROLE_SNIFF) sniff_start();
    else zb_start();
    ESP_ERROR_CHECK(esp_console_start_repl(repl));
}
