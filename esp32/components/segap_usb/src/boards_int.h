// Between the files that look after the boards: usb_boards.c (sg_board: who is there, addresses, uplinks, whose turn it is), and for
// the board's own task sg_poll<slot>: board_poll.c (its status, logins, positions) and board_change.c (its settings). board_http.c.
#pragma once
#include <stdatomic.h>
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "freertos/stream_buffer.h"
#include "freertos/task.h"
#include "board_plan.h"
#include "board_rules.h"
#include "console_parse.h"
#include "halow_plan.h"
#include "usb_int.h"

#define BOARDS    SEGAP_USB_BOARDS
#define TALK_MS   4000
#define OP_MS     120000            // a board is back about 15 s after a change; the longest wait
#define SET_LAN   "config set {\"usb\":{\"mode\":\"lan\"}}"
#define UNPLUG_FIRST "The board is in flashing or safe mode: unplug it and plug it in again, then try again"

typedef struct { bool client; usb_fixed_t at; } way_t;      // how a board is reached now: client = at our fixed addresses, else by its DHCP

typedef struct {                    // what is kept in NVS, by serial number
    uint8_t version, ours;          // OURS_...
    char wait_rev[17];              // a change of ours that waited for its confirm when this was written
    uint32_t failed_fw;             // hash of the firmware it failed with
    uint64_t done, failed;          // hashes of settings (board_want_t): given without an error; not to be sent again
    char why[120];                  // it failed
} board_note_t;
#define NOTE_VERSION 1

typedef struct {                    // a change of its settings that isn't over
    bool on;
    bool user;                      // from segap_usb_config_set()
    bool confirm;                   // the board goes back by itself unless we confirm
    bool internet;                  // confirmed only when it gives internet again
    bool restarts, client;          // client: afterwards this device is its router
    bool undo;                      // it is no longer wanted and was taken back
    bool joined;                    // its HaLow was connected with the new settings
    bool old_login;                 // the new password was refused: it has the old one
    bool moves;                     // it is reached another way afterwards: `to` instead of `was`
    way_t was, to;
    char rev[17], old_rev[17];
    uint32_t id;                    // the device before its restart
    uint32_t at, limit;
    uint64_t hash;
    uint8_t ours;
    char user_name[65], pass[20];   // the new login for its page, "" = none
} board_change_t;

typedef enum { LOOK_UNKNOWN, LOOK_FINE, LOOK_NEEDS, LOOK_FAILED, LOOK_CANT } board_look_t;  // what its settings are, compared with the plan

typedef struct {
    // set by the task sg_usb and by callers, under the lock
    char serial[13];                // "" = free
    uint32_t id;                    // the device, 0 = not attached
    usb_dev_info_t info;
    uint32_t first_ms;              // attached since; a restart of the board doesn't start it again
    uint32_t left_ms;
    bool net_up;
    uint32_t net_up_ms;
    char link_error[100];
    bool busy, away;                // its settings are being changed: the console functions or its own task
    uint32_t busy_ms, busy_max;
    char op_error[120];
    bool held;                      // segap_usb_hold()
    uint32_t held_ms, held_max;
    uint32_t passwords;
    bool poll_now, login_new, again, reboot;

    // set by the task sg_board, under the lock
    bool on;                        // its network interface is in use
    way_t way;
    bool way_known;
    usb_fixed_t alt;                // other addresses it may have, ip 0 = none
    bool lease;
    usb_lease_t ip;
    char clash[100];
    uint8_t not_behind;             // bits of l.behind[]: another connection of ours has those addresses
    uint32_t reached_ms;            // the last moment at which it was there by its address
    bool has_link;
    int8_t link;                    // index in the plan
    uint32_t number;                // of that plan
    segap_plan_link_t l;
    int8_t seg[2];                  // on its Wi-Fi, on its HaLow; -1 = none
    segap_plan_seg_t s[2];
    char owns[4][16];
    board_ask_t ask;                // plan: NULL
    uint64_t want;                  // hash of what it has to have
    bool hold_start;                // it differs since the start, and the firmware is on trial
    bool go;                        // its turn
    bool shares;                    // a HaLow channel with another board: too few
    bool note_read;
    board_note_t note;

    // set by its own task, under the lock
    bool known;
    board_status_t st;
    uint32_t st_ms;                 // when it told that
    char *json[2];                  // PSRAM
    size_t json_n[2];
    uint32_t json_ms[2];
    bool answered;                  // its API, since it got its address
    uint32_t answered_ms, fine_ms;  // any answer; one with a good login
    char api_error[120];
    bool refused;                   // it refused the login: not sent again until there is another one
    board_tries_t logins;
    bool locked;
    int8_t stored;                  // whether there is a login of its own: 1, 0, -1 = not looked yet
    bool asked, asking, none;       // the server: asked since it was plugged in; to be asked now; said no
    uint32_t asked_ms;
    char login_why[120];
    board_look_t look;
    uint64_t look_hash;             // what was compared
    char look_rev[17];
    uint32_t look_ms;
    bool look_blind;                // compared over the console, which doesn't tell passwords
    uint32_t held_up_ms;            // since when somebody else's change on the board keeps ours waiting, 0 = it doesn't
    bool worked;                    // the stored login has been good once
    char cant[120], remark[120];
    board_net_t nets[2];            // the networks that run on it by its configuration
    char region[3];                 // of its HaLow
    board_change_t chg;
    segap_change_t user_state;
    char user_text[120];
    bool loop;
    char loop_name[33];
    uint32_t blocked[8];            // addresses that blocked devices have by its list, host byte order
    uint8_t n_blocked;

    // only sg_board
    uint32_t ask_ms, link_ms, restart_ms, lease_ms, clash_ms;
    int restarts;
    uint32_t left_alone_ms;         // the last moment at which nobody asked its API on purpose
    // only its own task
    uint32_t next[2], next_console, next_look, next_gps;    // 0 = now
    int probes;
    uint32_t probe_ms, turned_ms;
    uint64_t wrote;                 // the settings written last, and when
    uint32_t wrote_ms[3];
    uint8_t wrote_n;
    bool gps_given;
    double gps_lat, gps_lon;
    segap_ability_board_t ability;

    // console: one conversation at a time
    int8_t slot;                    // its number, and that of its network interface
    SemaphoreHandle_t talk;
    StreamBufferHandle_t ring;
    atomic_bool listening;
    uint32_t owed_ms, owed_id;      // since then this device still owes an answer to a command (0 = none), and is listened to. Under `talk`
    uint32_t silent_ms;             // since then it has answered nothing on its console, 0 = it does
    uint32_t cured_ms;              // its USB was started anew for that, 0 = never
    bool cured;                     // and it has answered since
    atomic_uint con_id;             // the device whose console is open
    TaskHandle_t task;
} board_t;

// ---- usb_boards.c
extern board_t boards[BOARDS];
void boards_take(void);             // held for copying only
void boards_give(void);
board_t *board_by_serial(const char *text);         // under the lock
const board_t *board_copy(const board_t *b);        // for the board's own task: valid until the next call for this board
uint32_t board_stamp(void);         // usb_ms(), never 0
bool boards_watched(void);          // somebody looks
bool boards_server(void);           // the server answers requests for logins
bool boards_give_position(void);
uint32_t board_ip_of(const board_t *c);             // the board's address, network byte order
bool board_there(const board_t *c);                 // it can be reached by its address
bool board_client_there(const board_t *c);
esp_err_t board_talk(const char *serial, const char *line, con_kind_t kind, uint32_t timeout_ms, char **answer, segap_why_t *why);
esp_err_t board_console_status(const char *serial, board_status_t *st, segap_why_t *why);
cJSON *board_console_config(const char *serial, segap_why_t *why);      // masked; caller owns
void board_console_check(board_t *b);               // by its own task, often: a console that fell silent starts again
bool board_op_begin(const char *serial, uint32_t max_ms);
void board_op_end(const char *serial, const char *error, bool restarts);
esp_err_t board_set_lan(const char *serial, bool *already, segap_why_t *why);
void board_note_save(const char *serial, const board_note_t *n);        // and in board_t. [waits: flash]
// Whether its uplink has internet, and whether it is the one in use
bool board_online(const board_t *c, bool *current);
// Channel lists of HaLow regions, as boards told them
bool halow_region_known(const char *region);
void halow_region_add(const char *region, const halow_channel_t *list, int n);

// ---- board_poll.c
void board_task_start(int slot);
// A request with the stored login, and what its answer says about that login. 0 = no answer, or none was sent.
int board_api(board_t *b, const board_t *c, const char *path, const char *body, uint32_t timeout_ms, char **answer, size_t *n);
esp_err_t board_login_read(const char *serial, segap_login_t *out, bool *stored);
esp_err_t board_login_store(const char *s, const char *user, const char *pass, bool on_board, segap_why_t *why);
void board_login_next(const char *serial, const char *user, const char *pass);      // the one that counts after the change; pass NULL = drop it
bool board_ask_server(board_t *b);      // under the lock: put the question again

// ---- board_change.c
void board_change_step(board_t *b);
esp_err_t board_change_user(const char *serial, const cJSON *changes, const char *if_rev, segap_why_t *why);
void board_wipe_json(cJSON *j);         // overwrites all its texts, then deletes it
