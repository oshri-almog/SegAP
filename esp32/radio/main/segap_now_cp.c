// ESP-NOW on the radio: does what the ESP32-P4 last wished (../lane_wire.h, "ESP-NOW"), hands over what it hears, sends what it is given.
// ESP-NOW's callbacks run in the Wi-Fi task, and the lane's in ESP-Hosted's receiving task: both only copy, note and wake now_task. Waiting there
// could stop Wi-Fi for good. Only now_task calls esp_now_* and lane_cp_send().
#include <stdlib.h>
#include <string.h>
#include "esp_event.h"
#include "esp_log.h"
#include "esp_now.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "segap_lane_cp.h"
#include "segap_now_rules.h"

#define CHANNEL_MS 1000         // how often the channel is looked at
#define RESULT_MS  (LANE_NOW_ANSWER_MS - 100)   // Wi-Fi says what became of a frame within a few ms; after this nobody waits for it any more

_Static_assert(LANE_NOW_DATA_MAX == ESP_NOW_MAX_DATA_LEN_V2 && LANE_NOW_SEND_MAX == ESP_NOW_MAX_DATA_LEN && NOW_PEERS == ESP_NOW_MAX_TOTAL_PEER_NUM, "ESP-NOW's limits");

typedef struct { lane_now_send_t to; uint16_t n; uint8_t data[LANE_NOW_SEND_MAX]; } job_t;     // n 0: it was too long or empty

static const char TAG[] = "segap_now";
static TaskHandle_t task;
static QueueHandle_t jobs;
static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;
// ---- under lock
static now_want_t next, want;           // next: as it came; want: in force, read for each frame
static bool next_there;
static now_limit_t limit;
static uint16_t lost, limited;          // since the last message that told it
// ---- between callbacks and task
static atomic_uint starts;              // of the station
static atomic_bool up;
static now_ring_t ring;
enum { NOTHING, WAITING, HEARD, NOT_HEARD };
static atomic_int result;               // of the frame that is under way
// ---- the task's own
static bool on, flying;
static uint8_t *out;
static now_peers_t peers;
static lane_now_state_answer_t told;    // the last answer
static uint8_t seen_channel;
static uint32_t looked, flew;
static job_t job;

static uint32_t now_ms(void) { return esp_timer_get_time() / 1000; }
static void wake(void) { if (task) xTaskNotifyGive(task); }
static void count(uint16_t *c, uint32_t n) { *c = (uint32_t)UINT16_MAX - *c < n ? UINT16_MAX : *c + n; }

// ---------------------------------------------------------------- callbacks: never wait

static void on_lane(uint8_t kind, const uint8_t *body, size_t n) {
    static now_want_t w;                // static: one task calls this, and its stack isn't ours
    static job_t j;
    if (kind == LANE_NOW_STATE && now_want_parse(body, n, &w)) {
        taskENTER_CRITICAL(&lock);
        next = w;
        next_there = true;
        taskEXIT_CRITICAL(&lock);
    } else if (kind == LANE_NOW_SEND && n >= sizeof j.to) {
        memcpy(&j.to, body, sizeof j.to);
        n -= sizeof j.to;
        j.n = n <= sizeof j.data ? n : 0;
        memcpy(j.data, body + sizeof j.to, j.n);
        xQueueSend(jobs, &j, 0);        // no room: the ESP32-P4 had more under way than agreed, and hears nothing about this one
    }
    wake();
}

static void on_frame(const esp_now_recv_info_t *i, const uint8_t *data, int n) {
    static const uint8_t all[6] = { 255, 255, 255, 255, 255, 255 };
    if (n <= 0 || n > LANE_NOW_DATA_MAX) return;
    now_entry_t e = { .length = n, .flags = memcmp(i->des_addr, all, 6) ? 0 : LANE_NOW_BROADCAST, .rssi = i->rx_ctrl ? i->rx_ctrl->rssi : 0, .at = now_ms() };
    memcpy(e.mac, i->src_addr, 6);
    taskENTER_CRITICAL(&lock);
    now_verdict_t v = now_may_pass(&want, &limit, e.mac, e.at);
    taskEXIT_CRITICAL(&lock);
    bool put = v == NOW_PASS && now_ring_put(&ring, &e, data);
    if (v == NOW_UNWANTED) return;
    taskENTER_CRITICAL(&lock);
    if (v == NOW_LIMITED) count(&limited, 1);
    else if (!put) count(&lost, 1);
    taskEXIT_CRITICAL(&lock);
    if (put) wake();
}

static void on_sent(const esp_now_send_info_t *i, esp_now_send_status_t status) {
    int was = WAITING;
    atomic_compare_exchange_strong(&result, &was, status == ESP_NOW_SEND_SUCCESS ? HEARD : NOT_HEARD);
    wake();
}

static void on_wifi(void *arg, esp_event_base_t base, int32_t id, void *data) {
    if (id == WIFI_EVENT_STA_START) { up = true; starts++; }
    else if (id == WIFI_EVENT_STA_STOP) up = false;
    else return;
    wake();
}

// ---------------------------------------------------------------- the wanted state

static uint8_t channel(void) {
    uint8_t c = 0;
    wifi_second_chan_t second;
    return up && esp_wifi_get_channel(&c, &second) == ESP_OK ? c : 0;
}

static void tell(esp_err_t error) {
    uint32_t version = 0;
    lane_now_state_answer_t a = { .number = want.number, .error = error, .channel = seen_channel = channel() };
    if (on && (want.flags & LANE_NOW_ON) && esp_now_get_version(&version) == ESP_OK) a.version = version;
    esp_wifi_get_mac(WIFI_IF_STA, a.mac);
    told = a;
    lane_cp_send(LANE_CH_ESPNOW, LANE_NOW_STATE | LANE_ANSWER, &a, sizeof a);
}

static esp_err_t switch_on(void) {
    if (!up) return ESP_ERR_WIFI_NOT_STARTED;
    if (!ring.b) {                      // only a radio that is used for ESP-NOW gives memory for it, and keeps it: the Wi-Fi task may be in it
        uint8_t *b = malloc(NOW_RING + LANE_BODY_MAX);
        if (!b) return ESP_ERR_NO_MEM;
        out = b + NOW_RING;
        ring.b = b;
    }
    memset(&peers, 0, sizeof peers);
    esp_err_t e = esp_now_init();
    if (e == ESP_OK) e = esp_now_register_send_cb(on_sent);
    if (e == ESP_OK) e = esp_now_register_recv_cb(on_frame);
    if (e != ESP_OK) esp_now_deinit();
    on = e == ESP_OK;
    return e;
}

static void follow(void) {
    static unsigned done;
    static bool up_then;
    unsigned s = starts;
    bool is_up = up;
    uint8_t flags = want.flags;
    taskENTER_CRITICAL(&lock);
    bool news = next_there;
    if (news) want = next;
    next_there = false;
    taskEXIT_CRITICAL(&lock);
    if (!news && s == done && is_up == up_then) return;
    esp_err_t e = ESP_OK;
    // After a start of Wi-Fi ESP-NOW has forgotten everything; with another range every peer needs another rate
    if (on && is_up && (s != done || !(want.flags & LANE_NOW_ON) || ((flags ^ want.flags) & LANE_NOW_LONG_RANGE))) {
        esp_now_deinit();
        on = false;
    }
    done = s;
    up_then = is_up;
    if (want.flags & LANE_NOW_ON) e = !is_up ? ESP_ERR_WIFI_NOT_STARTED : on ? ESP_OK : switch_on();
    ESP_LOGI(TAG, "%s, %u listed: %s", want.flags & LANE_NOW_ON ? "on" : "off", want.count, esp_err_to_name(e));
    tell(e);
}

// The ESP32-P4 and its page want to know the channel. While the radio searches, each look finds another one: only what stays counts.
static void look_at_channel(void) {
    if (now_ms() - looked < CHANNEL_MS) return;
    looked = now_ms();
    if (!(want.flags & LANE_NOW_ON)) return;
    uint8_t c = channel();
    if (c == seen_channel && c != told.channel) tell(told.error);
    seen_channel = c;
}

// ---------------------------------------------------------------- sending, one frame at a time

static void answer(uint8_t what, esp_err_t error) {
    lane_now_sent_t a = { .id = job.to.id, .result = what, .error = error };
    lane_cp_send(LANE_CH_ESPNOW, LANE_NOW_SEND | LANE_ANSWER, &a, sizeof a);
}

static esp_err_t set_far(const uint8_t *mac, bool far) {
    esp_now_rate_config_t r = { .phymode = WIFI_PHY_MODE_11B, .rate = WIFI_PHY_RATE_1M_L };
    if (far) r = (esp_now_rate_config_t){ .phymode = WIFI_PHY_MODE_LR, .rate = WIFI_PHY_RATE_LORA_250K };
    esp_err_t e = esp_now_set_peer_rate_config(mac, &r);
    bool *is = now_peer_far(&peers, mac);
    if (e == ESP_OK && is) *is = far;
    return e;
}

// With long range on there are devices of both kinds, and neither hears what is sent in the other's way. Who didn't confirm gets the next try,
// which the ESP32-P4 makes anyway, in the other one; what worked stays. To everybody, where nobody confirms: long range.
static void other_range(const uint8_t *mac) {
    const bool *far = now_peer_far(&peers, mac);
    if (on && far && (want.flags & LANE_NOW_LONG_RANGE) && !(mac[0] & 1)) set_far(mac, !*far);
}

static esp_err_t make_peer(const uint8_t *mac) {
    if (now_peer_known(&peers, mac)) return ESP_OK;
    uint8_t old[6];
    if (now_peer_add(&peers, mac, old)) esp_now_del_peer(old);
    esp_now_peer_info_t p = { .ifidx = WIFI_IF_STA };       // channel 0: the one the radio is on
    memcpy(p.peer_addr, mac, 6);
    esp_err_t e = esp_now_add_peer(&p);
    if (e == ESP_OK && (want.flags & LANE_NOW_LONG_RANGE) && (mac[0] & 1)) e = set_far(mac, true);
    if (e != ESP_OK) {
        esp_now_del_peer(mac);
        now_peer_drop(&peers, mac);
    }
    return e;
}

static void send(void) {
    if (flying) {
        int r = result;
        bool late = r == WAITING && now_ms() - flew >= RESULT_MS;
        if (r == WAITING && !late) return;
        flying = false;
        result = NOTHING;
        if (r == NOT_HEARD) other_range(job.to.mac);
        answer(r == HEARD ? LANE_SENT_OK : LANE_SENT_NOT_HEARD, late ? ESP_ERR_TIMEOUT : ESP_OK);
    }
    while (!flying && xQueueReceive(jobs, &job, 0) == pdTRUE) {
        esp_err_t e = !job.n ? ESP_ERR_INVALID_SIZE : !on ? ESP_ERR_ESPNOW_NOT_INIT : !up ? ESP_ERR_WIFI_NOT_STARTED : make_peer(job.to.mac);
        flew = now_ms();
        result = WAITING;               // before the call: the answer may be quicker than its return
        if (e == ESP_OK) e = esp_now_send(job.to.mac, job.data, job.n);
        flying = e == ESP_OK;
        if (!flying) { result = NOTHING; answer(LANE_SENT_REFUSED, e); }
    }
}

// ---------------------------------------------------------------- what was heard

static void hand_over(void) {
    while (ring.b && now_ring_due(&ring, now_ms()) == 0) {
        size_t n = now_ring_pack(&ring, now_ms(), seen_channel, out);
        lane_now_frames_t h;
        memcpy(&h, out, sizeof h);
        taskENTER_CRITICAL(&lock);
        h.lost = lost;
        h.limited = limited;
        lost = limited = 0;
        taskEXIT_CRITICAL(&lock);
        memcpy(out, &h, sizeof h);
        if (lane_cp_send(LANE_CH_ESPNOW, LANE_NOW_FRAMES | LANE_ANSWER, out, n)) continue;
        taskENTER_CRITICAL(&lock);
        count(&lost, h.lost + h.count);
        count(&limited, h.limited);
        taskEXIT_CRITICAL(&lock);
    }
}

static void now_task(void *arg) {
    for (;;) {
        uint32_t wait = ring.b ? now_ring_due(&ring, now_ms()) : UINT32_MAX;
        if (flying && wait > RESULT_MS) wait = RESULT_MS;
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(wait < CHANNEL_MS ? wait : CHANNEL_MS));
        follow();
        send();
        hand_over();
        look_at_channel();
    }
}

void segap_now_cp_start(void) {
    jobs = xQueueCreate(LANE_NOW_UNDER_WAY + 2, sizeof(job_t));
    // Below ESP-Hosted's tasks: Wi-Fi data goes first, the ring holds the frames meanwhile
    if (!jobs || xTaskCreate(now_task, "segap_now", 3072, NULL, CONFIG_ESP_HOSTED_DEFAULT_TASK_PRIORITY - 2, &task) != pdPASS ||
        esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_wifi, NULL) != ESP_OK) {
        ESP_LOGE(TAG, "not enough memory for ESP-NOW");
        return;
    }
    lane_cp_listen(LANE_CH_ESPNOW, on_lane);
}
