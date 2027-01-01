#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "core_int.h"
#include "esp_log.h"
#include "freertos/semphr.h"
#include "log_ring.h"
#include "text.h"

#define RING_SIZE (256 * 1024)
#define LINE_SIZE 512

static log_ring_t ring;
static SemaphoreHandle_t lock;

static bool may_wait(void) { return !xPortInIsrContext() && xTaskGetSchedulerState() == taskSCHEDULER_RUNNING; }

static void keep(char level, const char *tag, const char *text) {
    if (!lock || !may_wait()) return;
    xSemaphoreTake(lock, portMAX_DELAY);
    sg_log_put(&ring, level, tag, core_ms(), text);
    xSemaphoreGive(lock);
}

void core_console_print(const char *text) {
    fputs(text, stdout);
    fflush(stdout);
}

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
    fputs(line, stdout);
    if (n >= LINE_SIZE) fputs("...\n", stdout);
    sg_one_line(line);
    sg_scrub(line);       // again: a colour code may have stood in the middle of a key
    keep_library_line(line);
    free(line);
    return n;
}

esp_err_t segap_log_start(void) {
    ring.buf = heap_caps_malloc(RING_SIZE, MALLOC_CAP_SPIRAM);
    if (!ring.buf) return ESP_ERR_NO_MEM;
    ring.size = RING_SIZE;
    lock = xSemaphoreCreateMutex();
    if (!lock) return ESP_ERR_NO_MEM;
    esp_log_set_vprintf(hook);
    return ESP_OK;
}

void segap_log(esp_log_level_t level, const char *tag, const char *format, ...) {
    char *line = core_psram(LOG_TEXT_MAX + 4);
    if (!line) return;
    va_list a;
    va_start(a, format);
    vsnprintf(line, LOG_TEXT_MAX + 1, format, a);
    va_end(a);
    sg_one_line(line);
    sg_utf8_trim(line);
    sg_scrub(line);
    char c = level == ESP_LOG_ERROR ? 'E' : level == ESP_LOG_WARN ? 'W' : level == ESP_LOG_INFO ? 'I' : 'D';
    if (level <= ESP_LOG_INFO) keep(c, tag, line);
    if (level <= esp_log_level_get(tag)) printf("%c (%lu) %s: %s\n", c, (unsigned long)core_ms(), tag, line);
    free(line);
}

char *segap_log_read(const char *kind, int lines) {
    if (!kind || !lock) return NULL;
    lines = lines < 1 ? 1 : lines > 2000 ? 2000 : lines;
    log_ring_t copy = { .size = RING_SIZE, .buf = heap_caps_malloc(RING_SIZE, MALLOC_CAP_SPIRAM) };
    if (!copy.buf) return NULL;
    xSemaphoreTake(lock, portMAX_DELAY);    // only for the copy: writers wait a few ms at most
    copy.tail = ring.tail;
    copy.used = ring.used;
    memcpy(copy.buf, ring.buf, RING_SIZE);
    xSemaphoreGive(lock);
    int64_t now = segap_time_ms();
    char *t = sg_log_text(&copy, kind, lines, now > 0 ? now - core_ms() : 0, core_psram);
    free(copy.buf);
    return t;
}

// stub: R21
char *segap_log_previous(void) { return NULL; }

// stub: CORE
char *segap_log_since(uint64_t *cursor, size_t max) { return NULL; }

esp_err_t segap_log_level(const char *tag, esp_log_level_t level) {
    if (!tag || !*tag) return ESP_ERR_INVALID_ARG;
    esp_log_level_set(tag, level);
    return ESP_OK;
}
