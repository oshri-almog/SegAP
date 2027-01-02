// SegAP's log: printed on the console and kept in a ring in PSRAM (256 KB) for the setup page and the server.
#pragma once
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "esp_log_level.h"

#ifdef __cplusplus
extern "C" {
#endif

// Tags. The server's kinds: "app" = all lines, "radio" = SEGAP_LOG_NET and SEGAP_LOG_RADIO, "usb" = SEGAP_LOG_USB.
#define SEGAP_LOG_CORE  "core"
#define SEGAP_LOG_NET   "net"
#define SEGAP_LOG_RADIO "radio"
#define SEGAP_LOG_USB   "usb"
#define SEGAP_LOG_TS    "ts"
#define SEGAP_LOG_AGENT "agent"
#define SEGAP_LOG_WEB   "web"
#define SEGAP_LOG_ETH   "eth"
#define SEGAP_LOG_GPS   "gps"
#define SEGAP_LOG_STORE "card"
#define SEGAP_LOG_MQTT  "mqtt"

// One line without a line end; cut at 400 characters. Never a password, token, key or enrollment code. The ring also takes
// warnings and errors that libraries print with ESP_LOGx. [any]
void segap_log(esp_log_level_t level, const char *tag, const char *format, ...) __attribute__((format(printf, 3, 4)));

// The newest `lines` lines (1-2000), oldest first, "2026-12-29 18:00:01 W net: text\n" each (uptime while the clock isn't
// set). kind: "app", "radio" or "usb". Caller owns (free). NULL: no memory or another kind. [any]
char *segap_log_read(const char *kind, int lines);
// The lines after *cursor (0 = from the oldest), at most max bytes, whole lines; *cursor moves on. Caller owns; NULL = nothing new. [any]
char *segap_log_since(uint64_t *cursor, size_t max);
esp_err_t segap_log_level(const char *tag, esp_log_level_t level);      // until the restart; "*" = all [any]

#ifdef __cplusplus
}
#endif
