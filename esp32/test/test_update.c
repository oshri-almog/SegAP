// Updates written by components/segap/src/update.c, which is included here: a firmware and a file for the radio, from the page, from memory and
// over HTTPS, with any size of the pieces; what is refused before anything is erased; power cuts while the radio's file is written. The flash,
// FreeRTOS and the internet are models (test/fake_ota). And the trial of a new firmware with a false clock: guard_rules.c, guard_trial().
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#define CONFIG_SEGAP_BOARD "osptek-p4c5"
#define CONFIG_ESP32P4_SELECTS_REV_LESS_V3 1
#define CONFIG_IDF_FIRMWARE_CHIP_ID 18
#include "update.c"

// ---------------------------------------------------------------- the device

#define SECTOR 4096
#define NO_CUT (1 << 30)
static uint8_t app[0x400000], rf[0x200000];
static const esp_partition_t parts[2] = { { ESP_PARTITION_TYPE_APP, 0x10, 0x20000, sizeof app, SECTOR, "ota_0" }, { ESP_PARTITION_TYPE_APP, 0x11, 0x420000, sizeof app, SECTOR, "ota_1" } },
    radio_part = { ESP_PARTITION_TYPE_DATA, 0x40, 0x820000, sizeof rf, SECTOR, "radiofw" };
static size_t app_n;                    // written by esp_ota_write
static bool app_open, app_boots, on_trial, no_radio_part, flash_broken;
static int steps, erases_radio;         // erases and writes of the radio's place until the power goes; the last one is done by half
static int64_t clock_now = 1000;
static char restarted[40], secrets[4][2][64], logged[300];
static segap_radio_fw_t radio = { .possible = true, .chip = "esp32c5", .version = "2.13.1", .wanted = 1 };
static segap_ident_t ident = { .version = "0.4.0-1" };

static int tries_again;
esp_err_t nvs_open(const char *space, int mode, nvs_handle_t *h) { assert(!strcmp(space, "segap_radio") && mode == NVS_READWRITE); *h = 1; return ESP_OK; }
esp_err_t nvs_erase_key(nvs_handle_t h, const char *key) { assert(h == 1 && !strcmp(key, "tried")); tries_again++; return ESP_OK; }
esp_err_t nvs_commit(nvs_handle_t h) { (void)h; return ESP_OK; }
void nvs_close(nvs_handle_t h) { (void)h; }

struct fake_mutex { bool held; };
SemaphoreHandle_t xSemaphoreCreateMutex(void) { return calloc(1, sizeof(struct fake_mutex)); }
int xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms) { if (s->held) { assert(!ms); return 0; } return s->held = true; }
void xSemaphoreGive(SemaphoreHandle_t s) { assert(s->held); s->held = false; }
void vTaskDelay(uint32_t ms) { clock_now += ms; }
void vTaskDeleteWithCaps(TaskHandle_t t) { (void)t; }
const char *esp_err_to_name(esp_err_t e) { (void)e; return "error"; }
int64_t core_ms(void) { return clock_now; }
void *core_psram(size_t n) { return malloc(n); }
static TaskFunction_t task_fn;
static void *task_arg;
esp_err_t core_task(TaskFunction_t fn, const char *name, uint32_t stack, void *arg, int prio, bool internal, TaskHandle_t *out) { task_fn = fn; task_arg = arg; return ESP_OK; }
bool core_online(void) { return true; }
bool core_connected(void) { return true; }
void core_supervisor_trial(uint32_t s) { (void)s; }
void core_guard_confirmed(void) {}
static char gave_up[21];
void core_guard_get(guard_rec_t *r) { memset(r, 0, sizeof *r); strcpy(r->given_up, gave_up); }
const segap_ident_t *segap_ident(void) { return &ident; }
void segap_agent_status(segap_agent_status_t *a) { memset(a, 0, sizeof *a); }
void segap_emit(segap_event_t id, const char *text, uint32_t flags, bool local) { assert(id == SEGAP_EVENT_UPDATE && text); }
void segap_log(esp_log_level_t l, const char *tag, const char *f, ...) { va_list a; va_start(a, f); vsnprintf(logged, sizeof logged, f, a); va_end(a); }
esp_err_t segap_fail(segap_why_t *why, esp_err_t e, const char *f, ...) {
    va_list a;
    va_start(a, f);
    if (why) vsnprintf(why->text, sizeof why->text, f, a);
    va_end(a);
    return e;
}
esp_err_t segap_flash_run(esp_err_t (*fn)(void *), void *arg) { return fn(arg); }
esp_err_t segap_secret_set(const char *name, const char *value) {
    for (int i = 0; i < 4; i++) if (!secrets[i][0][0] || !strcmp(secrets[i][0], name)) { strcpy(secrets[i][0], name); strcpy(secrets[i][1], value ? value : ""); return ESP_OK; }
    assert(0);
}
esp_err_t segap_secret_get(const char *name, char *buf, size_t n) {
    for (int i = 0; i < 4; i++) if (!strcmp(secrets[i][0], name) && secrets[i][1][0]) { strcpy(buf, secrets[i][1]); return ESP_OK; }
    return ESP_ERR_NOT_FOUND;
}
void segap_restart(const char *why, uint32_t ms) { snprintf(restarted, sizeof restarted, "%s", why); }
void segap_radio_fw(segap_radio_fw_t *o) { *o = radio; }

const esp_app_desc_t *esp_app_get_description(void) { static const esp_app_desc_t d = { "0.4.0-1", "segap" }; return &d; }
void esp_chip_info(esp_chip_info_t *c) { c->revision = 103; }
int esp_crt_bundle_attach(void *c) { (void)c; return 0; }

const esp_partition_t *esp_ota_get_running_partition(void) { return &parts[0]; }
const esp_partition_t *esp_ota_get_boot_partition(void) { return &parts[0]; }
const esp_partition_t *esp_ota_get_next_update_partition(const esp_partition_t *p) { (void)p; return &parts[1]; }
uint8_t esp_ota_get_app_partition_count(void) { return 2; }
esp_err_t esp_ota_get_state_partition(const esp_partition_t *p, esp_ota_img_states_t *s) { *s = on_trial ? ESP_OTA_IMG_PENDING_VERIFY : ESP_OTA_IMG_VALID; return ESP_OK; }
esp_err_t esp_ota_set_boot_partition(const esp_partition_t *p) { assert(p == &parts[1]); app_boots = true; return ESP_OK; }
esp_err_t esp_ota_mark_app_valid_cancel_rollback(void) { on_trial = false; return ESP_OK; }
esp_err_t esp_ota_mark_app_invalid_rollback(void) { return ESP_OK; }
bool esp_ota_check_rollback_is_possible(void) { return true; }
esp_err_t esp_ota_get_partition_description(const esp_partition_t *p, esp_app_desc_t *d) { memcpy(d->version, app + 48, 32); return ESP_OK; }
esp_err_t esp_ota_begin(const esp_partition_t *p, size_t n, esp_ota_handle_t *h) { assert(p == &parts[1] && !app_open); app_open = true; app_boots = false; app_n = 0; memset(app, 0xFF, sizeof app); *h = 7; return ESP_OK; }
esp_err_t esp_ota_write(esp_ota_handle_t h, const void *d, size_t n) { assert(h == 7 && app_open && app_n + n <= sizeof app); memcpy(app + app_n, d, n); app_n += n; return ESP_OK; }
esp_err_t esp_ota_abort(esp_ota_handle_t h) { assert(h == 7 && app_open); app_open = false; return ESP_OK; }
esp_err_t esp_ota_end(esp_ota_handle_t h) { assert(h == 7 && app_open); app_open = false; return app[app_n - 1] == 0x5A ? ESP_OK : ESP_ERR_OTA_VALIDATE_FAILED; }

const esp_partition_t *esp_partition_find_first(int type, int subtype, const char *label) {
    return type == ESP_PARTITION_TYPE_DATA && subtype == 0x40 && !strcmp(label, "radiofw") && !no_radio_part ? &radio_part : NULL;
}
esp_err_t esp_partition_read(const esp_partition_t *p, size_t at, void *d, size_t n) { assert(p == &radio_part && at + n <= sizeof rf); memcpy(d, rf + at, n); return ESP_OK; }
// The step at which the power goes is done by half; after it nothing happens any more
static size_t half(size_t n) { return steps > 0 ? (steps--, n) : steps == 0 ? (steps--, n / 2) : 0; }
esp_err_t esp_partition_erase_range(const esp_partition_t *p, size_t at, size_t n) {
    assert(p == &radio_part && at % SECTOR == 0 && n && n % SECTOR == 0 && at + n <= sizeof rf);
    erases_radio++;
    memset(rf + at, 0xFF, half(n));
    return ESP_OK;
}
esp_err_t esp_partition_write(const esp_partition_t *p, size_t at, const void *d, size_t n) {
    assert(p == &radio_part && at + n <= sizeof rf);
    if (flash_broken) return ESP_FAIL;
    n = half(n);
    for (size_t i = 0; i < n; i++) {
        assert(rf[at + i] == 0xFF || steps < 0);        // it was erased before
        rf[at + i] &= ((const uint8_t *)d)[i];
    }
    return ESP_OK;
}

// The internet: one file, after `hops` redirects
struct fake_http { int dummy; };
static struct { const uint8_t *data; size_t n, at, breaks; int hops, code; bool no_length; } net;
esp_http_client_handle_t esp_http_client_init(const esp_http_client_config_t *c) { assert(c->disable_auto_redirect && c->crt_bundle_attach && !strncmp(c->url, "https://", 8)); return calloc(1, sizeof(struct fake_http)); }
esp_err_t esp_http_client_open(esp_http_client_handle_t c, int n) { net.at = 0; return ESP_OK; }
int64_t esp_http_client_fetch_headers(esp_http_client_handle_t c) { return net.no_length || net.hops ? -1 : (int64_t)net.n; }
int esp_http_client_get_status_code(esp_http_client_handle_t c) { return net.hops ? 302 : net.code; }
esp_err_t esp_http_client_set_redirection(esp_http_client_handle_t c) { net.hops--; return ESP_OK; }
esp_err_t esp_http_client_close(esp_http_client_handle_t c) { return ESP_OK; }
int esp_http_client_read(esp_http_client_handle_t c, char *buf, int n) {
    size_t left = (net.breaks ? net.breaks : net.n) - net.at, k = (size_t)n < left ? (size_t)n : left;
    if (k > 5000) k = 5000;
    memcpy(buf, net.data + net.at, k);
    net.at += k;
    return (int)k;
}
bool esp_http_client_is_complete_data_received(esp_http_client_handle_t c) { return net.at == net.n; }
esp_err_t esp_http_client_cleanup(esp_http_client_handle_t c) { free(c); return ESP_OK; }

// ---------------------------------------------------------------- files

static void sum_of(const void *p, size_t n, char hex[65]) { ag_sha256_t s; ag_sha256_begin(&s); ag_sha256_add(&s, p, n); ag_sha256_end(&s, hex); }

static uint8_t *radio_file(uint32_t chip, uint32_t build, const char *version, size_t size, size_t *n) {
    *n = RADIO_IMAGE_AT + size;
    uint8_t *f = malloc(*n), *img = f + RADIO_IMAGE_AT;
    memset(f, 0xFF, RADIO_IMAGE_AT);
    for (size_t i = 0; i < size; i++) img[i] = (uint8_t)(rand() >> 7);
    img[0] = 0xE9;
    img[12] = (uint8_t)chip;
    img[13] = 0;
    radio_image_t h = { .size = (uint32_t)size, .chip = chip, .build = build };
    memcpy(h.magic, RADIO_MAGIC, 8);
    strcpy(h.version, version);
    mbedtls_sha256_context c;
    mbedtls_sha256_starts(&c, 0);
    mbedtls_sha256_update(&c, img, size);
    mbedtls_sha256_finish(&c, h.sha256);
    memcpy(f, &h, sizeof h);
    return f;
}

static uint8_t *device_file(const char *version, const char *board, size_t n) {
    uint8_t *f = malloc(n);
    for (size_t i = 0; i < n; i++) f[i] = (uint8_t)i;
    memset(f, 0, FW_HEAD);
    f[0] = 0xE9;
    f[12] = 18;
    f[17] = 0xFF;            // any revision up to 2.55
    memcpy(f + 32, "\x32\x54\xCD\xAB", 4);
    strcpy((char *)f + 48, version);
    strcpy((char *)f + 80, "segap");
    snprintf((char *)f + 288, FW_BOARD, FW_BOARD_MARK "%s", board);
    f[n - 1] = 0x5A;
    return f;
}

static segap_why_t why;
static segap_update_status_t status(void) { segap_update_status_t s; segap_update_status(&s); return s; }
// As the page sends it. piece 0: any sizes
static esp_err_t upload(const uint8_t *f, size_t n, size_t piece, bool known, const char *sum) {
    why.text[0] = 0;
    esp_err_t e = segap_update_begin(known ? n : 0, &why);
    for (size_t at = 0, k; at < n && e == ESP_OK; at += k) {
        k = piece ? piece : (size_t)(1 + rand() % 40000);
        if (k > n - at) k = n - at;
        e = segap_update_write(f + at, k, &why);
    }
    return e == ESP_OK ? segap_update_end(sum, &why) : e;
}
static bool stored(const uint8_t *f, size_t n) { return !memcmp(rf, f, n); }
static bool none_stored(void) { return memcmp(rf, RADIO_MAGIC, 8) != 0; }
// As segap_radio_check() judges it: a head, and the image's own SHA-256
static bool usable(void) {
    radio_image_t h;
    memcpy(&h, rf, sizeof h);
    if (memcmp(h.magic, RADIO_MAGIC, 8) || h.size < RADIO_IMAGE_MIN || h.size > RADIO_IMAGE_MAX) return false;
    uint8_t d[32];
    mbedtls_sha256_context c;
    mbedtls_sha256_starts(&c, 0);
    mbedtls_sha256_update(&c, rf + RADIO_IMAGE_AT, h.size);
    mbedtls_sha256_finish(&c, d);
    return !memcmp(d, h.sha256, 32);
}
#define REFUSED(call, part) do { esp_err_t e_ = (call); if (e_ == ESP_OK || !strstr(why.text, part)) { printf("line %d: %d '%s'\n", __LINE__, e_, why.text); assert(0); } } while (0)

static void test_radio_file(void) {
    size_t n, n2;
    char sum[65];
    uint8_t *f = radio_file(23, 1, "2.13.1", 90001, &n), *g = radio_file(23, 2, "2.13.1", 70000, &n2);
    steps = NO_CUT;
    memset(rf, 0, sizeof rf);               // nothing may count as erased that wasn't
    sum_of(f, n, sum);
    static const size_t pieces[] = { 1, 7, 8, 9, 71, 72, 73, 336, 1400, 4096, 16384, 50000, 0, 0, 0 };
    for (size_t i = 0; i < sizeof pieces / sizeof *pieces; i++) {
        assert(upload(i % 2 ? f : g, i % 2 ? n : n2, pieces[i], i % 3, i % 2 ? sum : NULL) == ESP_OK);
        segap_update_status_t s = status();
        assert(s.state == SEGAP_UPDATE_READY && s.what == SEGAP_FW_RADIO && s.build == (i % 2 ? 1 : 2) && !strcmp(s.version, "2.13.1") && s.done == s.size);
        assert(stored(i % 2 ? f : g, i % 2 ? n : n2) && usable());
    }
    assert(!app_boots && !app_open && !secrets[0][1][0]);       // no slot, no trial, no "upd.tried"

    // refused by its first 72 bytes: nothing is erased, what was stored stays
    int before = erases_radio;
    size_t k;
    uint8_t *x = radio_file(13, 1, "2.13.1", 70000, &k);
    REFUSED(upload(x, k, 0, true, NULL), "This file is for another radio chip (ESP32-C6, this device has an ESP32-C5)");
    strcpy(radio.chip, "esp32c6");
    REFUSED(upload(f, n, 0, true, NULL), "(ESP32-C5, this device has an ESP32-C6)");
    strcpy(radio.chip, "esp32c5");
    REFUSED(upload(f, n - 1, 0, true, NULL), "is damaged");
    REFUSED(upload(f, 71, 0, false, NULL), "not complete");
    REFUSED(upload(f, 5, 0, false, NULL), "not complete");
    radio.possible = false;
    REFUSED(upload(f, n, 0, true, NULL), "This device's radio can't be updated");
    assert(upload(f, n, 0, true, NULL) == ESP_ERR_NOT_SUPPORTED);
    radio.possible = true;
    for (int i = 0; i < 6; i++) {           // heads that are wrong in themselves
        memcpy(x, f, sizeof(radio_image_t));
        radio_image_t *h = (radio_image_t *)x;
        if (i == 0) h->size = RADIO_IMAGE_MIN - 1;
        if (i == 1) h->size = RADIO_IMAGE_MAX + 1;
        if (i == 2) h->build = 0;
        if (i == 3) h->build = 65536;
        if (i == 4) memset(h->version, 'a', sizeof h->version);
        if (i == 5) strcpy(h->version, "2\n1");
        REFUSED(upload(x, k, 0, false, NULL), "is damaged");
    }
    assert(erases_radio == before && usable());

    // damaged behind its head: no file is left
    x = realloc(x, n);
    memcpy(x, f, n);
    x[n - 5] ^= 1;
    REFUSED(upload(x, n, 0, true, NULL), "The file for the radio is damaged");
    assert(none_stored() && status().state == SEGAP_UPDATE_FAILED);
    REFUSED(upload(x, n, 0, true, sum), "SHA-256 is not the announced one");
    memcpy(x, f, n);
    x[RADIO_IMAGE_AT + 12] = 13;            // the image itself is another chip's, although the sum is right
    mbedtls_sha256_context c;
    mbedtls_sha256_starts(&c, 0);
    mbedtls_sha256_update(&c, x + RADIO_IMAGE_AT, n - RADIO_IMAGE_AT);
    mbedtls_sha256_finish(&c, ((radio_image_t *)x)->sha256);
    REFUSED(upload(x, n, 0, true, NULL), "is damaged");
    x = realloc(x, n + 100);                // longer than its head says
    memcpy(x, f, n);
    memset(x + n, 0, 100);
    REFUSED(upload(x, n + 100, 0, false, NULL), "larger than announced");
    REFUSED(upload(x, n + 100, 0, true, NULL), "is damaged");
    REFUSED(upload(f, n - 300, 0, false, NULL), "not complete");
    assert(none_stored());
    flash_broken = true;
    REFUSED(upload(f, n, 0, true, NULL), "can't be written");
    flash_broken = false;
    segap_update_begin(0, NULL);
    segap_update_write(f, 20000, NULL);
    segap_update_abort();
    assert(none_stored() && status().state == SEGAP_UPDATE_FAILED);
    assert(upload(f, n, 0, true, NULL) == ESP_OK && usable());

    // files from before the build number, by hand
    uint8_t *old = radio_file(23, RADIO_BUILD_NONE, "2.13.1", 70000, &k);
    assert(upload(old, k, 0, true, NULL) == ESP_OK && status().build == 0);

    // the largest one
    free(old);
    old = radio_file(23, 9, "2.14.0", RADIO_IMAGE_MAX, &k);
    assert(k == sizeof rf && upload(old, k, 0, true, NULL) == ESP_OK && stored(old, k) && usable());
    free(old); free(x); free(f); free(g);
}

static void test_power_cut(void) {
    size_t n, n2;
    uint8_t *f = radio_file(23, 1, "2.13.1", 90000, &n), *g = radio_file(23, 2, "2.13.1", 99000, &n2);
    int whole = 0, none = 0, cut;
    for (cut = 0; ; cut++) {
        steps = NO_CUT;
        assert(upload(f, n, 0, true, NULL) == ESP_OK && stored(f, n));
        steps = cut;
        upload(g, n2, 9000, true, NULL);
        bool ended = steps >= 0;            // it ran through before the power went
        radio_image_t h;
        memcpy(&h, rf, sizeof h);
        // what the next start finds: nothing, or a head whose SHA-256 is wrong, or the whole new file. Never a mixture that passes
        if (usable()) { assert(stored(g, n2) && h.build == 2); whole++; } else none++;
        if (cut == 0) assert(!usable());
        steps = NO_CUT;
        assert(upload(g, n2, 0, true, NULL) == ESP_OK && stored(g, n2));       // and it can be repeated
        if (ended) break;
    }
    assert(cut > 20 && none >= cut - 1 && whole == 1);
    free(f); free(g);
}

static void test_device_file(void) {
    size_t n = 300000, rn;
    char sum[65];
    uint8_t *f = device_file("0.4.1-1", "osptek-p4c5-rev1", n), *r = radio_file(23, 1, "2.13.1", 70000, &rn);
    sum_of(f, n, sum);
    static const size_t pieces[] = { 1000, 1, 8, 335, 336, 337, 16384, 0, 0 };
    for (size_t i = 0; i < sizeof pieces / sizeof *pieces; i++) {
        size_t m = pieces[i] == 1 ? 2000 : n;
        uint8_t last = f[m - 1];
        f[m - 1] = 0x5A;
        app_boots = false;
        assert(upload(f, m, pieces[i], i % 2, NULL) == ESP_OK && app_boots && app_n == m && !memcmp(app, f, m));
        f[m - 1] = last;
        segap_update_status_t s = status();
        assert(s.state == SEGAP_UPDATE_READY && s.what == SEGAP_FW_DEVICE && !strcmp(s.version, "0.4.1-1") && !s.build && strstr(secrets[0][1], " 1 0"));
    }
    // another board, the other revision, junk, an image for the radio without its head
    app_boots = false;
    uint8_t *o = device_file("0.4.1-1", "osptek-p4c5-rev3", n);
    REFUSED(upload(o, n, 0, true, NULL), "another board");
    free(o);
    o = device_file("0.4.1-1", "firebeetle2-p4-rev1", n);
    REFUSED(upload(o, n, 0, true, NULL), "another board");
    free(o);
    REFUSED(upload(r + RADIO_IMAGE_AT, rn - RADIO_IMAGE_AT, 0, true, NULL), "isn't a firmware image");
    REFUSED(upload((const uint8_t *)"SGRADIO", 7, 0, true, NULL), "not complete");
    REFUSED(upload((const uint8_t *)"<!doctype html>", 15, 0, true, NULL), "not complete");
    assert(!app_boots && !app_open);

    // from memory: each call takes only its own kind
    steps = NO_CUT;
    char rs[65];
    sum_of(r, rn, rs);
    REFUSED(segap_update_image(r, rn, rs, 0, &why), "This is a file for the radio");
    REFUSED(segap_update_radio(f, n, sum, &why), "This isn't a file for the radio");
    REFUSED(segap_update_radio(r, rn, sum, &why), "SHA-256");
    REFUSED(segap_update_radio(r, rn, "12", &why), "SHA-256");
    assert(!restarted[0]);
    assert(upload(r, rn, 0, true, NULL) == ESP_OK && tries_again);      // by hand: three tries more for a file that was given up
    tries_again = 0;
    assert(segap_update_radio(r, rn, rs, &why) == ESP_OK && stored(r, rn) && !strcmp(restarted, "firmware for the radio") && !tries_again);
    restarted[0] = 0;
    assert(segap_update_image(f, n, sum, 0, &why) == ESP_OK && app_boots && !strcmp(restarted, "firmware update"));
    restarted[0] = 0;

    // while a firmware is on trial neither
    st.trial = true;
    REFUSED(upload(r, rn, 0, true, NULL), "not confirmed yet");
    REFUSED(segap_update_radio(r, rn, rs, &why), "not confirmed yet");
    REFUSED(segap_update_fetch_radio("https://x/y", 1, rs, &why), "not confirmed yet");
    st.trial = false;

    // over HTTPS
    net = (typeof(net)){ .data = r, .n = rn, .hops = 2, .code = 200 };
    assert(segap_update_fetch_radio("https://x/y", 1, rs, &why) == ESP_OK && status().state == SEGAP_UPDATE_LOADING && status().what == SEGAP_FW_RADIO);
    REFUSED(segap_update_begin(0, &why), "under way");
    task_fn(task_arg);
    assert(status().state == SEGAP_UPDATE_READY && usable() && !strcmp(restarted, "firmware for the radio"));
    restarted[0] = 0;
    assert(segap_update_fetch_radio("https://x/y", 2, rs, &why) == ESP_OK);     // the release's name says another build
    task_fn(task_arg);
    assert(status().state == SEGAP_UPDATE_FAILED && strstr(status().message, "another firmware than the one asked for") && !restarted[0] && usable());
    net.breaks = 50000;
    assert(segap_update_fetch_radio("https://x/y", 1, rs, &why) == ESP_OK);
    task_fn(task_arg);
    assert(strstr(status().message, "broke off") && none_stored() && !restarted[0]);
    net = (typeof(net)){ .data = f, .n = n, .no_length = true, .code = 200 };
    assert(segap_update_fetch("https://x/y", "0.4.1-1", sum, &why) == ESP_OK);
    task_fn(task_arg);
    assert(status().state == SEGAP_UPDATE_READY && app_n == n && !strcmp(restarted, "firmware update"));
    assert(strstr(secrets[0][1], " 1 0"));              // no server: its trial waits for the internet, and not for a server that never comes
    restarted[0] = 0;
    segap_secret_set(SEGAP_SECRET_SERVER, "token");
    assert(segap_update_fetch("https://x/y", "0.4.1-1", sum, &why) == ESP_OK);
    task_fn(task_arg);
    assert(strstr(secrets[0][1], " 1s 0"));
    segap_secret_set(SEGAP_SECRET_SERVER, NULL);
    restarted[0] = 0;
    assert(segap_update_fetch("https://x/y", "0.4.2-1", sum, &why) == ESP_OK);
    task_fn(task_arg);
    assert(strstr(status().message, "another version") && !restarted[0]);
    net.code = 404;
    assert(segap_update_fetch("https://x/y", "0.4.1-1", sum, &why) == ESP_OK);
    task_fn(task_arg);
    assert(strstr(status().message, "answered 404"));
    assert(segap_update_fetch_radio("http://x/y", 1, rs, &why) == ESP_ERR_INVALID_ARG);

    // anything at all
    uint8_t *j = malloc(70000);
    for (int i = 0; i < 1000; i++) {
        size_t m = rand() % (i % 50 ? 600 : 70000);
        for (size_t at = 0; at < m; at++) j[at] = (uint8_t)rand();
        if (i % 2) memcpy(j, r, m < 72 ? m : (size_t)(rand() % 72));
        assert(upload(j, m, 0, rand() % 2, NULL) != ESP_OK && !app_open && status().state == SEGAP_UPDATE_FAILED);
    }
    free(j); free(f); free(r);
}

// ---------------------------------------------------------------- the trial

typedef struct { guard_verdict_t v; int at_s; } end_t;
// online from on_s, the server from server_s (-1 = never), both gone again after gone_s (0 = never)
static end_t run(guard_trial_t t, int on_s, int server_s, int gone_s, int until_s) {
    int64_t since = 0;
    for (int ms = 0; ms <= until_s * 1000; ms += 1000) {
        int s = ms / 1000;
        bool gone = gone_s && s >= gone_s;
        t.online = on_s >= 0 && s >= on_s && !gone;
        t.connected = server_s >= 0 && s >= server_s && !gone;
        guard_verdict_t v = guard_trial(&t, &since, ms);
        if (v != TRIAL_GOES_ON) return (end_t){ v, s };
    }
    return (end_t){ TRIAL_GOES_ON, until_s };
}
static void is(end_t e, guard_verdict_t v, int at_s) { if (e.v != v || e.at_s != at_s) { printf("verdict %d at %d s, expected %d at %d s\n", e.v, e.at_s, v, at_s); assert(0); } }

int main(void) {
    const int day = 86400;
    guard_trial_t enrolled = { .enrolled = true, .was_online = true }, alone = { .was_online = true }, offline = { 0 };
    // enrolled: only the server counts, whoever installed the image, and also when the board was offline before or the mark is missing
    is(run(enrolled, 10, 30, 0, day), TRIAL_KEEP, 90);
    is(run(enrolled, 10, -1, 0, day), TRIAL_BACK, 900);
    is(run(enrolled, -1, -1, 0, day), TRIAL_BACK, 900);
    is(run((guard_trial_t){ .enrolled = true }, 10, -1, 0, day), TRIAL_BACK, 900);
    // the server came late: it gets its minute
    is(run(enrolled, 10, 880, 0, day), TRIAL_KEEP, 940);
    is(run(enrolled, 10, 880, 930, day), TRIAL_BACK, 930);
    is(run(enrolled, 10, 30, 80, day), TRIAL_BACK, 900);            // 50 s are not enough
    // not enrolled: the internet; a board that was offline before proves itself by running
    is(run(alone, 20, -1, 0, day), TRIAL_KEEP, 80);
    is(run(alone, -1, -1, 0, day), TRIAL_BACK, 900);
    is(run(offline, -1, -1, 0, day), TRIAL_KEEP, 300);
    is(run(offline, 10, -1, 0, day), TRIAL_KEEP, 70);
    // held: nothing but somebody's word ends it, until its time is over
    enrolled.hold_s = 3600;
    is(run(enrolled, 10, 30, 0, day), TRIAL_BACK, 3600);
    enrolled.hold_s = 600;
    is(run(enrolled, 10, 30, 0, day), TRIAL_BACK, 600);
    // the project decides
    alone.manual = true;
    is(run(alone, 20, 30, 0, day), TRIAL_GOES_ON, day);
    // the timer behind it all: never before the rules above have had their time
    assert(guard_trial_end_s(0) == 1320 && guard_trial_end_s(600) == 1320 && guard_trial_end_s(3600) == 3720);
    segap_update_start();
    assert(work && up.radio && !st.trial && !status().crashed[0]);
    strcpy(gave_up, ident.version);             // it runs again: no news
    read_crashed();
    assert(!status().crashed[0]);
    strcpy(gave_up, "0.4.1-1");
    read_crashed();
    assert(!strcmp(status().crashed, "0.4.1-1"));
    test_radio_file();
    test_power_cut();
    test_device_file();
    puts("update: all good");
}
