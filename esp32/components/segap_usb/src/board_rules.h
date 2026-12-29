// What is known about a board and what follows from it: serial numbers, its status, its state in words, the config's
// usbLinks, the login's stored form, times to try again. Plain C with cJSON, tested on a PC (test/test_console.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "cJSON.h"

// "0e:5e-a1..." or "0E5EA1..." to 12 upper-case hex digits.
bool board_serial(const char *text, char out[13]);

// The parts of GET /api/status and of the console's "status" that matter here. Every field is optional except sys.fw and the
// object usb: without them it isn't a HaLowRouter board (false).
typedef struct {
    char fw[20], hostname[33];
    char mode[8];               // "off", "lan", "wan", "" = something else
    char usb_error[80];         // the board's own words
    bool paused;                // USB networking is paused: flashing or safe mode
} board_status_t;
bool board_status_read(const cJSON *status, board_status_t *out);

// ---------------------------------------------------------------- state

// The same order as segap_board_state_t (checked in boards.c).
typedef enum { BS_STARTING, BS_READY, BS_NO_LEASE, BS_CONSOLE, BS_BUSY, BS_OFF, BS_ERROR } board_st_t;
#define BOARD_GRACE_MS 30000    // after a restart a board shows itself as a plain ESP32-S3 for up to 15 s
#define BOARD_LEASE_MS 20000

typedef struct {
    bool halow;                 // a HaLowRouter board, not just any network adapter
    bool has_net, has_console;  // its USB interfaces
    bool link, link_enabled;    // in the config
    bool net_up, lease;
    uint32_t attached_ms, net_up_ms;    // for how long
    bool known;                 // it told its status since it was attached
    board_status_t st;
    bool busy;
    const char *op_error;       // the last change of its settings failed
    const char *api_error;      // its API: "wrong RC32 password", ...
    const char *link_error;     // the link: an overlapping subnet, a driver error, ...
} board_view_t;
board_st_t board_state(const board_view_t *v, char *error, size_t size);

// A change of its settings: over when the board was away and is ready again, ready 20 s after its OK, or after max_ms.
bool board_op_over(bool ready, bool *seen_away, uint32_t since_ok_ms, uint32_t max_ms);

// The board holds a lease but its API has been silent: start the link over after 60 s, then every 60, 120 ... 960 s.
bool board_silent_restart(uint32_t silent_ms, uint32_t since_restart_ms, int restarts);

// ---------------------------------------------------------------- config

typedef struct {
    char id[17], name[33];
    bool enabled, internet, router; // router: the mode is RC32_ROUTER
} board_link_t;
bool board_link_find(const cJSON *doc, const char *serial, board_link_t *out);
// Adds the link CONFIG.md describes. NULL = done, else the reason.
const char *board_link_add(cJSON *doc, const char *serial, bool halow);

// ---------------------------------------------------------------- login, API

#define LOGIN_TEXT_MAX (64 + 1 + 128 + 1)
const char *board_login_problem(const char *user, const char *pass);    // NULL = fine
void board_login_join(char out[LOGIN_TEXT_MAX], const char *user, const char *pass);
bool board_login_split(const char *text, char user[65], char pass[129]);

// What the user reads about an HTTP answer that isn't a 2xx; body: its text, may be NULL.
void board_http_error(int code, const char *body, char *out, size_t size);

bool board_mask_ok(uint32_t mask_host_order);   // a lease between /16 and /30
