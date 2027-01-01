// The log: a ring of 256 KB in PSRAM, and its end a second time in RTC memory, which a crash leaves alone.
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "core_int.h"
#include "esp_attr.h"
#include "esp_log.h"
#include "esp_system.h"
#include "freertos/semphr.h"
#include "log_ring.h"
#include "text.h"

#define RING_SIZE (256 * 1024)
#define LINE_SIZE 512
#define KEPT_SIZE 8192
#define FILE_SIZE (64 * 1024)           // saved before a planned restart
#define SAVED "/sg/log.prev"
#define SAVING "/sg/log.new"

static log_ring_t ring;
static SemaphoreHandle_t lock;

static RTC_NOINIT_ATTR struct {
    uint32_t magic, tail, used, saved;  // saved: the whole log of this run lies in /sg
    int64_t clock_ms;                   // added to the uptime: the time of day, 0 = unknown
    char buf[KEPT_SIZE];
} kept;
#define KEPT 0x53474c31u
static log_ring_t small = { .buf = kept.buf, .size = KEPT_SIZE };       // over kept.buf
static char *previous;                  // the end of the log of the run before this one

static bool may_wait(void) { return !xPortInIsrContext() && xTaskGetSchedulerState() == taskSCHEDULER_RUNNING; }
static int64_t clock_ms(void) { int64_t now = segap_time_ms(); return now > 0 ? now - core_ms() : 0; }

static void keep(char level, const char *tag, const char *text) {
    if (!lock || !may_wait()) return;
    int64_t clock = clock_ms();
    xSemaphoreTake(lock, portMAX_DELAY);
    sg_log_put(&ring, level, tag, core_ms(), text);
    kept.magic = 0;                     // a crash in the middle leaves nothing that looks whole
    sg_log_put(&small, level, tag, core_ms(), text);
    kept.tail = small.tail;
    kept.used = small.used;
    kept.clock_ms = clock;
    kept.magic = KEPT;
    xSemaphoreGive(lock);
}

void core_console_print(const char *text) {
    fputs(text, stdout);
    fflush(stdout);
}

static void show(const char *text) { if (!core_other_end(text, strlen(text))) fputs(text, stdout); }

// A line of ESP_LOGx: "W (1234) tag: text". Warnings and errors go into the ring too.
static void keep_library_line(char *line) {
    if ((line[0] != 'W' && line[0] != 'E') || line[1] != ' ' || line[2] != '(') return;
    char *tag = strstr(line, ") "), *text = tag ? strstr(tag, ": ") : NULL;
    if (!text) return;
    *text = 0;
    keep(line[0], tag + 2, text + 2);
    *text = ':';
}

static int hook(const char *format, va_list args) {
    char *line = may_wait() ? core_psram(LINE_SIZE) : NULL;     // not on the stack: this runs in every library's task
    if (!line) return vprintf(format, args);
    int n = vsnprintf(line, LINE_SIZE, format, args);
    sg_scrub(line);
    show(line);
    if (n >= LINE_SIZE) show("...\n");
    sg_one_line(line);
    sg_scrub(line);       // again: a colour code may have stood in the middle of a key
    keep_library_line(line);
    free(line);
    return n;
}

esp_err_t segap_log_start(void) {
    small.tail = kept.tail;
    small.used = kept.used;
    bool survived = kept.magic == KEPT && esp_reset_reason() != ESP_RST_POWERON && sg_log_ok(&small);
    if (survived) previous = sg_log_text(&small, "app", 2000, kept.clock_ms, core_psram);
    else kept.saved = esp_reset_reason() == ESP_RST_SW;         // perhaps: then the file is there
    kept.magic = small.tail = small.used = 0;
    ring.buf = heap_caps_malloc(RING_SIZE, MALLOC_CAP_SPIRAM);
    if (!ring.buf) return ESP_ERR_NO_MEM;
    ring.size = RING_SIZE;
    lock = xSemaphoreCreateMutex();
    if (!lock) return ESP_ERR_NO_MEM;
    esp_log_set_vprintf(hook);
    return ESP_OK;
}

void segap_log(esp_log_level_t level, const char *tag, const char *format, ...) {
    enum { WHOLE = LOG_TEXT_MAX + 64 };
    char *line = core_psram(LOG_TEXT_MAX + 4 + WHOLE);          // the text, and behind it the line as it is shown
    if (!line) return;
    va_list a;
    va_start(a, format);
    vsnprintf(line, LOG_TEXT_MAX + 1, format, a);
    va_end(a);
    sg_one_line(line);
    sg_utf8_trim(line);
    sg_scrub(line);
    char c = level == ESP_LOG_ERROR ? 'E' : level == ESP_LOG_WARN ? 'W' : level == ESP_LOG_INFO ? 'I' : 'D';
    bool wanted = level <= esp_log_level_get(tag);
    if (level <= ESP_LOG_INFO || wanted) keep(c, tag, line);
    if (wanted) {
        char *whole = line + LOG_TEXT_MAX + 4;
        snprintf(whole, WHOLE, "%c (%lu) %.*s: %s\n", c, (unsigned long)core_ms(), LOG_TAG_MAX, tag, line);
        show(whole);
    }
    free(line);
}

esp_err_t segap_log_level(const char *tag, esp_log_level_t level) {
    if (!tag || !*tag || strlen(tag) > LOG_TAG_MAX || level > ESP_LOG_VERBOSE) return ESP_ERR_INVALID_ARG;
    esp_log_level_set(tag, level);
    return ESP_OK;
}

static log_ring_t snapshot(void) {      // buf NULL: no memory
    log_ring_t c = { .size = RING_SIZE, .buf = lock ? heap_caps_malloc(RING_SIZE, MALLOC_CAP_SPIRAM) : NULL };
    if (!c.buf) return c;
    xSemaphoreTake(lock, portMAX_DELAY);    // only for the copy: writers wait a few ms at most
    c.tail = ring.tail;
    c.used = ring.used;
    c.total = ring.total;
    memcpy(c.buf, ring.buf, RING_SIZE);
    xSemaphoreGive(lock);
    return c;
}

char *segap_log_read(const char *kind, int lines) {
    if (!kind) return NULL;
    log_ring_t copy = snapshot();
    if (!copy.buf) return NULL;
    char *t = sg_log_text(&copy, kind, lines < 1 ? 1 : lines > 2000 ? 2000 : lines, clock_ms(), core_psram);
    free(copy.buf);
    return t;
}

char *segap_log_since(uint64_t *cursor, size_t max) {
    if (!cursor || !lock) return NULL;
    xSemaphoreTake(lock, portMAX_DELAY);
    bool none = *cursor == ring.total;      // asked every few seconds: no copy of 256 KB for nothing
    xSemaphoreGive(lock);
    if (none) return NULL;
    log_ring_t copy = snapshot();
    if (!copy.buf) return NULL;
    char *t = sg_log_since(&copy, cursor, max, clock_ms(), core_psram);
    free(copy.buf);
    return t;
}

// ---------------------------------------------------------------- over a restart

static char *saving;                    // for f_save, which may still run when the board restarts

static esp_err_t f_save(void) {
    size_t n = strlen(saving);
    FILE *f = fopen(SAVING, "w");
    if (!f) return ESP_FAIL;
    bool ok = fwrite(saving, 1, n, f) == n;
    ok = fclose(f) == 0 && ok && rename(SAVING, SAVED) == 0;
    return ok ? ESP_OK : ESP_FAIL;
}

void core_log_save(void) {
    char *t = segap_log_read("app", 2000);
    if (!t) return;
    saving = sg_log_end(t, FILE_SIZE);
    bool ok = core_flash_try(f_save, 3000) == ESP_OK;
    kept.saved = ok;                    // no line may follow that isn't in the file, but one or two don't matter
}

static esp_err_t f_read(void *arg) {
    FILE *f = fopen(SAVED, "r");
    if (!f) return ESP_ERR_NOT_FOUND;
    size_t n = fread(arg, 1, FILE_SIZE, f);
    ((char *)arg)[n] = 0;
    fclose(f);
    return n ? ESP_OK : ESP_ERR_NOT_FOUND;
}

void core_log_files(void) {
    bool saved = kept.saved == 1;
    kept.saved = 0;
    char *t = saved ? core_psram(FILE_SIZE + 1) : NULL;
    if (t && segap_flash_run(f_read, t) == ESP_OK) {
        free(previous);
        previous = t;
    } else free(t);
}

void core_log_forget(void) {
    free(previous);
    previous = NULL;
    kept.saved = 0;
    unlink(SAVED);
    unlink(SAVING);
}

char *segap_log_previous(void) { return previous ? strdup(previous) : NULL; }
