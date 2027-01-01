// The task that writes flash for everybody, and the secrets in NVS.
#include <stdlib.h>
#include <string.h>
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
#define ASKED "reset"               // set: wipe everything at the next start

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
    segap_log(ESP_LOG_ERROR, SEGAP_LOG_CORE, "the storage for keys can't be read (%s): it is cleared, the board must be enrolled again", esp_err_to_name(e));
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

static bool name_ok(const char *name) { return name && *name && strlen(name) < NVS_KEY_NAME_MAX_SIZE && strcmp(name, ASKED); }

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

bool core_reset_asked(void) {
    char v[4];
    secret_t s = { .name = ASKED, .buf = v, .size = sizeof v };
    return segap_flash_run(secret_read, &s) == ESP_OK;
}

esp_err_t core_reset_ask(void) {
    secret_t s = { .name = ASKED, .value = "1" };
    return segap_flash_run(secret_write, &s);
}

static esp_err_t wipe_all(void *arg) {
    // the radio's own memory (segap_radio: how often an update was tried) stays
    static const char *const spaces[] = { "microlink", "ml_peers", "ml_wg", "segap_usb", "segap_ts", "segap_agent", "segap_web", SPACE };
    esp_err_t result = ESP_OK;
    for (size_t i = 0; i < sizeof spaces / sizeof *spaces; i++) {
        if (result != ESP_OK && !strcmp(spaces[i], SPACE)) break;       // the mark stays: tried again
        nvs_handle_t h;
        esp_err_t e = nvs_open(spaces[i], NVS_READWRITE, &h);
        if (e == ESP_OK) {
            e = nvs_erase_all(h);
            if (e == ESP_OK) e = nvs_commit(h);
            nvs_close(h);
        }
        if (e != ESP_OK) result = e;
    }
    return result;
}

void core_reset_done(void) {
    esp_err_t e = segap_flash_run(wipe_all, NULL);
    if (e == ESP_OK) segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "reset to a new board");
    else segap_log(ESP_LOG_ERROR, SEGAP_LOG_CORE, "the reset was not complete: tried again at the next start");
}

// stub: R21
esp_err_t segap_on_reset(const char *nvs_space_or_file) { return ESP_OK; }
