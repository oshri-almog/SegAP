#include "segap_radio.h"
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "driver/gpio.h"
#include "esp_heap_caps.h"
#include "esp_hosted.h"
#include "esp_log.h"
#include "esp_partition.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "mbedtls/sha256.h"
#include "nvs.h"
#include "radio_chip.h"
#include "radio_image.h"

static const char *TAG = "radio";

#define CHUNK 1400

uint8_t is_transport_tx_ready(void);     // ESP-Hosted's own, in none of its public headers

// The head of interface_buffer_handle_t of its transport_drv.h (2.13.1, a private header too). test_radio.c compares both.
typedef struct {
    void *priv_buffer_handle;
    uint8_t if_type, if_num;
    uint8_t *payload;
    uint8_t flag;
    uint16_t payload_len;
} hosted_msg_t;

// The chip ESP-Hosted was built for (esp_chip_id_t)
#if CONFIG_ESP_HOSTED_CP_TARGET_ESP32C6
#define BUILT_FOR 0x0D
#elif CONFIG_ESP_HOSTED_CP_TARGET_ESP32C5
#define BUILT_FOR 0x17
#elif CONFIG_ESP_HOSTED_CP_TARGET_ESP32C61
#define BUILT_FOR 0x14
#elif CONFIG_ESP_HOSTED_CP_TARGET_ESP32
#define BUILT_FOR 0x00
#else
#error "SegAP needs an ESP32-C6, C5, C61 or ESP32 as the radio (CONFIG_SLAVE_IDF_TARGET_...)"
#endif

// What others ask for
static portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
static segap_radio_known_t known;
static segap_radio_lane_t lane;         // version 0: none since its last start
static void (*_Atomic on_lane)(void);

static atomic_bool updating;
bool segap_radio_updating(void) { return updating; }

void segap_radio_hold(void) {
    taskENTER_CRITICAL(&mux);
    known.life = SEGAP_RADIO_LIFE_DEAD;
    lane.version = 0;
    taskEXIT_CRITICAL(&mux);
#if CONFIG_ESP_HOSTED_SDIO_HOST_INTERFACE && CONFIG_ESP_HOSTED_SDIO_GPIO_RESET_SLAVE >= 0
    // ESP-Hosted made the pin an output, and starts every board start with a reset pulse
#if CONFIG_ESP_HOSTED_SDIO_RESET_ACTIVE_LOW
    gpio_set_level(CONFIG_ESP_HOSTED_SDIO_GPIO_RESET_SLAVE, 1);
#else
    gpio_set_level(CONFIG_ESP_HOSTED_SDIO_GPIO_RESET_SLAVE, 0);
#endif
#endif
}

void segap_radio_known(segap_radio_known_t *out) {
    taskENTER_CRITICAL(&mux);
    *out = known;
    taskEXIT_CRITICAL(&mux);
}

bool segap_radio_lane(segap_radio_lane_t *out) {
    taskENTER_CRITICAL(&mux);
    segap_radio_lane_t l = lane;
    taskEXIT_CRITICAL(&mux);
    if (out) *out = l;
    return l.version != 0;
}

void segap_radio_on_lane(void (*fn)(void)) { on_lane = fn; }

static bool image_ok(const esp_partition_t *p, const radio_image_t *h, uint8_t *buf, char *err, size_t en) {
    mbedtls_sha256_context c;
    mbedtls_sha256_init(&c);
    mbedtls_sha256_starts(&c, 0);
    esp_err_t e = ESP_OK;
    for (uint32_t at = 0; at < h->size && e == ESP_OK; at += CHUNK) {
        uint32_t n = h->size - at < CHUNK ? h->size - at : CHUNK;
        e = esp_partition_read(p, RADIO_IMAGE_AT + at, buf, n);
        if (e == ESP_OK && at == 0 && (buf[0] != 0xE9 || (uint32_t)(buf[12] | buf[13] << 8) != h->chip)) e = ESP_ERR_INVALID_ARG;
        if (e == ESP_OK) mbedtls_sha256_update(&c, buf, n);
    }
    uint8_t d[32];
    mbedtls_sha256_finish(&c, d);
    mbedtls_sha256_free(&c);
    if (e != ESP_OK) snprintf(err, en, "stored image: %s", esp_err_to_name(e));
    else if (memcmp(d, h->sha256, 32)) snprintf(err, en, "stored image is damaged");
    else return true;
    return false;
}

static esp_err_t send_image(const esp_partition_t *p, const radio_image_t *h, uint8_t *buf) {
    int64_t t0 = esp_timer_get_time();
    esp_err_t e = esp_hosted_slave_ota_begin();
    ESP_LOGI(TAG, "update to %s build %ld: begin %s after %lld ms", h->version, (long)h->build, esp_err_to_name(e), (esp_timer_get_time() - t0) / 1000);
    for (uint32_t at = 0, tenth = 1; at < h->size && e == ESP_OK; at += CHUNK) {
        uint32_t n = h->size - at < CHUNK ? h->size - at : CHUNK;
        e = esp_partition_read(p, RADIO_IMAGE_AT + at, buf, n);
        if (e == ESP_OK) e = esp_hosted_slave_ota_write(buf, n);
        if (e != ESP_OK) ESP_LOGE(TAG, "update stopped at %lu of %lu bytes: %s", (unsigned long)at, (unsigned long)h->size, esp_err_to_name(e));
        else if (at + n >= h->size / 10 * tenth) { ESP_LOGI(TAG, "%lu0 %%", (unsigned long)tenth); tenth++; }
    }
    if (e != ESP_OK) return e;
    e = esp_hosted_slave_ota_end();
    ESP_LOGI(TAG, "update: end %s after %lld ms", esp_err_to_name(e), (esp_timer_get_time() - t0) / 1000);
    return e;
}

// ESP-Hosted starts itself from a constructor, before the scheduler runs. Then only the first part of the internal memory
// exists (87 KB of 360 in our firmware): it takes what app_main's stack needs, or asserts. So not there, but in
// segap_radio_check(). Its own switch for this comes only with a later release.
int __real_esp_hosted_init(void);
int __wrap_esp_hosted_init(void) {
    return xTaskGetSchedulerState() == taskSCHEDULER_NOT_STARTED ? ESP_OK : __real_esp_hosted_init();
}

// What the radio tells about itself when it starts, in ESP-Hosted's receiving task: see radio_chip_message(). So one firmware serves
// boards with a C6, a C5 or a C61 on the same pins.
static atomic_int chip = -1;            // the one it named
void __real_process_priv_communication(void *b);
void __wrap_process_priv_communication(void *b) {
    hosted_msg_t *m = b;
    int c = -1;
    lane_announce_t a = { 0 };
    bool pass = !m || !m->payload || radio_chip_message(m->payload, m->payload_len, BUILT_FOR, &c, &a);
    if (c >= 0) chip = c;
    if (!pass) { ESP_LOGE(TAG, "the radio's first message is not usable, chip %d", c); return; }
    // Before ESP-Hosted sees it: segap_radio_check() goes on as soon as that has
    if (m && m->payload && m->payload_len && m->payload[0] == RADIO_EVENT_INIT) {
        taskENTER_CRITICAL(&mux);
        if (known.life != SEGAP_RADIO_LIFE_DEAD) lane = (segap_radio_lane_t){ a.version, a.abilities, a.build, a.idf, lane.starts + (a.version != 0) };
        taskEXIT_CRITICAL(&mux);
    }
    __real_process_priv_communication(b);
    void (*fn)(void) = on_lane;
    if (a.version && fn && segap_radio_lane(NULL)) fn();
}

static segap_radio_result_t check(segap_radio_info_t *info, const esp_partition_t *p) {
    info->nets = 1;
    if (esp_hosted_init() != ESP_OK) {
        strcpy(info->error, "the radio's software does not start");
        return SEGAP_RADIO_DEAD;
    }
    // It says ESP_OK for a dead radio too. Taken for one with old firmware, that would use up the three tries of an update.
    int r = esp_hosted_connect_to_slave();
    int id = chip;
    const radio_chip_t *c = id < 0 ? NULL : radio_chip(id);
    if (id >= 0) { info->chip = id; radio_chip_name(id, info->chip_name); }
    if (id >= 0 && (!c || !c->usable)) {
        snprintf(info->error, sizeof info->error, "its chip (%s) can't be used: SegAP needs an ESP32-C6, C5 or C61", info->chip_name);
        return SEGAP_RADIO_DEAD;
    }
    info->band5 = c && c->band5;
    if (r != ESP_OK || !is_transport_tx_ready()) {
        strcpy(info->error, "the radio does not answer");
        return SEGAP_RADIO_DEAD;
    }
    esp_hosted_coprocessor_fwver_t v = { 0 };
    bool told = esp_hosted_get_coprocessor_fwversion(&v) == ESP_OK;     // firmware before about 1.0 doesn't tell
    if (told) snprintf(info->running, sizeof info->running, "%lu.%lu.%lu", (unsigned long)v.major1, (unsigned long)v.minor1, (unsigned long)v.patch1);
    else strcpy(info->running, "unknown");
    segap_radio_lane_t l;
    if (segap_radio_lane(&l)) info->build = l.build;
    radio_image_t h;
    if (!p || esp_partition_read(p, 0, &h, sizeof h) != ESP_OK || memcmp(h.magic, RADIO_MAGIC, sizeof h.magic) || h.size < RADIO_IMAGE_MIN ||
        h.size > p->size - RADIO_IMAGE_AT) return SEGAP_RADIO_OK;
    h.version[sizeof h.version - 1] = 0;
    strlcpy(info->stored, h.version, sizeof info->stored);
    info->stored_build = h.build == RADIO_BUILD_NONE ? 0 : h.build;
    if (!strcmp(info->running, info->stored) && info->build == info->stored_build) return SEGAP_RADIO_OK;
    if (h.chip != info->chip) {     // the radio would refuse it, but only at its end and three times
        char of[16];
        radio_chip_name(h.chip, of);
        snprintf(info->error, sizeof info->error, "stored image is for %s, not %s: write the right one", of, info->chip_name);
        return SEGAP_RADIO_UPDATE_FAILED;
    }

    // a count per image, written before the attempt: a radio that takes the image but never comes back must not loop
    struct { uint8_t sha[8]; uint32_t n; } tried = { 0 };
    size_t len = sizeof tried;
    nvs_handle_t nv;
    segap_radio_result_t res = SEGAP_RADIO_UPDATE_FAILED;
    uint8_t *buf = heap_caps_malloc(CHUNK, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!buf || nvs_open("segap_radio", NVS_READWRITE, &nv) != ESP_OK) {
        strcpy(info->error, "no memory or storage for the update");
        free(buf);
        return res;
    }
    if (nvs_get_blob(nv, "tried", &tried, &len) != ESP_OK || memcmp(tried.sha, h.sha256, 8)) { memcpy(tried.sha, h.sha256, 8); tried.n = 0; }
    if (tried.n >= 3) {
        snprintf(info->error, sizeof info->error, "update to %s build %lu given up after 3 tries", h.version, (unsigned long)info->stored_build);
    } else if (image_ok(p, &h, buf, info->error, sizeof info->error)) {
        tried.n++;
        esp_err_t e = nvs_set_blob(nv, "tried", &tried, sizeof tried);
        if (e == ESP_OK) e = nvs_commit(nv);        // full storage: without the count, restarts after an update could go on for ever
        updating = e == ESP_OK;
        if (e == ESP_OK) e = send_image(p, &h, buf);
        if (e == ESP_OK && told && (v.major1 > 2 || (v.major1 == 2 && v.minor1 >= 6))) e = esp_hosted_slave_ota_activate();   // older ones switch at the end
        if (e == ESP_OK) res = SEGAP_RADIO_UPDATED;
        else updating = false;
        if (e != ESP_OK) snprintf(info->error, sizeof info->error, "update to %s build %lu: %s", h.version, (unsigned long)info->stored_build, esp_err_to_name(e));
    }
    nvs_close(nv);
    free(buf);
    return res;
}

segap_radio_result_t segap_radio_check(segap_radio_info_t *info) {
    memset(info, 0, sizeof *info);
    known.life = SEGAP_RADIO_LIFE_WAITING;
    const esp_partition_t *p = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, 0x40, "radiofw");
    segap_radio_result_t r = check(info, p);
    taskENTER_CRITICAL(&mux);
    known = (segap_radio_known_t){ r == SEGAP_RADIO_DEAD ? SEGAP_RADIO_LIFE_DEAD : SEGAP_RADIO_LIFE_ANSWERS, p != NULL, *info };
    if (r == SEGAP_RADIO_DEAD) lane.version = 0;
    taskEXIT_CRITICAL(&mux);
    return r;
}
