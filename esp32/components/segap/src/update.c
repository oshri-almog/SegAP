// The board's own firmware: writing a new one, its trial after the restart, and going back.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "core_int.h"
#include "esp_app_desc.h"
#include "esp_chip_info.h"
#include "esp_crt_bundle.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_ota_ops.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "fw_image.h"
#include "fw_slots.h"
#include "mbedtls/sha256.h"
#include "text.h"

// secret store, "ota_1 1s 600": the slot of an image that was written; whether the board was online then, "s" = by the server; hold_s
#define TRIED "upd.tried"
#define PIECE 16384                     // per turn in sg_flash
#define HOLD_MAX_S 3600
#define ABANDONED_MS 60000              // an upload without a new piece for that long doesn't block the next one

// ESP-IDF's linker script puts this right behind the application description: fw_image.h
#if CONFIG_ESP32P4_SELECTS_REV_LESS_V3
#define BUILT_FOR CONFIG_SEGAP_BOARD "-rev1"
#else
#define BUILT_FOR CONFIG_SEGAP_BOARD "-rev3"
#endif
static const __attribute__((used, section(".rodata_custom_desc"))) char built_for[FW_BOARD] = FW_BOARD_MARK BUILT_FOR;

static SemaphoreHandle_t lock;          // short: st
static SemaphoreHandle_t work;          // one call of begin, write, end, abort at a time
static segap_update_status_t st;
static guard_trial_t trial;             // of the running firmware
static bool way_back;                   // the other slot holds a firmware that could run
static bool restarting;                 // the trial is over; only the task segap

static struct {
    const esp_partition_t *part;
    esp_ota_handle_t handle;
    bool open, by_server;
    uint32_t hold_s;
    uint8_t head[FW_HEAD];
    size_t head_len;
    mbedtls_sha256_context sha;
    int64_t last_ms;
    unsigned session;                   // counts the updates: a download that was stopped must not write into the next one
} up;

typedef struct { const void *data; size_t len; } piece_t;

static void set(segap_update_state_t state, const char *message) {
    char version[21];
    xSemaphoreTake(lock, portMAX_DELAY);
    st.state = state;
    strlcpy(st.message, message ? message : "", sizeof st.message);
    strcpy(version, st.version);
    xSemaphoreGive(lock);
    segap_emit(SEGAP_EVENT_UPDATE, version, 0, true);
}

void segap_update_status(segap_update_status_t *out) {
    memset(out, 0, sizeof *out);
    if (!lock) return;
    xSemaphoreTake(lock, portMAX_DELAY);
    *out = st;
    xSemaphoreGive(lock);
}

// ---------------------------------------------------------------- writing; the f_ functions run in sg_flash

static esp_err_t f_begin(void *arg) { return fw_slots_begin(up.part, &up.handle); }
static esp_err_t f_write(void *arg) { const piece_t *p = arg; return esp_ota_write(up.handle, p->data, p->len); }
static esp_err_t f_abort(void *arg) { return esp_ota_abort(up.handle); }
static esp_err_t f_end(void *arg) {
    esp_err_t e = esp_ota_end(up.handle);       // reads all of it back and checks its hash
    return e == ESP_OK ? esp_ota_set_boot_partition(up.part) : e;
}

static void close_up(void) {
    if (up.open) segap_flash_run(f_abort, NULL);
    up.open = false;
    mbedtls_sha256_free(&up.sha);
}

// Ends the update with a reason. `work` held.
static esp_err_t failed(segap_why_t *why, esp_err_t e, const char *text) {
    close_up();
    set(SEGAP_UPDATE_FAILED, text);
    segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "firmware update failed: %s (%s)", text, esp_err_to_name(e));
    return segap_fail(why, e, "%s", text);
}

static bool loading(void) {
    segap_update_status_t s;
    segap_update_status(&s);
    return s.state == SEGAP_UPDATE_LOADING;
}

// `work` held.
static esp_err_t begin(uint32_t size, const char *version, segap_why_t *why) {
    segap_update_status_t s;
    segap_update_status(&s);
    if (s.trial) return segap_fail(why, ESP_ERR_INVALID_STATE, "The running firmware is new and not confirmed yet");
    if (s.state == SEGAP_UPDATE_LOADING && core_ms() - up.last_ms < ABANDONED_MS) return segap_fail(why, ESP_ERR_INVALID_STATE, "Another update is under way");
    if (!up.part) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This device has no second place for a firmware");
    if (size > up.part->size) return segap_fail(why, ESP_ERR_INVALID_ARG, "The file is too large for this device");
    if (s.state == SEGAP_UPDATE_LOADING) close_up();
    up.session++;
    up.by_server = false;
    up.hold_s = 0;
    up.head_len = 0;
    up.last_ms = core_ms();
    mbedtls_sha256_init(&up.sha);
    mbedtls_sha256_starts(&up.sha, 0);
    xSemaphoreTake(lock, portMAX_DELAY);
    st.done = 0;
    st.size = size;
    strlcpy(st.version, version ? version : "", sizeof st.version);
    xSemaphoreGive(lock);
    set(SEGAP_UPDATE_LOADING, NULL);
    return ESP_OK;
}

static esp_err_t write_flash(const uint8_t *data, size_t len) {
    while (len) {
        piece_t p = { data, len < PIECE ? len : PIECE };
        esp_err_t e = segap_flash_run(f_write, &p);
        if (e != ESP_OK) return e;
        data += p.len;
        len -= p.len;
        vTaskDelay(pdMS_TO_TICKS(5));       // both cores stand still while flash is written: let the rest of the firmware have its turn
    }
    return ESP_OK;
}

// The first bytes tell what the file is; nothing is erased before they are right.
static esp_err_t check_head(segap_why_t *why) {
    esp_chip_info_t chip;
    esp_chip_info(&chip);
    fw_want_t want = { .chip = CONFIG_IDF_FIRMWARE_CHIP_ID, .revision = chip.revision, .project = esp_app_get_description()->project_name,
                      .board = built_for + sizeof FW_BOARD_MARK - 1 };
    char version[21];
    const char *bad = fw_image_problem(up.head, &want, version);
    if (bad) return failed(why, ESP_ERR_INVALID_ARG, bad);
    segap_update_status_t s;
    segap_update_status(&s);
    if (*version && *s.version && strcmp(version, s.version)) return failed(why, ESP_ERR_INVALID_ARG, "The file holds another version than the one asked for");
    if (*version) {
        xSemaphoreTake(lock, portMAX_DELAY);
        strcpy(st.version, version);
        xSemaphoreGive(lock);
    }
    segap_secret_set(TRIED, NULL);
    esp_err_t e = segap_flash_run(f_begin, NULL);
    if (e != ESP_OK) return failed(why, ESP_FAIL, "The flash can't be written");
    up.open = true;
    return write_flash(up.head, FW_HEAD) == ESP_OK ? ESP_OK : failed(why, ESP_FAIL, "The flash can't be written");
}

// `work` held.
static esp_err_t write_piece(const uint8_t *data, size_t len, segap_why_t *why) {
    if (!loading()) return segap_fail(why, ESP_ERR_INVALID_STATE, "No update is under way");
    up.last_ms = core_ms();
    segap_update_status_t s;
    segap_update_status(&s);
    if (s.done + len > (s.size ? s.size : up.part->size)) return failed(why, ESP_ERR_INVALID_ARG, "The file is larger than announced");
    mbedtls_sha256_update(&up.sha, data, len);
    size_t total = len;
    if (up.head_len < FW_HEAD) {
        size_t n = FW_HEAD - up.head_len < len ? FW_HEAD - up.head_len : len;
        memcpy(up.head + up.head_len, data, n);
        up.head_len += n;
        data += n;
        len -= n;
        esp_err_t e = up.head_len == FW_HEAD ? check_head(why) : ESP_OK;
        if (e != ESP_OK) return e;
    }
    if (len && write_flash(data, len) != ESP_OK) return failed(why, ESP_FAIL, "The flash can't be written");
    xSemaphoreTake(lock, portMAX_DELAY);
    st.done += total;
    xSemaphoreGive(lock);
    return ESP_OK;
}

static bool hash_ok(const char *want) {
    uint8_t h[32];
    char text[65];
    mbedtls_sha256_finish(&up.sha, h);
    for (int i = 0; i < 32; i++) sprintf(text + 2 * i, "%02x", h[i]);
    return !want || !strcasecmp(want, text);
}

// `work` held.
static esp_err_t end(const char *sha256, segap_why_t *why) {
    if (!loading()) return segap_fail(why, ESP_ERR_INVALID_STATE, "No update is under way");
    segap_update_status_t s;
    segap_update_status(&s);
    if (!up.open || (s.size && s.done != s.size)) return failed(why, ESP_ERR_INVALID_ARG, "The file is not complete");
    if (!hash_ok(sha256)) return failed(why, ESP_ERR_INVALID_ARG, "The file is damaged: its SHA-256 is not the announced one");
    up.open = false;                            // esp_ota_end releases it in any case
    esp_err_t e = segap_flash_run(f_end, NULL);
    if (e != ESP_OK) return failed(why, e == ESP_ERR_OTA_VALIDATE_FAILED ? ESP_ERR_INVALID_ARG : ESP_FAIL, "The firmware image is damaged");
    close_up();
    char tried[40];
    snprintf(tried, sizeof tried, "%s %d%s %lu", up.part->label, core_online(), up.by_server ? "s" : "", (unsigned long)up.hold_s);
    segap_secret_set(TRIED, tried);
    set(SEGAP_UPDATE_READY, NULL);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_CORE, "firmware %s is written and starts with the next restart", s.version);
    return ESP_OK;
}

#define LOCKED(call) do { \
    if (!work) return segap_fail(why, ESP_ERR_INVALID_STATE, "The device is still starting"); \
    xSemaphoreTake(work, portMAX_DELAY); \
    esp_err_t e_ = call; \
    xSemaphoreGive(work); \
    return e_; } while (0)

esp_err_t segap_update_begin(uint32_t size, segap_why_t *why) { LOCKED(begin(size, NULL, why)); }
esp_err_t segap_update_write(const void *data, size_t len, segap_why_t *why) { LOCKED(write_piece(data, len, why)); }
esp_err_t segap_update_end(const char *sha256, segap_why_t *why) { LOCKED(end(sha256, why)); }
void segap_update_abort(void) {
    if (!work) return;
    xSemaphoreTake(work, portMAX_DELAY);
    if (loading()) {
        close_up();
        set(SEGAP_UPDATE_FAILED, "The update was stopped");
    }
    xSemaphoreGive(work);
}

// `work` held.
static esp_err_t from_memory(const uint8_t *image, size_t size, const char *sha256, uint32_t hold_s, segap_why_t *why) {
    esp_err_t e = begin(size, NULL, why);
    if (e != ESP_OK) return e;
    up.by_server = true;
    up.hold_s = hold_s;
    for (size_t at = 0; at < size && e == ESP_OK; at += PIECE) e = write_piece(image + at, size - at < PIECE ? size - at : PIECE, why);
    return e == ESP_OK ? end(sha256, why) : e;
}

static bool sha_text_ok(const char *s) { return s && strlen(s) == 64 && strspn(s, "0123456789abcdefABCDEF") == 64; }

static esp_err_t install(const void *image, size_t size, const char *sha256, uint32_t hold_s, segap_why_t *why) {
    LOCKED(from_memory(image, size, sha256, hold_s, why));
}

esp_err_t segap_update_image(const void *image, size_t size, const char *sha256, uint32_t hold_s, segap_why_t *why) {
    if (!image || size < FW_HEAD || !sha_text_ok(sha256)) return segap_fail(why, ESP_ERR_INVALID_ARG, "The image needs its SHA-256");
    if (hold_s > HOLD_MAX_S) return segap_fail(why, ESP_ERR_INVALID_ARG, "The trial can be held for at most %d minutes", HOLD_MAX_S / 60);
    esp_err_t e = install(image, size, sha256, hold_s, why);
    if (e == ESP_OK) segap_restart("firmware update", 1500);
    return e;
}

// ---------------------------------------------------------------- loading over HTTPS

typedef struct { char *url, sha256[65]; unsigned session; } fetch_t;

// A piece of the download; n 0 = it is complete.
static esp_err_t fetched(const fetch_t *f, const void *data, size_t n, segap_why_t *why) {
    xSemaphoreTake(work, portMAX_DELAY);
    esp_err_t e = f->session != up.session ? segap_fail(why, ESP_ERR_INVALID_STATE, "The update was stopped")
        : n ? write_piece(data, n, why) : end(f->sha256, why);
    xSemaphoreGive(work);
    return e;
}

// Opens the address and follows redirects, over HTTPS only. The length, 0 = unknown; negative: failed.
static int64_t open_url(esp_http_client_handle_t c, segap_why_t *why) {
    for (int hop = 0; hop < 6; hop++) {
        esp_err_t e = esp_http_client_open(c, 0);
        if (e != ESP_OK) { segap_fail(why, e, "The download's server can't be reached"); return -1; }
        int64_t len = esp_http_client_fetch_headers(c);
        int code = esp_http_client_get_status_code(c);
        if (code == 200) return len > 0 ? len : 0;
        if (code != 301 && code != 302 && code != 303 && code != 307 && code != 308) {
            segap_fail(why, ESP_FAIL, "The download's server answered %d", code);
            return -1;
        }
        if (esp_http_client_set_redirection(c) != ESP_OK) break;     // refuses everything but https
        esp_http_client_close(c);
    }
    segap_fail(why, ESP_FAIL, "The download leads nowhere");
    return -1;
}

static esp_err_t load(const fetch_t *f, segap_why_t *why) {
    esp_http_client_config_t cfg = { .url = f->url, .crt_bundle_attach = esp_crt_bundle_attach, .timeout_ms = 20000, .buffer_size = 4096,
                                     .buffer_size_tx = 4096, .disable_auto_redirect = true, .user_agent = "SegAP" };
    esp_http_client_handle_t c = esp_http_client_init(&cfg);
    char *buf = core_psram(PIECE);
    esp_err_t e = ESP_ERR_NO_MEM;
    int64_t size = c && buf ? open_url(c, why) : -1;
    if (size > (int64_t)up.part->size) e = segap_fail(why, ESP_ERR_INVALID_ARG, "The file is too large for this device");
    else if (size >= 0) {
        xSemaphoreTake(lock, portMAX_DELAY);
        st.size = size;
        xSemaphoreGive(lock);
        for (int n;;) {
            n = esp_http_client_read(c, buf, PIECE);
            if (n < 0 || (n == 0 && !esp_http_client_is_complete_data_received(c))) { e = segap_fail(why, ESP_ERR_TIMEOUT, "The download broke off"); break; }
            e = fetched(f, buf, n, why);
            if (e != ESP_OK || !n) break;
        }
    } else if (c && buf) e = ESP_FAIL;
    if (c) esp_http_client_cleanup(c);
    free(buf);
    return e;
}

static void fetch_task(void *arg) {
    fetch_t *f = arg;
    segap_why_t why = { "There is not enough memory for the download" };
    esp_err_t e = load(f, &why);
    if (e == ESP_OK) segap_restart("firmware update", 1500);
    else {
        xSemaphoreTake(work, portMAX_DELAY);
        if (loading() && f->session == up.session) failed(NULL, e, why.text);      // else write or end said it already
        xSemaphoreGive(work);
    }
    free(f->url);
    free(f);
    vTaskDeleteWithCaps(NULL);
}

esp_err_t segap_update_fetch(const char *url, const char *version, const char *sha256, segap_why_t *why) {
    if (!url || strncasecmp(url, "https://", 8) || strlen(url) > 1024) return segap_fail(why, ESP_ERR_INVALID_ARG, "The download needs an https address");
    if (!sha_text_ok(sha256)) return segap_fail(why, ESP_ERR_INVALID_ARG, "The download needs its SHA-256");
    if (version && *version && !sg_version_ok(version)) return segap_fail(why, ESP_ERR_INVALID_ARG, "The version must look like 1.2.3-4");
    if (!work || xSemaphoreTake(work, 0) != pdTRUE) return segap_fail(why, ESP_ERR_INVALID_STATE, "Another update is under way");
    fetch_t *f = calloc(1, sizeof *f);
    char *copy = strdup(url);
    esp_err_t e = f && copy ? begin(0, version, why) : segap_fail(why, ESP_ERR_NO_MEM, "Out of memory");
    if (e == ESP_OK) {
        f->url = copy;
        strcpy(f->sha256, sha256);
        f->session = up.session;
        up.by_server = true;
        // PSRAM will do for the stack: segap_update_write hands the flash work to sg_flash
        if (core_task(fetch_task, "sg_fetch", 10240, f, 4, false, NULL) != ESP_OK) e = failed(why, ESP_ERR_NO_MEM, "Out of memory");
    }
    xSemaphoreGive(work);
    if (e != ESP_OK) { free(copy); free(f); }
    return e;
}

// ---------------------------------------------------------------- after the restart

static esp_err_t f_state(void *arg) {
    esp_ota_img_states_t s;
    *(bool *)arg = esp_ota_get_state_partition(esp_ota_get_running_partition(), &s) == ESP_OK && s == ESP_OTA_IMG_PENDING_VERIFY;
    return ESP_OK;
}
static esp_err_t f_other_version(void *arg) {
    esp_app_desc_t d;
    esp_err_t e = esp_ota_get_partition_description(up.part, &d);
    if (e == ESP_OK) snprintf(arg, 21, "%.20s", d.version);
    return e;
}
static esp_err_t f_confirm(void *arg) { return esp_ota_mark_app_valid_cancel_rollback(); }
static esp_err_t f_way_back(void *arg) { return esp_ota_check_rollback_is_possible() ? ESP_OK : ESP_ERR_NOT_FOUND; }
static esp_err_t f_back(void *arg) { return esp_ota_mark_app_invalid_rollback(); }

static void read_tried(void) {
    char tried[40], slot[17] = "", online[4] = "";
    unsigned long hold = 0;
    trial.was_online = true;
    if (segap_secret_get(TRIED, tried, sizeof tried) != ESP_OK) return;
    sscanf(tried, "%16s %3s %lu", slot, online, &hold);
    bool by_server = strchr(online, 's') != NULL;
    trial.was_online = by_server || online[0] == '1';
    trial.enrolled |= by_server;
    trial.hold_s = hold > HOLD_MAX_S ? HOLD_MAX_S : hold;
    if (strcmp(slot, esp_ota_get_running_partition()->label)) {     // it was written, but the other one runs
        if (up.part) segap_flash_run(f_other_version, st.rolled_back);
        if (!st.rolled_back[0]) strcpy(st.rolled_back, "unknown");
        segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "firmware %s did not prove itself: the one before it runs again", st.rolled_back);
    }
    if (!st.trial) segap_secret_set(TRIED, NULL);
    else st.hold_s = trial.hold_s;
}

static bool enrolled_now(void) {
    char token[256];
    bool yes = segap_secret_get(SEGAP_SECRET_SERVER, token, sizeof token) != ESP_ERR_NOT_FOUND;     // unreadable: assume it
    sg_wipe(token, sizeof token);
    return yes;
}

void segap_update_start(void) {
    lock = xSemaphoreCreateMutex();
    SemaphoreHandle_t w = xSemaphoreCreateMutex();
    if (!lock || !w) return;
    up.part = esp_ota_get_next_update_partition(NULL);
    segap_flash_run(f_state, &st.trial);
    trial.manual = segap_ident()->flags & SEGAP_FLAG_MANUAL_CONFIRM;
    trial.enrolled = enrolled_now();
    read_tried();
    if (st.trial) {
        if (trial.hold_s) segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "this firmware is new: it goes back in %lu minutes unless the server keeps it", (unsigned long)(trial.hold_s / 60));
        else segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "this firmware is new: it counts after %d s %s", TRIAL_PROVEN_S, trial.enrolled ? "with the server" : "online");
        // The last net, should this board's tasks hang: a restart brings the old one back. Without an old one it would only go in circles.
        way_back = segap_flash_run(f_way_back, NULL) == ESP_OK;
        if (way_back) core_supervisor_trial(guard_trial_end_s(trial.hold_s));
    }
    work = w;
}

esp_err_t segap_confirm_update(void) {
    segap_update_status_t s;
    segap_update_status(&s);
    if (!s.trial) return ESP_OK;
    esp_err_t e = segap_flash_run(f_confirm, NULL);
    if (e != ESP_OK) return e;
    core_supervisor_trial(0);
    core_guard_confirmed();
    segap_secret_set(TRIED, NULL);
    xSemaphoreTake(lock, portMAX_DELAY);
    st.trial = false;
    xSemaphoreGive(lock);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_CORE, "the new firmware is confirmed");
    segap_emit(SEGAP_EVENT_UPDATE, segap_ident()->version, 0, true);
    return ESP_OK;
}

bool core_update_busy(void) {
    segap_update_status_t s;
    segap_update_status(&s);
    return s.trial || s.state == SEGAP_UPDATE_LOADING || s.state == SEGAP_UPDATE_READY;
}

static esp_err_t back(segap_why_t *why) {
    if (loading()) return segap_fail(why, ESP_ERR_INVALID_STATE, "Another update is under way");
    if (segap_flash_run(f_way_back, NULL) != ESP_OK) return segap_fail(why, ESP_ERR_NOT_FOUND, "There is no other firmware on this device that could run");
    esp_err_t e = segap_flash_run(f_back, NULL);
    if (e != ESP_OK) return segap_fail(why, ESP_FAIL, "The firmware can't be changed: %s", esp_err_to_name(e));
    segap_secret_set(TRIED, NULL);              // it didn't fail: somebody wanted this
    segap_restart("back to the firmware before this one", 1500);
    return ESP_OK;
}

esp_err_t segap_update_back(segap_why_t *why) { LOCKED(back(why)); }

void segap_update_tick(void) {
    static int64_t since;
    segap_update_status_t s;
    segap_agent_status_t a;
    segap_update_status(&s);
    if (!s.trial || restarting) return;
    segap_agent_status(&a);
    trial.enrolled = a.state != SEGAP_AGENT_REMOVED && (trial.enrolled || a.enrolled);      // removed: that server can't confirm anything any more
    trial.online = core_online();
    trial.connected = core_connected();
    guard_verdict_t v = guard_trial(&trial, &since, core_ms());
    if (v == TRIAL_KEEP) segap_confirm_update();
    if (v != TRIAL_BACK || !way_back) return;
    segap_log(ESP_LOG_ERROR, SEGAP_LOG_CORE, "%s: back to the firmware before this one",
              trial.hold_s ? "nobody kept the new firmware" : trial.enrolled ? "the server was not reached for a minute since the firmware update" : "not online since the firmware update");
    restarting = true;
    segap_restart("the new firmware did not prove itself", 500);        // not confirmed: the boot loader starts the other one
}
