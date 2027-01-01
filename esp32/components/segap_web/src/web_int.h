// Between the files of segap_web only. web.c: the server, who may do what, pages. web_api.c: /api/v1/. web_jobs.c: what takes
// longer than a moment (scan, HaLow board, ping, firmware upload), in the task sg_web. web_diag.c: numbers for looking after it.
#pragma once
#include "segap_int.h"
#include "web_doc.h"
#include "web_rules.h"

#define WEB_API "/api/v1/"

// ---- web.c
typedef struct { uint32_t ip; bool hotspot; } web_client_t;     // ip 0 = not IPv4
web_client_t web_client(httpd_req_t *r);
bool web_host_check(httpd_req_t *r);
bool web_logged_in(httpd_req_t *r);
int64_t web_now_ms(void);
// Sets the status, the headers every answer has, and no-store
void web_head(httpd_req_t *r, int status);
// One header's value into buf; "" when it is absent. False: longer than buf.
bool web_header(httpd_req_t *r, const char *name, char *buf, size_t size);

// ---- web_api.c
esp_err_t web_api(httpd_req_t *r);
// The answer { error: { code, message, problems? } }; problems is taken over. Returns what the handler returns.
esp_err_t web_error(httpd_req_t *r, int status, const char *code, const char *message, cJSON *problems);
esp_err_t web_error_from(httpd_req_t *r, esp_err_t e, const char *message, cJSON *problems);
esp_err_t web_json(httpd_req_t *r, cJSON *answer);              // takes answer over; NULL = no memory

typedef enum { WEB_PASS_NONE, WEB_PASS_SET, WEB_PASS_BROKEN } web_pass_state_t;
esp_err_t web_pass_load(void);                                  // at start
web_pass_state_t web_pass_state(void);
extern web_session_t web_sessions[WEB_SESSIONS];                // only used in the server's task

// ---- web_jobs.c
esp_err_t web_jobs_start(void);
esp_err_t web_job_scan(void);                                   // one under way: joins it
cJSON *web_job_scan_json(void);
// A new role, or with a password a new login for the board itself (role isn't used then)
esp_err_t web_job_board(const char *serial, web_role_t role, const char *password, segap_why_t *why);
cJSON *web_job_board_json(void);
esp_err_t web_job_ping(const char *target, const char *uplink, segap_why_t *why);   // uplink "" = as the board routes
cJSON *web_job_ping_json(void);
esp_err_t web_job_upload(httpd_req_t *r);                       // the handler for POST firmware: the answer comes later
// A command of the board's console; the answer { output } comes later. Takes line (malloc). Returns what the handler returns.
esp_err_t web_job_console(httpd_req_t *r, char *line, bool dangerous);

// ---- web_diag.c
cJSON *web_diag_json(void);     // measures only when asked: costs nothing in between
