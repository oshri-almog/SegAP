// The lane from end to end: the ESP32-P4's lane.c and the radio's segap_lane_cp.c, both as they are on the chips, joined by a pretended SDIO
// bus that is slow, loses, changes and falls silent on demand.
#include <stdarg.h>
#include <stdio.h>
#include "fake_lane.h"
#include "lane_wire.h"
#include "segap_int.h"
#include "segap_lane_cp.h"
#include "segap_radio.h"

#define CHECK(x) do { if (!(x)) { printf("%s:%d: %s\n", __FILE__, __LINE__, #x); exit(1); } n_checks++; } while (0)
static int n_checks;

// ---------------------------------------------------------------- SegAP around it
static bool allowed = true, board_radio = true;
static char last_log[200];
bool segap_safe_allows(const char *part) { CHECK(!strcmp(part, "lane")); return allowed; }
void segap_starting(const char *driver) {}
void segap_log(int level, const char *tag, const char *f, ...) { va_list a; va_start(a, f); vsnprintf(last_log, sizeof last_log, f, a); va_end(a); }
const segap_board_t *segap_board(void) { static segap_board_t b; b.radio = board_radio; return &b; }
esp_err_t segap_fail(segap_why_t *why, esp_err_t e, const char *f, ...) {
    va_list a;
    va_start(a, f);
    if (why) vsnprintf(why->text, sizeof why->text, f, a);
    va_end(a);
    return e;
}
#if !__GLIBC_PREREQ(2, 38)
size_t strlcpy(char *to, const char *from, size_t size) { if (size) snprintf(to, size, "%s", from); return strlen(from); }
#endif

// ---------------------------------------------------------------- what segap_radio knows
static segap_radio_known_t known;
static segap_radio_lane_t ann;
static bool updating;
static void (*on_lane)(void);
void segap_radio_known(segap_radio_known_t *out) { *out = known; }
bool segap_radio_lane(segap_radio_lane_t *out) { if (out) *out = ann; return ann.version; }
void segap_radio_on_lane(void (*fn)(void)) { on_lane = fn; }
bool segap_radio_updating(void) { return updating; }

// ---------------------------------------------------------------- the radio
size_t heap_caps_get_largest_free_block(int caps) { return 31000; }
uint32_t esp_get_free_heap_size(void) { return 66000; }
uint32_t esp_get_minimum_free_heap_size(void) { return 52000; }
void esp_chip_info(esp_chip_info_t *c) { c->revision = 102; }
esp_err_t esp_flash_get_size(void *chip, uint32_t *size) { *size = 4 << 20; return ESP_OK; }
static int wifi_channel;
esp_err_t esp_wifi_get_channel(uint8_t *ch, wifi_second_chan_t *second) { if (!wifi_channel) return ESP_FAIL; *ch = wifi_channel; return ESP_OK; }
static int now_starts;
void segap_now_cp_start(void) { now_starts++; }
// segap_rcp_cp.c: only what segap_lane_cp.c makes of it
static uint8_t rcp_ability, rcp_on, rcp_asked;
static int rcp_starts;
void segap_rcp_cp_start(void) { rcp_starts++; }
uint8_t segap_rcp_cp_ability(void) { return rcp_ability; }
lane_rcp_answer_t segap_rcp_cp_switch(bool on) { rcp_asked++; rcp_on = on; return (lane_rcp_answer_t){ on ? LANE_RCP_RUNNING : LANE_RCP_OFF, 0 }; }
void segap_rcp_cp_status(lane_status_rcp_t *s) { *s = (lane_status_rcp_t){ .state = rcp_on ? LANE_RCP_RUNNING : LANE_RCP_OFF, .starts = 7, .heap = 9000, .stack_left = 1500 }; }

// ---------------------------------------------------------------- the bus
int hci_rx_handler(uint8_t *buf, size_t len);
enum { TO_RADIO, TO_P4 };
static struct { uint8_t *d; size_t n; int to; int64_t at; } wire[512];      // at: ms
static int n_wire;
static struct { int delay, lose, change; bool cut; } way[2] = { { .delay = 1 }, { .delay = 1 } };     // lose, change: every n-th
static uint32_t carried[2];
static bool tx_ready = true;
static struct { uint8_t d[100]; size_t n; } last_control;    // what the radio sent last on the control channel
static StaticSemaphore_t filled;

static int64_t ms(void) { return esp_timer_get_time() / 1000; }
static void put(int to, const uint8_t *d, size_t n) {
    uint32_t k = ++carried[to];
    if (way[to].cut || (way[to].lose && k % way[to].lose == 0)) return;
    CHECK(n_wire < 512);
    wire[n_wire].d = memcpy(malloc(n), d, n);
    wire[n_wire].n = n;
    wire[n_wire].to = to;
    if (way[to].change && k % way[to].change == 0) wire[n_wire].d[n - 1] ^= 0x10;
    wire[n_wire++].at = ms() + way[to].delay;
    xSemaphoreGive(&filled);
}
static void bus(void *arg) {
    for (;;) {
        int k = 0;
        while (k < n_wire && wire[k].at > ms()) k++;
        if (k == n_wire) { xSemaphoreTake(&filled, n_wire ? 1 : portMAX_DELAY); continue; }
        uint8_t *d = wire[k].d;
        size_t n = wire[k].n;
        int to = wire[k].to;
        memmove(wire + k, wire + k + 1, sizeof wire[0] * (--n_wire - k));
        if (to == TO_P4) hci_rx_handler(d, n);
        else segap_lane_cp_frame(d + 1, n - 1);         // the first byte went in ESP-Hosted's head
        free(d);
    }
}
uint8_t is_transport_tx_ready(void) { return tx_ready; }
int esp_hosted_tx(uint8_t type, uint8_t num, uint8_t *data, uint16_t len, uint8_t zcopy, uint8_t *owner, void (*release)(void *), uint8_t flags) {
    CHECK(type == ESP_HCI_IF && !num && !zcopy && owner == data && release && !flags && len >= 4 && len <= 1524);
    CHECK(ann.version && !updating && tx_ready);        // never to other firmware, nor into an update
    put(TO_RADIO, data, len);
    release(owner);
    return ESP_OK;
}
static bool full;       // the radio's pool has no buffer
static int32_t radio_write(interface_handle_t *h, interface_buffer_handle_t *b) {
    CHECK(b->if_type == ESP_HCI_IF && !b->if_num && b->payload_len <= LANE_FRAME_MAX);
    if (full) return ESP_FAIL;
    put(TO_P4, b->payload, b->payload_len);
    if (b->payload[0] == LANE_CH_CONTROL && b->payload_len <= sizeof last_control.d) memcpy(last_control.d, b->payload, last_control.n = b->payload_len);
    return b->payload_len;
}
static if_ops_t ops = { radio_write };
static interface_context_t context = { &ops };
static interface_handle_t handle;
interface_context_t *if_context = &context;
interface_handle_t *if_handle = &handle;
volatile uint8_t datapath = 1;

static void announce(void) {        // what segap_radio does with the start message
    uint8_t m[20];
    size_t n = segap_lane_cp_announce(m);
    CHECK(n == 10 && m[0] == LANE_TAG && m[1] == 8);
    lane_announce_t a;
    memcpy(&a, m + 2, sizeof a);
    CHECK(a.mark[0] == 'S' && a.mark[1] == 'G' && a.version == LANE_VERSION && a.abilities == LANE_CAN_ESPNOW && a.build == LANE_RADIO_BUILD && a.idf == 0x0555);
    ann = (segap_radio_lane_t){ a.version, a.abilities, a.build, a.idf, ann.starts + 1 };
    if (on_lane) on_lane();
}

// ----------------------------------------------------------------
static segap_lane_status_t st;
static segap_lane_state_t state(void) { segap_lane_status(&st); return st.state; }
static segap_lane_echo_t e;
static segap_why_t why;

static void before(void) {
    allowed = false;
    CHECK(segap_lane_start() == ESP_OK && !on_lane && state() == SEGAP_LANE_OFF);
    ann = (segap_radio_lane_t){ 1, 1, 1, 0x555, 0 };
    CHECK(state() == SEGAP_LANE_OFF && !segap_lane_can(LANE_CAN_ESPNOW) && segap_lane_send(LANE_CH_ESPNOW, 1, "a", 1) == ESP_ERR_NOT_SUPPORTED);
    ann.version = 0;
    allowed = true;
    CHECK(segap_lane_start() == ESP_OK && on_lane);
    CHECK(state() == SEGAP_LANE_WAITING && !st.known && !st.starts && !segap_lane_can(LANE_CAN_ESPNOW));
    board_radio = false;
    CHECK(state() == SEGAP_LANE_NO_RADIO);
    board_radio = true;
    CHECK(segap_lane_echo(50, 1, &e, &why) == ESP_ERR_NOT_SUPPORTED && strstr(why.text, "still starting"));
    // other firmware: for ever silent
    known.life = SEGAP_RADIO_LIFE_ANSWERS;
    CHECK(state() == SEGAP_LANE_OLD && !segap_lane_can(LANE_CAN_ESPNOW));
    uint8_t kind, b[10];
    size_t n = sizeof b;
    int64_t t = ms();
    CHECK(segap_lane_read(LANE_CH_ESPNOW, &kind, b, &n, 70000) == ESP_ERR_TIMEOUT && ms() - t >= 70000 && ms() - t < 70010);
    CHECK(segap_lane_send(LANE_CH_ESPNOW, 1, "a", 1) == ESP_ERR_NOT_SUPPORTED && !carried[TO_RADIO] && !fake_tasks("sg_lane"));
    CHECK(segap_lane_echo(50, 1, &e, NULL) == ESP_ERR_NOT_SUPPORTED);
    CHECK(segap_lane_echo(50, 1, &e, &why) == ESP_ERR_NOT_SUPPORTED && !strcmp(why.text, "The radio needs new firmware: System, Updates"));
}

static void comes_up(void) {
    announce();
    CHECK(segap_lane_can(LANE_CAN_ESPNOW) && !segap_lane_can(LANE_CAN_RCP) && !segap_lane_can(LANE_CAN_ESPNOW | LANE_CAN_RCP));
    CHECK(state() == SEGAP_LANE_UP && !st.known && st.starts == 1 && segap_lane_starts() == 1 && st.version == 1 && st.abilities == 1 && st.idf == 0x555);
    vTaskDelay(10);
    CHECK(state() == SEGAP_LANE_UP && st.known && st.heap_free == 66000 && st.heap_lowest == 52000 && st.heap_block == 31000 && st.flash_size == 4 << 20 &&
        st.chip_revision == 102 && st.wifi_channel == 0 && st.sent == 1 && st.received == 1 && st.echo_us >= 1000 && st.echo_us <= 4000);
    wifi_channel = 6;
    vTaskDelay(60000);
    CHECK(state() == SEGAP_LANE_UP && st.sent == 4 && st.received == 4 && st.wifi_channel == 6 && st.uptime_s >= 120 && !st.lost_in && !st.lost_out && !st.radio_lost_in);
    CHECK(fake_tasks("sg_lane") == 1 && now_starts == 1);
}

static void echoes(void) {
    static const uint32_t sizes[] = { 1, 2, 50, 255, 1400, LANE_BODY_MAX };
    for (size_t i = 0; i < sizeof sizes / sizeof *sizes; i++) {
        CHECK(segap_lane_echo(sizes[i], 300, &e, &why) == ESP_OK);
        CHECK(e.sent == 300 && e.received == 300 && !e.damaged && e.min_us >= 1000 && e.min_us <= e.avg_us && e.avg_us <= e.max_us && e.max_us <= 4000);
    }
    CHECK(segap_lane_echo(0, 1, &e, &why) == ESP_ERR_INVALID_ARG && segap_lane_echo(LANE_BODY_MAX + 1, 1, &e, &why) == ESP_ERR_INVALID_ARG &&
        segap_lane_echo(1, 0, &e, &why) == ESP_ERR_INVALID_ARG && segap_lane_echo(1, 1001, &e, &why) == ESP_ERR_INVALID_ARG);
    CHECK(state() == SEGAP_LANE_UP && !st.lost_in && !st.radio_lost_in);

    // lost on the way there: the radio counts it, lost on the way back: we do
    uint32_t c = carried[TO_RADIO];
    way[TO_RADIO].lose = 10;
    CHECK(segap_lane_echo(50, 40, &e, &why) == ESP_OK && e.sent == 40);
    way[TO_RADIO].lose = 0;
    uint32_t gone = carried[TO_RADIO] / 10 - c / 10;
    CHECK(gone >= 4 && e.received >= 40 - gone && e.received < 40 && !e.damaged);
    vTaskDelay(21000);
    CHECK(state() == SEGAP_LANE_UP && st.radio_lost_in == gone && !st.lost_in);
    c = carried[TO_P4];
    way[TO_P4].lose = 10;
    CHECK(segap_lane_echo(50, 40, &e, &why) == ESP_OK && e.received < 40);
    way[TO_P4].lose = 0;
    uint32_t back = carried[TO_P4] / 10 - c / 10;
    vTaskDelay(21000);
    CHECK(state() == SEGAP_LANE_UP && st.lost_in == back && st.radio_lost_in == gone);

    way[TO_P4].change = 7;
    CHECK(segap_lane_echo(200, 70, &e, &why) == ESP_OK && e.received == 70 && e.damaged == 10);
    way[TO_P4].change = 0;
    // the radio has no room for its answer
    uint32_t out = st.radio_lost_out;
    full = true;
    CHECK(segap_lane_echo(50, 3, &e, &why) == ESP_OK && e.sent == 3 && !e.received && !e.min_us && !e.avg_us);
    full = false;
    vTaskDelay(21000);
    CHECK(state() == SEGAP_LANE_UP && st.radio_lost_out >= out + 3);
    // answers that come too late are not taken for the next ones
    way[TO_P4].delay = 700;
    CHECK(segap_lane_echo(50, 10, &e, &why) == ESP_OK && e.sent == 10 && !e.received && !e.damaged);
    way[TO_P4].delay = 1;
    CHECK(segap_lane_echo(50, 10, &e, &why) == ESP_OK && e.received >= 8 && !e.damaged);
    vTaskDelay(1000);
    // no answer at all: 30 s and no longer
    way[TO_P4].cut = true;
    int64_t t = ms();
    CHECK(segap_lane_echo(50, 1000, &e, &why) == ESP_OK && !e.received && e.sent == 60 && ms() - t >= 30000 && ms() - t < 31000);
    way[TO_P4].cut = false;
    vTaskDelay(25000);
}

static void other_echo(void *arg) {
    vTaskDelay(5);
    segap_lane_echo_t o;
    segap_why_t w;
    CHECK(segap_lane_echo(50, 1, &o, &w) == ESP_ERR_INVALID_STATE && strstr(w.text, "under way"));
    vTaskDelay(portMAX_DELAY);
}

static void silence(void) {
    CHECK(state() == SEGAP_LANE_UP && st.known);
    way[TO_P4].cut = true;
    vTaskDelay(45000);
    CHECK(state() == SEGAP_LANE_UP);
    vTaskDelay(45000);
    CHECK(state() == SEGAP_LANE_SILENT && !st.known && segap_lane_can(LANE_CAN_ESPNOW));
    way[TO_P4].cut = false;
    vTaskDelay(21000);
    CHECK(state() == SEGAP_LANE_UP && st.known);
}

// ---------------------------------------------------------------- a channel
static int heard;
static uint8_t heard_kind, heard_body[LANE_BODY_MAX];
static size_t heard_n;
static void listener(uint8_t kind, const uint8_t *body, size_t n) { heard++; heard_kind = kind; heard_n = n; memcpy(heard_body, body, n); }

static void channels(void) {
    uint8_t kind, b[LANE_BODY_MAX + 10];
    size_t n;
    for (size_t i = 0; i < sizeof b; i++) b[i] = i * 13;
    segap_lane_status(&st);
    uint32_t lost = st.lost_in;
    // nobody listens there yet: counted by the radio, not by us
    CHECK(segap_lane_send(LANE_CH_SPINEL, 5, "abc", 3) == ESP_OK);
    lane_cp_listen(LANE_CH_ESPNOW, listener);
    lane_cp_listen(LANE_CH_CONTROL, listener);      // isn't for others
    lane_cp_listen(0x04, listener);
    CHECK(segap_lane_send(LANE_CH_ESPNOW, 0x42, b, LANE_BODY_MAX) == ESP_OK);
    vTaskDelay(5);
    CHECK(heard == 1 && heard_kind == 0x42 && heard_n == LANE_BODY_MAX && !memcmp(heard_body, b, LANE_BODY_MAX));
    CHECK(segap_lane_send(LANE_CH_ESPNOW, 0x43, NULL, 0) == ESP_OK);
    vTaskDelay(5);
    CHECK(heard == 2 && heard_kind == 0x43 && heard_n == 0);
    CHECK(segap_lane_send(LANE_CH_ESPNOW, 1, b, LANE_BODY_MAX + 1) == ESP_ERR_INVALID_SIZE && segap_lane_send(4, 1, b, 1) == ESP_ERR_INVALID_ARG);
    // the queue
    int ok = 0;
    while (segap_lane_send(LANE_CH_ESPNOW, ok, b, 100) == ESP_OK) ok++;
    CHECK(ok >= 8 && segap_lane_send(LANE_CH_ESPNOW, 0, b, 1) == ESP_ERR_NO_MEM);
    vTaskDelay(5);
    CHECK(heard == 2 + ok && heard_kind == ok - 1);

    // back: nothing is kept before the first read (it was read in before(), so the other channel)
    CHECK(lane_cp_send(LANE_CH_SPINEL, 7, b, 10));
    vTaskDelay(5);
    n = sizeof b;
    CHECK(segap_lane_read(LANE_CH_SPINEL, &kind, b, &n, 0) == ESP_ERR_TIMEOUT && segap_lane_read(LANE_CH_CONTROL, &kind, b, &n, 0) == ESP_ERR_INVALID_ARG);
    CHECK(lane_cp_send(LANE_CH_SPINEL, 8, "hello", 5) && lane_cp_send(LANE_CH_ESPNOW, 9, heard_body, LANE_BODY_MAX) && lane_cp_send(LANE_CH_ESPNOW, 10, NULL, 0));
    n = sizeof b;
    CHECK(segap_lane_read(LANE_CH_SPINEL, &kind, b, &n, 1000) == ESP_OK && kind == 8 && n == 5 && !memcmp(b, "hello", 5));
    n = 3;
    CHECK(lane_cp_send(LANE_CH_SPINEL, 8, "hello", 5) && segap_lane_read(LANE_CH_SPINEL, &kind, b, &n, 1000) == ESP_OK && n == 3);
    n = sizeof b;
    CHECK(segap_lane_read(LANE_CH_ESPNOW, &kind, b, &n, 0) == ESP_OK && kind == 9 && n == LANE_BODY_MAX && !memcmp(b, heard_body, n));
    n = sizeof b;
    CHECK(segap_lane_read(LANE_CH_ESPNOW, &kind, b, &n, 0) == ESP_OK && kind == 10 && n == 0);
    CHECK(!lane_cp_send(LANE_CH_ESPNOW, 1, b, LANE_BODY_MAX + 1) && !lane_cp_send(3, 1, b, 1));
    // more than the buffer holds: the oldest stay, the rest is counted
    for (int i = 0; i < 20; i++) CHECK(lane_cp_send(LANE_CH_ESPNOW, i, b, 1000));
    vTaskDelay(5);
    int got = 0;
    for (n = sizeof b; segap_lane_read(LANE_CH_ESPNOW, &kind, b, &n, 0) == ESP_OK; n = sizeof b) CHECK(kind == got++ && n == 1000);
    segap_lane_status(&st);
    CHECK(got == 8 && st.lost_in == lost + 20 - got);
    datapath = 0;
    CHECK(!lane_cp_send(LANE_CH_ESPNOW, 1, b, 1));
    datapath = 1;
}

static void restarts(void) {
    CHECK(state() == SEGAP_LANE_UP);
    uint32_t lost = st.lost_in, sent = st.sent;
    announce();                     // the radio has started again: its numbers and ours don't fit any more
    uint8_t again[4] = { LANE_CH_ESPNOW, 1, 0x00, 0x70 };
    hci_rx_handler(again, 4);
    CHECK(state() == SEGAP_LANE_UP && st.starts == 2 && segap_lane_starts() == 2 && !st.known);
    vTaskDelay(10);
    CHECK(state() == SEGAP_LANE_UP && st.known && st.sent == sent + 1 && st.lost_in == lost && fake_tasks("sg_lane") == 1);

    updating = true;
    uint32_t c = carried[TO_RADIO];
    CHECK(state() == SEGAP_LANE_WAITING && !segap_lane_can(LANE_CAN_ESPNOW) && segap_lane_send(LANE_CH_ESPNOW, 1, "a", 1) == ESP_ERR_NOT_SUPPORTED);
    vTaskDelay(50000);
    CHECK(carried[TO_RADIO] == c);
    updating = false;
    vTaskDelay(25000);
    CHECK(state() == SEGAP_LANE_UP && st.known);
    // a transport that is away for a moment: lost and counted
    uint32_t out = st.lost_out;
    tx_ready = false;
    CHECK(segap_lane_send(LANE_CH_ESPNOW, 1, "a", 1) == ESP_OK);
    vTaskDelay(5);
    tx_ready = true;
    CHECK(state() == SEGAP_LANE_UP && st.lost_out == out + 1);
}

// The radio's answers about its RCP, as they stand on the bus
static void rcp(void) {
    const uint8_t *d = last_control.d, on = 1, off = 0;
    rcp_ability = LANE_CAN_RCP;
    uint8_t m[20];
    lane_announce_t a;
    CHECK(segap_lane_cp_announce(m) == 10 && rcp_starts == 1);
    memcpy(&a, m + 2, sizeof a);
    CHECK(a.abilities == (LANE_CAN_ESPNOW | LANE_CAN_RCP));
    rcp_ability = 0;
    CHECK(segap_lane_send(LANE_CH_CONTROL, LANE_RCP, &on, 1) == ESP_OK);
    vTaskDelay(5);
    CHECK(rcp_asked == 1 && rcp_on && last_control.n == 6 && d[1] == (LANE_RCP | LANE_ANSWER) && d[4] == LANE_RCP_RUNNING && d[5] == LANE_RCP_NO_REASON);
    vTaskDelay(21000);
    lane_status_t s;
    lane_status_rcp_t r;
    CHECK(last_control.n == 4 + 32 + 28 && d[1] == (LANE_STATUS | LANE_ANSWER));
    memcpy(&s, d + 4, sizeof s);
    memcpy(&r, d + 4 + sizeof s, sizeof r);
    CHECK(s.rcp == 1 && s.heap_free == 66000 && r.state == LANE_RCP_RUNNING && r.starts == 7 && r.heap == 9000 && r.stack_left == 1500 && state() == SEGAP_LANE_UP && st.known);
    CHECK(segap_lane_send(LANE_CH_CONTROL, LANE_RCP, NULL, 0) == ESP_OK);      // no body
    vTaskDelay(5);
    CHECK(rcp_asked == 1 && d[4] == LANE_RCP_RUNNING && d[5] == LANE_RCP_BAD_ASK);
    CHECK(segap_lane_send(LANE_CH_CONTROL, LANE_RCP, &off, 1) == ESP_OK);
    vTaskDelay(5);
    CHECK(rcp_asked == 2 && !rcp_on && d[4] == LANE_RCP_OFF);
}

static void hostile(void) {
    srand(1);
    for (int i = 0; i < 100000; i++) {
        size_t n = rand() % 8 ? rand() % 40 : rand() % 1530;
        uint8_t *d = malloc(n + 1);         // so that the address check sees every byte too far
        for (size_t k = 0; k < n + 1; k++) d[k] = rand();
        d[0] = rand() % 5 ? 0xDF + rand() % 5 : rand();
        if (n > 1) d[1] = rand() % 2 ? rand() % 4 | (rand() % 2 ? 0x80 : 0) : rand();
        if (i % 2) { uint8_t *x = malloc(n ? n : 1); memcpy(x, d, n); hci_rx_handler(x, n); free(x); }
        else segap_lane_cp_frame(d + 1, n);
        free(d);
        if (i % 50 == 0) vTaskDelay(2);
    }
    announce();
    vTaskDelay(25000);
    CHECK(segap_lane_echo(1400, 100, &e, &why) == ESP_OK && e.received == 100 && !e.damaged && state() == SEGAP_LANE_UP);
}

static void firmware(void) {
    segap_radio_fw_t f;
    known = (segap_radio_known_t){ 0 };
    segap_radio_fw(&f);
    CHECK(!f.possible && !f.chip[0] && !f.version[0] && f.wanted == LANE_RADIO_BUILD && !f.needed && !f.problem[0]);
    known = (segap_radio_known_t){ SEGAP_RADIO_LIFE_ANSWERS, true, { .running = "2.13.1", .stored = "2.13.1", .chip_name = "ESP32-C5", .error = "why" } };
    segap_radio_fw(&f);
    CHECK(f.possible && !strcmp(f.chip, "esp32c5") && !strcmp(f.version, "2.13.1") && f.needed && !f.running && !strcmp(f.problem, "why"));
    known.info.build = known.info.stored_build = LANE_RADIO_BUILD;
    known.info.error[0] = 0;
    strcpy(known.info.chip_name, "ESP32-C6");
    segap_radio_fw(&f);
    CHECK(f.possible && !strcmp(f.chip, "esp32c6") && !f.needed && f.running == LANE_RADIO_BUILD && f.stored == LANE_RADIO_BUILD && !f.problem[0]);
    known.info.build++;             // newer than this firmware knows
    segap_radio_fw(&f);
    CHECK(!f.needed);
    known.partition = false;
    segap_radio_fw(&f);
    CHECK(!f.possible);
    known.partition = true;
    strcpy(known.info.chip_name, "ESP32-C61");
    segap_radio_fw(&f);
    CHECK(!f.possible && !strcmp(f.chip, "esp32c61"));
    strcpy(known.info.chip_name, "unknown 0xFFFF");
    segap_radio_fw(&f);
    CHECK(!f.possible && !f.chip[0]);
    known.life = SEGAP_RADIO_LIFE_DEAD;
    segap_radio_fw(&f);
    CHECK(!f.possible && !f.needed && state() == SEGAP_LANE_NO_RADIO);
}

int main(void) {
    xSemaphoreCreateBinaryStatic(&filled);
    xTaskCreate(bus, "bus", 0, NULL, 30, NULL);
    segap_lane_cp_start();
    before();
    comes_up();
    echoes();
    xTaskCreate(other_echo, "other", 0, NULL, 20, NULL);
    CHECK(segap_lane_echo(50, 20, &e, &why) == ESP_OK && e.received == 20);
    silence();
    channels();
    restarts();
    rcp();
    hostile();
    firmware();
    printf("lane: %d checks\n", n_checks);
    return 0;
}
