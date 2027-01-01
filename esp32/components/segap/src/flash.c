// The task that writes flash for everybody, and the secrets in NVS.
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include "core_int.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "freertos/idf_additions.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "text.h"

#define SPACE "segap"               // NVS namespace
#define ASKED "reset"               // "1": wipe everything at the next start; "2": that was tried once already
#define MORE "reset.more"           // what segap_on_reset() named, one per line: at the next start nobody has registered yet

typedef struct {
    esp_err_t (*fn)(void *);
    void *arg;
    esp_err_t result;
    SemaphoreHandle_t done;
} job_t;

static QueueHandle_t jobs;
static TaskHandle_t flash_task;

void *core_psram(size_t n) {
    void *p = heap_caps_malloc(n, MALLOC_CAP_SPIRAM);
    return p ? p : malloc(n);
}

int64_t core_ms(void) { return esp_timer_get_time() / 1000; }

esp_err_t core_task(TaskFunction_t fn, const char *name, uint32_t stack, void *arg, int prio, bool internal, TaskHandle_t *out) {
    uint32_t caps = internal ? MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT : MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT;
    return xTaskCreateWithCaps(fn, name, stack, arg, prio, out, caps) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}

static void flash_loop(void *arg) {
    for (job_t *j;;) {
        if (xQueueReceive(jobs, &j, portMAX_DELAY) != pdTRUE) continue;
        j->result = j->fn(j->arg);
        xSemaphoreGive(j->done);    // j is gone after this
    }
}

static esp_err_t without_arg(void *arg) { return ((esp_err_t (*)(void))arg)(); }

esp_err_t core_flash_try(esp_err_t (*fn)(void), uint32_t timeout_ms) {
    static StaticSemaphore_t mem;           // static: the job may outlive this call
    static job_t j, *p = &j;
    if (!flash_task || j.fn) return ESP_ERR_INVALID_STATE;
    j = (job_t){ .fn = without_arg, .arg = (void *)fn, .done = xSemaphoreCreateBinaryStatic(&mem) };
    if (xQueueSend(jobs, &p, pdMS_TO_TICKS(timeout_ms)) != pdTRUE || xSemaphoreTake(j.done, pdMS_TO_TICKS(timeout_ms)) != pdTRUE) return ESP_ERR_TIMEOUT;
    return j.result;
}

esp_err_t segap_flash_run(esp_err_t (*fn)(void *arg), void *arg) {
    if (!flash_task) return ESP_ERR_INVALID_STATE;
    if (xTaskGetCurrentTaskHandle() == flash_task) return fn(arg);
    StaticSemaphore_t mem;
    job_t j = { .fn = fn, .arg = arg, .done = xSemaphoreCreateBinaryStatic(&mem) }, *p = &j;
    xQueueSend(jobs, &p, portMAX_DELAY);
    xSemaphoreTake(j.done, portMAX_DELAY);
    vSemaphoreDelete(j.done);
    return j.result;
}

static esp_err_t nvs_begin(void) {
    esp_err_t e = nvs_flash_init();
    if (e != ESP_ERR_NVS_NO_FREE_PAGES && e != ESP_ERR_NVS_NEW_VERSION_FOUND) return e;
    segap_log(ESP_LOG_ERROR, SEGAP_LOG_CORE, "the storage for keys can't be read (%s): it is cleared, the device must be enrolled again", esp_err_to_name(e));
    e = nvs_flash_erase();
    return e == ESP_OK ? nvs_flash_init() : e;
}

esp_err_t core_flash_start(void) {
    jobs = xQueueCreate(8, sizeof(job_t *));
    TaskHandle_t t;
    if (!jobs || core_task(flash_loop, "sg_flash", 6144, NULL, 6, true, &t) != ESP_OK) return ESP_ERR_NO_MEM;
    flash_task = t;
    return nvs_begin();
}

// ---------------------------------------------------------------- secrets

typedef struct { const char *name, *value; char *buf; size_t size; } secret_t;

static esp_err_t secret_write(void *arg) {
    const secret_t *s = arg;
    nvs_handle_t h;
    esp_err_t e = nvs_open(SPACE, NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    if (s->value && *s->value) e = nvs_set_str(h, s->name, s->value);
    else if ((e = nvs_erase_key(h, s->name)) == ESP_ERR_NVS_NOT_FOUND) e = ESP_OK;
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    return e;
}

static esp_err_t secret_read(void *arg) {
    secret_t *s = arg;
    nvs_handle_t h;
    esp_err_t e = nvs_open(SPACE, NVS_READONLY, &h);
    if (e == ESP_OK) {
        e = nvs_get_str(h, s->name, s->buf, &s->size);
        nvs_close(h);
    }
    if (e != ESP_OK && s->size) s->buf[0] = 0;
    return e == ESP_ERR_NVS_NOT_FOUND ? ESP_ERR_NOT_FOUND : e == ESP_ERR_NVS_INVALID_LENGTH ? ESP_ERR_INVALID_SIZE : e;
}

static bool name_ok(const char *name) { return name && *name && strlen(name) < NVS_KEY_NAME_MAX_SIZE && strcmp(name, ASKED) && strcmp(name, MORE); }

esp_err_t segap_secret_set(const char *name, const char *value) {
    if (!name_ok(name) || (value && strlen(value) > 512)) return ESP_ERR_INVALID_ARG;
    secret_t s = { .name = name, .value = value };
    return segap_flash_run(secret_write, &s);
}

esp_err_t segap_secret_get(const char *name, char *buf, size_t size) {
    if (!name_ok(name) || !buf || !size) return ESP_ERR_INVALID_ARG;
    buf[0] = 0;
    secret_t s = { .name = name, .buf = buf, .size = size };
    return segap_flash_run(secret_read, &s);
}

// ---------------------------------------------------------------- back to a new board: marked now, done at the next start,
// when nobody else writes yet. A power cut in between only repeats it.

static char more[512];                  // filled in the start functions, one after the other

esp_err_t segap_on_reset(const char *name) {
    static int n;
    size_t used = strlen(more), len = name ? strlen(name) : 0;
    if (!len || len > (name[0] == '/' ? 31 : NVS_NS_NAME_MAX_SIZE - 1) || strchr(name, '\n') || (name[0] == '/' && strncmp(name, "/sg/", 4))) return ESP_ERR_INVALID_ARG;
    if (n == 16) return ESP_ERR_NO_MEM;
    n++;
    snprintf(more + used, sizeof more - used, "%s\n", name);
    return ESP_OK;
}

static bool again;                      // the first try was not complete

bool core_reset_asked(void) {
    char v[4];
    secret_t s = { .name = ASKED, .buf = v, .size = sizeof v };
    bool asked = segap_flash_run(secret_read, &s) == ESP_OK;
    again = asked && v[0] == '2';
    return asked;
}

esp_err_t core_reset_ask(void) {
    secret_t s = { .name = MORE, .value = more };
    segap_flash_run(secret_write, &s);
    s = (secret_t){ .name = ASKED, .value = "1" };
    return segap_flash_run(secret_write, &s);
}

static esp_err_t wipe_space(const char *name) {
    nvs_handle_t h;
    esp_err_t e = nvs_open(name, NVS_READONLY, &h);     // opening it for writing would make one that isn't there, and fail in a full memory
    if (e == ESP_ERR_NVS_NOT_FOUND) return ESP_OK;
    if (e == ESP_OK) nvs_close(h);
    e = nvs_open(name, NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    e = nvs_erase_all(h);
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    return e;
}

static esp_err_t wipe_all(void *arg) {
    // the radio's own memory (segap_radio: how often an update was tried) stays
    static const char *const spaces[] = { "microlink", "ml_peers", "ml_wg", "segap_usb", "segap_ts", "segap_agent", "segap_web", "segap_guard" };
    esp_err_t result = ESP_OK, e;
    secret_write(&(secret_t){ .name = ASKED, .value = "2" });
    for (size_t i = 0; i < sizeof spaces / sizeof *spaces; i++) if ((e = wipe_space(spaces[i])) != ESP_OK) result = e;
    secret_t s = { .name = MORE, .buf = more, .size = sizeof more };
    if (secret_read(&s) == ESP_OK) for (char *next, *name = strtok_r(more, "\n", &next); name; name = strtok_r(NULL, "\n", &next)) {
        if (name[0] == '/') unlink(name);
        else if ((e = wipe_space(name)) != ESP_OK) result = e;
    }
    memset(more, 0, sizeof more);
    // The mark last. When something else can't be removed it stays for a second try, but not for a third: every start would remove the
    // configuration again.
    e = result == ESP_OK || again ? wipe_space(SPACE) : result;
    return e == ESP_OK ? result : e;
}

// SegAP's own list: what the components in wipe_all keep, the guard's record, the log and the crash from before. Firmware and the SD card stay.
void core_reset_done(void) {
    core_guard_forget();
    core_log_forget();
    segap_crash_erase();
    esp_err_t e = segap_flash_run(wipe_all, NULL);
    if (e == ESP_OK) segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "reset to a new device");
    else segap_log(ESP_LOG_ERROR, SEGAP_LOG_CORE, "the reset was not complete (%s): %s", esp_err_to_name(e), again ? "what is left stays" : "tried again at the next start");
}
