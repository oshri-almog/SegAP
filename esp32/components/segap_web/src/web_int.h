// Between the files of segap_web only. web.c: the server, who may do what, pages. web_api.c: /api/v1/: who gets where, login, the small
// calls. web_cfg.c: configuration, uplinks, channels. web_board.c: HaLow boards. web_map.c: the network map. web_card.c: position, SD card.
// web_things.c: sensors and switches, the radio's own firmware. web_updates.c: updates from GitHub and the management server.
// web_jobs.c: the task sg_web for what takes longer than a moment. web_diag.c: numbers for looking after it.
#pragma once
#include <stdlib.h>
#include "segap_int.h"
#include "web_doc.h"
#include "web_rules.h"

#define WEB_API "/api/v1/"

// ---- web.c
typedef struct { uint32_t ip, own; bool hotspot; } web_client_t;     // own: our address it talks to; 0 = not IPv4
web_client_t web_client(httpd_req_t *r);
// From one of this device's own networks or over Tailscale, not from an uplink's network
bool web_client_inside(httpd_req_t *r);
bool web_host_check(httpd_req_t *r);
void web_links(cJSON *status);      // adds "links": the pages of the project that stand in the menu
bool web_logged_in(httpd_req_t *r);
// Comes over Tailscale from a person's machine of our own tailnet, and that is enough here: no password. login may be NULL
bool web_by_tailnet(httpd_req_t *r, char login[64]);
bool web_tailnet_login(void);                                   // the switch
esp_err_t web_tailnet_login_set(bool on);
int64_t web_now_ms(void);
// Sets the status, the headers every answer has, and no-store
void web_head(httpd_req_t *r, int status);
// One header's value into buf; "" when it is absent. False: longer than buf.
bool web_header(httpd_req_t *r, const char *name, char *buf, size_t size);
// One value of the query, decoded; "" when it is absent. False: longer than buf, or broken.
bool web_query(httpd_req_t *r, const char *key, char *buf, size_t size);

// ---- web_api.c
esp_err_t web_api(httpd_req_t *r);
// The answer { error: { code, message, problems? } }; problems is taken over. Returns what the handler returns.
esp_err_t web_error(httpd_req_t *r, int status, const char *code, const char *message, cJSON *problems);
esp_err_t web_error_from(httpd_req_t *r, esp_err_t e, const char *message, cJSON *problems);
esp_err_t web_json(httpd_req_t *r, cJSON *answer);              // takes answer over; NULL = no memory
// The request's object, at most max bytes and depth levels; what it holds may be secret: drop() it. NULL: the error is answered, *sent is
// what the handler returns.
cJSON *web_body(httpd_req_t *r, size_t max, int depth, esp_err_t *sent);
// ESP_OK: the page's password is right. Else the refusal is answered, *sent is what the handler returns.
esp_err_t web_check_pass(httpd_req_t *r, const char *password, esp_err_t *sent);

#define WEB_BODY 4096           // all requests but PUT config and the firmware
static inline cJSON *body(httpd_req_t *r, esp_err_t *sent) { return web_body(r, WEB_BODY, 4, sent); }
static inline const char *field(const cJSON *j, const char *key) { return cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(j, key)); }
static inline void drop(cJSON *j) { web_doc_wipe(j); cJSON_Delete(j); }     // requests hold passwords and codes
static inline esp_err_t reply(httpd_req_t *r, int status, cJSON *answer) { web_head(r, status); return web_json(r, answer); }
static inline esp_err_t ok(httpd_req_t *r, cJSON *answer) { return reply(r, 200, answer); }
static inline esp_err_t done(httpd_req_t *r) { return ok(r, cJSON_CreateObject()); }
static inline esp_err_t why_error(httpd_req_t *r, esp_err_t e, const segap_why_t *why) { return web_error_from(r, e, why->text[0] ? why->text : "It failed", NULL); }

typedef enum { WEB_PASS_NONE, WEB_PASS_SET, WEB_PASS_BROKEN } web_pass_state_t;
esp_err_t web_pass_load(void);                                  // at start
web_pass_state_t web_pass_state(void);
extern web_session_t web_sessions[WEB_SESSIONS];                // only used in the server's task

// ---- web_cfg.c
// After a change of the configuration: { rev, changed, trialS }, or why not. Takes res->problems.
esp_err_t web_cfg_answer(httpd_req_t *r, esp_err_t e, segap_cfg_result_t *res);
// For the user, when a change was refused without a text of its own
void web_cfg_why(esp_err_t e, char *out, size_t size);
esp_err_t web_get_config(httpd_req_t *r), web_put_config(httpd_req_t *r), web_post_keep(httpd_req_t *r), web_post_revert(httpd_req_t *r),
    web_post_profile(httpd_req_t *r), web_post_network(httpd_req_t *r), web_post_network_password(httpd_req_t *r), web_post_hotspot_state(httpd_req_t *r),
    web_get_uplinks(httpd_req_t *r), web_post_uplink_use(httpd_req_t *r), web_get_channels(httpd_req_t *r), web_post_survey(httpd_req_t *r);

// ---- web_board.c
esp_err_t web_get_board_config(httpd_req_t *r), web_post_board_config(httpd_req_t *r), web_get_board_config_state(httpd_req_t *r),
    web_post_board_clear(httpd_req_t *r), web_post_board_login_read(httpd_req_t *r), web_post_board_try_again(httpd_req_t *r),
    web_post_board_scan(httpd_req_t *r), web_get_board_channels(httpd_req_t *r), web_post_board_restart(httpd_req_t *r),
    web_get_board_firmware(httpd_req_t *r), web_post_board_firmware(httpd_req_t *r);

// ---- web_map.c
esp_err_t web_get_map(httpd_req_t *r);

// ---- web_card.c
esp_err_t web_get_gps_raw(httpd_req_t *r), web_get_card_files(httpd_req_t *r), web_get_card_file(httpd_req_t *r), web_post_card_delete(httpd_req_t *r),
    web_post_card_format(httpd_req_t *r), web_post_card_eject(httpd_req_t *r);

// ---- web_things.c
esp_err_t web_get_things(httpd_req_t *r), web_post_things(httpd_req_t *r), web_get_radio(httpd_req_t *r), web_post_radio_echo(httpd_req_t *r);

// ---- web_updates.c
esp_err_t web_get_updates(httpd_req_t *r), web_post_updates_check(httpd_req_t *r), web_post_updates_install(httpd_req_t *r), web_post_updates_server(httpd_req_t *r);

// ---- web_jobs.c
typedef enum { JOB_IDLE, JOB_RUNNING, JOB_DONE, JOB_FAILED } job_state_t;
extern const char *const web_job_words[];                       // "idle", "running", "done", "failed"
void web_take(void);                                            // the lock of everything a job and the server's task share
void web_give(void);

// The rest of a request in sg_web, which answers it: fn gets the request and args, which are taken over (and wiped afterwards). One after
// the other, at most four waiting: else, and during a firmware upload, 409. fn: anything but ESP_OK closes the connection, for an answer that
// broke off. Returns what the handler returns.
typedef esp_err_t (*web_later_fn)(httpd_req_t *r, const cJSON *args);
esp_err_t web_later(httpd_req_t *r, web_later_fn fn, cJSON *args);
// fn(n) in sg_web, for a job whose result somebody asks for later. Each kind has one place, or as many as n can be.
esp_err_t web_soon(void (*fn)(int n), int n);

esp_err_t web_jobs_start(void);
esp_err_t web_job_scan(void);                                   // one under way: joins it
cJSON *web_job_scan_json(void);
// A new role; a new login for the board itself; or its login read over USB. role, password: only what the job needs.
typedef enum { BOARD_ROLE, BOARD_PASSWORD, BOARD_LOGIN_READ } web_board_do_t;
esp_err_t web_job_board(const char *serial, web_board_do_t what, web_role_t role, const char *password, segap_why_t *why);
cJSON *web_job_board_json(void);
esp_err_t web_job_ping(const char *target, const char *uplink, segap_why_t *why);   // uplink "" = as the board routes
cJSON *web_job_ping_json(void);
esp_err_t web_job_upload(httpd_req_t *r);                       // the handler for POST firmware: the answer comes later

// ---- web_diag.c
cJSON *web_diag_json(void);     // measures only when asked: costs nothing in between
