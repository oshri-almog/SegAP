// HaLow boards (HaLowRouter) on the USB host port. Rules: segap_int.h.
#pragma once
#include "esp_netif.h"
#include "segap/core.h"

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t segap_usb_start(void);    // [start]

typedef enum {
    SEGAP_BOARD_STARTING,   // attached for less than 30 s and not ready (it shows itself as 303a:1001 at first)
    SEGAP_BOARD_READY,      // network up, address known
    SEGAP_BOARD_NO_LEASE,   // network up, no address from the board
    SEGAP_BOARD_CONSOLE,    // USB networking is off on the board: console only
    SEGAP_BOARD_BUSY,       // its settings are being changed, or it restarts after that
    SEGAP_BOARD_OFF,        // its link is switched off in the config
    SEGAP_BOARD_ERROR,
} segap_board_state_t;

typedef struct {
    char serial[13];            // 12 upper-case hex digits
    char link_id[17];           // the config's usbLinks[].id, "" = no link for this board
    char name[33];              // the link's name, else the board's hostname, else the serial
    char mode[8];               // the board's usb.mode: "off", "lan", "wan", "" = unknown
    char fw[20];                // "" = unknown
    segap_board_state_t state;
    bool up;                    // the network link is up and the board has answered in the last 60 s
    esp_ip4_addr_t ip;          // the board
    esp_ip4_addr_t own_ip;      // our address on the link
    char error[120];            // "" = none. A refused login reads "wrong RC32 password": the server looks for these words
} segap_usb_board_t;

// What is wrong on the USB port when it isn't a board's own state: a device that doesn't answer, one that is no board, a hub.
// For segap_warnings() and the setup page. False: nothing. [any]
bool segap_usb_problem(segap_why_t *out);

// Asks for the boards' links to follow the configuration in force now; followed: they do, and the uplink "usb" has said so to
// segap_net. For segap_net_wait_applied(). [any]
uint32_t segap_usb_follow(void);
bool segap_usb_followed(uint32_t ticket);

#define SEGAP_USB_BOARDS 4
size_t segap_usb_boards(segap_usb_board_t *out, size_t max);                // attached ones only [any]
esp_err_t segap_usb_board(const char *serial, segap_usb_board_t *out);      // any separators and case; ESP_ERR_NOT_FOUND [any]

// The interface to that board, for binding sockets (networks behind the board). NULL = none. Valid until the restart. [any]
esp_netif_t *segap_usb_netif(const char *serial);

// The board's own JSON of GET /api/status or /api/clients as last fetched, and how old it is. Caller owns. NULL = never
// fetched. [any]
typedef enum { SEGAP_BOARD_STATUS, SEGAP_BOARD_CLIENTS } segap_board_json_t;
cJSON *segap_usb_board_json(const char *serial, segap_board_json_t what, uint32_t *age_ms);
// Somebody looks: fetch every 5 s instead of every 15 s, for that long (0 = stop). [any]
void segap_usb_watch(uint32_t seconds);

// The login for the board's API; "admin"/"admin" until set. Wipe it after use. set fetches the status again at once. [waits: flash]
typedef struct { char user[65], pass[129]; } segap_login_t;
esp_err_t segap_usb_login_get(const char *serial, segap_login_t *out);
esp_err_t segap_usb_login_set(const char *serial, const char *user, const char *pass, segap_why_t *why);

// One line on the board's console and its answer, one conversation at a time per board.
// SEGAP_ANSWER_JSON: the answer is the JSON line; SEGAP_ANSWER_OK: the text after "OK"; an "ERR ..." line is ESP_FAIL with the
// board's text; SEGAP_ANSWER_TEXT: everything printed within timeout_ms. Refused: line ends and other control characters in
// line, more than 6000 characters. *answer: caller owns (free), NULL on errors; may be a secret: don't log it.
// ESP_ERR_NOT_FOUND: no such board. ESP_ERR_INVALID_STATE: still in use after timeout_ms. [waits: 2 * timeout_ms]
typedef enum { SEGAP_ANSWER_JSON, SEGAP_ANSWER_OK, SEGAP_ANSWER_TEXT } segap_answer_t;
esp_err_t segap_usb_console(const char *serial, const char *line, segap_answer_t kind, uint32_t timeout_ms, char **answer, segap_why_t *why);

// Makes the board the router on USB (its usb.mode "lan") and adds a link when it has none. Returns when the board accepted;
// it is SEGAP_BOARD_BUSY until it is back, about 15 s. [waits: up to 20 s]
esp_err_t segap_usb_enable_network(const char *serial, segap_why_t *why);

#ifdef __cplusplus
}
#endif
