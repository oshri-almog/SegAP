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
    char release_repo[48], release_tag[16], release_asset[24];      // segap_config_t's, "" = no releases
} segap_ident_t;
const segap_ident_t *segap_ident(void);     // [any] never NULL, constant from the first [start] call on

// ---------------------------------------------------------------- events

// Queues an event; when the queue is full it is dropped (and counted in the log). text may be NULL. [any]
void segap_emit(segap_event_t id, const char *text, uint32_t flags, bool local);
// SegAP's own listeners, called in order in the task sg_event. A listener only posts to its own queue or sets a flag: it
// never waits, and never calls a [waits] function. At most 20. [any]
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

// ---------------------------------------------------------------- staying alive (0.2.1)
// What counts as a bad start, and what follows: esp32/DESIGN.md, "When something goes wrong".
typedef enum { SEGAP_SAFE_NO, SEGAP_SAFE_1, SEGAP_SAFE_2 } segap_safe_t;
segap_safe_t segap_safe_mode(void);                 // constant after the start [any]
// Whether this part may run. Always true outside safe mode, but for the one driver that is left out after three bad starts. In safe
// mode: "wifi", and what last carried the connection to the server (kept by the guard). part: an uplink's name ("usb:u1", "eth",
// ...), or "usb", "usbport", "hotspot", "gps", "card". "usb" is true for any usb:<id>, "usbport" also for a board that hung on the main
// port. Every start function asks for itself. [any]
bool segap_safe_allows(const char *part);
// The guard notes the driver that starts now ("eth", "usbport", "gps", "card"): after three bad starts in or soon after the same one,
// or with its task as the crashed one, only that driver stays off, with a warning. NULL: done. [start]
void segap_starting(const char *driver);
// Restarts at once without any handler, from any context that may not wait: main port to the console, USB controllers reset. [any]
void segap_restart_now(const char *why) __attribute__((noreturn));
// What a factory reset has to erase besides its own list: an NVS namespace (at most 15 characters), or a file under /sg (31). In the start
// function, at most 16. [start]
esp_err_t segap_on_reset(const char *nvs_space_or_file);
// A task that has to come round at least every limit_s seconds. Silent for that long: the board notes its name and restarts.
#define SEGAP_WATCH_S 180
int segap_watch_add(const char *task, uint32_t limit_s);    // number, -1 = no room (16) [any]
void segap_alive(int n);                            // [any]
void segap_busy(int n, uint32_t seconds);           // longer work begins; ends with the next segap_alive() [any]

// ---------------------------------------------------------------- for looking after it from a distance (0.2.1)
bool segap_remote_allowed(void);                    // the switch on the setup page; its value stands in NVS from the first start of 0.2.1 on, off after a factory reset [any]
esp_err_t segap_remote_allow(bool on);              // [waits: flash]
// One command of the console, its output caught. ESP_ERR_NOT_ALLOWED: needs `dangerous`, or works only at the board itself.
// Caller owns *out. One at a time. [waits: timeout_ms]
esp_err_t segap_console_run(const char *line, bool dangerous, uint32_t timeout_ms, char **out, segap_why_t *why);
char *segap_log_previous(void);                     // the log's last lines before the last restart; free(). NULL = none [any]
// The last crash. size: of the dump in flash, 0 = none there, only what the panic handler could note down.
typedef struct { uint32_t size; char task[17], sha[17], version[21]; uint32_t pc; char reason[96]; } segap_crash_t;
bool segap_crash(segap_crash_t *out);               // false: none stored [any]
esp_err_t segap_crash_read(uint32_t at, void *buf, size_t *n);      // the dump as it lies in flash: holds secrets [waits: flash]
esp_err_t segap_crash_erase(void);                  // [waits: flash]

// ---------------------------------------------------------------- what the project registered (used by the agent)

// The project's telemetry object, or NULL (none registered, or larger than 8 KB). Caller owns. Runs the project's callback
// in the calling task.
cJSON *segap_project_telemetry(void);
// Runs the project's op of that name in the calling task. ESP_ERR_NOT_FOUND: no such op (answer "unknown_op").
esp_err_t segap_project_op(const char *name, const cJSON *args, cJSON *answer, segap_why_t *why);
// The capabilities of segap_announce(): n-th, NULL after the last. [any]
const char *segap_project_cap(int n);

// ---------------------------------------------------------------- pins
// One table of who uses a GPIO. Everything that is set by the configuration asks here first. owner: a fixed text, "GPS".
esp_err_t segap_pin_claim(int gpio, const char *owner, segap_why_t *why);   // ESP_ERR_INVALID_STATE: used by another one [any]
void segap_pin_release(int gpio, const char *owner);                        // [any]
const char *segap_pin_user(int gpio);                                       // NULL = free [any]
bool segap_pin_ok(int gpio, bool output, segap_why_t *why);                 // on this device's header, not a strapping or system pin [any]
esp_err_t segap_gpio_isr(void);                                             // gpio_install_isr_service; fine when somebody did it before [any]

typedef enum { SEGAP_MAC_ETH, SEGAP_MAC_USB, SEGAP_MAC_PORT, SEGAP_MAC_PORT_HOST } segap_mac_t;
void segap_mac(segap_mac_t kind, int n, uint8_t out[6]);                    // n: the USB slot [any]

// ---------------------------------------------------------------- console and main port
// The console's other ends (the main port as a network device has a serial port of its own). NULL = back to the board's own. *io stays valid
// for good. read: up to n bytes, waits at most ms; 0 = nothing came, -1 = an error. write: from any task, for each line of the log too: it
// keeps what fits, and neither waits nor logs.
typedef struct { int (*read)(void *buf, size_t n, uint32_t ms); void (*write)(const void *data, size_t n); } segap_console_io_t;
void segap_console_io(const segap_console_io_t *io);        // [any]
// Who owns the main port's wires (GPIO24/25). Switching to the console is safe at any time, also in a shutdown handler.
void segap_main_port_console(void);
void segap_main_port_otg(void);
bool segap_main_port_computer(void);                        // a computer is plugged in now; only while the port is the console [any]

#ifdef __cplusplus
}
#endif
