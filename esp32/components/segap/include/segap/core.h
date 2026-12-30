// Identity, events, errors, flash work, restart, and what the project registered. Rules: segap_int.h.
#pragma once
#include "segap.h"

#ifdef __cplusplus
extern "C" {
#endif

// ---------------------------------------------------------------- who this board is

typedef struct {
    char product[25], version[21];
    uint8_t mac[6];             // the chip's base MAC: the board's identity towards the server
    char mac_text[18];          // "0e:5e:a1:00:00:01"
    char suffix[5];             // the MAC's last 4 hex digits, lower case
    char hostname[32];          // "<product>-<suffix>": DHCP, mDNS (<hostname>.local), a first name for the server
    char os[64];                // "SegAP-ESP32 / ESP-IDF v5.5.5"
    uint32_t flags;             // SEGAP_FLAG_...
} segap_ident_t;
const segap_ident_t *segap_ident(void);     // [any] never NULL, constant from the first [start] call on

// ---------------------------------------------------------------- events

// Queues an event; when the queue is full it is dropped (and counted in the log). text may be NULL. [any]
void segap_emit(segap_event_t id, const char *text, uint32_t flags, bool local);
// SegAP's own listeners, called in order in the task sg_event. A listener only posts to its own queue or sets a flag: it
// never waits, and never calls a [waits] function. At most 12. [any]
esp_err_t segap_listen(segap_event_fn fn, void *arg);

// Why the board started: "power on", "restart", "crash", "watchdog", ... [any]
const char *segap_last_start(void);

// ---------------------------------------------------------------- errors, flash, restart

const char *segap_err_code(esp_err_t e);    // the server's word for an error (see segap_int.h); "failed" for unknown ones [any]
// Writes the text (printf style) into why, which may be NULL, and returns e: return segap_fail(why, ESP_ERR_TIMEOUT, "...").
esp_err_t segap_fail(segap_why_t *why, esp_err_t e, const char *format, ...) __attribute__((format(printf, 3, 4)));

// Runs fn(arg) in the task sg_flash (internal stack) and returns its result. fn must not wait for another task. Called from
// sg_flash itself it runs directly. [waits: until done, normally under 100 ms; an erase takes longer]
esp_err_t segap_flash_run(esp_err_t (*fn)(void *arg), void *arg);

// Small secrets by name in NVS (name: 1-15 characters, value: up to 512). set with NULL or "" removes. get:
// ESP_ERR_NOT_FOUND; ESP_ERR_INVALID_SIZE when buf is too small. Wipe buf after use. [waits: flash]
#define SEGAP_SECRET_SERVER  "srv.token"    // the agent's token
#define SEGAP_SECRET_PAGE    "web.pass"     // hash of the setup page's password (salt included)
#define SEGAP_SECRET_BOARD   "b."           // + a HaLow board's serial: its login, "user\npassword"
esp_err_t segap_secret_set(const char *name, const char *value);
esp_err_t segap_secret_get(const char *name, char *buf, size_t size);

// Restarts after delay_ms, so that an answer can still go out. The first call wins. [any]
void segap_restart(const char *why, uint32_t delay_ms);
// Back to a new board: configuration, secrets, enrollment, Tailscale keys. It is wiped after the restart
// that this causes, when nobody writes any more. Firmware and the project's own NVS namespaces stay. [any]
void segap_factory_reset(void);

// Texts for the server's page and the setup page about what the board can't do right now (a subnet clash, no radio, ...):
// an array of strings, possibly empty. Caller owns. [any]
cJSON *segap_warnings(void);

// ---------------------------------------------------------------- what the project registered (used by the agent)

// The project's telemetry object, or NULL (none registered, or larger than 8 KB). Caller owns. Runs the project's callback
// in the calling task.
cJSON *segap_project_telemetry(void);
// Runs the project's op of that name in the calling task. ESP_ERR_NOT_FOUND: no such op (answer "unknown_op").
esp_err_t segap_project_op(const char *name, const cJSON *args, cJSON *answer, segap_why_t *why);

#ifdef __cplusplus
}
#endif
