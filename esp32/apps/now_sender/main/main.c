// An ESP-NOW sensor with a switch: README.md. The messages are described in components/segap_espnow/FORMAT.md.
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "driver/gpio.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_now.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "now_seal.h"
#include "nvs.h"
#include "nvs_flash.h"

#define TRIES 4                 // of each message, until the gateway's radio confirms it
#ifdef CONFIG_NOW_FORMAT_SEGAP
#define SECURE true
#define KEY_TEXT CONFIG_NOW_KEY
#define RELAY_GPIO CONFIG_NOW_RELAY_GPIO
#else
#define SECURE false
#define KEY_TEXT ""
#define RELAY_GPIO -1
#endif

typedef struct { uint8_t n, from[6], m[SEAL_MAX]; } heard_t;
typedef struct __attribute__((packed)) { float temp; uint8_t battery; bool relay; uint8_t unused[2]; uint32_t count; } raw_t;

static const char TAG[] = "sender";
static uint8_t own[6], gateway[6], key[16];
static bool everybody, relay, channel_known = CONFIG_NOW_CHANNEL > 0;
static QueueHandle_t heard;
static SemaphoreHandle_t sent;
static volatile bool confirmed;
static nvs_handle_t memory;
static uint32_t counter, stored, last_command;     // ours, the one in flash, the gateway's
static uint32_t n_sent, n_confirmed, n_commands;

// ---------------------------------------------------------------- radio

static void on_sent(const esp_now_send_info_t *i, esp_now_send_status_t s) {       // in the Wi-Fi task: never wait here
    confirmed = s == ESP_NOW_SEND_SUCCESS;
    xSemaphoreGive(sent);
}

static void on_heard(const esp_now_recv_info_t *i, const uint8_t *m, int n) {
    heard_t h = { .n = n };
    if (n <= 0 || n > SEAL_MAX) return;
    memcpy(h.from, i->src_addr, 6);
    memcpy(h.m, m, n);
    xQueueSend(heard, &h, 0);
}

static bool send_once(const uint8_t *m, size_t n) {
    xSemaphoreTake(sent, 0);
    return esp_now_send(gateway, m, n) == ESP_OK && xSemaphoreTake(sent, pdMS_TO_TICKS(200)) == pdTRUE && confirmed;
}

static bool send_on(int c, const uint8_t *m, size_t n) { return esp_wifi_set_channel(c, WIFI_SECOND_CHAN_NONE) == ESP_OK && send_once(m, n); }

static bool on_all_channels(const uint8_t *m, size_t n) {
    bool any = false;
    for (int c = 1; c <= 13; c++) {
        if (!send_on(c, m, n)) continue;
        any = true;
        if (everybody) continue;
        int last = c;                   // a near gateway hears the channels beside its own too: it is in the middle
        while (last < 13 && last < c + 4 && send_on(last + 1, m, n)) last++;
        c = (c + last) / 2;
        ESP_ERROR_CHECK(esp_wifi_set_channel(c, WIFI_SECOND_CHAN_NONE));
        ESP_LOGI(TAG, "the gateway is on channel %d", c);
        return channel_known = true;
    }
    return any;
}

// The same bytes each time: the gateway knows a repetition by its counter
static bool transmit(const uint8_t *m, size_t n) {
    bool ok = false;
    for (int i = 0; i < TRIES && !ok; i++) {
        if (i) vTaskDelay(pdMS_TO_TICKS(20 * i));
        ok = channel_known ? send_once(m, n) : on_all_channels(m, n);
    }
    if (!ok && !everybody && !CONFIG_NOW_CHANNEL) channel_known = false;       // its router may have moved it to another channel
    return ok;
}

// ---------------------------------------------------------------- the format "segap"

static esp_err_t keep(const char *name, uint32_t v) {
    esp_err_t e = nvs_set_u32(memory, name, v);
    return e == ESP_OK ? nvs_commit(memory) : e;
}

// No number twice, also not after a power cut: the flash always holds a higher one than was used
static uint32_t next_counter(void) {
    if (counter >= stored) {
        ESP_ERROR_CHECK(keep("counter", counter + SEAL_AHEAD));
        stored = counter + SEAL_AHEAD;
    }
    return counter++;
}

static size_t seal(uint8_t type, const uint8_t *inside, size_t n, uint8_t *m) {
    seal_head_t h = { .type = type, .counter = next_counter() };
    memcpy(h.mac, own, 6);
    return seal_close(key, &h, inside, n, m);
}

static void obey(const heard_t *h) {
    seal_head_t c;
    seal_value_t v;
    uint8_t inside[SEAL_INSIDE], ack[4], m[SEAL_MAX];
    if (!seal_head(h->m, h->n, &c) || c.type != SEAL_COMMAND || memcmp(c.mac, h->from, 6)) return;
    int n = seal_open(key, h->m, h->n, inside);
    if (n < 0) { ESP_LOGW(TAG, "a command with another key"); return; }
    if (c.counter < last_command) { ESP_LOGW(TAG, "an old command was repeated: ignored"); return; }
    if (c.counter > last_command) {
        // First the number, then the deed: after a power cut in between nobody can play the command again
        if (keep("command", c.counter) != ESP_OK) return;
        last_command = c.counter;
        n_commands++;
        if (!seal_get(inside, n, &v) || strcmp(v.name, "relay")) ESP_LOGW(TAG, "a command that this device doesn't know");
        else {
            relay = v.kind == SEAL_BOOL ? v.yes : v.kind == SEAL_I32 ? v.i32 != 0 : v.kind == SEAL_F32 && v.f32 != 0;
            if (RELAY_GPIO >= 0) gpio_set_level(RELAY_GPIO, relay);
            ESP_LOGI(TAG, "relay %s", relay ? "on" : "off");
        }
    }
    // Also for the same command once more: then our first answer was lost
    for (int i = 0; i < 4; i++) ack[i] = c.counter >> (8 * i);
    size_t k = seal(SEAL_ACK, ack, sizeof ack, m);
    if (k) transmit(m, k);
}

// ---------------------------------------------------------------- what it says

static size_t make_message(uint8_t *m) {
    static uint32_t count;
    raw_t v = { .temp = roundf(210 + 30 * sinf(++count / 20.0f)) / 10, .battery = 88, .relay = relay, .count = count };
#if CONFIG_NOW_FORMAT_SEGAP
    const seal_value_t list[] = { { .kind = SEAL_F32, .name = "temp", .unit = "\xC2\xB0" "C", .f32 = v.temp }, { .kind = SEAL_I32, .name = "battery", .unit = "%", .i32 = v.battery },
        { .kind = SEAL_BOOL, .name = "relay", .yes = v.relay }, { .kind = SEAL_I32, .name = "count", .i32 = v.count } };
    uint8_t inside[SEAL_INSIDE];
    size_t n = 0;
    for (size_t i = 0; i < sizeof list / sizeof *list; i++) n += seal_put(inside + n, sizeof inside - n, &list[i]);
    return seal(SEAL_VALUES, inside, n, m);
#elif CONFIG_NOW_FORMAT_JSON
    return snprintf((char *)m, SEAL_MAX, "{\"temp\":%.1f,\"battery\":%u,\"relay\":%s,\"count\":%lu}", v.temp, v.battery, v.relay ? "true" : "false", (unsigned long)v.count);
#else
    memcpy(m, &v, sizeof v);
    return sizeof v;
#endif
}

// ---------------------------------------------------------------- start

static bool hex(const char *s, uint8_t *out, int n) {
    for (int i = 0; i < n; i++) {
        while (*s == ':' || *s == '-') s++;
        char two[3] = { s[0], s[0] ? s[1] : 0, 0 }, *end;
        out[i] = strtoul(two, &end, 16);
        if (end != two + 2) return false;
        s += 2;
    }
    return !*s;
}

static void start_radio(void) {
    wifi_init_config_t c = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    ESP_ERROR_CHECK(esp_wifi_init(&c));
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_start());
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));         // else it hears only some of the commands
#if CONFIG_SOC_WIFI_SUPPORT_5G
    ESP_ERROR_CHECK(esp_wifi_set_band_mode(WIFI_BAND_MODE_2G_ONLY));        // ESP32-C5: ESP-NOW is at 2.4 GHz here, and long range exists only there
#endif
#if CONFIG_NOW_LONG_RANGE
    ESP_ERROR_CHECK(esp_wifi_set_protocol(WIFI_IF_STA, WIFI_PROTOCOL_11B | WIFI_PROTOCOL_11G | WIFI_PROTOCOL_11N | WIFI_PROTOCOL_LR));
#endif
    if (CONFIG_NOW_CHANNEL) ESP_ERROR_CHECK(esp_wifi_set_channel(CONFIG_NOW_CHANNEL, WIFI_SECOND_CHAN_NONE));
    ESP_ERROR_CHECK(esp_wifi_get_mac(WIFI_IF_STA, own));
    ESP_ERROR_CHECK(esp_now_init());
    ESP_ERROR_CHECK(esp_now_register_send_cb(on_sent));
    ESP_ERROR_CHECK(esp_now_register_recv_cb(on_heard));
    esp_now_peer_info_t p = { .ifidx = WIFI_IF_STA };
    memcpy(p.peer_addr, gateway, 6);
    ESP_ERROR_CHECK(esp_now_add_peer(&p));
#if CONFIG_NOW_LONG_RANGE
    esp_now_rate_config_t r = { .phymode = WIFI_PHY_MODE_LR, .rate = WIFI_PHY_RATE_LORA_250K };
    ESP_ERROR_CHECK(esp_now_set_peer_rate_config(gateway, &r));
#endif
}

void app_main(void) {
    everybody = !*CONFIG_NOW_GATEWAY;
    memset(gateway, 0xFF, 6);
    if (!everybody && !hex(CONFIG_NOW_GATEWAY, gateway, 6)) { ESP_LOGE(TAG, "\"%s\" is not an address: menuconfig, ESP-NOW sender", CONFIG_NOW_GATEWAY); return; }
    if (SECURE && !hex(KEY_TEXT, key, sizeof key)) { ESP_LOGE(TAG, "the key must have 32 digits 0-9 and a-f: menuconfig, ESP-NOW sender"); return; }
    ESP_ERROR_CHECK(nvs_flash_init());      // not erased when it fails: with the same key the old counters must go on
    ESP_ERROR_CHECK(nvs_open("sender", NVS_READWRITE, &memory));
    nvs_get_u32(memory, "counter", &stored);        // absent: 0
    nvs_get_u32(memory, "command", &last_command);
    counter = stored ? stored : 1;
    heard = xQueueCreate(4, sizeof(heard_t));
    sent = xSemaphoreCreateBinary();
    if (RELAY_GPIO >= 0) ESP_ERROR_CHECK(gpio_set_direction(RELAY_GPIO, GPIO_MODE_OUTPUT));
    start_radio();
    ESP_LOGI(TAG, "this is %02x:%02x:%02x:%02x:%02x:%02x", own[0], own[1], own[2], own[3], own[4], own[5]);

    for (int64_t next = 0, told = 0;;) {
        int64_t now = esp_timer_get_time() / 1000;
        if (now >= next) {
            uint8_t m[SEAL_MAX];
            size_t n = make_message(m);
            next = now + CONFIG_NOW_INTERVAL_MS;
            n_sent++;
            n_confirmed += n && transmit(m, n);
        }
        if (now - told >= 10000) {
            told = now;
            ESP_LOGI(TAG, "%lu messages, %lu %s, %lu commands", (unsigned long)n_sent, (unsigned long)n_confirmed, everybody ? "sent" : "confirmed", (unsigned long)n_commands);
        }
        heard_t h;
        int64_t wait = next - esp_timer_get_time() / 1000;
        if (xQueueReceive(heard, &h, pdMS_TO_TICKS(wait < 0 ? 0 : wait < 1000 ? wait : 1000)) == pdTRUE && SECURE) obey(&h);
    }
}
