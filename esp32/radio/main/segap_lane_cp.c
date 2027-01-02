// The radio's end of the lane: takes ESP-Hosted's frames of the type HCI apart, answers on the control channel. See segap_lane_cp.h.
#include "segap_lane_cp.h"
#include <assert.h>
#include <stdatomic.h>
#include <string.h>
#include "esp_chip_info.h"
#include "esp_flash.h"
#include "esp_heap_caps.h"
#include "esp_idf_version.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/message_buffer.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "esp_hosted_interface.h"
#include "interface.h"

#define CHANNELS 3              // LANE_CH_CONTROL and the two behind it
#define IN_MAX (LANE_FRAME_MAX - 1)     // without the channel
#ifndef SEGAP_RADIO_BUILD
#define SEGAP_RADIO_BUILD LANE_RADIO_BUILD      // another number for a trial: build.ps1 -Number
#endif

// ESP-Hosted's (esp_hosted_coprocessor.c)
extern interface_context_t *if_context;
extern interface_handle_t *if_handle;
extern volatile uint8_t datapath;       // the ESP32-P4 listens

static _Atomic(lane_cp_fn) listener[CHANNELS];
static MessageBufferHandle_t asked;     // questions on the control channel: written by ESP-Hosted's receiving task, read by lane_task
static SemaphoreHandle_t out_lock;      // for what follows
static uint8_t out[LANE_FRAME_MAX];
static uint16_t out_seq[CHANNELS];
static uint16_t in_seq[CHANNELS];       // the next one expected
static atomic_bool in_known[CHANNELS];
static atomic_uint lost_in, lost_out;

static int place(uint8_t channel) { return channel >= LANE_CH_CONTROL && channel < LANE_CH_CONTROL + CHANNELS ? channel - LANE_CH_CONTROL : -1; }

void lane_cp_listen(uint8_t channel, lane_cp_fn fn) {
    int c = place(channel);
    if (c > 0) listener[c] = fn;
}

bool lane_cp_send(uint8_t channel, uint8_t kind, const void *body, size_t n) {
    int c = place(channel);
    if (c < 0 || n > LANE_BODY_MAX) return false;
    xSemaphoreTake(out_lock, portMAX_DELAY);
    lane_head_t h = { channel, kind, out_seq[c]++ };        // also of one that is lost: the other side sees the gap
    memcpy(out, &h, sizeof h);
    if (n) memcpy(out + sizeof h, body, n);
    interface_buffer_handle_t b = { .if_type = ESP_HCI_IF, .payload = out, .payload_len = sizeof h + n };
    // Not send_to_host_queue(): it says nothing when the frame was lost. write() copies
    bool ok = datapath && if_context && if_context->if_ops->write(if_handle, &b) >= 0;
    xSemaphoreGive(out_lock);
    if (!ok) lost_out++;
    return ok;
}

size_t segap_lane_cp_announce(uint8_t *at) {
    lane_announce_t a = { { 'S', 'G' }, LANE_VERSION, LANE_CAN_ESPNOW | segap_rcp_cp_ability(), SEGAP_RADIO_BUILD,
        ESP_IDF_VERSION_MAJOR << 8 | ESP_IDF_VERSION_MINOR << 4 | ESP_IDF_VERSION_PATCH };
    at[0] = LANE_TAG;
    at[1] = sizeof a;
    memcpy(at + 2, &a, sizeof a);
    for (int c = 0; c < CHANNELS; c++) in_known[c] = false;     // the ESP32-P4 may have started again: its numbers then do too
    return 2 + sizeof a;
}

void segap_lane_cp_frame(const uint8_t *payload, size_t n) {
    int c = place(payload[-1]);
    if (c < 0 || n < sizeof(lane_head_t) - 1 || n > IN_MAX) { lost_in++; return; }
    uint16_t seq = payload[1] | payload[2] << 8, gap = seq - in_seq[c];
    if (in_known[c] && gap < 0x8000) lost_in += gap;
    in_seq[c] = seq + 1;
    in_known[c] = true;
    if (c == 0) {
        if (!asked || payload[0] < LANE_ECHO || payload[0] > LANE_RCP || !xMessageBufferSend(asked, payload, n, 0)) lost_in++;
        return;
    }
    lane_cp_fn fn = listener[c];
    if (fn) fn(payload[0], payload + 3, n - 3);
    else lost_in++;
}

static void tell_status(void) {
    struct __attribute__((packed)) { lane_status_t s; lane_status_rcp_t rcp; } a;
    segap_rcp_cp_status(&a.rcp);
    lane_status_t s = {
        .uptime_s = esp_timer_get_time() / 1000000, .heap_free = esp_get_free_heap_size(), .heap_lowest = esp_get_minimum_free_heap_size(),
        .heap_block = heap_caps_get_largest_free_block(MALLOC_CAP_8BIT), .lost_in = lost_in, .lost_out = lost_out, .rcp = a.rcp.state == LANE_RCP_RUNNING,
    };
    uint32_t size;
    if (esp_flash_get_size(NULL, &size) == ESP_OK) s.flash_size = size;
    esp_chip_info_t chip;
    esp_chip_info(&chip);
    s.chip_revision = chip.revision;
    uint8_t ch;
    wifi_second_chan_t second;
    if (esp_wifi_get_channel(&ch, &second) == ESP_OK) s.wifi_channel = ch;      // an error before Wi-Fi was started
    a.s = s;
    lane_cp_send(LANE_CH_CONTROL, LANE_STATUS | LANE_ANSWER, &a, sizeof a);
}

static void lane_task(void *arg) {
    static uint8_t m[IN_MAX];
    for (;;) {
        size_t n = xMessageBufferReceive(asked, m, sizeof m, portMAX_DELAY);
        if (n < 3) continue;
        if (m[0] == LANE_ECHO) lane_cp_send(LANE_CH_CONTROL, LANE_ECHO | LANE_ANSWER, m + 3, n - 3);
        else if (m[0] == LANE_STATUS) tell_status();
        else {
            lane_rcp_answer_t a;
            if (n > 3) a = segap_rcp_cp_switch(m[3]);
            else {
                lane_status_rcp_t s;
                segap_rcp_cp_status(&s);
                a = (lane_rcp_answer_t){ s.state, LANE_RCP_BAD_ASK };
            }
            lane_cp_send(LANE_CH_CONTROL, LANE_RCP | LANE_ANSWER, &a, sizeof a);
        }
    }
}

void segap_lane_cp_start(void) {
    out_lock = xSemaphoreCreateMutex();
    asked = xMessageBufferCreate(2 * (IN_MAX + sizeof(size_t)) + 1);        // the ESP32-P4 asks one thing at a time
    assert(out_lock && asked);
    // Just below ESP-Hosted's own tasks: an answer is short work, and its time is what the ESP32-P4 measures
    BaseType_t ok = xTaskCreate(lane_task, "segap_lane", 3072, NULL, CONFIG_ESP_HOSTED_DEFAULT_TASK_PRIORITY - 1, NULL);
    assert(ok == pdPASS);
    segap_now_cp_start();
    segap_rcp_cp_start();
}
