// HaLow boards (HaLowRouter) on the USB host port. Rules: segap_int.h.
#pragma once
#include "esp_netif.h"
#include "segap/core.h"

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t segap_usb_start(void);    // [start]
bool segap_usb_running(void);        // the USB library and its tasks run: only then a port may be given to it [any]

#define SEGAP_USB_BOARDS 4      // HaLow boards
#define SEGAP_USB_DEVICES 6     // everything on both ports but hubs

typedef enum {
    SEGAP_BOARD_STARTING,   // attached for less than 30 s and not ready (it shows itself as 303a:1001 at first)
    SEGAP_BOARD_READY,      // network up, address known
    SEGAP_BOARD_NO_LEASE,   // network up, no address from the board; or it is to be our client and doesn't answer as one
    SEGAP_BOARD_CONSOLE,    // USB networking is off on the board: console only
    SEGAP_BOARD_BUSY,       // its settings are being changed, or it restarts after that
    SEGAP_BOARD_OFF,        // its link is switched off in the config
    SEGAP_BOARD_ERROR,
} segap_board_state_t;

typedef enum { SEGAP_LOGIN_OK, SEGAP_LOGIN_UNKNOWN, SEGAP_LOGIN_REFUSED, SEGAP_LOGIN_ASKED, SEGAP_LOGIN_LOCKED } segap_login_state_t;

typedef struct {
    char serial[13];            // 12 upper-case hex digits
    char link_id[17];           // the config's usbLinks[].id, "" = no link for this board
    char name[33];              // the link's name, else the board's hostname, else the serial
    char mode[8];               // the board's usb.mode: "off", "lan", "wan" (this board is its router), "" = unknown
    char fw[20];                // "" = unknown
    segap_board_state_t state;
    bool up;                    // the network link is up and the board has answered in the last 60 s
    esp_ip4_addr_t ip;          // the board
    esp_ip4_addr_t own_ip;      // our address on the link
    char error[120];            // "" = none. A refused login starts with "wrong RC32 password": the server looks for these words
    uint32_t passwords;         // how often segap_usb_set_login() has given it a new one since this board started
    char where[12];             // "hub 2", "high-speed", "main"
    char board[8];              // "rc32", "xiao", "xiaoe", "" = unknown
    bool can_wifi, can_client, can_ap, can_mesh, can_isolate, can_position;     // from its status (sys.caps)
    char halow[12];             // its HaLow mode now: "off", "ap", "sta", "mesh_gw", "mesh_point"
    bool halow_up;              // associated, or its access point runs
    uint32_t halow_khz;         // frequency, 0 = unknown
    int8_t halow_rssi;          // as a client
    segap_login_state_t login;
    char login_why[120];        // what the server said, for the user
    bool pending;               // its settings differ from the configuration: until it has them for good, also while it restarts or waits for the confirm
    char failed[120];           // its settings were refused or taken back: why. "" = no. They are not sent again by themselves
    bool factory_login;         // still on HaLowRouter's own password
    char owns[4][16];           // settings this device decides: "usb", "wan.ifs.usb", "wifi", "halow"; "" = end
} segap_usb_board_t;

// What is wrong on the USB port when it isn't a board's own state: a device that doesn't answer, one that is no board, a hub.
// For segap_warnings() and the setup page. False: nothing. [any]
bool segap_usb_problem(segap_why_t *out);
void segap_usb_show(void);          // the driver's counters on the console [any]

size_t segap_usb_boards(segap_usb_board_t *out, size_t max);                // attached ones only [any]
esp_err_t segap_usb_board(const char *serial, segap_usb_board_t *out);      // any separators and case; ESP_ERR_NOT_FOUND [any]

// The interface to that board, for binding sockets (networks behind the board). NULL = none. Valid until the restart. [any]
esp_netif_t *segap_usb_netif(const char *serial);

// The board that leads to an address: itself, its link's network, or a network behind it that is routed now. False: none.
// netif may be NULL. [any]
bool segap_usb_way(esp_ip4_addr_t ip, segap_usb_board_t *board, esp_netif_t **netif);

// The board's own JSON of GET /api/status or /api/clients as last fetched, and how old it is. Caller owns. NULL = never
// fetched. [any]
typedef enum { SEGAP_BOARD_STATUS, SEGAP_BOARD_CLIENTS } segap_board_json_t;
cJSON *segap_usb_board_json(const char *serial, segap_board_json_t what, uint32_t *age_ms);
// The board's answer as text, without parsing it: for the map. Caller owns. NULL = never fetched. [any]
char *segap_usb_board_text(const char *serial, segap_board_json_t what, size_t *n, uint32_t *age_ms);

// Somebody looks: fetch every 5 s instead of every 15 s, for that long (0 = stop). [any]
void segap_usb_watch(uint32_t seconds);

// The login for the board's API; "admin"/"admin" until set. Wipe it after use. set tries it at once. A login that the board
// refused is not sent again (the board would lock this board's address out, and with it the hotspot's devices): until another
// one is set, get answers ESP_ERR_NOT_ALLOWED. [waits: flash]
typedef struct { char user[65], pass[129]; } segap_login_t;
esp_err_t segap_usb_login_get(const char *serial, segap_login_t *out);
esp_err_t segap_usb_login_set(const char *serial, const char *user, const char *pass, segap_why_t *why);

// One line on the board's console and its answer, one conversation at a time per board.
// SEGAP_ANSWER_JSON: the answer is the JSON line; SEGAP_ANSWER_OK: the text after "OK"; an "ERR ..." line is ESP_FAIL with the
// board's text; SEGAP_ANSWER_TEXT: everything printed within timeout_ms, sooner over after a line "OK ...", "ERR ..." or a JSON object and
// 0.3 s of silence. Without such a line (but for "log") the board's answer is still to come: for 30 s, or until it is there, the next
// conversation gets ESP_ERR_INVALID_STATE. A board that answers nothing at all is asked once more 12 s later; when it stays silent its USB
// starts anew, so that the next command works within 30 s (its network is away for some seconds; at most every 2 minutes). Refused: line ends and other control characters in
// line, more than 6000 characters. *answer: caller owns (free), NULL on errors; may be a secret: don't log it.
// ESP_ERR_NOT_FOUND: no such board. ESP_ERR_INVALID_STATE: still in use after timeout_ms, at most 5 s. [waits: timeout_ms + 5 s]
typedef enum { SEGAP_ANSWER_JSON, SEGAP_ANSWER_OK, SEGAP_ANSWER_TEXT } segap_answer_t;
esp_err_t segap_usb_console(const char *serial, const char *line, segap_answer_t kind, uint32_t timeout_ms, char **answer, segap_why_t *why);

// For several console commands that belong together: until the release nothing else changes the board's settings
// (ESP_ERR_INVALID_STATE for them, and here when somebody else is at it), and no login is tried on it. Its network stays in
// use. restarts: the board restarts now; it lasts until it has, so a new password isn't tried too early. At most 90 s. [any]
esp_err_t segap_usb_hold(const char *serial, segap_why_t *why);
void segap_usb_release(const char *serial, bool restarts);

// Gives the board itself a new admin password over its console, for one whose password is lost, and keeps it as the stored login.
// Only when somebody asked for exactly that. password: 8-63 printable ASCII characters. The board restarts. [waits: up to 30 s]
esp_err_t segap_usb_set_login(const char *serial, const char *password, segap_why_t *why);

// Makes the board the router on USB (its usb.mode "lan"). Changes the board only, never the configuration. Returns when the board accepted;
// it is SEGAP_BOARD_BUSY until it is back, about 15 s. [waits: up to 20 s]
esp_err_t segap_usb_enable_network(const char *serial, segap_why_t *why);

// The board's own settings (GET /api/config: it leaves its passwords out), and a change of some of them, e.g. {"sys":{"hostname":"x"}}.
// Keys in `owns` are refused: they come from the configuration. The board restarts for most of them; the change is confirmed by
// segap_usb when the board is back and does its job (a board that gives internet: has internet again), else the board goes back by itself.
// ESP_ERR_NOT_ALLOWED: no working login. [waits: up to 15 s]
cJSON *segap_usb_config_get(const char *serial, char rev[17], esp_err_t *e, segap_why_t *why);
esp_err_t segap_usb_config_set(const char *serial, const cJSON *changes, const char *if_rev, segap_why_t *why);
typedef enum { SEGAP_CHANGE_NONE, SEGAP_CHANGE_RUNNING, SEGAP_CHANGE_DONE, SEGAP_CHANGE_UNDONE, SEGAP_CHANGE_FAILED } segap_change_t;
segap_change_t segap_usb_config_state(const char *serial, segap_why_t *why);        // of the last change [any]

// The server's word about a login it was asked for (op rc32.login.none). [any]
void segap_usb_login_none(const char *serial, const char *code, const char *message);
// A board that waits for a login from the server: its serial, each once per plug-in, connection and segap_usb_login_ask(). tried:
// "none", "stored", "default". False: none. [any]
bool segap_usb_login_wanted(char serial[13], char tried[8]);
esp_err_t segap_usb_login_ask(const char *serial);      // forget a refused login and ask the server again [any]
// Reads the login from the board over its console and keeps it. Only when somebody asked for exactly that. [waits: up to 15 s]
esp_err_t segap_usb_login_read(const char *serial, segap_why_t *why);
void segap_usb_server(bool connected, bool answers_logins);     // by the agent: whether asking makes sense [any]

// Settings that failed are sent once more, and SegAP chooses the board's HaLow channel again; NULL = all boards [any]
void segap_usb_try_again(const char *serial);
// Passed on to the board's API, its answer as JSON: HaLow networks around (needs the board's HaLow client), the region's channels (arg:
// region), a restart, its firmware: state, look for a new one, install (arg: version). [waits: up to 30 s]
typedef enum { SEGAP_ASK_HALOW_SCAN, SEGAP_ASK_HALOW_CHANNELS, SEGAP_ASK_RESTART, SEGAP_ASK_FW, SEGAP_ASK_FW_CHECK, SEGAP_ASK_FW_INSTALL } segap_ask_t;
esp_err_t segap_usb_ask(const char *serial, segap_ask_t what, const char *arg, cJSON **answer, segap_why_t *why);

#ifdef __cplusplus
}
#endif
