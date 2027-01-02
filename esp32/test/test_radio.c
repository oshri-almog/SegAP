// segap_radio: the chip a radio names when it starts, and the update of its firmware. The message goes through our wrap into ESP-Hosted's
// own code (cut out of transport_drv.c by suites/radio.sh, built for a C6 as on the board), whose asserts would stop the board.
#include <setjmp.h>
#include <stdarg.h>
#include <stdio.h>
#include "fake_radio.h"
#include "radio_chip.h"
#include "radio_image.h"
#include "segap_radio.h"

#define CHECK(x) do { if (!(x)) { printf("%s:%d: %s\n", __FILE__, __LINE__, #x); exit(1); } n_checks++; } while (0)
static int n_checks;

static char log_[16384];
void say(const char *tag, const char *fmt, ...) {
    size_t n = strlen(log_);
    va_list a;
    va_start(a, fmt);
    if (n < sizeof log_ - 200) { n += snprintf(log_ + n, 20, "%.10s: ", tag); n += vsnprintf(log_ + n, 170, fmt, a); strcat(log_, "\n"); }
    va_end(a);
}

// ---------------------------------------------------------------- ESP-Hosted
static jmp_buf stop;            // where an assert goes: on the board a restart
static bool tx_ready;
static uint8_t told_back;       // the chip ESP-Hosted thinks it is, sent to the radio
static int slept;
#include "esp_hosted_transport.h"
#include "esp_hosted_transport_init.h"
#include "hosted.inc"

#define TAG "hosted"
#define assert(x) do { if (!(x)) longjmp(stop, 1); } while (0)
#define H_SLAVE_TARGET_ESP32C6 1
#define H_TRANSPORT_SDIO 1
#define H_TRANSPORT_SPI 2
#define H_TRANSPORT_SPI_HD 3
#define H_TRANSPORT_IN_USE H_TRANSPORT_SDIO
#define H_SDIO_HOST_STREAMING_MODE 1
#define H_SDIO_HOST_RX_MODE H_SDIO_HOST_STREAMING_MODE
#define H_TEST_RAW_TP_DIR 0
#define H_WIFI_TX_DATA_THROTTLE_LOW_THRESHOLD 0
#define H_WIFI_TX_DATA_THROTTLE_HIGH_THRESHOLD 0
#define TRANSPORT_TX_ACTIVE 2
#define ESP_ERROR_CHECK(x) assert((x) == ESP_OK)
#define ESP_HEXLOGD(...)
static void sleep_(int s) { slept += s; }
static struct { struct { void (*_h_sleep)(int); } *funcs; } g_h = { &(__typeof__(*g_h.funcs)){ sleep_ } };
static void process_capabilities(uint8_t c) {}
static void print_capabilities(uint32_t c) {}
static void print_ext_capabilities(uint8_t *p) {}
static void check_if_max_freq_used(uint8_t c) {}
static int compare_fw_version(uint32_t v) { return 0; }
static int bus_sdio_check_mode(uint8_t m) { return m < ESP_SDIO_MODE_MAX ? ESP_OK : ESP_FAIL; }
static int bus_sdio_set_rx_buffer_size(uint8_t q, uint8_t m) { return ESP_OK; }
static void transport_driver_event_handler(int e) { tx_ready = e == TRANSPORT_TX_ACTIVE; }
static int send_slave_config(slave_config_t *c) { told_back = c->firmware_chip_id; return ESP_OK; }
static void transport_delayed_init(void) {}
#define process_priv_communication __real_process_priv_communication
void __real_process_priv_communication(interface_buffer_handle_t *b);
void __wrap_process_priv_communication(void *b);
#include "hosted_init.inc"

// segap_radio.c has its own view of this struct (hosted_msg_t)
typedef struct { void *priv_buffer_handle; uint8_t if_type, if_num; uint8_t *payload; uint8_t flag; uint16_t payload_len; } view_t;
_Static_assert(offsetof(view_t, payload) == offsetof(interface_buffer_handle_t, payload), "payload");
_Static_assert(offsetof(view_t, payload_len) == offsetof(interface_buffer_handle_t, payload_len), "payload_len");

// ---------------------------------------------------------------- the radio
static struct {
    int chip;                   // -1: its message doesn't name one; -2: no message at all
    int version[3];             // [0] 0: doesn't tell
    bool busy;                  // names its chip and then doesn't come up
} radio;
static int begun, ended, activated, resets, written;
static uint8_t got[200000];

static int lane_build;          // > 0: our firmware, which announces itself
static size_t message(uint8_t *m, int chip) {       // as generate_startup_event() of the radio's firmware 2.13.1
    size_t n = 2;
#define PUT(...) do { uint8_t t[] = { __VA_ARGS__ }; memcpy(m + n, t, sizeof t); n += sizeof t; } while (0)
    m[0] = ESP_PRIV_EVENT_INIT;
    if (chip >= 0) PUT(ESP_PRIV_FIRMWARE_CHIP_ID, 1, chip);
    PUT(ESP_PRIV_TRANS_SDIO_MODE, 1, 1, ESP_PRIV_CAPABILITY, 1, 0x0D, ESP_PRIV_CAP_EXT, 4, 0, 0, 0, 0, ESP_PRIV_TEST_RAW_TP, 1, 0, ESP_PRIV_TX_Q_SIZE, 1, 20,
        ESP_PRIV_RX_Q_SIZE, 1, 20, ESP_PRIV_FIRMWARE_VERSION, 4, 1, 13, 2, 0, ESP_PRIV_TRANSFER_SIZE, 4, 0, 6, 0, 0);
    if (lane_build) {
        PUT(LANE_TAG, sizeof(lane_announce_t));
        lane_announce_t a = { { 'S', 'G' }, LANE_VERSION, LANE_CAN_ESPNOW, lane_build, 0x0555 };
        memcpy(m + n, &a, sizeof a);
        n += sizeof a;
    }
    m[1] = n - 2;
    return n;
}

static bool deliver(void (*to)(void *), uint8_t *m, size_t n) {     // false = the board would restart
    uint8_t *exact = malloc(n ? n : 1);             // so that the address check sees every byte too far
    memcpy(exact, m, n);
    interface_buffer_handle_t b = { .if_type = 5, .payload = exact, .payload_len = n };
    bool ok = !setjmp(stop);
    if (ok) to(&b);
    free(exact);
    return ok;
}
static void directly(void *b) { __real_process_priv_communication(b); }

int esp_hosted_init(void) { return ESP_OK; }
int __real_esp_hosted_init(void) { return 77; }
int __wrap_esp_hosted_init(void);
static int scheduler = taskSCHEDULER_RUNNING;
int xTaskGetSchedulerState(void) { return scheduler; }
int esp_hosted_connect_to_slave(void) {
    uint8_t m[80];
    tx_ready = false;
    if (radio.chip == -2) return ESP_FAIL;
    size_t n = message(m, radio.chip);
    CHECK(deliver(__wrap_process_priv_communication, m, n));
    if (radio.busy) tx_ready = false;
    return tx_ready ? ESP_OK : ESP_FAIL;
}
uint8_t is_transport_tx_ready(void) { return tx_ready; }
int esp_hosted_get_coprocessor_fwversion(esp_hosted_coprocessor_fwver_t *v) {
    if (!radio.version[0]) return ESP_FAIL;
    *v = (esp_hosted_coprocessor_fwver_t){ radio.version[0], radio.version[1], radio.version[2] };
    return ESP_OK;
}
esp_err_t esp_hosted_slave_ota_begin(void) { begun++; written = 0; CHECK(segap_radio_updating()); return ESP_OK; }
esp_err_t esp_hosted_slave_ota_write(uint8_t *d, uint32_t n) { memcpy(got + written, d, n); written += n; return ESP_OK; }
esp_err_t esp_hosted_slave_ota_end(void) { ended++; return ESP_OK; }
esp_err_t esp_hosted_slave_ota_activate(void) { activated++; return ESP_OK; }

// ---------------------------------------------------------------- the board
const char *esp_err_to_name(esp_err_t e) { return e == ESP_OK ? "ESP_OK" : "ESP_ERR"; }
int64_t esp_timer_get_time(void) { return 0; }
void gpio_set_level(int pin, int level) { resets++; CHECK(pin == 54 && level == 0); }

static uint8_t flash[300000];
static esp_partition_t part = { sizeof flash };
static bool no_part;
const esp_partition_t *esp_partition_find_first(int type, int subtype, const char *name) { return no_part ? NULL : &part; }
esp_err_t esp_partition_read(const esp_partition_t *p, size_t at, void *to, size_t n) { CHECK(at + n <= p->size); memcpy(to, flash + at, n); return ESP_OK; }

static uint8_t blob[32];
static size_t blob_n;
esp_err_t nvs_open(const char *space, int mode, nvs_handle_t *h) { *h = 1; return ESP_OK; }
esp_err_t nvs_get_blob(nvs_handle_t h, const char *key, void *to, size_t *n) { if (!blob_n) return ESP_ERR_NVS_NOT_FOUND; CHECK(*n >= blob_n); memcpy(to, blob, *n = blob_n); return ESP_OK; }
esp_err_t nvs_set_blob(nvs_handle_t h, const char *key, const void *from, size_t n) { memcpy(blob, from, blob_n = n); return ESP_OK; }
esp_err_t nvs_commit(nvs_handle_t h) { return ESP_OK; }
void nvs_close(nvs_handle_t h) {}

#define IMAGE 100000
static void store_build(int chip, const char *version, uint32_t build) {        // as tools/mkradio.py
    uint8_t *img = flash + 4096;
    memset(flash, 0xFF, sizeof flash);
    for (int i = 0; i < IMAGE; i++) img[i] = i * 7 + chip;
    img[0] = 0xE9; img[12] = chip; img[13] = 0;
    memcpy(flash, "SGRADIO1", 8);
    memcpy(flash + 8, &(uint32_t){ IMAGE }, 4);
    memcpy(flash + 12, &(uint32_t){ chip }, 4);
    mbedtls_sha256_context c;
    mbedtls_sha256_init(&c);
    mbedtls_sha256_update(&c, img, IMAGE);
    mbedtls_sha256_finish(&c, flash + 16);
    memset(flash + 48, 0, 20);
    strcpy((char *)flash + 48, version);
    memcpy(flash + 68, &build, 4);
}
static void store(int chip, const char *version) { store_build(chip, version, RADIO_BUILD_NONE); }      // a file from before the number

static segap_radio_info_t in;
static segap_radio_result_t check(int chip, int a, int b, int c) {
    radio.chip = chip;
    radio.version[0] = a; radio.version[1] = b; radio.version[2] = c;
    begun = ended = activated = 0;
    log_[0] = 0;
    return segap_radio_check(&in);
}

// ----------------------------------------------------------------
static void chips(void) {
    char n[16];
    CHECK(radio_chip(0x0D)->usable && !radio_chip(0x0D)->band5);
    CHECK(radio_chip(0x17)->usable && radio_chip(0x17)->band5);
    CHECK(radio_chip(0x14)->usable && !radio_chip(0x14)->band5);
    CHECK(!radio_chip(0x09)->usable && !radio_chip(0x10)->usable && !radio_chip(0xFF) && !radio_chip(0x10D));
    radio_chip_name(0x14, n); CHECK(!strcmp(n, "ESP32-C61"));
    radio_chip_name(0xFFFFFFFF, n); CHECK(!strcmp(n, "unknown 0xFFFF"));
}

static void messages(void) {
    uint8_t m[80];
    lane_announce_t la = { 0 };
    // without us: a C6 works, a C5 stops the board. This is what the wrap is for; if it fails one day, ESP-Hosted has changed
    size_t n = message(m, 0x0D);
    CHECK(deliver(directly, m, n) && tx_ready && told_back == 0x0D);
    n = message(m, 0x17); slept = 0;
    CHECK(!deliver(directly, m, n) && slept == 10);

    for (int id = 0; id < 256; id++) {
        const radio_chip_t *c = radio_chip(id);
        int chip = -1;
        n = message(m, id);
        bool pass = radio_chip_message(m, n, 0x0D, &chip, &la);
        CHECK(chip == id && pass == (c && c->usable) && (!pass || m[4] == 0x0D));
        n = message(m, id);
        tx_ready = false;
        CHECK(deliver(__wrap_process_priv_communication, m, n) && tx_ready == pass);
        if (pass) CHECK(told_back == 0x0D);
    }
    int chip = -1;
    n = message(m, 0x09);
    CHECK(radio_chip_message(m, n, 0x09, &chip, &la) && chip == 9 && m[4] == 9);      // built for it: none of our business
    n = message(m, -1); chip = -1;
    CHECK(radio_chip_message(m, n, 0x0D, &chip, &la) && chip == -1);
    n = message(m, 0x17); m[0] = 0x23;      // another message
    CHECK(radio_chip_message(m, n, 0x0D, &chip, &la) && chip == -1 && m[4] == 0x17);
    uint8_t twice[] = { 0x22, 6, 0x12, 1, 0x17, 0x12, 1, 0x14 };
    CHECK(radio_chip_message(twice, sizeof twice, 0x0D, &chip, &la) && chip == 0x14 && twice[4] == 0x0D && twice[7] == 0x0D);
    uint8_t odd[] = { 0x22, 7, 0x12, 2, 0x17, 0, 0x12, 1, 0x17 };       // a chip entry of a wrong length is skipped
    CHECK(radio_chip_message(odd, sizeof odd, 0x0D, &chip, &la) && odd[4] == 0x17 && odd[8] == 0x0D);
    uint8_t big[80] = { 0x22, 65 };
    CHECK(!radio_chip_message(big, sizeof big, 0x0D, &chip, &la) && !deliver(directly, big, sizeof big) && deliver(__wrap_process_priv_communication, big, sizeof big));
    uint8_t cut[] = { 0x22, 20, 0x12, 1, 0x17 };
    CHECK(!radio_chip_message(cut, sizeof cut, 0x0D, &chip, &la));
    __wrap_process_priv_communication(NULL);

    // whatever comes: the board goes on, and no chip but the C6 gets through to ESP-Hosted
    srand(1);
    for (int i = 0; i < 50000; i++) {
        n = rand() % 75;
        for (size_t k = 0; k < sizeof m; k++) m[k] = rand() % 3 ? rand() % 6 : 0x11 + rand() % 12;
        m[0] = 0x22;
        if (rand() % 8) m[1] = n > 2 ? n - 2 : 0;
        bool mode_ok = true;        // an unknown SDIO mode still asserts: ESP-Hosted's own check of a radio nobody makes
        for (size_t k = 2; k + 2 < n; k++) if (m[k] == ESP_PRIV_TRANS_SDIO_MODE) mode_ok = false;
        if (mode_ok) CHECK(deliver(__wrap_process_priv_communication, m, n));
    }
}

static void checks(void) {
    // the running version is the stored one
    store(0x0D, "2.13.1");
    CHECK(check(0x0D, 2, 13, 1) == SEGAP_RADIO_OK && !begun && !in.error[0]);
    CHECK(in.chip == 0x0D && !strcmp(in.chip_name, "ESP32-C6") && !in.band5 && in.nets == 1 && !strcmp(in.running, "2.13.1") && !strcmp(in.stored, "2.13.1"));
    // a C5 behind the same firmware of ours, with the C6's image of the same version stored
    CHECK(check(0x17, 2, 13, 1) == SEGAP_RADIO_OK && in.chip == 0x17 && !strcmp(in.chip_name, "ESP32-C5") && in.band5 && !in.error[0]);
    // ... and with an older version: the C6's image isn't for it, and no try is used up
    CHECK(check(0x17, 2, 9, 0) == SEGAP_RADIO_UPDATE_FAILED && !begun && !blob_n && !segap_radio_updating());
    CHECK(!strcmp(in.error, "stored image is for ESP32-C6, not ESP32-C5: write the right one") && in.band5);
    CHECK(check(0x14, 2, 9, 0) == SEGAP_RADIO_UPDATE_FAILED && !begun && !strcmp(in.chip_name, "ESP32-C61"));
    no_part = true;
    CHECK(check(0x17, 2, 9, 0) == SEGAP_RADIO_OK && !in.stored[0] && !in.error[0]);
    no_part = false;

    // chips that can't be it, and one that names none: dead, with the reason; nothing is sent
    CHECK(check(0x09, 2, 9, 0) == SEGAP_RADIO_DEAD && !begun && in.chip == 9 && !strcmp(in.error, "its chip (ESP32-S3) can't be used: SegAP needs an ESP32-C6, C5 or C61"));
    CHECK(check(0x30, 2, 9, 0) == SEGAP_RADIO_DEAD && !strcmp(in.chip_name, "unknown 0x30") && strstr(in.error, "(unknown 0x30)") && strlen(in.error) < 80);
    radio.busy = true;
    CHECK(check(0x17, 2, 9, 0) == SEGAP_RADIO_DEAD && !strcmp(in.error, "the radio does not answer") && !strcmp(in.chip_name, "ESP32-C5"));
    radio.busy = false;

    // updates: each chip gets its own image, whole; the radio's firmware before 2.6 switches by itself
    store(0x17, "2.13.1");
    CHECK(check(0x17, 2, 9, 0) == SEGAP_RADIO_UPDATED && begun == 1 && ended == 1 && activated == 1 && written == IMAGE && !memcmp(got, flash + 4096, IMAGE));
    store(0x0D, "2.13.1");
    CHECK(check(0x0D, 2, 5, 9) == SEGAP_RADIO_UPDATED && ended == 1 && !activated && written == IMAGE);
    CHECK(check(0x0D, 0, 0, 0) == SEGAP_RADIO_UPDATED && !strcmp(in.running, "unknown"));
    CHECK(check(0x0D, 2, 5, 9) == SEGAP_RADIO_UPDATED);
    CHECK(check(0x0D, 2, 5, 9) == SEGAP_RADIO_UPDATE_FAILED && !begun && strstr(in.error, "3 tries"));

    blob_n = 0;
    // a header that names the radio's chip over another chip's image
    store(0x0D, "2.13.1");
    memcpy(flash + 12, &(uint32_t){ 0x17 }, 4);
    CHECK(check(0x17, 2, 9, 0) == SEGAP_RADIO_UPDATE_FAILED && !begun && strstr(in.error, "stored image"));
    store(0x0D, "2.13.1"); flash[50000] ^= 1;
    CHECK(check(0x0D, 2, 9, 0) == SEGAP_RADIO_UPDATE_FAILED && !begun && !blob_n && !strcmp(in.error, "stored image is damaged"));
}

static int told;
static segap_radio_lane_t told_lane;
static void on_lane(void) { told++; CHECK(segap_radio_lane(&told_lane) && tx_ready); }      // ESP-Hosted has seen the message: sending works

static void lane(void) {
    segap_radio_lane_t l;
    CHECK(!segap_radio_lane(&l) && !l.starts && !segap_radio_lane(NULL));
    segap_radio_on_lane(on_lane);
    uint8_t m[80];
    size_t n = message(m, 0x17);
    CHECK(deliver(__wrap_process_priv_communication, m, n) && !told && !segap_radio_lane(NULL));
    lane_build = 3;
    n = message(m, 0x17);
    CHECK(n == 48 && m[1] == 46 && m[1] <= 64);
    tx_ready = false;
    CHECK(deliver(__wrap_process_priv_communication, m, n) && tx_ready && told == 1);       // ESP-Hosted skips the entry it doesn't know
    CHECK(told_lane.version == LANE_VERSION && told_lane.abilities == LANE_CAN_ESPNOW && told_lane.build == 3 && told_lane.idf == 0x0555 && told_lane.starts == 1);
    CHECK(deliver(__wrap_process_priv_communication, m, n) == true && told == 2 && told_lane.starts == 2);
    // ESP-Hosted alone, as in 0.3: no harm either
    n = message(m, 0x0D);
    CHECK(deliver(directly, m, n));
    // it starts with other firmware: gone again
    lane_build = 0;
    n = message(m, 0x17);
    CHECK(deliver(__wrap_process_priv_communication, m, n) && told == 2 && !segap_radio_lane(&l) && l.starts == 2);
    // another message doesn't change that
    lane_build = 3;
    n = message(m, 0x17);
    CHECK(deliver(__wrap_process_priv_communication, m, n) && told == 3);
    uint8_t other[] = { 0x23, 1, 0 };
    CHECK(deliver(__wrap_process_priv_communication, other, sizeof other) && told == 3 && segap_radio_lane(NULL));
    // what isn't ours, too short, or longer as from a later version
    int chip = -1;
    lane_announce_t a = { 0 };
    uint8_t x[] = { 0x22, 10, LANE_TAG, 8, 'S', 'X', 1, 1, 1, 0, 0x55, 5 };
    CHECK(radio_chip_message(x, sizeof x, 0x0D, &chip, &a) && !a.version);
    x[5] = 'G'; x[6] = 0;
    CHECK(radio_chip_message(x, sizeof x, 0x0D, &chip, &a) && !a.version);
    uint8_t s[] = { 0x22, 9, LANE_TAG, 7, 'S', 'G', 1, 1, 1, 0, 0x55 };
    CHECK(radio_chip_message(s, sizeof s, 0x0D, &chip, &a) && !a.version);
    uint8_t lo[] = { 0x22, 12, LANE_TAG, 10, 'S', 'G', 2, 7, 9, 1, 0x56, 5, 0xAA, 0xBB };
    CHECK(radio_chip_message(lo, sizeof lo, 0x0D, &chip, &a) && a.version == 2 && a.abilities == 7 && a.build == 265 && a.idf == 0x556);
    segap_radio_on_lane(NULL);
    lane_build = 0;
}

static void builds(void) {
    segap_radio_known_t k;
    blob_n = 0;
    // stock firmware of the same version runs, our build is stored: loaded
    store_build(0x17, "2.13.1", 1);
    CHECK(check(0x17, 2, 13, 1) == SEGAP_RADIO_UPDATED && written == IMAGE && in.build == 0 && in.stored_build == 1 && strstr(log_, "build 1"));
    // it runs now
    lane_build = 1;
    CHECK(check(0x17, 2, 13, 1) == SEGAP_RADIO_OK && !begun && in.build == 1 && in.stored_build == 1);
    segap_radio_known(&k);
    CHECK(k.life == SEGAP_RADIO_LIFE_ANSWERS && k.partition && k.info.build == 1 && !strcmp(k.info.running, "2.13.1") && !k.info.error[0]);
    // the next build, and one back
    store_build(0x17, "2.13.1", 2);
    CHECK(check(0x17, 2, 13, 1) == SEGAP_RADIO_UPDATED);
    lane_build = 2;
    store_build(0x17, "2.13.1", 1);
    flash[16 + 9] = 0;      // (a wrong sum further back)
    CHECK(check(0x17, 2, 13, 1) == SEGAP_RADIO_UPDATE_FAILED && !begun && !strcmp(in.error, "stored image is damaged"));
    store_build(0x17, "2.13.1", 1);
    CHECK(check(0x17, 2, 13, 1) == SEGAP_RADIO_UPDATED);
    // it never takes it: three tries in all, then the reason stays
    blob_n = 0;
    lane_build = 0;
    for (int i = 0; i < 3; i++) CHECK(check(0x17, 2, 13, 1) == SEGAP_RADIO_UPDATED);
    CHECK(check(0x17, 2, 13, 1) == SEGAP_RADIO_UPDATE_FAILED && !begun && !strcmp(in.error, "update to 2.13.1 build 1 given up after 3 tries"));
    segap_radio_known(&k);
    CHECK(k.life == SEGAP_RADIO_LIFE_ANSWERS && !strcmp(k.info.error, in.error) && k.info.build == 0 && k.info.stored_build == 1);
    // sizes the partition can't have
    store_build(0x17, "2.13.1", 5);
    memcpy(flash + 8, &(uint32_t){ sizeof flash - 4095 }, 4);
    CHECK(check(0x17, 2, 13, 1) == SEGAP_RADIO_OK && !in.stored[0] && !in.stored_build);
    memcpy(flash + 8, &(uint32_t){ 65535 }, 4);
    CHECK(check(0x17, 2, 13, 1) == SEGAP_RADIO_OK && !in.stored[0]);
}

int main(void) {
    chips();
    segap_radio_known_t k;
    segap_radio_known(&k);
    CHECK(k.life == SEGAP_RADIO_LIFE_WAITING && !k.partition);
    // no message since the start
    CHECK(check(-2, 2, 9, 0) == SEGAP_RADIO_DEAD && !in.chip_name[0] && !strcmp(in.error, "the radio does not answer"));
    CHECK(check(-1, 2, 9, 0) == SEGAP_RADIO_DEAD && !in.chip_name[0] && !begun);
    lane_build = 1;
    uint8_t m[80];
    size_t n = message(m, 0x17);
    CHECK(deliver(__wrap_process_priv_communication, m, n) && !segap_radio_lane(NULL));     // given up: what it says now doesn't count
    lane_build = 0;
    CHECK(check(0x17, 2, 13, 1) == SEGAP_RADIO_OK);
    lane();
    messages();
    checks();
    builds();
    scheduler = taskSCHEDULER_NOT_STARTED;
    CHECK(__wrap_esp_hosted_init() == ESP_OK);
    scheduler = taskSCHEDULER_RUNNING;
    CHECK(__wrap_esp_hosted_init() == 77);
    lane_build = 1;
    CHECK(check(0x17, 2, 9, 0) != SEGAP_RADIO_DEAD && segap_radio_lane(NULL));
    segap_radio_hold();
    segap_radio_known(&k);
    CHECK(resets == 1 && k.life == SEGAP_RADIO_LIFE_DEAD && !segap_radio_lane(NULL));
    printf("radio: %d checks\n", n_checks);
    return 0;
}
