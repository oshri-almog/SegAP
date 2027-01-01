// What is known about a board and what follows from it: serial numbers, its status, its state in words, a new one's link,
// the login's stored form, times to try again. What it is to have: board_plan.h. Plain C with cJSON, tested on a PC (test/test_console.c).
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
    char fw[20], hostname[33], kind[8];     // kind: "rc32", "xiao", ...
    char rev[17];               // of its settings, "" = older firmware
    char wait_rev[17], wait_prev[17];       // a change that waits for its confirm, and what it replaced; "" = none
    char mode[8];               // "off", "lan", "wan", "" = something else
    char usb_error[80];         // the board's own words
    bool restart_due;           // its settings in flash aren't those it runs: `rev` is ahead of what it says otherwise
    bool paused;                // USB networking is paused: flashing or safe mode
    bool factory_login;
    bool can_wan;               // its firmware can take its internet from USB (sys.caps.usb_modes)
    bool can_confirm;           // a change goes back by itself unless it is confirmed (1.9)
    bool can_wifi, can_client, can_ap, can_mesh, can_isolate, can_block, can_position, can_eth;
    bool eth_link;              // a cable is plugged into it
    char wifi[8];               // its 2.4 GHz radio: "off", "ap", "sta", "apsta"
    bool wifi_up;               // the access point runs
    uint8_t wifi_channel, wifi_clients;
    char halow[12];             // "off", "ap", "sta", "mesh_gw", "mesh_point"
    bool halow_up;              // associated, or its access point runs
    char region[3];
    uint8_t halow_channel, halow_bw, halow_clients;
    uint32_t halow_khz;
    int8_t halow_rssi;
    uint8_t halow_bssid[6];     // of the access point: its own, or the one it is connected to; 0 = unknown
    uint32_t own[6];            // its addresses in all its networks, host byte order; 0 = none
} board_status_t;
bool board_status_read(const cJSON *status, board_status_t *out);

// ---------------------------------------------------------------- state

// The same order as segap_board_state_t (checked in usb_boards.c).
typedef enum { BS_STARTING, BS_READY, BS_NO_LEASE, BS_CONSOLE, BS_BUSY, BS_OFF, BS_ERROR } board_st_t;
#define BOARD_GRACE_MS 30000    // after a restart a board shows itself as a plain ESP32-S3 for up to 15 s
#define BOARD_LEASE_MS 20000
#define BOARD_PEER_MS  20000    // our client counts as there for so long after its last packet
#define BOARD_NEVER    UINT32_MAX

typedef struct {
    bool halow;                 // a HaLowRouter board, not just any network adapter
    bool has_net, has_console;  // its USB interfaces
    bool link, link_enabled;    // in the config
    bool client;                // we are its router, now
    bool net_up, lease;         // lease: also our own fixed address
    uint32_t peer_ms;           // client: since its last packet, BOARD_NEVER = none since net_up
    uint32_t attached_ms, net_up_ms;    // for how long
    bool known;                 // it told its status since it was attached
    board_status_t st;
    bool busy;
    const char *op_error;       // the last change of its settings failed
    const char *api_error;      // its API: "wrong RC32 password", ...
    const char *link_error;     // the link: an overlapping subnet, a driver error, ...
    const char *failed;         // its settings were refused or taken back
} board_view_t;
board_st_t board_state(const board_view_t *v, char *error, size_t size);

// A change of its settings: over when the board was away and is ready again, ready 20 s after its OK, or after max_ms.
bool board_op_over(bool ready, bool *seen_away, uint32_t since_ok_ms, uint32_t max_ms);

// The board holds a lease but its API has been silent: start the link over after 60 s, then every 60, 120 ... 960 s.
bool board_silent_restart(uint32_t silent_ms, uint32_t since_restart_ms, int restarts);

// ---------------------------------------------------------------- the link of a new board

// Adds the link CONFIG.md describes; internet: it is an internet source. NULL = done (or there is one), else the reason.
const char *board_link_add(cJSON *doc, const char *serial, bool internet);

// Whether an Ethernet frame comes from that address (IPv4 or ARP).
bool board_frame_from(const uint8_t *frame, size_t n, uint32_t ip);

// Whether one of our own access points (their serials) stands above the board in its GET /api/clients: a loop. name: of that one.
bool board_loop(const cJSON *clients, const char (*own)[13], int n, char name[33]);
// The addresses that blocked devices have in the same list, in host byte order. How many, at most max.
int board_blocked(const cJSON *clients, const uint8_t (*mac)[6], int n, uint32_t *out, int max);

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
uint32_t board_ip4(const char *text);           // host byte order; 0 = none, or not one
void board_ip4_text(uint32_t ip, char out[16]);
bool board_mac(const char *text, uint8_t out[6]);
