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
    bool can_wan;               // its firmware can take its internet from USB (sys.caps.usb_modes)
} board_status_t;
bool board_status_read(const cJSON *status, board_status_t *out);

// ---------------------------------------------------------------- state

// The same order as segap_board_state_t (checked in boards.c).
typedef enum { BS_STARTING, BS_READY, BS_NO_LEASE, BS_CONSOLE, BS_BUSY, BS_OFF, BS_ERROR } board_st_t;
#define BOARD_GRACE_MS 30000    // after a restart a board shows itself as a plain ESP32-S3 for up to 15 s
#define BOARD_LEASE_MS 20000
#define BOARD_PEER_MS  20000    // our client counts as there for so long after its last packet
#define BOARD_NEVER    UINT32_MAX

typedef struct {
    bool halow;                 // a HaLowRouter board, not just any network adapter
    bool has_net, has_console;  // its USB interfaces
    bool link, link_enabled;    // in the config
    bool client;                // the link makes us its router
    bool net_up, lease;         // lease: also our own fixed address
    uint32_t peer_ms;           // client: since its last packet, BOARD_NEVER = none since net_up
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

#define BOARD_BEHIND 8              // networks behind one board: config_rules.c allows as many
typedef struct { uint32_t ip, mask; } board_net_t;
typedef struct {
    char id[17], name[33];
    bool enabled, router;           // router: the board is the router (RC32_ROUTER)
    bool internet;                  // it is and gives this board its internet (internetSource)
    // The rest only when this board is the router (PHONE_ROUTER), else 0. Addresses in host byte order.
    uint32_t ip, mask, peer;        // ours, the network, the board's; ip 0 = the config has no usable ones
    uint32_t dns1, dns2;
    bool share;                     // the board and what is behind it get the internet
    bool to_hotspot, from_hotspot;  // they may open connections to the hotspot's devices, and those to them
    int n_behind;
    board_net_t behind[BOARD_BEHIND];
} board_link_t;
bool board_link_find(const cJSON *doc, const char *serial, board_link_t *out);
bool board_link_same(const board_link_t *a, const board_link_t *b);     // nothing changed for the board itself
// Makes the board the router in its link again; source: and the internet source, when no other link is. NULL = done (or no link),
// else the reason.
const char *board_link_to_router(cJSON *doc, const char *serial, bool source);
// Adds the link CONFIG.md describes. NULL = done, else the reason.
const char *board_link_add(cJSON *doc, const char *serial, bool halow);

// ---------------------------------------------------------------- the board as our client (usb.mode "wan")

// The parts of the console's "config" that matter here. False: it isn't one.
typedef struct {
    char mode[8], user[65];         // user: the admin's name
    bool dhcp, has_wan_admin;
    uint32_t ip, mask, gw, dns1, dns2;
} board_config_t;
bool board_config_read(const cJSON *config, board_config_t *out);
bool board_wan_done(const board_config_t *c, const board_link_t *l);     // it has the link's settings already
// The console line that makes it our client. free() it. NULL: no memory.
char *board_wan_line(const board_config_t *c, const board_link_t *l);
// Whether an Ethernet frame comes from that address (IPv4 or ARP).
bool board_frame_from(const uint8_t *frame, size_t n, uint32_t ip);

// Turning a board into our client: sent at most twice; when it doesn't come back as one, or refuses, it is made the router
// again, in the config too.
typedef struct {
    bool done;                      // it has the settings, or there is nothing more to try
    bool sent;                      // it took them; we wait for it to show up as our client
    bool was_router;                // it wasn't in "wan" before
    bool back, back_sent;           // to be made the router again; back_sent: only the config is left to do
    int tries;
    uint32_t at;                    // the last try, or when it was sent
} board_turn_t;
typedef enum { TURN_NOTHING, TURN_SEND, TURN_BACK } turn_act_t;
typedef enum { TURN_SAME, TURN_SENT, TURN_REFUSED, TURN_FAILED, TURN_PAUSED } turn_result_t;
typedef struct {
    bool talks, busy;               // its console can be used; its settings are being changed
    bool net_up;
    uint32_t net_up_ms, attached_ms, peer_ms;
} turn_input_t;
turn_act_t board_turn_step(board_turn_t *t, const turn_input_t *in, uint32_t now);
void board_turn_result(board_turn_t *t, turn_result_t r, bool was_router, uint32_t now);
void board_turn_wait(board_turn_t *t, uint32_t now);    // TURN_BACK didn't work: again in a while

// ---------------------------------------------------------------- login, API

#define LOGIN_TEXT_MAX (64 + 1 + 128 + 1)
const char *board_login_problem(const char *user, const char *pass);    // NULL = fine
void board_login_join(char out[LOGIN_TEXT_MAX], const char *user, const char *pass);
bool board_login_split(const char *text, char user[65], char pass[129]);

const char *board_pass_problem(const char *pass);   // for a new admin password on the board itself. NULL = fine
char *board_pass_line(const char *pass);            // the console line that sets it. Wipe and free() it. NULL: no memory

// The board locks an address out after 5 wrong logins in a row and forgets them after 15 quiet minutes. That address is also
// the hotspot devices', so it must not come to that.
typedef struct { int fails; uint32_t last; } board_tries_t;
#define BOARD_QUIET_MS (16 * 60000u)
bool board_may_try(const board_tries_t *t, uint32_t now);
void board_tried(board_tries_t *t, int code, uint32_t now);     // code: HTTP

// What the user reads about an HTTP answer that isn't a 2xx; body: its text, may be NULL.
void board_http_error(int code, const char *body, char *out, size_t size);

bool board_mask_ok(uint32_t mask_host_order);   // a lease between /16 and /30
