#include <stdarg.h>
#include <stdio.h>
#include "esp_log.h"
#include "segap_int.h"

bool segap_safe_allows(const char *part) { return true; }
void segap_starting(const char *driver) {}

const segap_board_t *segap_board(void) {
    static const segap_board_t board = { .id = "dev_zigbee", .radio = true };
    return &board;
}

void segap_log(esp_log_level_t level, const char *tag, const char *format, ...) {
    char text[200];
    va_list a;
    va_start(a, format);
    vsnprintf(text, sizeof text, format, a);
    va_end(a);
    ESP_LOG_LEVEL(level, tag, "%s", text);
}

esp_err_t segap_fail(segap_why_t *why, esp_err_t e, const char *format, ...) {
    va_list a;
    va_start(a, format);
    if (why) vsnprintf(why->text, sizeof why->text, format, a);
    va_end(a);
    return e;
}
