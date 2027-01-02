// The ESP32-P4's end of the lane. See segap/lane.h and esp32/radio/lane_wire.h.
//
// Towards the radio everybody's frames go through one queue to the task sg_lane, the only one that may wait for ESP-Hosted. Towards us
// ESP-Hosted's receiving task calls hci_rx_handler(), which copies and leaves: it carries the Wi-Fi data too.
#include <stdatomic.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_idf_version.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/message_buffer.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lane_int.h"
#include "lane_wire.h"
#include "segap_int.h"
#include "segap_radio.h"
#include "transport_drv.h"      // ESP-Hosted's: esp_hosted_tx()

#define CHANNELS 3              // LANE_CH_CONTROL and the two behind it
#define QUEUE 24                // frames that wait for sg_lane
#define BOX 8192                // what one channel keeps for its reader
#define ASK_MS 20000            // between two questions for LANE_STATUS
#define KNOWN_MS 60000          // that old an answer still counts
#define SILENT 3                // that many questions without an answer
#define ECHO_MS 500             // after that an echo is lost
#define ECHO_ALL_MS 30000
#define RCP_MS 5000             // for switching the RCP
#define OUR_IDF (ESP_IDF_VERSION_MAJOR << 8 | ESP_IDF_VERSION_MINOR << 4 | ESP_IDF_VERSION_PATCH)     // as lane_announce_t.idf

typedef struct { uint8_t *data; uint16_t len; } frame_t;       // data NULL: the radio has announced itself, ask it at once

static QueueHandle_t queue;
static atomic_bool has_task;
static atomic_uint sent, received, lost_out, lost_in, echo_us, unanswered;
static _Atomic int64_t asked_at;        // us, of the question under way; 0 = answered

// Only ESP-Hosted's receiving task
static uint16_t in_seq[CHANNELS];       // the next one expected
static bool in_known[CHANNELS];

static portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
static lane_status_t told;              // under mux, as the next one
static lane_status_rcp_t rcp;           // state and reason: also from LANE_RCP's answer
static int64_t told_at;                 // ms, 0 = never

typedef struct {
    MessageBufferHandle_t frames;       // kind, number (2), body
    SemaphoreHandle_t filled;
    uint8_t scratch[LANE_FRAME_MAX];    // the reader's
    StaticMessageBuffer_t mem;
    StaticSemaphore_t filled_mem;
} box_t;
static _Atomic(box_t *) box[CHANNELS];
static _Atomic(lane_sink_fn) sink[CHANNELS];

static struct {
    StaticSemaphore_t lock_mem, got_mem;
    SemaphoreHandle_t lock, got;
    atomic_bool waiting;                // whoever sets it to false fills, or drops, the rest
    uint8_t *body;                      // LANE_BODY_MAX
    size_t n;
    int64_t at;
} echo;

static struct { StaticSemaphore_t lock_mem, got_mem; SemaphoreHandle_t lock, got; } rcp_ask;

static int64_t ms(void) { return esp_timer_get_time() / 1000; }
static int place(uint8_t channel) { return channel >= LANE_CH_CONTROL && channel < LANE_CH_CONTROL + CHANNELS ? channel - LANE_CH_CONTROL : -1; }

// Nothing is ever sent without the announcement: other firmware would take our bytes for its Bluetooth's
static bool up(void) { return segap_safe_allows("lane") && segap_radio_lane(NULL) && !segap_radio_updating(); }

// ---------------------------------------------------------------- from the radio

static void answered(int64_t since) {
    int64_t us = esp_timer_get_time() - since;
    echo_us = us < 1 ? 1 : us > UINT32_MAX ? UINT32_MAX : us;
    unanswered = 0;
}

static void control(uint8_t kind, const uint8_t *body, size_t n) {
    if (kind == (LANE_STATUS | LANE_ANSWER) && n >= sizeof told) {      // a later version may have more behind it
        int64_t since = atomic_exchange(&asked_at, 0), now = ms();
        if (since) answered(since);
        taskENTER_CRITICAL(&mux);
        memcpy(&told, body, sizeof told);
        if (n > sizeof told) {          // an earlier or a later version may have less or more here
            memset(&rcp, 0, sizeof rcp);
            memcpy(&rcp, body + sizeof told, n - sizeof told < sizeof rcp ? n - sizeof told : sizeof rcp);
        }
        told_at = now ? now : 1;
        taskEXIT_CRITICAL(&mux);
    } else if (kind == (LANE_RCP | LANE_ANSWER) && n >= sizeof(lane_rcp_answer_t)) {
        lane_rcp_answer_t a;
        memcpy(&a, body, sizeof a);
        taskENTER_CRITICAL(&mux);
        rcp.state = a.state;
        rcp.reason = a.reason;
        taskEXIT_CRITICAL(&mux);
        xSemaphoreGive(rcp_ask.got);
    } else if (kind == (LANE_ECHO | LANE_ANSWER) && atomic_exchange(&echo.waiting, false)) {
        memcpy(echo.body, body, n);
        echo.n = n;
        echo.at = esp_timer_get_time();
        xSemaphoreGive(echo.got);
    }
}

// Strong here, weak in ESP-Hosted: every frame of its type HCI comes to this function, in ESP-Hosted's receiving task
int hci_rx_handler(uint8_t *buf, size_t len);
int hci_rx_handler(uint8_t *buf, size_t len) {
    lane_head_t h;
    if (len < sizeof h || len > LANE_FRAME_MAX) return ESP_OK;
    memcpy(&h, buf, sizeof h);
    int c = place(h.channel);
    if (c < 0) return ESP_OK;
    received++;
    uint16_t gap = h.seq - in_seq[c];
    if (in_known[c] && gap < 0x8000) lost_in += gap;
    in_seq[c] = h.seq + 1;
    in_known[c] = true;
    if (c == 0) { control(h.kind, buf + sizeof h, len - sizeof h); return ESP_OK; }
    lane_sink_fn fn = sink[c];
    if (fn) { fn(h.kind, buf + sizeof h, len - sizeof h); return ESP_OK; }
    box_t *b = box[c];
    if (!b) return ESP_OK;              // nobody has ever read from it
    if (xMessageBufferSend(b->frames, buf + 1, len - 1, 0)) xSemaphoreGive(b->filled);
    else lost_in++;
    return ESP_OK;
}

void lane_sink(uint8_t channel, lane_sink_fn fn) {
    int c = place(channel);
    if (c > 0) sink[c] = fn;
}

// ---------------------------------------------------------------- to the radio

static void give(frame_t f, uint16_t *seq) {
    memcpy(f.data + 2, seq, 2);
    (*seq)++;
    // Without a transport esp_hosted_tx() writes an error into the log for each frame. It frees the data in every case
    if (!up() || !is_transport_tx_ready()) { free(f.data); lost_out++; }
    else if (esp_hosted_tx(ESP_HCI_IF, 0, f.data, f.len, H_BUFF_NO_ZEROCOPY, f.data, free, 0) == ESP_OK) sent++;
    else lost_out++;
}

static uint8_t *frame(uint8_t channel, uint8_t kind, const void *body, size_t n) {
    uint8_t *d = heap_caps_malloc(sizeof(lane_head_t) + n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!d) return NULL;
    d[0] = channel;
    d[1] = kind;
    if (n) memcpy(d + sizeof(lane_head_t), body, n);
    return d;
}

static void ask(uint16_t *seq) {
    frame_t f = { frame(LANE_CH_CONTROL, LANE_STATUS, NULL, 0), sizeof(lane_head_t) };
    if (!f.data) return;
    if (asked_at && unanswered < SILENT) unanswered++;      // the one before is still open
    asked_at = esp_timer_get_time();
    give(f, seq);
}

static void lane_task(void *arg) {
    static uint16_t seq[CHANNELS];
    int64_t ask_at = 0;
    for (;;) {
        int64_t now = ms();
        if (now >= ask_at && up()) { ask(&seq[0]); ask_at = now + ASK_MS; }
        int64_t left = ask_at - now;
        frame_t f;
        if (xQueueReceive(queue, &f, pdMS_TO_TICKS(left < 1000 ? 1000 : left)) != pdTRUE) continue;
        if (f.data) give(f, &seq[place(f.data[0])]);
        else ask_at = 0;
    }
}

static void begin(void) {
    if (atomic_exchange(&has_task, true)) { xQueueSend(queue, &(frame_t){ 0 }, 0); return; }     // no room: it asks within 20 s anyway
    if (xTaskCreateWithCaps(lane_task, "sg_lane", 4096, NULL, 9, NULL, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) == pdPASS) return;
    has_task = false;
    segap_log(ESP_LOG_ERROR, SEGAP_LOG_RADIO, "no memory for the link to the radio's own functions");
}

// In ESP-Hosted's receiving task, at every start of the radio
static void announced(void) {
    memset(in_known, 0, sizeof in_known);
    taskENTER_CRITICAL(&mux);
    told_at = 0;
    memset(&rcp, 0, sizeof rcp);
    taskEXIT_CRITICAL(&mux);
    asked_at = 0;
    unanswered = 0;
    begin();
}

esp_err_t segap_lane_start(void) {
    if (!segap_safe_allows("lane")) { segap_log(ESP_LOG_WARN, SEGAP_LOG_RADIO, "the radio's own functions stay off for this start"); return ESP_OK; }
    segap_starting("lane");
    echo.lock = xSemaphoreCreateMutexStatic(&echo.lock_mem);
    echo.got = xSemaphoreCreateBinaryStatic(&echo.got_mem);
    rcp_ask.lock = xSemaphoreCreateMutexStatic(&rcp_ask.lock_mem);
    rcp_ask.got = xSemaphoreCreateBinaryStatic(&rcp_ask.got_mem);
    echo.body = heap_caps_malloc(LANE_BODY_MAX, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    queue = xQueueCreate(QUEUE, sizeof(frame_t));
    esp_err_t e = queue && echo.body ? ESP_OK : ESP_ERR_NO_MEM;
    if (e == ESP_OK) {
        segap_radio_on_lane(announced);
        if (segap_radio_lane(NULL)) begin();    // it was faster
    }
    segap_starting(NULL);
    return e;
}

esp_err_t segap_lane_send(uint8_t channel, uint8_t kind, const void *body, size_t n) {
    if (n > LANE_BODY_MAX) return ESP_ERR_INVALID_SIZE;
    if (place(channel) < 0) return ESP_ERR_INVALID_ARG;
    if (!has_task || !up()) return ESP_ERR_NOT_SUPPORTED;
    frame_t f = { frame(channel, kind, body, n), sizeof(lane_head_t) + n };
    if (f.data && xQueueSend(queue, &f, 0) == pdTRUE) return ESP_OK;
    free(f.data);
    lost_out++;
    return ESP_ERR_NO_MEM;
}

// ---------------------------------------------------------------- reading

static box_t *open_box(int c) {
    box_t *b = box[c];
    if (b) return b;
    // The heads of buffer and semaphore hold spinlocks, which belong into internal memory; the frames needn't
    uint8_t *room = heap_caps_malloc(BOX, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    b = heap_caps_calloc(1, sizeof *b, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!room || !b) { free(room); free(b); return NULL; }
    b->frames = xMessageBufferCreateStatic(BOX, room, &b->mem);
    b->filled = xSemaphoreCreateBinaryStatic(&b->filled_mem);
    box[c] = b;
    return b;
}

esp_err_t segap_lane_read(uint8_t channel, uint8_t *kind, void *body, size_t *n, uint32_t timeout_ms) {
    int c = place(channel);
    if (c <= 0) return ESP_ERR_INVALID_ARG;
    int64_t end = ms() + timeout_ms;
    box_t *b = open_box(c);
    for (;;) {
        // Not its own way of waiting: that uses the task's notification, which may be the reader's for something else
        size_t got = b ? xMessageBufferReceive(b->frames, b->scratch, sizeof b->scratch, 0) : 0;
        if (got >= sizeof(lane_head_t) - 1) {
            got -= sizeof(lane_head_t) - 1;
            if (got < *n) *n = got;
            *kind = b->scratch[0];
            memcpy(body, b->scratch + sizeof(lane_head_t) - 1, *n);
            return ESP_OK;
        }
        int64_t left = end - ms();
        if (left <= 0) return ESP_ERR_TIMEOUT;
        if (b) xSemaphoreTake(b->filled, pdMS_TO_TICKS(left) + 1);
        else vTaskDelay(pdMS_TO_TICKS(left) + 1);
    }
}

// ---------------------------------------------------------------- state

void segap_lane_status(segap_lane_status_t *out) {
    *out = (segap_lane_status_t){ .sent = sent, .received = received, .lost_out = lost_out, .lost_in = lost_in, .echo_us = echo_us };
    segap_radio_known_t k;
    segap_radio_lane_t l;
    segap_radio_known(&k);
    bool has = segap_radio_lane(&l);
    out->starts = l.starts;
    if (has) { out->version = l.version; out->abilities = l.abilities; out->idf = l.idf; }
    if (!segap_safe_allows("lane")) out->state = SEGAP_LANE_OFF;
    else if (k.life == SEGAP_RADIO_LIFE_DEAD || !segap_board() || !segap_board()->radio) out->state = SEGAP_LANE_NO_RADIO;
    else if (segap_radio_updating()) out->state = SEGAP_LANE_WAITING;
    else if (has) out->state = unanswered >= SILENT ? SEGAP_LANE_SILENT : SEGAP_LANE_UP;
    else out->state = k.life == SEGAP_RADIO_LIFE_ANSWERS ? SEGAP_LANE_OLD : SEGAP_LANE_WAITING;
    taskENTER_CRITICAL(&mux);
    lane_status_t t = told;
    lane_status_rcp_t x = rcp;
    int64_t at = told_at;
    taskEXIT_CRITICAL(&mux);
    out->rcp.state = x.state;
    out->rcp.reason = x.reason;
    if (!at || ms() - at > KNOWN_MS) return;
    out->known = true;
    out->uptime_s = t.uptime_s;
    out->heap_free = t.heap_free;
    out->heap_lowest = t.heap_lowest;
    out->heap_block = t.heap_block;
    out->flash_size = t.flash_size;
    out->radio_lost_in = t.lost_in;
    out->radio_lost_out = t.lost_out;
    out->chip_revision = t.chip_revision;
    out->wifi_channel = t.wifi_channel;
    out->rcp.starts = x.starts;
    out->rcp.in = x.in;
    out->rcp.out = x.out;
    out->rcp.lost_in = x.lost_in;
    out->rcp.lost_out = x.lost_out;
    out->rcp.heap = x.heap;
    out->rcp.stack_left = x.stack_left;
}

void segap_lane_ask(void) { if (has_task) xQueueSend(queue, &(frame_t){ 0 }, 0); }

bool segap_lane_can(uint8_t ability) {
    segap_radio_lane_t l;
    return segap_radio_lane(&l) && (l.abilities & ability) == ability && up();
}

uint32_t segap_lane_starts(void) {
    segap_radio_lane_t l;
    segap_radio_lane(&l);
    return l.starts;
}

// ---------------------------------------------------------------- the test

static uint8_t pattern(uint32_t i, size_t k) { return k ? i * 31 + k * 7 : i; }        // the first byte is the number

// 1: it came back, 0: lost, -1: it came back changed
static int echo_one(uint32_t i, uint8_t *body, size_t n, uint32_t *us) {
    for (size_t k = 0; k < n; k++) body[k] = pattern(i, k);
    xSemaphoreTake(echo.got, 0);
    echo.waiting = true;
    int64_t t0 = esp_timer_get_time(), end = t0 + ECHO_MS * 1000;
    if (segap_lane_send(LANE_CH_CONTROL, LANE_ECHO, body, n) != ESP_OK) { echo.waiting = false; return 0; }
    for (;;) {
        int64_t left = (end - esp_timer_get_time()) / 1000;
        if (left <= 0 || xSemaphoreTake(echo.got, pdMS_TO_TICKS(left)) != pdTRUE) {
            if (atomic_exchange(&echo.waiting, false)) return 0;
            xSemaphoreTake(echo.got, portMAX_DELAY);    // it came in this moment: wait until it is copied
        }
        if (echo.n && echo.body[0] != body[0]) {        // of an earlier one, which counts as lost
            if (esp_timer_get_time() >= end) return 0;
            echo.waiting = true;
            continue;
        }
        *us = echo.at - t0;
        answered(t0);
        return echo.n == n && !memcmp(echo.body, body, n) ? 1 : -1;
    }
}

static const char *why_not(segap_lane_state_t s) {
    switch (s) {
    case SEGAP_LANE_OFF: return "The radio's own functions are off for this start";
    case SEGAP_LANE_NO_RADIO: return "This device has no radio that works";
    case SEGAP_LANE_OLD: return "The radio needs new firmware: System, Updates";
    default: return "The radio is still starting, try again in a minute";
    }
}

esp_err_t segap_lane_echo(uint32_t bytes, uint32_t count, segap_lane_echo_t *out, segap_why_t *why) {
    *out = (segap_lane_echo_t){ 0 };
    if (bytes < 1 || bytes > LANE_BODY_MAX || count < 1 || count > 1000) return segap_fail(why, ESP_ERR_INVALID_ARG, "1-%d bytes, 1-1000 times", LANE_BODY_MAX);
    segap_lane_status_t s;
    segap_lane_status(&s);
    if (!has_task || (s.state != SEGAP_LANE_UP && s.state != SEGAP_LANE_SILENT)) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "%s", why_not(s.state));
    if (xSemaphoreTake(echo.lock, 0) != pdTRUE) return segap_fail(why, ESP_ERR_INVALID_STATE, "Another test of the link is under way");
    uint8_t *body = heap_caps_malloc(bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    esp_err_t e = body ? ESP_OK : segap_fail(why, ESP_ERR_NO_MEM, "No memory for the test");
    uint64_t sum = 0;
    for (int64_t end = ms() + ECHO_ALL_MS; e == ESP_OK && out->sent < count && ms() < end && up();) {
        uint32_t us = 0;
        int r = echo_one(out->sent++, body, bytes, &us);
        if (!r) continue;
        out->received++;
        if (r < 0) out->damaged++;
        sum += us;
        if (!out->min_us || us < out->min_us) out->min_us = us;
        if (us > out->max_us) out->max_us = us;
        out->avg_us = sum / out->received;
    }
    free(body);
    xSemaphoreGive(echo.lock);
    return e;
}

// ---------------------------------------------------------------- the 802.15.4 radio

static const char *rcp_problem(uint8_t reason) {
    switch (reason) {
    case LANE_RCP_NO_MEMORY: return "The radio has too little memory for it now";
    case LANE_RCP_NO_START: return "The radio can't start its 802.15.4 part";
    default: return "The radio refused it";
    }
}

static esp_err_t rcp_refused(bool on, segap_why_t *why) {
    segap_lane_status_t s;
    segap_lane_status(&s);
    if (!has_task || (s.state != SEGAP_LANE_UP && s.state != SEGAP_LANE_SILENT)) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "%s", why_not(s.state));
    if (!(s.abilities & LANE_CAN_RCP)) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "%s", why_not(SEGAP_LANE_OLD));
    if (on && s.idf != OUR_IDF) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "The radio's firmware was made with ESP-IDF %d.%d.%d, this one with %d.%d.%d: load the radio firmware that belongs to this version",
        s.idf >> 8, s.idf >> 4 & 15, s.idf & 15, OUR_IDF >> 8, OUR_IDF >> 4 & 15, OUR_IDF & 15);
    return ESP_OK;
}

esp_err_t segap_lane_rcp(bool on, segap_why_t *why) {
    esp_err_t e = rcp_refused(on, why);
    if (e != ESP_OK) return e;
    int64_t end = ms() + RCP_MS;
    if (xSemaphoreTake(rcp_ask.lock, pdMS_TO_TICKS(RCP_MS)) != pdTRUE) return segap_fail(why, ESP_ERR_INVALID_STATE, "The 802.15.4 radio is being switched already");
    xSemaphoreTake(rcp_ask.got, 0);
    e = segap_lane_send(LANE_CH_CONTROL, LANE_RCP, &(lane_rcp_t){ on }, sizeof(lane_rcp_t));
    if (e != ESP_OK) segap_fail(why, e, "The link to the radio is too busy");
    for (bool done = false; e == ESP_OK && !done;) {
        int64_t left = end - ms();
        if (left <= 0 || xSemaphoreTake(rcp_ask.got, pdMS_TO_TICKS(left)) != pdTRUE) { e = segap_fail(why, ESP_ERR_TIMEOUT, "The radio didn't answer"); break; }
        taskENTER_CRITICAL(&mux);
        uint8_t state = rcp.state, reason = rcp.reason;
        taskEXIT_CRITICAL(&mux);
        if (state == LANE_RCP_FAILED) e = segap_fail(why, ESP_FAIL, "%s", rcp_problem(reason));
        done = state == (on ? LANE_RCP_RUNNING : LANE_RCP_OFF);     // else the late answer to an earlier question
    }
    xSemaphoreGive(rcp_ask.lock);
    segap_lane_ask();
    return e;
}

// ---------------------------------------------------------------- the radio's firmware

void segap_radio_fw(segap_radio_fw_t *out) {
    segap_radio_known_t k;
    segap_radio_known(&k);
    *out = (segap_radio_fw_t){ .wanted = LANE_RADIO_BUILD };
    if (k.life != SEGAP_RADIO_LIFE_ANSWERS) return;
    // "ESP32-C5" -> "esp32c5"
    if (!strncmp(k.info.chip_name, "ESP32", 5)) {
        size_t n = 0;
        for (const char *p = k.info.chip_name; *p && n < sizeof out->chip - 1; p++) if (*p != '-') out->chip[n++] = *p >= 'A' && *p <= 'Z' ? *p + 32 : *p;
    }
    strlcpy(out->version, k.info.running, sizeof out->version);
    out->running = k.info.build;
    out->stored = k.info.stored_build;
    out->possible = k.partition && (!strcmp(out->chip, "esp32c5") || !strcmp(out->chip, "esp32c6"));
    out->needed = out->running < out->wanted;
    strlcpy(out->problem, k.info.error, sizeof out->problem);
}
