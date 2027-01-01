// The last crash: ESP-IDF's core dump in its partition, and beside it what the panic handler noted down (bootguard.c).
// Reading it on a PC: esp32/README.md, "After a crash".
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "core_int.h"
#include "esp_core_dump.h"
#include "esp_flash.h"
#include "freertos/semphr.h"

static SemaphoreHandle_t lock;
static segap_crash_t last;          // under `lock`; task "" = none
static uint32_t address;            // of the dump

static esp_err_t f_look(void *arg) {
    segap_crash_t *c = arg;
    size_t at, size;
    if (esp_core_dump_image_check() != ESP_OK || esp_core_dump_image_get(&at, &size) != ESP_OK) return ESP_ERR_NOT_FOUND;
    esp_core_dump_summary_t *s = calloc(1, sizeof *s);
    if (!s) return ESP_ERR_NO_MEM;
    if (esp_core_dump_get_summary(s) == ESP_OK) {
        snprintf(c->task, sizeof c->task, "%.16s", s->exc_task);
        snprintf(c->sha, sizeof c->sha, "%.16s", (const char *)s->app_elf_sha256);
        c->pc = s->exc_pc;
        if (esp_core_dump_get_panic_reason(c->reason, sizeof c->reason) != ESP_OK)
            snprintf(c->reason, sizeof c->reason, "exception %lu at 0x%08lx", (unsigned long)s->ex_info.mcause, (unsigned long)s->ex_info.mtval);
    }
    if (!c->task[0]) strcpy(c->task, "?");
    c->size = size;
    address = at;
    free(s);
    return ESP_OK;
}

void core_crash_start(void) {
    segap_crash_t c = { 0 };
    guard_rec_t r;
    core_guard_get(&r);
    lock = xSemaphoreCreateMutex();
    bool dump = segap_flash_run(f_look, &c) == ESP_OK;
    if (r.crash.task[0] && (!dump || r.crash.pc == c.pc)) {     // the same one: only the note knows the version
        strlcpy(c.version, r.crash.version, sizeof c.version);
        strlcpy(c.task, r.crash.task, sizeof c.task);
        snprintf(c.reason, sizeof c.reason, "%.70s (RA 0x%08lx)", r.crash.text, (unsigned long)r.crash.ra);
        c.pc = r.crash.pc;
    } else if (dump && !strcmp(c.sha, core_guard_image())) strlcpy(c.version, segap_ident()->version, sizeof c.version);
    last = c;
    if (!c.task[0]) return;
    segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "the last crash: task %s of %s, PC 0x%08lx, %s; %s", c.task, c.version[0] ? c.version : "another firmware",
              (unsigned long)c.pc, c.reason, c.size ? "its dump is stored" : "without a dump");
}

bool segap_crash(segap_crash_t *out) {
    memset(out, 0, sizeof *out);
    if (!lock) return false;
    xSemaphoreTake(lock, portMAX_DELAY);
    *out = last;
    xSemaphoreGive(lock);
    return out->task[0] != 0;
}

typedef struct { uint32_t at; void *buf; size_t n; } read_t;
static esp_err_t f_read(void *arg) { const read_t *r = arg; return esp_flash_read(NULL, r->buf, address + r->at, r->n); }

esp_err_t segap_crash_read(uint32_t at, void *buf, size_t *n) {
    segap_crash_t c;
    if (!segap_crash(&c) || !c.size) return ESP_ERR_NOT_FOUND;
    if (at >= c.size) { *n = 0; return ESP_OK; }
    if (*n > c.size - at) *n = c.size - at;
    return segap_flash_run(f_read, &(read_t){ at, buf, *n });
}

static esp_err_t f_erase(void *arg) { return esp_core_dump_image_erase(); }

esp_err_t segap_crash_erase(void) {
    esp_err_t e = segap_flash_run(f_erase, NULL);
    if (e != ESP_OK) return e;
    core_guard_no_crash();
    if (!lock) return ESP_OK;
    xSemaphoreTake(lock, portMAX_DELAY);
    memset(&last, 0, sizeof last);
    xSemaphoreGive(lock);
    return ESP_OK;
}
