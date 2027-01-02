// test/run.sh now_cp: ESP-NOW on the radio (esp32/radio/main/segap_now_cp.c, segap_now_rules.c) with a pretended Wi-Fi and lane
#include <assert.h>
#include <setjmp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "segap_now_cp.c"

char log_line[200];
esp_event_base_t WIFI_EVENT = "wifi";
static int64_t clock_us = 5000000, limit_us;
static jmp_buf back;
static bool in_callback, critical, air, lane_full, no_result;
static uint32_t notified;
static void (*body)(void *);
static esp_event_handler_t handler;
static lane_cp_fn lane;
static esp_now_recv_cb_t heard;
static esp_now_send_cb_t sent_cb;
static int inits, deinits, rates, n_peers, sends;
static uint8_t air_channel = 6, peer[30][6], last_data[250];
static size_t last_n;
static esp_err_t init_error, send_error;
static uint8_t own[6] = { 0x0e, 0x5e, 0xa1, 0, 0, 1 }, all[6] = { 255, 255, 255, 255, 255, 255 };

static struct { uint8_t kind; size_t n; uint8_t b[LANE_BODY_MAX]; } msg[64];
static int n_msg;

const char *esp_err_to_name(esp_err_t e) { return e ? "error" : "ESP_OK"; }
int64_t esp_timer_get_time(void) { return clock_us; }
void taskENTER_CRITICAL(portMUX_TYPE *m) { (void)m; assert(!critical); critical = true; }
void taskEXIT_CRITICAL(portMUX_TYPE *m) { (void)m; assert(critical); critical = false; }
int xTaskCreate(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *t) {
    (void)stack; (void)arg;
    assert(!strcmp(name, "segap_now") && prio < CONFIG_ESP_HOSTED_DEFAULT_TASK_PRIORITY - 1);
    body = fn;
    *t = (TaskHandle_t)&body;
    return 1;
}
void xTaskNotifyGive(TaskHandle_t t) { assert(t && !critical); notified++; }
uint32_t ulTaskNotifyTake(int clear, uint32_t ms) {
    (void)clear;
    assert(!in_callback && !critical);
    uint32_t n = notified;
    notified = 0;
    if (!n) clock_us = clock_us + ms * 1000LL < limit_us ? clock_us + ms * 1000LL : limit_us;
    if (clock_us >= limit_us) { notified = n; longjmp(back, 1); }
    return n;
}
static void run(int ms) { limit_us = clock_us + ms * 1000LL; if (!setjmp(back)) body(NULL); }

struct pc_queue { int max, n; size_t size; uint8_t b[16][300]; };
QueueHandle_t xQueueCreate(int n, size_t size) {
    static struct pc_queue q;
    assert(n <= 16 && size <= 300);
    q = (struct pc_queue){ .max = n, .size = size };
    return &q;
}
int xQueueSend(QueueHandle_t q, const void *item, uint32_t ms) {
    assert(!ms && !critical);
    if (q->n == q->max) return 0;
    memcpy(q->b[q->n++], item, q->size);
    return 1;
}
int xQueueReceive(QueueHandle_t q, void *item, uint32_t ms) {
    assert(!ms && !in_callback);
    if (!q->n) return 0;
    memcpy(item, q->b[0], q->size);
    memmove(q->b[0], q->b[1], sizeof q->b[0] * --q->n);
    return 1;
}

esp_err_t esp_event_handler_register(esp_event_base_t base, int32_t id, esp_event_handler_t fn, void *arg) { (void)arg; assert(base == WIFI_EVENT && id == -1); handler = fn; return ESP_OK; }
static void event(int id) { in_callback = true; handler(NULL, WIFI_EVENT, id, NULL); in_callback = false; }
static void mine(void) { assert(!in_callback && !critical); }       // only the task may
esp_err_t esp_wifi_get_channel(uint8_t *c, wifi_second_chan_t *s) { mine(); *s = 0; *c = air_channel; return ESP_OK; }
esp_err_t esp_wifi_get_mac(wifi_interface_t i, uint8_t mac[6]) { mine(); assert(i == WIFI_IF_STA); memcpy(mac, own, 6); return ESP_OK; }
esp_err_t esp_now_init(void) { mine(); assert(!air); inits++; if (!init_error) air = true; n_peers = 0; return init_error; }
esp_err_t esp_now_deinit(void) { mine(); deinits++; air = false; return ESP_OK; }
esp_err_t esp_now_get_version(uint32_t *v) { mine(); *v = 2; return ESP_OK; }
esp_err_t esp_now_register_recv_cb(esp_now_recv_cb_t cb) { mine(); heard = cb; return ESP_OK; }
esp_err_t esp_now_register_send_cb(esp_now_send_cb_t cb) { mine(); sent_cb = cb; return ESP_OK; }
static int find_peer(const uint8_t *m) { for (int i = 0; i < n_peers; i++) if (!memcmp(peer[i], m, 6)) return i; return -1; }
esp_err_t esp_now_add_peer(const esp_now_peer_info_t *p) {
    mine();
    assert(air && n_peers < 20 && find_peer(p->peer_addr) < 0 && !p->channel && p->ifidx == WIFI_IF_STA && !p->encrypt);
    memcpy(peer[n_peers++], p->peer_addr, 6);
    return ESP_OK;
}
esp_err_t esp_now_del_peer(const uint8_t *m) {
    mine();
    int i = find_peer(m);
    assert(i >= 0);
    memmove(peer[i], peer[--n_peers], 6);
    return ESP_OK;
}
static bool far, hears_far, one_kind;     // what was set last; one_kind: the device hears only the one of them
esp_err_t esp_now_set_peer_rate_config(const uint8_t *m, esp_now_rate_config_t *r) { mine(); assert(find_peer(m) >= 0 && (r->phymode == WIFI_PHY_MODE_LR) == (r->rate == WIFI_PHY_RATE_LORA_250K)); far = r->phymode == WIFI_PHY_MODE_LR; rates++; return ESP_OK; }
static void result_of(bool ok) { in_callback = true; sent_cb(&(esp_now_send_info_t){ .des_addr = own }, ok ? ESP_NOW_SEND_SUCCESS : ESP_NOW_SEND_FAIL); in_callback = false; }
static bool send_ok = true;
esp_err_t esp_now_send(const uint8_t *m, const uint8_t *data, size_t n) {
    mine();
    assert(air && find_peer(m) >= 0 && n && n <= 250);
    sends++;
    memcpy(last_data, data, last_n = n);
    if (send_error) return send_error;
    if (!no_result) result_of(one_kind ? far == hears_far : send_ok);     // quicker than this call's return: the worst order
    return ESP_OK;
}

void lane_cp_listen(uint8_t channel, lane_cp_fn fn) { assert(channel == LANE_CH_ESPNOW); lane = fn; }
bool lane_cp_send(uint8_t channel, uint8_t kind, const void *b, size_t n) {
    mine();
    assert(channel == LANE_CH_ESPNOW && n <= LANE_BODY_MAX && (kind & LANE_ANSWER) && n_msg < 64);
    if (lane_full) return false;
    msg[n_msg].kind = kind;
    msg[n_msg].n = n;
    memcpy(msg[n_msg++].b, b, n);
    return true;
}

static void from_p4(uint8_t kind, const void *b, size_t n) { in_callback = true; lane(kind, b, n); in_callback = false; }
static void state(uint16_t number, uint8_t flags, int count_, const uint8_t (*macs)[6]) {
    uint8_t b[400];
    lane_now_state_t s = { number, flags, count_ };
    memcpy(b, &s, 4);
    if (count_) memcpy(b + 4, macs, count_ * 6);
    from_p4(LANE_NOW_STATE, b, 4 + count_ * 6);
}
static void want_send(uint16_t id, const uint8_t mac[6], size_t n) {
    uint8_t b[1500];
    lane_now_send_t s = { .id = id };
    memcpy(s.mac, mac, 6);
    memcpy(b, &s, 8);
    memset(b + 8, 0x40 + id, n);
    from_p4(LANE_NOW_SEND, b, 8 + n);
}
static void frame(const uint8_t mac[6], bool broadcast, const void *d, int n) {
    uint8_t src[6];
    memcpy(src, mac, 6);
    in_callback = true;
    heard(&(esp_now_recv_info_t){ .src_addr = src, .des_addr = broadcast ? all : own, .rx_ctrl = &(wifi_pkt_rx_ctrl_t){ -61 } }, d, n);
    in_callback = false;
}
static lane_now_state_answer_t state_answer(int i) { lane_now_state_answer_t a; assert(i < n_msg && msg[i].kind == 0x81 && msg[i].n == sizeof a); memcpy(&a, msg[i].b, sizeof a); return a; }
static lane_now_sent_t sent_answer(int i) { lane_now_sent_t a; assert(i < n_msg && msg[i].kind == 0x82 && msg[i].n == sizeof a); memcpy(&a, msg[i].b, sizeof a); return a; }
static lane_now_frames_t frames(int i) { lane_now_frames_t a; assert(i < n_msg && msg[i].kind == 0x83); memcpy(&a, msg[i].b, sizeof a); return a; }

static const uint8_t A[6] = { 0x0e, 0x5e, 0xa1, 0, 0, 0x51 }, B[6] = { 0x0e, 0x5e, 0xa1, 0, 0, 0x52 };

static void test_rules(void) {
    now_want_t w;
    uint8_t b[400] = { 1, 0, LANE_NOW_ON, 2 };
    assert(!now_want_parse(b, 3, &w) && !now_want_parse(b, 15, &w) && now_want_parse(b, 16, &w) && w.count == 2 && w.number == 1);
    b[3] = 65;
    assert(!now_want_parse(b, sizeof b, &w));

    w = (now_want_t){ .flags = LANE_NOW_ON | LANE_NOW_ALL, .count = 1 };
    memcpy(w.mac[0], A, 6);
    now_limit_t l = { 0 };
    int n = 0;
    for (int i = 0; i < 50; i++) n += now_may_pass(&w, &l, B, 2000) == NOW_PASS;
    assert(n == 20);
    for (int i = 0; i < 1000; i++) {        // a flood with a new sender each time
        uint8_t m[6] = { 2, 0, 0, 0, i >> 8, i };
        n += now_may_pass(&w, &l, m, 2001) == NOW_PASS;
    }
    assert(n == NOW_STRANGERS && now_may_pass(&w, &l, A, 2002) == NOW_PASS);    // the listed one still has room
    assert(now_may_pass(&w, &l, B, 3100) == NOW_PASS);
    w.flags = LANE_NOW_ON;
    assert(now_may_pass(&w, &l, B, 3100) == NOW_UNWANTED && now_may_pass(&w, &l, A, 3100) == NOW_PASS);
    w.flags = LANE_NOW_ALL;
    assert(now_may_pass(&w, &l, A, 3100) == NOW_UNWANTED);

    // the ring: random lengths against a simple list, over the 32 bit edge of its counters
    static uint8_t mem[NOW_RING], data[LANE_NOW_DATA_MAX], m[LANE_BODY_MAX];
    now_ring_t r = { .b = mem, .head = UINT32_MAX - 5000, .tail = UINT32_MAX - 5000 };
    static struct { uint16_t n; uint8_t first; } q[600];
    int first = 0, last = 0, full = 0;
    assert(now_ring_due(&r, 0) == UINT32_MAX && !now_ring_pack(&r, 0, 1, m));
    srand(1);
    for (int i = 0; i < 20000; i++) {
        if (rand() % 8) {
            now_entry_t e = { .length = rand() % 4 ? 1 + rand() % 60 : 1 + rand() % LANE_NOW_DATA_MAX, .at = 1000, .rssi = -50 };
            memset(data, i, e.length);
            if (now_ring_put(&r, &e, data)) { q[last % 600].n = e.length; q[last++ % 600].first = i; assert(last - first < 600); }
            else full++;
        } else {
            size_t n_ = now_ring_pack(&r, 1007, 6, m), at = 6;
            lane_now_frames_t h = { 0 };
            if (n_) memcpy(&h, m, 6);
            assert(n_ <= LANE_BODY_MAX && (h.count <= 1 || n_ <= LANE_NOW_BATCH) && (n_ || first == last));
            for (int k = 0; k < h.count; k++, first++) {
                lane_now_frame_t f;
                memcpy(&f, m + at, sizeof f);
                assert(f.length == q[first % 600].n && f.age_ms == 7 && m[at + 12] == q[first % 600].first && m[at + 11 + f.length] == q[first % 600].first);
                at += 12 + f.length;
            }
            assert(!n_ || at == n_);
        }
    }
    assert(full > 10);
}

static void test_state(void) {
    segap_now_cp_start();
    assert(lane && handler && body);
    run(3000);
    assert(!n_msg && !inits);
    state(1, LANE_NOW_ON, 1, &A);
    run(5);
    assert(n_msg == 1 && state_answer(0).error == ESP_ERR_WIFI_NOT_STARTED && state_answer(0).number == 1 && !state_answer(0).version && !inits);
    event(WIFI_EVENT_STA_CONNECTED);
    event(WIFI_EVENT_STA_START);
    run(5);
    lane_now_state_answer_t a = state_answer(1);
    assert(n_msg == 2 && !a.error && a.version == 2 && a.channel == 6 && !memcmp(a.mac, own, 6) && inits == 1);
    state(2, LANE_NOW_ON | LANE_NOW_ALL, 1, &A);        // no need to start again
    run(5);
    assert(n_msg == 3 && state_answer(2).number == 2 && inits == 1);
    from_p4(LANE_NOW_STATE, "\1\0\1\x40", 4);           // damaged, or a kind of a later version
    from_p4(0x44, "x", 1);
    run(5);
    assert(n_msg == 3);
    // a search runs over the channels: nothing is told until one stays
    for (int i = 0; i < 9; i++) { air_channel = 1 + i; run(1000); }
    assert(n_msg == 3);
    air_channel = 11;
    run(3500);
    assert(n_msg == 4 && state_answer(3).channel == 11 && state_answer(3).number == 2);
    air_channel = 6;
    run(3500);
    n_msg = 0;
}

static void test_frames(void) {
    uint8_t big[LANE_NOW_DATA_MAX];
    memset(big, 7, sizeof big);
    int64_t t = clock_us;
    frame(A, true, "abc", 3);
    frame(B, false, "de", 2);
    run(9);
    assert(!n_msg);
    run(3);
    lane_now_frames_t h = frames(0);
    lane_now_frame_t f;
    memcpy(&f, msg[0].b + 6, 12);
    assert(n_msg == 1 && h.count == 2 && h.channel == 6 && !h.lost && f.length == 3 && f.flags == LANE_NOW_BROADCAST && f.rssi == -61 && f.age_ms == 10 && clock_us - t < 20000);
    assert(!memcmp(f.mac, A, 6) && !memcmp(msg[0].b + 18, "abc", 3) && msg[0].n == 6 + 12 + 3 + 12 + 2);
    n_msg = 0;
    frame(A, false, big, sizeof big);       // enough for a message: at once
    run(1);
    assert(n_msg == 1 && frames(0).count == 1 && msg[0].n == 6 + 12 + sizeof big);
    n_msg = 0;
    clock_us += 1000000;
    for (int i = 0; i < 25; i++) frame(A, false, big, 700);     // the task doesn't come round: the ring is full after 11, the limit after 20
    run(20);
    int got = 0, lost_ = 0, limited_ = 0;
    for (int i = 0; i < n_msg; i++) { got += frames(i).count; lost_ += frames(i).lost; limited_ += frames(i).limited; }
    assert(got == 11 && lost_ == 9 && limited_ == 5);
    n_msg = 0;
    clock_us += 1000000;
    lane_full = true;
    frame(A, false, "x", 1);
    run(20);
    lane_full = false;
    frame(A, false, "y", 1);
    run(20);
    assert(n_msg == 1 && frames(0).count == 1 && frames(0).lost == 1);
    frame(A, false, big, 0);
    state(3, LANE_NOW_ON, 1, &A);
    run(5);
    n_msg = 0;
    frame(B, false, "no", 2);
    run(20);
    assert(!n_msg);
}

static void test_send(void) {
    want_send(1, A, 10);
    run(1);
    assert(n_msg == 1 && sent_answer(0).id == 1 && sent_answer(0).result == LANE_SENT_OK && last_n == 10 && last_data[0] == 0x41 && n_peers == 1);
    send_ok = false;
    want_send(2, A, 250);
    want_send(3, B, 251);
    want_send(4, B, 0);
    run(1);
    assert(n_msg == 4 && sent_answer(1).result == LANE_SENT_NOT_HEARD && !sent_answer(1).error && sent_answer(2).id == 3 && sent_answer(2).error == ESP_ERR_INVALID_SIZE
           && sent_answer(3).result == LANE_SENT_REFUSED && sends == 2);
    send_ok = true;
    send_error = 0x3067;
    want_send(5, all, 5);
    run(1);
    assert(sent_answer(4).result == LANE_SENT_REFUSED && sent_answer(4).error == 0x3067 && n_peers == 2);
    send_error = 0;
    n_msg = 0;
    no_result = true;               // one after the other, and never without an answer
    want_send(6, A, 5);
    want_send(7, A, 5);
    run(100);
    assert(!n_msg && sends == 4);
    result_of(true);
    run(1);
    assert(n_msg == 1 && sent_answer(0).id == 6 && sends == 5);
    run(500);
    assert(n_msg == 2 && sent_answer(1).id == 7 && sent_answer(1).result == LANE_SENT_NOT_HEARD && sent_answer(1).error == ESP_ERR_TIMEOUT);
    result_of(true);                // too late: belongs to nobody
    no_result = false;
    for (int i = 0; i < 20; i++) want_send(10 + i, A, 5);       // more than agreed: the rest is dropped, without harm
    run(5);
    assert(n_msg == 2 + 6);
    n_msg = 0;
    for (int i = 0; i < 60; i++) {  // more receivers than places
        uint8_t m[6] = { 2, 0, 0, 0, 0, i % 30 };
        want_send(i, m, 1);
        run(1);
        assert(n_msg == 1 && sent_answer(0).result == LANE_SENT_OK && n_peers <= 20);
        n_msg = 0;
    }
    assert(n_peers == 20);
}

static void test_restarts(void) {
    int i = inits, d = deinits;
    state(4, LANE_NOW_ON | LANE_NOW_LONG_RANGE, 1, &A);
    run(5);
    assert(inits == i + 1 && deinits == d + 1 && state_answer(0).error == 0);
    want_send(1, A, 5);
    run(5);
    assert(rates == 0 && sent_answer(1).result == LANE_SENT_OK);      // the usual way first
    n_msg = 0;
    one_kind = true;
    for (int kind = 1; kind >= 0; kind--) {                             // a device that hears only long range, then only the usual one
        hears_far = kind;
        want_send(1, A, 5);
        run(5);
        want_send(2, A, 5);
        run(5);
        want_send(3, A, 5);
        run(5);
        assert(n_msg == 3 && sent_answer(0).result == LANE_SENT_NOT_HEARD && sent_answer(1).result == LANE_SENT_OK && sent_answer(2).result == LANE_SENT_OK && far == hears_far);
        n_msg = 0;
    }
    one_kind = false;
    assert(rates == 2);
    want_send(4, (const uint8_t[6]){ 255, 255, 255, 255, 255, 255 }, 5);
    run(5);
    assert(rates == 3 && far && sent_answer(0).result == LANE_SENT_OK);
    n_msg = 0;
    event(WIFI_EVENT_STA_STOP);
    run(5);
    want_send(2, A, 5);
    run(5);
    assert(n_msg == 2 && state_answer(0).error == ESP_ERR_WIFI_NOT_STARTED && sent_answer(1).error == ESP_ERR_WIFI_NOT_STARTED && inits == i + 1);
    event(WIFI_EVENT_STA_START);
    run(5);
    assert(n_msg == 3 && state_answer(2).number == 4 && !state_answer(2).error && inits == i + 2 && air);
    event(WIFI_EVENT_STA_STOP);     // both before the task came round
    event(WIFI_EVENT_STA_START);
    run(5);
    assert(n_msg == 4 && inits == i + 3);
    want_send(3, A, 5);
    run(5);
    assert(sent_answer(4).result == LANE_SENT_OK && rates == 3);
    init_error = ESP_ERR_NO_MEM;
    event(WIFI_EVENT_STA_START);
    run(5);
    assert(state_answer(5).error == ESP_ERR_NO_MEM && !state_answer(5).version && !air);
    init_error = 0;
    state(5, LANE_NOW_ON, 0, NULL);
    run(5);
    assert(!state_answer(6).error && air);
    state(6, 0, 0, NULL);
    run(5);
    assert(!state_answer(7).error && !state_answer(7).version && !air);
    n_msg = 0;
    want_send(4, A, 5);
    run(3000);
    assert(n_msg == 1 && sent_answer(0).error == ESP_ERR_ESPNOW_NOT_INIT);
}

int main(void) {
    test_rules();
    test_state();
    test_frames();
    test_send();
    test_restarts();
    free(ring.b);
    printf("ESP-NOW on the radio: fine\n");
}
