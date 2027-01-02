// test/run.sh now: ESP-NOW on the ESP32-P4: formats, encryption (with ESP-IDF's mbedtls), and espnow.c as a whole with a pretended radio,
// sensor and memory
#include <assert.h>
#include <math.h>
#include <setjmp.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include "espnow.c"

// ---------------------------------------------------------------- the device around it

static int64_t clock_us = 1000000, wall;
static jmp_buf gone;
static void (*body)(void *);
static bool safe = true, ended, full_flash, slow_lane;
static segap_event_fn listener;
static segap_plan_t plan;
static uint32_t step_done_;
static char log_text[6000], starting[40];
static segap_thing_t listed[64];
static int n_listed;
static segap_thing_report_t rep;
static char rep_why[200];
static uint8_t rep_raw[1500];
static int reports, flash_writes;
static const segap_things_service_t *svc;
static segap_lane_state_t lane = SEGAP_LANE_UP;
static uint8_t lane_abilities = LANE_CAN_ESPNOW;
static uint32_t lane_starts = 1;

int64_t esp_timer_get_time(void) { return clock_us; }
uint32_t esp_random(void) { return 0x80000000u; }
static struct pc_sem sems[3];
static int n_sems;
SemaphoreHandle_t xSemaphoreCreateMutex(void) { sems[n_sems] = (struct pc_sem){ true, 1 }; return &sems[n_sems++]; }
SemaphoreHandle_t xSemaphoreCreateBinary(void) { sems[n_sems] = (struct pc_sem){ false, 0 }; return &sems[n_sems++]; }
static void open_lock(void) { assert(!lock || lock->free); }        // nothing of others is called with the lock held
int xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms) {
    if (s == lock) assert(s->free);
    else if (ms) open_lock();
    if (s == answered && ms) for (int64_t end = clock_us + ms * 1000LL; !s->free && clock_us < end;) round_trip();        // the other task runs meanwhile
    int got = s->free;
    s->free = 0;
    return got;
}
int xSemaphoreGive(SemaphoreHandle_t s) { s->free = 1; return 1; }
void vTaskDelay(uint32_t ms) { open_lock(); clock_us += ms * 1000LL; }
void vTaskDeleteWithCaps(TaskHandle_t t) { assert(!t); ended = true; longjmp(gone, 1); }
int xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *t, int caps) {
    (void)stack; (void)arg; (void)prio; (void)caps;
    assert(!strcmp(name, "sg_espnow"));
    body = fn;
    ended = false;
    *t = (TaskHandle_t)&body;
    return 1;
}
static void run(int ms) { for (int64_t end = clock_us + ms * 1000LL; task && clock_us < end;) round_trip(); }

bool segap_safe_allows(const char *part) { open_lock(); assert(!strcmp(part, "espnow")); return safe; }
segap_safe_t segap_safe_mode(void) { return safe ? SEGAP_SAFE_NO : SEGAP_SAFE_1; }
void segap_starting(const char *d) { open_lock(); snprintf(starting + strlen(starting), sizeof starting - strlen(starting), "%s ", d ? d : "-"); }
esp_err_t segap_listen(segap_event_fn fn, void *arg) { (void)arg; listener = fn; return ESP_OK; }
esp_err_t segap_on_reset(const char *n) { assert(!strcmp(n, "segap_now")); return ESP_OK; }
void segap_cfg_follower(segap_step_t s) { assert(s == SEGAP_STEP_RADIO); }
void segap_cfg_step_done(segap_step_t s, uint32_t n) { open_lock(); assert(s == SEGAP_STEP_RADIO); step_done_ = n; }
segap_plan_t *segap_plan_get(void) { open_lock(); segap_plan_t *p = malloc(sizeof *p); *p = plan; return p; }
void segap_plan_free(segap_plan_t *p) { free(p); }
int64_t segap_time_ms(void) { open_lock(); return wall ? wall + clock_us / 1000 : 0; }
void segap_log(esp_log_level_t level, const char *tag, const char *format, ...) {
    va_list a;
    (void)level; (void)tag;
    open_lock();
    va_start(a, format);
    size_t n = strlen(log_text);
    n += vsnprintf(log_text + n, sizeof log_text - n, format, a);
    snprintf(log_text + n, sizeof log_text - n, "\n");
    va_end(a);
}
esp_err_t segap_fail(segap_why_t *why, esp_err_t e, const char *format, ...) {
    va_list a;
    va_start(a, format);
    if (why) vsnprintf(why->text, sizeof why->text, format, a);
    va_end(a);
    return e;
}
esp_err_t segap_things_register(const segap_things_service_t *s) { svc = s; return ESP_OK; }
bool segap_things_find(const char *id, segap_thing_t *out) { open_lock(); for (int i = 0; i < n_listed; i++) if (!strcmp(listed[i].id, id)) { *out = listed[i]; return true; } return false; }
size_t segap_things_listed(const char *via, segap_thing_t *out, size_t max) { open_lock(); assert(!strcmp(via, "espnow") && max == 64); memcpy(out, listed, n_listed * sizeof *out); return n_listed; }
void segap_things_seen(const segap_thing_report_t *r) {
    open_lock();
    rep = *r;
    snprintf(rep_why, sizeof rep_why, "%s", r->why ? r->why : "");
    memcpy(rep_raw, r->raw, r->raw_n);
    reports++;
}
bool segap_location_public(segap_location_t *l) { memset(l, 0, sizeof *l); l->lat = 12.5; l->lon = -7.25; return true; }
size_t segap_net_segments(segap_segment_t *s, size_t max) { assert(max == SEGAP_SEGS); s[0].clients = 2; s[1].clients = 3; return 2; }
static bool online_ = true;
bool segap_net_current(segap_uplink_t *u) { memset(u, 0, sizeof *u); strcpy(u->name, "usb:u1"); return online_; }
size_t segap_net_uplinks(segap_uplink_t *u, size_t max) { assert(max == SEGAP_UPLINKS); memset(u, 0, 2 * sizeof *u); strcpy(u[1].name, "wifi"); u[1].up = true; u[1].rssi = -55; return 2; }
cJSON *segap_project_telemetry(void) { return cJSON_Parse("{\"level\":2.5,\"door\":true,\"text\":\"1234567890123456789012345678901\",\"list\":[1],\"long\":\"12345678901234567890123456789012\"}"); }

// ---- the memory for keys
static struct { char key[16]; uint8_t b[2000]; size_t n; } mem[6];
esp_err_t segap_flash_run(esp_err_t (*fn)(void *), void *arg) { open_lock(); flash_writes += fn == write_blobs; return full_flash && fn == write_blobs ? ESP_FAIL : fn(arg); }
esp_err_t nvs_open(const char *space, int mode, nvs_handle_t *h) { (void)mode; *h = 1; assert(!strcmp(space, "segap_now")); return ESP_OK; }
void nvs_close(nvs_handle_t h) { (void)h; }
esp_err_t nvs_commit(nvs_handle_t h) { (void)h; return ESP_OK; }
static int slot(const char *k) { for (int i = 0; i < 6; i++) if (!strcmp(mem[i].key, k)) return i; return -1; }
esp_err_t nvs_get_blob(nvs_handle_t h, const char *k, void *out, size_t *n) {
    int i = slot(k);
    (void)h;
    if (i < 0) return ESP_ERR_NVS_NOT_FOUND;
    assert(mem[i].n <= *n);
    memcpy(out, mem[i].b, *n = mem[i].n);
    return ESP_OK;
}
esp_err_t nvs_set_blob(nvs_handle_t h, const char *k, const void *in, size_t n) {
    int i = slot(k);
    (void)h;
    if (i < 0) i = slot("");
    assert(i >= 0 && n <= sizeof mem[i].b);
    strcpy(mem[i].key, k);
    memcpy(mem[i].b, in, mem[i].n = n);
    return ESP_OK;
}
esp_err_t nvs_erase_key(nvs_handle_t h, const char *k) { int i = slot(k); (void)h; if (i < 0) return ESP_ERR_NVS_NOT_FOUND; memset(&mem[i], 0, sizeof mem[i]); return ESP_OK; }

// ---- the radio
static struct { uint8_t kind; size_t n; uint8_t b[LANE_BODY_MAX]; } inbox[32];
static int n_in;
static esp_err_t radio_error;
static uint8_t radio_channel = 6, send_result = LANE_SENT_OK;
static bool radio_mute;
static int states, sends;
static lane_now_state_t last_state;
static uint8_t last_macs[64][6], last_to[6], last_msg[250];
static size_t last_n;
static int acts;                        // what a pretended device does: how often it carried out a command
static uint32_t dev_counter = 5000, dev_seen;
static bool dev_listens, dev_deaf_once;
static const uint8_t GW[6] = { 0x0e, 0x5e, 0xa1, 0, 0, 1 }, A[6] = { 0x0e, 0x5e, 0xa1, 0, 0, 0x51 }, B[6] = { 0x0e, 0x5e, 0xa1, 0, 0, 0x52 };
static const uint8_t KEY[16] = { 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15 };

static void post(uint8_t kind, const void *b, size_t n) { assert(n_in < 32); inbox[n_in].kind = kind | LANE_ANSWER; memcpy(inbox[n_in].b, b, inbox[n_in].n = n); n_in++; }
static void post_frame(const uint8_t mac[6], const void *d, size_t n) {
    uint8_t b[LANE_BODY_MAX];
    lane_now_frames_t h = { .channel = 6, .count = 1, .lost = 1, .limited = 1 };
    lane_now_frame_t f = { .length = n, .rssi = -61 };
    memcpy(f.mac, mac, 6);
    memcpy(b, &h, sizeof h);
    memcpy(b + sizeof h, &f, sizeof f);
    memcpy(b + sizeof h + sizeof f, d, n);
    post(LANE_NOW_FRAMES, b, sizeof h + sizeof f + n);
}
static void post_sealed(const uint8_t mac[6], const uint8_t key[16], uint8_t type, uint32_t counter, const void *inside, size_t n) {
    uint8_t m[SEAL_MAX];
    seal_head_t h = { .type = type, .counter = counter };
    memcpy(h.mac, mac, 6);
    n = seal_close(key, &h, inside, n, m);
    assert(n);
    post_frame(mac, m, n);
}
static void device(const uint8_t *m, size_t n) {        // what a switch with KEY does with a command (FORMAT.md)
    seal_head_t h;
    seal_value_t v;
    uint8_t inside[SEAL_INSIDE], ack[4];
    assert(seal_head(m, n, &h) && h.type == SEAL_COMMAND && !memcmp(h.mac, GW, 6));
    int k = seal_open(KEY, m, n, inside);
    if (k < 0 || h.counter < dev_seen) return;
    if (h.counter > dev_seen) { assert(seal_get(inside, k, &v) == (size_t)k && !strcmp(v.name, "relay") && v.kind == SEAL_BOOL && v.yes); acts++; }
    dev_seen = h.counter;
    if (dev_deaf_once) { dev_deaf_once = false; return; }       // the acknowledgement is lost
    for (int i = 0; i < 4; i++) ack[i] = h.counter >> (8 * i);
    post_sealed(A, KEY, SEAL_ACK, ++dev_counter, ack, 4);
}

bool segap_lane_can(uint8_t a) { open_lock(); return lane == SEGAP_LANE_UP && (lane_abilities & a); }
uint32_t segap_lane_starts(void) { return lane_starts; }
static void (*meanwhile)(void);         // what another task does between two steps of ours, once
void segap_lane_status(segap_lane_status_t *o) { void (*f)(void) = meanwhile; meanwhile = NULL; if (f) f(); open_lock(); memset(o, 0, sizeof *o); o->state = lane; o->abilities = lane_abilities; }
static void answer_state(void) {
    lane_now_state_answer_t a = { .number = last_state.number, .error = radio_error, .version = 2, .channel = radio_channel };
    memcpy(a.mac, GW, 6);
    post(LANE_NOW_STATE, &a, sizeof a);
}
esp_err_t segap_lane_send(uint8_t channel, uint8_t kind, const void *b, size_t n) {
    open_lock();
    assert(channel == LANE_CH_ESPNOW);
    if (slow_lane) return ESP_ERR_NO_MEM;
    if (kind == LANE_NOW_STATE) {
        memcpy(&last_state, b, 4);
        assert(n == 4 + last_state.count * 6u);
        memcpy(last_macs, (const uint8_t *)b + 4, n - 4);
        states++;
        if (!radio_mute) answer_state();
        return ESP_OK;
    }
    lane_now_send_t s;
    assert(kind == LANE_NOW_SEND && n > 8 && n <= 258);
    memcpy(&s, b, 8);
    memcpy(last_to, s.mac, 6);
    memcpy(last_msg, (const uint8_t *)b + 8, last_n = n - 8);
    sends++;
    if (radio_mute) return ESP_OK;
    lane_now_sent_t a = { .id = s.id, .result = send_result, .error = send_result == LANE_SENT_REFUSED ? 0x3067 : 0 };
    post(LANE_NOW_SEND, &a, sizeof a);
    if (dev_listens) device(last_msg, last_n);
    return ESP_OK;
}
esp_err_t segap_lane_read(uint8_t channel, uint8_t *kind, void *b, size_t *n, uint32_t ms) {
    open_lock();
    assert(channel == LANE_CH_ESPNOW && *n == LANE_BODY_MAX);
    if (!n_in) { clock_us += ms * 1000LL; return ESP_ERR_TIMEOUT; }
    *kind = inbox[0].kind;
    memcpy(b, inbox[0].b, *n = inbox[0].n);
    memmove(inbox, inbox + 1, sizeof inbox[0] * --n_in);
    return ESP_OK;
}

static void config(void) { plan.number++; listener(&(segap_event_info_t){ .id = SEGAP_EVENT_CONFIG }, NULL); }
static void list(const uint8_t mac[6], const char *format, const char *fields) {
    segap_thing_t *t = &listed[n_listed++];
    memset(t, 0, sizeof *t);
    sprintf(t->id, "n:%02x%02x%02x%02x%02x%02x", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
    strcpy(t->format, format);
    strcpy(t->fields, fields);
    if (svc) svc->changed();
}
static bool state_is(const char *state, const char *why) {
    cJSON *o = svc->status();
    const cJSON *s = cJSON_GetObjectItem(o, "state"), *w = cJSON_GetObjectItem(o, "why");
    bool ok = !strcmp(s->valuestring, state) && (why ? cJSON_IsString(w) && strstr(w->valuestring, why) : cJSON_IsNull(w));
    if (!ok) { char *t = cJSON_Print(o); printf("%s\n", t); cJSON_free(t); }
    cJSON_Delete(o);
    return ok;
}
static double count_of(const char *k) { cJSON *o = svc->status(); double v = cJSON_GetObjectItem(o, k)->valuedouble; cJSON_Delete(o); return v; }

// ---------------------------------------------------------------- formats

static void hex(const char *s, uint8_t *out) { for (; *s; s += 2) *out++ = strtoul((char[3]){ s[0], s[1], 0 }, NULL, 16); }
static const segap_value_t *named(const segap_value_t *v, int n, const char *name) { for (int i = 0; i < n; i++) if (!strcmp(v[i].name, name)) return &v[i]; return NULL; }

static void test_raw(void) {
    segap_why_t why;
    segap_value_t v[SEGAP_THING_VALUES];
    const char *good[] = { "", "temp:f32", "temp:f32, hum:f32,bat:u16/1000", "a:u8@3,b:i16,c:bool@0", "a.b_c-d:i32/10@1469" };
    const char *bad[] = { ",", "temp", "temp:", "temp:f64", "temp:f32,", "temp:f32,,a:u8", "te mp:f32", ":u8", "a:u8/0", "a:u8/", "a:u8@1470", "a:u8@", "a:u8/99999999999", "a:u8,a:u8", "a:u8;b:u8",
        "123456789012345678901234:u8", "a:u8@1/2", "a:", "a:u8 b:u8", "a:u", "a:u8x" };
    for (size_t i = 0; i < sizeof good / sizeof *good; i++) assert(now_fields_ok(good[i], &why));
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) { why.text[0] = 0; assert(!now_fields_ok(bad[i], &why) && *why.text); }
    char many[200] = "a0:u8";
    for (int i = 1; i < 17; i++) sprintf(many + strlen(many), ",a%d:u8", i);
    assert(!now_fields_ok(many, &why));
    *strrchr(many, ',') = 0;
    assert(now_fields_ok(many, &why));

    struct __attribute__((packed)) { float t; int16_t i; uint16_t bat; uint8_t on; int32_t big; } s = { 21.3f, -5, 3300, 7, -2000000000 };
    why.text[0] = 0;
    int n = now_raw("t:f32,i:i16,bat:u16/1000,on:bool,big:i32,again:u8@8", (uint8_t *)&s, sizeof s, v, &why);
    assert(n == 6 && !*why.text && v[0].number == 21.3 && v[1].number == -5 && v[2].number == 3.3 && v[3].kind == SEGAP_VALUE_BOOL && v[4].number == -2000000000 && v[5].number == 7);
    n = now_raw("t:f32,i:i16,far:u8@100,bat:u16@6", (uint8_t *)&s, 6, v, &why);
    assert(n == 2 && strstr(why.text, "6 bytes") && strstr(why.text, "101"));
    s.t = NAN;
    assert(now_raw("t:f32,i:i16", (uint8_t *)&s, sizeof s, v, &why) == 1 && v[0].number == -5);
    assert(!now_raw("", (uint8_t *)&s, sizeof s, v, &why));
}

static int json(const char *t, segap_value_t *v) { return now_json((const uint8_t *)t, strlen(t), v); }
static void test_json(void) {
    segap_value_t v[SEGAP_THING_VALUES];
    int n = json("{\"t\":21.5,\"on\":true,\"s\":\"hi\",\"air\":{\"co2\":800,\"deep\":{\"x\":1}},\"l\":[1,2],\"n\":null} \r\n", v);
    assert(n == 4 && v[0].number == 21.5 && v[1].kind == SEGAP_VALUE_BOOL && !strcmp(v[2].text, "hi") && !strcmp(v[3].name, "air.co2") && v[3].number == 800);
    assert(now_json((const uint8_t *)"{\"a\":1}\0", 8, v) == 1);
    assert(json("{\"a\":1}x", v) == -1 && json("{\"a\":1} {}", v) == -1 && json("{\"a\":1", v) == -1 && json("[1]", v) == -1 && json("", v) == -1 && json("{", v) == -1 && json("}", v) == -1 && json("{}", v) == 0);
    assert(json("{\"a\":1e999,\"b\":2}", v) == 1 && !strcmp(v[0].name, "b"));
    assert(json("{\"t\":\"1234567890123456789012345678901\xC3\xA4\"}", v) == 1 && strlen(v[0].text) == 31);
    assert(json("{\"t\":\"123456789012345678901234567890\xC3\xA4\"}", v) == 1 && strlen(v[0].text) == 30);
    assert(json("{\"a name that is much too long for it\":1}", v) == 1 && strlen(v[0].name) == 23);
    char deep[1471];
    memset(deep, '[', 1470);
    memcpy(deep, "{\"a\":", 5);
    deep[1469] = '}';
    deep[1470] = 0;
    assert(json(deep, v) == -1);
    assert(json("{\"a\":\"[[[[[[[[\\\"[[[[\"}", v) == 1);
    static char many[1400] = "{";
    for (int i = 0; i < 40; i++) sprintf(many + strlen(many), "%s\"v%02u\":%u", i ? "," : "", i, i);
    strcat(many, "}");
    assert(json(many, v) == 16);
}

static void test_sealed(void) {
    // made with another program (Python's cryptography, AESCCM), and printed in FORMAT.md
    uint8_t want[51], out[SEAL_MAX], inside[SEAL_INSIDE], plain[29];
    hex("534701010e5ea1000051e803000082f5c65cfda216d4400c03b534487d4e8d37534457f333378f326fba8b07c383fe6d142f13", want);
    hex("000474656d7003c2b0430000ac41030762617474657279012558000000", plain);
    seal_value_t a = { .kind = SEAL_F32, .name = "temp", .unit = "°C", .f32 = 21.5f }, b = { .kind = SEAL_I32, .name = "battery", .unit = "%", .i32 = 88 }, c;
    size_t n = seal_put(inside, sizeof inside, &a);
    n += seal_put(inside + n, sizeof inside - n, &b);
    assert(n == 29 && !memcmp(inside, plain, 29));
    seal_head_t h = { .type = SEAL_VALUES, .counter = 1000 };
    memcpy(h.mac, A, 6);
    assert(seal_close(KEY, &h, inside, n, out) == 51 && !memcmp(out, want, 51));
    memset(inside, 0, sizeof inside);
    assert(seal_open(KEY, want, 51, inside) == 29 && !memcmp(inside, plain, 29));
    assert(seal_get(inside, 29, &c) == 14 && c.f32 == 21.5f && !strcmp(c.unit, "°C"));
    for (int i = 0; i < 51 * 8; i++) {          // every single bit counts
        want[i / 8] ^= 1 << i % 8;
        assert(seal_open(KEY, want, 51, inside) == -1);
        want[i / 8] ^= 1 << i % 8;
    }
    for (int i = 0; i < 51; i++) assert(seal_open(KEY, want, i, inside) == -1);
    assert(!seal_close(KEY, &h, inside, SEAL_INSIDE + 1, out) && seal_close(KEY, &h, inside, SEAL_INSIDE, out) == SEAL_MAX && seal_close(KEY, &h, inside, 0, out) == 22 && seal_open(KEY, out, 22, inside) == 0);
    for (size_t i = 0; i < 14; i++) assert(!seal_put(out, i, &a) && !seal_get(plain, i, &c));
    assert(!seal_put(out, 0, &a));

    segap_value_t v[SEGAP_THING_VALUES], w[20];
    for (int i = 0; i < 16; i++) {
        w[i] = (segap_value_t){ .kind = i % 3, .number = i % 3 == 1 ? 1 : i * 1.5, .unit = "%" };
        sprintf(w[i].name, "value-with-a-name-%c", (char)(97 + i));
        if (i % 3 == 2) { w[i].number = 0; strcpy(w[i].text, "1234567890\"2345678901234567890\""); }
    }
    for (int j = 0; j < 2; j++) {               // packed into several messages and read again, in both formats
        int at = 0, count = 0, messages = 0;
        for (size_t k; (k = j ? now_pack_json(w, 16, &at, (char *)out) : now_pack_sealed(w, 16, &at, inside)); messages++) {
            int got = j ? now_json(out, k, v) : now_sealed(inside, k, v);
            assert(got > 0 && k <= (j ? SEAL_MAX : SEAL_INSIDE));
            for (int i = 0; i < got; i++, count++) assert(!strcmp(v[i].name, w[count].name) && v[i].kind == w[count].kind && v[i].number == w[count].number && !strcmp(v[i].text, w[count].text));
        }
        assert(count == 16 && at == 16 && messages > 1);
    }
    w[0] = (segap_value_t){ .name = "big", .number = 3e9 };
    int at = 0;
    assert(now_pack_sealed(w, 1, &at, inside) && inside[0] == SEAL_F32);
}

static void test_random(void) {         // nothing that somebody sends may do harm (the sanitizers look)
    static uint8_t m[LANE_NOW_DATA_MAX];
    segap_value_t v[SEGAP_THING_VALUES];
    segap_why_t why;
    const char *alphabet = "{}[]\":,0123.e-\\u tf";
    srand(7);
    for (int i = 0; i < 60000; i++) {
        size_t n = rand() % (i % 10 ? 60 : sizeof m);
        uint8_t *p = malloc(n);         // of exactly this length
        for (size_t k = 0; k < n; k++) p[k] = i % 2 ? rand() : alphabet[rand() % 19];
        if (n && i % 4 == 0) { p[0] = '{'; p[n - 1] = '}'; }
        if (n && i % 4 == 1) p[0] = rand() % 4;
        if (n > 1 && i % 4 == 1) p[1] = rand() % 6;
        int a = now_json(p, n, v);
        int b = now_sealed(p, n, v);
        int c = now_raw("a:f32,b:u8@20,c:i32@1466,d:u16", p, n, v, &why);
        assert(a <= 16 && b <= 16 && c <= 4);
        free(p);
        char f[40];
        n = rand() % 39;
        for (size_t k = 0; k < n; k++) f[k] = "ab:u816f32/@, 9"[rand() % 15];
        f[n] = 0;
        if (now_fields_ok(f, &why)) now_raw(f, m, 30, v, &why);
    }
}

// ---------------------------------------------------------------- the service

static void test_gateway(void) {
    assert(segap_espnow_start() == ESP_OK && svc && !task && step_done_ == plan.number && state_is("off", NULL) && !segap_espnow_wanted());
    list(A, "raw", "temp:f32,battery:u8");
    plan.espnow.mode = SEGAP_NOW_GATEWAY;
    config();
    assert(task && !strcmp(starting, "espnow ") && step_done_ != plan.number && segap_espnow_wanted());
    run(300);
    assert(states == 1 && last_state.flags == LANE_NOW_ON && last_state.count == 1 && !memcmp(last_macs[0], A, 6) && state_is("running", NULL) && step_done_ == plan.number);
    run(60000);
    assert(states == 1);
    cJSON *o = svc->status();
    assert(!strcmp(cJSON_GetObjectItem(o, "mac")->valuestring, "0e:5e:a1:00:00:01") && cJSON_GetObjectItem(o, "channel")->valueint == 6 && cJSON_GetArraySize(cJSON_GetObjectItem(o, "formats")) == 3);
    cJSON_Delete(o);

    post_frame(A, "\0\0\xac\x41\x58", 5);
    run(1);
    assert(reports == 1 && !strcmp(rep.id, "n:0e5ea1000051") && rep.n == 2 && rep.v[0].number == 21.5 && rep.battery == 88 && rep.rssi == -61 && !rep.secure && !*rep_why && rep.raw_n == 5 && rep_raw[4] == 0x58);
    assert(count_of("heard") == 1 && count_of("lost") == 2);
    post_frame(A, "\0\0\xac\x41\x58", 5);               // the same once more within a second
    run(1);
    assert(reports == 1);
    clock_us += 1100000;
    post_frame(A, "\0\0\xac\x41\x58", 5);
    run(1);
    assert(reports == 2);
    post_frame(A, "\0\0", 2);
    run(1);
    assert(reports == 3 && !rep.n && strstr(rep_why, "need 5"));
    post_frame(B, "{\"a\":1}", 7);                      // not listed, no pairing: it may only have been under way
    run(1);
    assert(reports == 3);

    segap_why_t why = { "" };
    assert(svc->pair(120, &why) == ESP_OK);
    run(200);
    assert(states == 2 && last_state.flags == (LANE_NOW_ON | LANE_NOW_ALL) && count_of("pairingS") > 118 && state_is("running", NULL));
    post_frame(B, "{\"a\":1}", 7);
    run(1);
    assert(reports == 4 && !strcmp(rep.format, "json") && rep.v[0].number == 1 && rep.battery == -1);
    post_frame(B, "xyz", 3);
    run(1);
    assert(reports == 5 && !strcmp(rep.format, "raw") && !rep.n);
    post_sealed(B, KEY, SEAL_VALUES, 5, "", 0);
    run(1);
    assert(reports == 6 && !strcmp(rep.format, "segap") && !strcmp(rep_why, "No key") && !rep.doubtful);
    run(121000);
    assert(states == 3 && last_state.flags == LANE_NOW_ON && !count_of("pairingS"));
    svc->pair(60, &why);
    run(200);
    svc->pair(0, &why);
    run(200);
    assert(last_state.flags == LANE_NOW_ON && states == 5);

    // damaged messages of the lane
    uint8_t junk[LANE_BODY_MAX];
    for (int i = 0; i < 3000; i++) {
        size_t n = rand() % (i % 9 ? 40 : LANE_BODY_MAX);
        for (size_t k = 0; k < n; k++) junk[k] = i % 3 ? rand() % 9 : rand();
        post(1 + rand() % 3, junk, n);
        run(1);
    }
    run(3000);
}

static uint32_t memory_u32(const char *k) { int i = slot(k); assert(i >= 0 && mem[i].n == 4); return seal_u32(mem[i].b); }

static void test_secure(void) {
    segap_why_t why = { "" };
    uint8_t in[SEAL_INSIDE], other[16] = { 9 };
    seal_value_t v = { .kind = SEAL_BOOL, .name = "door", .yes = true };
    size_t n = seal_put(in, sizeof in, &v);
    strcpy(listed[0].format, "segap");
    svc->changed();
    assert(svc->check(&listed[0], &why));
    assert(!svc->has_key(listed[0].id));
    segap_value_t on = { .name = "relay", .kind = SEGAP_VALUE_BOOL, .number = 1 };
    assert(svc->send(&listed[0], &on, &why) == ESP_ERR_NOT_SUPPORTED && strstr(why.text, "no key"));
    assert(svc->key(listed[0].id, KEY, &why) == ESP_OK && svc->has_key(listed[0].id) && svc->key("n:zz", KEY, &why) == ESP_ERR_INVALID_ARG);

    reports = 0;
    post_sealed(A, KEY, SEAL_VALUES, 1001, in, n);
    run(1);
    assert(reports == 1 && rep.secure && !rep.doubtful && !*rep_why && rep.n == 1 && rep.v[0].kind == SEGAP_VALUE_BOOL && !rep.lost);
    post_sealed(A, KEY, SEAL_VALUES, 1001, in, n);      // a sensor may repeat itself
    run(1);
    assert(reports == 1);
    post_sealed(A, KEY, SEAL_VALUES, 1004, in, n);
    run(1);
    assert(reports == 2 && rep.lost == 2);
    post_sealed(A, KEY, SEAL_VALUES, 1002, in, n);      // somebody else repeats it
    run(1);
    assert(reports == 3 && rep.doubtful && !rep.secure && !rep.n && strstr(rep_why, "went back"));
    post_sealed(A, other, SEAL_VALUES, 1005, in, n);
    run(1);
    assert(reports == 4 && rep.doubtful && !rep.n && strstr(rep_why, "key is wrong"));
    post_frame(A, "{\"door\":false}", 14);              // forged without a key
    run(1);
    assert(reports == 5 && rep.doubtful && !rep.n);
    uint8_t m[SEAL_MAX];
    seal_head_t h = { .type = SEAL_VALUES, .counter = 1006 };
    memcpy(h.mac, B, 6);
    post_frame(A, m, seal_close(KEY, &h, in, n, m));
    run(1);
    assert(reports == 6 && rep.doubtful && strstr(rep_why, "another device"));
    post_sealed(A, KEY, SEAL_VALUES, 2000, "\x09", 1);  // a restart: no loss. And its program is wrong
    run(1);
    assert(reports == 7 && !rep.lost && strstr(rep_why, "damaged") && !rep.n);
    post_sealed(A, KEY, SEAL_COMMAND, 2001, in, n);     // nobody commands this device
    run(1);
    assert(reports == 7);

    // the counters survive a restart: at most the last five minutes may be repeated
    run(301000);
    assert(load() && key_of(A)->rx == 2001 && !memcmp(key_of(A)->key, KEY, 16));
    assert(svc->key(listed[0].id, KEY, &why) == ESP_OK && key_of(A)->rx == 2001);       // the same key again keeps it
    int w = flash_writes;
    for (int i = 0; i < 50; i++) { post_sealed(A, KEY, SEAL_VALUES, 2002 + i, in, n); run(5000); }
    assert(flash_writes - w <= 2);
}

static void test_commands(void) {
    segap_why_t why = { "" };
    segap_value_t on = { .name = "relay", .kind = SEGAP_VALUE_BOOL, .number = 1 };
    dev_listens = true;
    sends = 0;
    int64_t t = clock_us;
    assert(svc->send(&listed[0], &on, &why) == ESP_OK && acts == 1 && sends == 1 && clock_us - t < 300000);
    uint32_t first = dev_seen;
    assert(first >= 0x20000000 && memory_u32("tx") == first + 1000);
    dev_deaf_once = true;                               // the answer is lost: sent again, carried out once
    assert(svc->send(&listed[0], &on, &why) == ESP_OK && acts == 2 && sends == 3 && dev_seen == first + 1);
    wall = 1830000000000;                               // the clock is known now
    assert(svc->send(&listed[0], &on, &why) == ESP_OK && acts == 3 && dev_seen >= 1830000000 && memory_u32("tx") == dev_seen + 1000);
    uint32_t before = dev_seen;
    wall = 0;
    assert(load());                                     // as after a restart without a clock
    tx_timed = false;
    assert(svc->send(&listed[0], &on, &why) == ESP_OK && dev_seen == before + 1000);

    dev_listens = false;
    t = clock_us;
    assert(svc->send(&listed[0], &on, &why) == ESP_ERR_TIMEOUT && strstr(why.text, "didn't confirm") && clock_us - t <= 5000000);
    send_result = LANE_SENT_NOT_HEARD;
    assert(svc->send(&listed[0], &on, &why) == ESP_ERR_TIMEOUT && strstr(why.text, "out of range"));
    send_result = LANE_SENT_REFUSED;
    assert(svc->send(&listed[0], &on, &why) == ESP_FAIL && strstr(why.text, "0x3067"));
    send_result = LANE_SENT_OK;
    radio_mute = true;
    assert(svc->send(&listed[0], &on, &why) == ESP_ERR_TIMEOUT);
    radio_mute = false;
    slow_lane = true;
    assert(svc->send(&listed[0], &on, &why) == ESP_ERR_TIMEOUT);
    slow_lane = false;
    run(1000);
    one->free = 0;
    assert(svc->send(&listed[0], &on, &why) == ESP_ERR_INVALID_STATE);
    one->free = 1;
    tx_stored = tx_next;
    full_flash = true;                                  // without a stored counter nothing is encrypted
    int s = sends;
    assert(svc->send(&listed[0], &on, &why) == ESP_FAIL && sends == s);
    full_flash = false;
    segap_thing_t raw = listed[0];
    strcpy(raw.format, "raw");
    assert(svc->send(&raw, &on, &why) == ESP_ERR_NOT_SUPPORTED && strstr(why.text, "format segap"));
    dev_listens = true;
    assert(svc->send(&listed[0], &on, &why) == ESP_OK && one->free);
    dev_listens = false;

    assert(svc->key(listed[0].id, NULL, &why) == ESP_OK && !svc->has_key(listed[0].id) && slot("keys") < 0);
    char id[20];
    for (int i = 0; i < 64; i++) { sprintf(id, "n:0e5ea10001%02x", i); assert(svc->key(id, KEY, &why) == ESP_OK); }
    assert(svc->key("n:0e5ea1000200", KEY, &why) == ESP_ERR_NO_MEM && load() && n_keys == 64);
    for (int i = 0; i < 64; i++) { sprintf(id, "n:0e5ea10001%02x", i); assert(svc->key(id, NULL, &why) == ESP_OK); }
    assert(!n_keys);
}

static void test_trouble(void) {
    segap_why_t why = { "" };
    int s = states;
    lane = SEGAP_LANE_WAITING;                          // the radio restarts
    run(500);
    assert(state_is("waiting", NULL) && svc->pair(10, &why) == ESP_ERR_INVALID_STATE && !segap_espnow_wanted());
    lane = SEGAP_LANE_UP;
    lane_starts++;
    run(500);
    assert(states == s + 1 && state_is("running", NULL));
    lane_starts++;                                      // so quickly that nobody saw it
    run(500);
    assert(states == s + 2);
    lane = SEGAP_LANE_OLD;
    run(200);
    assert(state_is("radio_old", "System, Updates") && svc->pair(10, &why) == ESP_ERR_NOT_SUPPORTED);
    lane = SEGAP_LANE_UP;
    lane_abilities = 0;
    run(200);
    assert(state_is("radio_old", "System, Updates"));
    lane_abilities = LANE_CAN_ESPNOW;
    lane = SEGAP_LANE_NO_RADIO;
    run(200);
    assert(state_is("no_radio", "no radio"));
    lane = SEGAP_LANE_OFF;
    run(200);
    assert(state_is("paused", "log"));
    lane = SEGAP_LANE_UP;
    radio_error = WIFI_NOT_STARTED;
    lane_starts++;
    config();
    run(500);
    assert(state_is("starting", NULL) && step_done_ != plan.number);
    run(31000);
    assert(state_is("failed", "Wi-Fi isn't running") && step_done_ == plan.number);
    radio_error = 0;
    answer_state();                                     // Wi-Fi has started: the radio tells it by itself
    run(200);
    assert(state_is("running", NULL));
    radio_channel = 36;
    answer_state();
    run(31000);
    assert(state_is("failed", "5 GHz"));
    radio_channel = 6;
    answer_state();
    run(200);
    assert(state_is("running", NULL));
    radio_mute = true;
    s = states;
    lane_starts++;
    config();
    run(61500);
    assert(state_is("failed", "doesn't answer") && states - s > 20 && step_done_ == plan.number);
    radio_mute = false;
    run(3000);
    assert(state_is("running", NULL));
    plan.espnow.accept_all = plan.espnow.long_range = true;
    config();
    run(300);
    assert(last_state.flags == 7 && step_done_ == plan.number);
    plan.espnow.accept_all = plan.espnow.long_range = false;
}

static void test_client(void) {
    segap_why_t why = { "" };
    n_listed = 1;
    plan.espnow.mode = SEGAP_NOW_CLIENT;
    plan.espnow.every_s = 10;
    memcpy(plan.espnow.to, B, 6);
    sends = 0;
    config();
    run(500);
    assert(state_is("failed", "Type the key") && !sends && step_done_ == plan.number);
    assert(svc->key("client", KEY, &why) == ESP_OK && svc->has_key("client") && svc->pair(5, &why) == ESP_ERR_NOT_SUPPORTED);
    run(300);
    assert(state_is("running", NULL) && sends == 1 && last_state.flags == LANE_NOW_ON && !last_state.count && !memcmp(last_to, B, 6));
    uint8_t in[SEAL_INSIDE];
    seal_head_t h;
    segap_value_t v[16];
    assert(seal_head(last_msg, last_n, &h) && !memcmp(h.mac, GW, 6) && h.type == SEAL_VALUES);
    uint32_t c = h.counter;
    int n = now_sealed(in, seal_open(KEY, last_msg, last_n, in), v);
    assert(n == 4 && named(v, n, "online")->number == 1 && !strcmp(named(v, n, "uplink")->text, "usb:u1") && named(v, n, "uptimeS")->number > 100 && named(v, n, "clients")->number == 5);
    run(10000);
    assert(sends == 2 && seal_head(last_msg, last_n, &h) && h.counter == c + 1);
    run(60000);
    assert(sends == 8 && count_of("sent") > 7);

    send_result = LANE_SENT_NOT_HEARD;                  // three tries with the same message, then newer values
    run(2000);
    sends = 0;
    run(10000);
    assert(sends == 3 && state_is("running", "other gateway doesn't answer"));
    send_result = LANE_SENT_OK;
    run(10000);
    assert(state_is("running", NULL));

    plan.espnow.format = SEGAP_NOW_AS_JSON;
    memset(plan.espnow.to, 255, 6);
    plan.espnow.every_s = 60;
    const char *f[] = { "lat", "lon", "rssi", "memoryKB", "project.level", "project.door", "project.text", "project.none", "project.list", "project.long", "online" };
    plan.espnow.n_fields = 11;
    for (int i = 0; i < 11; i++) strcpy(plan.espnow.fields[i], f[i]);
    assert(svc->key("client", NULL, &why) == ESP_OK);
    online_ = false;
    sends = 0;
    config();
    run(500);
    assert(sends == 1 && !memcmp(last_to, "\xff\xff\xff\xff\xff\xff", 6));      // everybody
    last_msg[last_n] = 0;
    assert(!strcmp((char *)last_msg, "{\"lat\":12.5,\"lon\":-7.25,\"rssi\":-55,\"memoryKB\":146,\"level\":2.5,\"door\":true,\"text\":\"1234567890123456789012345678901\",\"online\":false}"));

    // another change comes while this task looks how the one before stands: its step is closed too
    meanwhile = config;
    run(300);
    assert(!meanwhile && state_is("running", NULL) && step_done_ == plan.number);

    plan.espnow.mode = SEGAP_NOW_OFF;
    config();
    if (!setjmp(gone)) body(NULL);
    assert(ended && !task && !last_state.flags && state_is("off", NULL) && step_done_ == plan.number);
    config();
    assert(step_done_ == plan.number);
    plan.espnow.mode = SEGAP_NOW_GATEWAY;               // and on again
    config();
    assert(task && !ended);
    run(300);
    assert(state_is("running", NULL) && last_state.flags == LANE_NOW_ON);
    plan.espnow.mode = SEGAP_NOW_OFF;
    config();
    if (!setjmp(gone)) body(NULL);
    safe = false;
    plan.espnow.mode = SEGAP_NOW_GATEWAY;
    config();
    assert(!task && state_is("paused", "safe mode") && step_done_ == plan.number && !segap_espnow_wanted());
}

int main(void) {
    setbuf(stdout, NULL);
    test_raw();
    test_json();
    test_sealed();
    test_random();
    test_gateway();
    test_secure();
    test_commands();
    test_trouble();
    test_client();
    assert(!strstr(log_text, "000102") && !strstr(log_text, "0e5ea1"));
    printf("ESP-NOW on the ESP32-P4: fine\n");
}
