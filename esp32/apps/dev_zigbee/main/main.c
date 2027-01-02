// A test firmware: Zigbee with the stack on the ESP32-P4, SegAP's radio firmware as its RCP over the lane, and Wi-Fi beside it on command.
// README.md says what to type. Nothing that is typed is stored but the last role of the Zigbee stack; the stack keeps its network in NVS.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "app.h"
#include "driver/uart.h"
#include "driver/uart_vfs.h"
#include "esp_app_desc.h"
#include "esp_console.h"
#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/task.h"
#include "lane_wire.h"
#include "line.h"
#include "nvs_flash.h"
#include "segap_radio.h"

#define WORDS 10
#define INTERNAL (MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA)     // stacks that flash may be written from

bool zb_key_pressed(void) {
    size_t n = 0;
    return uart_get_buffered_data_len(UART_NUM_0, &n) == ESP_OK && n;
}

static void show_radio(void) {
    static const char *const states[] = { "off", "there is none, or it is dead", "it still starts", "it has no lane: other firmware", "up", "silent" };
    static const char *const rcp[] = { "off", "running", "failed" };
    segap_lane_ask();
    vTaskDelay(pdMS_TO_TICKS(300));
    segap_lane_status_t s;
    segap_radio_fw_t f;
    segap_lane_uart_t u;
    segap_lane_status(&s);
    segap_radio_fw(&f);
    segap_lane_uart(&u);
    printf("radio: %s %s build %lu, ESP-IDF %d.%d.%d, abilities 0x%02x, link %s, started %lu times\n", f.chip, f.version, (unsigned long)f.running, s.idf >> 8, s.idf >> 4 & 15,
        s.idf & 15, s.abilities, states[s.state], (unsigned long)s.starts);
    printf("radio: lane %lu frames sent, %lu received, lost %lu out %lu in, last answer after %lu us\n", (unsigned long)s.sent, (unsigned long)s.received,
        (unsigned long)s.lost_out, (unsigned long)s.lost_in, (unsigned long)s.echo_us);
    if (s.known) {
        printf("radio: up %lu s, memory %lu free, %lu lowest, %lu largest block; it lost %lu in %lu out; Wi-Fi channel %d\n", (unsigned long)s.uptime_s,
            (unsigned long)s.heap_free, (unsigned long)s.heap_lowest, (unsigned long)s.heap_block, (unsigned long)s.radio_lost_in, (unsigned long)s.radio_lost_out, s.wifi_channel);
        printf("radio: RCP started %d times and took %lu bytes of memory, %lu bytes of its stack never used; stream %lu in, %lu out, lost %lu in %lu out (bytes)\n", s.rcp.starts, (unsigned long)s.rcp.heap,
            (unsigned long)s.rcp.stack_left, (unsigned long)s.rcp.in, (unsigned long)s.rcp.out, (unsigned long)s.rcp.lost_in, (unsigned long)s.rcp.lost_out);
    }
    printf("radio: RCP %s, reason %d\n", s.rcp.state < 3 ? rcp[s.rcp.state] : "?", s.rcp.reason);
    printf("radio: /dev/uart/2 %s, %lu read, %lu written, lost %lu in %lu out, at most %lu waiting\n", u.open ? "open" : "closed", (unsigned long)u.in, (unsigned long)u.out,
        (unsigned long)u.lost_in, (unsigned long)u.lost_out, (unsigned long)u.most);
}

static void cmd_radio(int n, char **w) { show_radio(); }

static void cmd_rcp(int n, char **w) {
    bool on = n == 2 && !strcmp(w[1], "on");
    if (!on && (n != 2 || strcmp(w[1], "off"))) { printf("rcp on|off\n"); return; }
    segap_why_t why = { "" };
    int64_t t = esp_timer_get_time();
    esp_err_t e = segap_lane_rcp(on, &why);
    printf("rcp: %s after %lld ms %s\n", e == ESP_OK ? w[1] : esp_err_to_name(e), (esp_timer_get_time() - t) / 1000, why.text);
}

static void cmd_echo(int n, char **w) {
    segap_lane_echo_t r;
    segap_why_t why = { "" };
    uint32_t bytes = n > 1 ? atoi(w[1]) : 50, count = n > 2 ? atoi(w[2]) : 100;
    esp_err_t e = segap_lane_echo(bytes, count, &r, &why);
    if (e != ESP_OK) printf("echo: %s\n", why.text);
    else printf("echo: %lu bytes, %lu sent, %lu back, %lu damaged, min %lu avg %lu max %lu us\n", (unsigned long)bytes, (unsigned long)r.sent, (unsigned long)r.received,
        (unsigned long)r.damaged, (unsigned long)r.min_us, (unsigned long)r.avg_us, (unsigned long)r.max_us);
}

static void cmd_log(int n, char **w) {
    static const char *const names[] = { "none", "error", "warn", "info" };
    for (int i = 0; n == 3 && i < 4; i++) if (!strcmp(w[2], names[i])) { esp_log_level_set(w[1], i); return; }
    printf("log <tag or *> none|error|warn|info\n");
}

static void cmd_restart(int n, char **w) { printf("restart\n"); vTaskDelay(pdMS_TO_TICKS(100)); esp_restart(); }

static void cmd_help(int n, char **w) {
    printf("zb form [channel 11-26]      a network of its own (coordinator); without a channel the quietest\n"
           "zb router | zb end           join another network, as a router or an end device\n"
           "zb open <s>                  let devices join for 1-254 s, 0 closes\n"
           "zb list | zb ask <short>     the devices; ask one again what it is\n"
           "zb on|off|toggle <short> [endpoint]\n"
           "zb read <short> <ep> <cluster> <attr>\n"
           "zb ping <short> <n> [ep]     n questions one after the other; any key ends it\n"
           "zb leave                     leave the network and forget it\n"
           "zb stop | zb start           the stack off, and on again in its last role\n"
           "zb erase                     forget role and network while the stack is stopped\n"
           "zb info\n"
           "wifi sta <name> [password] | wifi ap <name> [password] [channel] | wifi off | wifi ps none|min | wifi\n"
           "radio | rcp on|off | echo [bytes] [count] | log <tag> <level> | restart\n");
}

static void run(char *line) {
    static const struct { const char *name; void (*fn)(int n, char **w); } commands[] = {
        { "help", cmd_help }, { "zb", zb_command }, { "wifi", wifi_command }, { "radio", cmd_radio }, { "rcp", cmd_rcp }, { "echo", cmd_echo }, { "log", cmd_log },
        { "restart", cmd_restart },
    };
    char *w[WORDS + 1];
    int n = esp_console_split_argv(line, w, WORDS);
    if (!n) return;
    for (size_t i = 0; i < sizeof commands / sizeof *commands; i++) if (!strcmp(w[0], commands[i].name)) { commands[i].fn(n, w); return; }
    printf("unknown, see \"help\"\n");
}

static void console(void *arg) {
    static line_t line;
    for (;;) {
        uint8_t c;
        char echo[8];
        if (uart_read_bytes(UART_NUM_0, &c, 1, portMAX_DELAY) != 1) continue;
        line_event_t e = sg_line_feed(&line, c, echo);
        fputs(echo, stdout);
        fflush(stdout);
        if (e == LINE_MORE) continue;
        if (e == LINE_DONE) run(line.text);
        sg_line_reset(&line);
        printf("> ");
        fflush(stdout);
    }
}

static bool radio(void) {
    segap_radio_info_t i;
    segap_radio_result_t r = segap_radio_check(&i);
    printf("radio: %s, running %s build %lu, stored %s build %lu %s\n", i.chip_name, i.running, (unsigned long)i.build, i.stored[0] ? i.stored : "none", (unsigned long)i.stored_build, i.error);
    if (r == SEGAP_RADIO_UPDATED) {
        printf("radio: it has new firmware, this board restarts in 8 s\n");
        vTaskDelay(pdMS_TO_TICKS(8000));
        esp_restart();
    }
    return r != SEGAP_RADIO_DEAD;
}

static void start(void *arg) {
    printf("\ndev_zigbee %s, ESP-IDF %s, last start: reason %d\n", esp_app_get_description()->version, esp_get_idf_version(), esp_reset_reason());
    esp_err_t e = nvs_flash_init();         // SegAP's settings lie there too: never erased from here
    if (e != ESP_OK) printf("NVS: %s. Zigbee can't store its network\n", esp_err_to_name(e));
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    ESP_ERROR_CHECK(segap_lane_start());
    if (radio()) {
        vTaskDelay(pdMS_TO_TICKS(500));
        show_radio();
    }
    ESP_ERROR_CHECK(uart_driver_install(UART_NUM_0, 1024, 0, 0, NULL, 0));
    uart_vfs_dev_use_driver(UART_NUM_0);
    printf("ready. \"help\" lists the commands\n> ");
    fflush(stdout);
    ESP_ERROR_CHECK(xTaskCreateWithCaps(console, "console", 8192, NULL, 4, NULL, INTERNAL) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM);
    vTaskDeleteWithCaps(NULL);
}

void app_main(void) {
    ESP_ERROR_CHECK(xTaskCreateWithCaps(start, "start", 8192, NULL, 5, NULL, INTERNAL) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM);
}
