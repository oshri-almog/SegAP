// The web server's rules without ESP-IDF calls, so that test/test_web.c runs them on a PC.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// ---- requests
size_t web_path_len(const char *uri);           // up to the query
// Safe to give to cJSON: it calls itself for every nested level, and a \u0000 would silently cut a text (a password). Also safe to put into
// another document as it is: one value that closes only at its end.
bool web_json_ok(const char *text, size_t len, int max_depth);
// The Host header names this board: an IP address (a foreign name pointed at us can't show one), or one of names, which also
// count with an ending that home routers add. Else the page of another site could talk to the board through the browser.
bool web_host_ok(const char *host, const char *const *names, size_t n);
bool web_origin_ok(const char *origin, const char *host);   // the Origin header is the page served under this Host
bool web_cookie(const char *header, const char *name, char *out, size_t size);  // value of a cookie; false: none, or too long
bool web_url_decode(char *text);                 // %41 and + in place; false: broken, or a 0 in it
bool web_hex(const char *text, size_t digits);  // exactly that many hex digits
// The client is on the hotspot. Addresses in network byte order. A device elsewhere can't fake it: the answers to such an
// address go to the hotspot, so no connection comes about.
bool web_on_hotspot(uint32_t peer, uint32_t local, uint32_t ap_ip, uint32_t ap_mask);
// The same for any network of ours, whichever of our addresses it asks; and for the tailnet, where both ends must be Tailscale's: on an
// uplink's network somebody can send to our Tailscale address too.
bool web_in_subnet(uint32_t peer, uint32_t ip, uint32_t mask);
bool web_on_tailnet(uint32_t peer, uint32_t local, uint32_t own);

// ---- the page's password
#define WEB_PASS_MIN 8
#define WEB_PASS_MAX 64
const char *web_pass_problem(const char *password);     // for the user, NULL = good

#define WEB_SALT 16
#define WEB_KEY 32
#define WEB_HASH_SIZE 128                       // "pbkdf2-sha256$<rounds>$<salt hex>$<key hex>"
#define WEB_ROUNDS_MIN 10000
#define WEB_ROUNDS_MAX 1000000
typedef struct { uint32_t rounds; uint8_t salt[WEB_SALT], key[WEB_KEY]; } web_hash_t;
void web_hash_text(const web_hash_t *h, char out[WEB_HASH_SIZE]);
bool web_hash_parse(const char *text, web_hash_t *h);
bool web_equal(const void *a, const void *b, size_t n); // in constant time

// A new admin password for a HaLow board: it has to survive its console and HTTP Basic. For the user, NULL = good
const char *web_board_pass_problem(const char *password);
bool web_target_ok(const char *text);           // looks like an address or a host name, for a ping
bool web_uplink_ok(const char *name);           // "wifi", "eth", "usbeth", "usbport", "usb", "usb:<link id>"

// ---- files of the SD card
bool web_file_ok(const char *path);             // "track/2027-01-01.csv": one folder, one file, no part begins with a dot
bool web_folder_ok(const char *name);           // "track", or "" = the folders themselves
// One line of a track (time, lat, lon, alt, speed, course, accuracy, satellites; time: ISO 8601, or seconds or ms since 1970) as a point of
// a GPX file. False: no point (a heading, a broken line).
#define WEB_GPX_POINT 200
bool web_gpx_point(const char *line, char out[WEB_GPX_POINT]);

// ---- sessions
#define WEB_SESSIONS 8
#define WEB_TOKEN 32
#define WEB_SESSION_IDLE_MS (12 * 3600 * 1000LL)
#define WEB_SESSION_MAX_MS (7 * 24 * 3600 * 1000LL)
typedef struct { bool used; uint8_t token[WEB_TOKEN]; int64_t made_ms, seen_ms; } web_session_t;
// token: random bytes from the caller. text: the cookie's value. The longest unused session makes room.
void web_session_add(web_session_t s[WEB_SESSIONS], const uint8_t token[WEB_TOKEN], int64_t now_ms, char text[2 * WEB_TOKEN + 1]);
web_session_t *web_session_find(web_session_t s[WEB_SESSIONS], const char *text, int64_t now_ms);   // NULL = not logged in

// ---- wrong passwords
#define WEB_LIMIT_FREE 5            // wrong ones without a wait
#define WEB_LIMIT_ALL 30            // wrong ones a minute from all addresses together
typedef struct { uint32_t ip; int fails; int64_t last_ms, until_ms; } web_limit_entry_t;
typedef struct { web_limit_entry_t e[8]; int all; int64_t all_from_ms; } web_limit_t;
uint32_t web_limit_wait(const web_limit_t *l, uint32_t ip, int64_t now_ms);     // seconds until a password is looked at, 0 = now
void web_limit_result(web_limit_t *l, uint32_t ip, bool good, int64_t now_ms);
