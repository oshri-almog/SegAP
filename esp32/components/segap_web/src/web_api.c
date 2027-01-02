// The API of the setup page: API.md. Runs in the web server's task.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_random.h"
#include "esp_timer.h"
#include "mbedtls/pkcs5.h"
#include "mbedtls/platform_util.h"
#include "web_int.h"

// ---------------------------------------------------------------- answers

esp_err_t web_json(httpd_req_t *r, cJSON *answer) {
    char *text = answer ? cJSON_PrintUnformatted(answer) : NULL;
    cJSON_Delete(answer);
    if (!text) {
        web_head(r, 503);
        httpd_resp_set_type(r, HTTPD_TYPE_JSON);
        return httpd_resp_sendstr(r, "{\"error\":{\"code\":\"unavailable\",\"message\":\"Not enough memory\"}}");
    }
    httpd_resp_set_type(r, HTTPD_TYPE_JSON);
    esp_err_t e = httpd_resp_sendstr(r, text);
    cJSON_free(text);
    return e;
}

esp_err_t web_error(httpd_req_t *r, int status, const char *code, const char *message, cJSON *problems) {
    cJSON *j = cJSON_CreateObject(), *e = cJSON_AddObjectToObject(j, "error");
    cJSON_AddStringToObject(e, "code", code);
    cJSON_AddStringToObject(e, "message", message);
    if (problems && !cJSON_AddItemToObject(e, "problems", problems)) cJSON_Delete(problems);
    web_head(r, status);
    esp_err_t sent = web_json(r, j);
    // A small rest of the request is read and dropped by the server; for a large one the connection is closed instead.
    return r->content_len > 8192 ? ESP_FAIL : sent;
}

esp_err_t web_error_from(httpd_req_t *r, esp_err_t e, const char *message, cJSON *problems) {
    static const struct { const char *code; int status; } map[] = {
        { "invalid", 400 }, { "conflict", 409 }, { "busy", 409 }, { "unavailable", 503 }, { "timeout", 504 }, { "forbidden", 403 } };
    const char *code = segap_err_code(e);
    int status = 500;
    for (size_t i = 0; i < sizeof map / sizeof *map; i++) if (!strcmp(map[i].code, code)) status = map[i].status;
    return web_error(r, status, code, message, problems);
}

// ---------------------------------------------------------------- the request's object

#define BODY_MS 10000           // for all of it: the server has one task, and this comes before any login
#define BODY_LARGE_MS 30000     // for a large one, which only comes after the login

cJSON *web_body(httpd_req_t *r, size_t max, int depth, esp_err_t *sent) {
    size_t len = r->content_len;
    if (len > max) { *sent = web_error(r, 413, "invalid", "The request is too large", NULL); return NULL; }
    char *text = malloc(len + 1);
    if (!text) { *sent = web_error(r, 503, "unavailable", "Not enough memory", NULL); return NULL; }
    int64_t end = web_now_ms() + (max > WEB_BODY ? BODY_LARGE_MS : BODY_MS);
    for (size_t have = 0; have < len; ) {
        int n = httpd_req_recv(r, text + have, len - have);     // waits up to 5 s
        bool late = web_now_ms() >= end;
        if (n == HTTPD_SOCK_ERR_TIMEOUT && !late) continue;
        if (n <= 0 || (late && have + (size_t)n < len)) {
            mbedtls_platform_zeroize(text, len);
            free(text);
            *sent = ESP_FAIL;
            return NULL;
        }
        have += (size_t)n;
    }
    text[len] = 0;
    cJSON *j = web_json_ok(text, len, depth) ? cJSON_ParseWithLength(text, len) : NULL;
    mbedtls_platform_zeroize(text, len);
    free(text);
    if (cJSON_IsObject(j)) return j;
    cJSON_Delete(j);
    *sent = web_error(r, 400, "invalid", "The request must be a JSON object", NULL);
    return NULL;
}

// ---------------------------------------------------------------- the page's password

web_session_t web_sessions[WEB_SESSIONS];
static web_limit_t limit;
static web_pass_state_t pass_state = WEB_PASS_BROKEN;
static web_hash_t pass;

web_pass_state_t web_pass_state(void) { return pass_state; }
bool segap_web_in_setup(void) { return pass_state == WEB_PASS_NONE; }

esp_err_t web_pass_load(void) {
    char text[WEB_HASH_SIZE];
    esp_err_t e = segap_secret_get(SEGAP_SECRET_PAGE, text, sizeof text);
    if (e == ESP_OK && !web_hash_parse(text, &pass)) e = ESP_ERR_INVALID_RESPONSE;
    // Any other error must not look like a new board: that would let the next one on the hotspot choose a password.
    pass_state = e == ESP_OK ? WEB_PASS_SET : e == ESP_ERR_NOT_FOUND ? WEB_PASS_NONE : WEB_PASS_BROKEN;
    return e == ESP_ERR_NOT_FOUND ? ESP_OK : e;
}

static bool derive(const char *password, web_hash_t *h) {
    return !mbedtls_pkcs5_pbkdf2_hmac_ext(MBEDTLS_MD_SHA256, (const unsigned char *)password, strlen(password),
                                          h->salt, WEB_SALT, h->rounds, WEB_KEY, h->key);
}

static bool pass_right(const char *password) {
    web_hash_t h = pass;
    bool right = strlen(password) <= WEB_PASS_MAX && derive(password, &h) && web_equal(h.key, pass.key, WEB_KEY);
    mbedtls_platform_zeroize(&h, sizeof h);
    return right;
}

// As many rounds as this chip does in about 0.3 s
static uint32_t rounds_here(void) {
    web_hash_t h = { .rounds = 2000 };
    int64_t t = esp_timer_get_time();
    if (!derive("measuring", &h)) return WEB_ROUNDS_MIN;
    t = esp_timer_get_time() - t;
    int64_t rounds = t > 0 ? 2000LL * 300000 / t : WEB_ROUNDS_MIN;
    return rounds < WEB_ROUNDS_MIN ? WEB_ROUNDS_MIN : rounds > WEB_ROUNDS_MAX ? WEB_ROUNDS_MAX : (uint32_t)rounds;
}

static esp_err_t pass_store(const char *password) {
    char text[WEB_HASH_SIZE];
    web_hash_t h = { .rounds = rounds_here() };
    esp_fill_random(h.salt, sizeof h.salt);
    if (!derive(password, &h)) return ESP_FAIL;
    web_hash_text(&h, text);
    esp_err_t e = segap_secret_set(SEGAP_SECRET_PAGE, text);
    if (e != ESP_OK) return e;
    pass = h;
    pass_state = WEB_PASS_SET;
    return ESP_OK;
}

static esp_err_t log_in(httpd_req_t *r) {
    uint8_t token[WEB_TOKEN];
    char text[2 * WEB_TOKEN + 1], cookie[128];
    esp_fill_random(token, sizeof token);
    web_session_add(web_sessions, token, web_now_ms(), text);
    snprintf(cookie, sizeof cookie, "segap=%s; Path=/; HttpOnly; SameSite=Strict", text);
    httpd_resp_set_hdr(r, "Set-Cookie", cookie);
    return done(r);
}

esp_err_t web_check_pass(httpd_req_t *r, const char *password, esp_err_t *sent) {
    uint32_t ip = web_client(r).ip, wait = web_limit_wait(&limit, ip, web_now_ms());
    if (wait) {
        char seconds[12], text[80];
        snprintf(seconds, sizeof seconds, "%lu", (unsigned long)wait);
        snprintf(text, sizeof text, "Too many wrong passwords. Try again in %lu seconds.", (unsigned long)wait);
        httpd_resp_set_hdr(r, "Retry-After", seconds);
        *sent = web_error(r, 429, "rate_limited", text, NULL);
        return ESP_ERR_INVALID_STATE;
    }
    bool right = password && pass_right(password);
    web_limit_result(&limit, ip, right, web_now_ms());
    if (right) return ESP_OK;
    segap_log(ESP_LOG_WARN, SEGAP_LOG_WEB, "wrong password for the setup page from " IPSTR, IP2STR((const esp_ip4_addr_t *)&ip));
    *sent = web_error(r, 401, "wrong_password", "Wrong password", NULL);
    return ESP_ERR_NOT_ALLOWED;
}

static esp_err_t post_login(httpd_req_t *r) {
    esp_err_t sent;
    if (pass_state == WEB_PASS_NONE) return web_error(r, 409, "setup", "This device has no password yet", NULL);
    if (pass_state == WEB_PASS_BROKEN) {
        return web_error(r, 503, "unavailable", "The stored password can't be read. Reset the device: hold its button for 10 seconds, or type reset on its USB console.", NULL);
    }
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    esp_err_t e = web_check_pass(r, field(j, "password"), &sent);
    drop(j);
    return e == ESP_OK ? log_in(r) : sent;
}

static esp_err_t post_logout(httpd_req_t *r) {
    char cookies[1024], token[2 * WEB_TOKEN + 1];
    web_session_t *s = web_header(r, "Cookie", cookies, sizeof cookies) && web_cookie(cookies, "segap", token, sizeof token)
                     ? web_session_find(web_sessions, token, web_now_ms()) : NULL;
    if (s) memset(s, 0, sizeof *s);
    httpd_resp_set_hdr(r, "Set-Cookie", "segap=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
    return done(r);
}

// A network's password is known to everybody on it
static bool is_network_password(const char *password) {
    cJSON *doc = segap_cfg_get(NULL);
    const cJSON *g;
    bool same = false;
    cJSON_ArrayForEach(g, cJSON_GetObjectItemCaseSensitive(doc, "groups")) {
        const char *p = field(g, "password");
        if (p && !strcmp(p, password)) same = true;
    }
    drop(doc);
    return same;
}

static esp_err_t set_password(httpd_req_t *r, const cJSON *j) {
    esp_err_t sent;
    bool first = pass_state == WEB_PASS_NONE;
    if (pass_state == WEB_PASS_BROKEN) return web_error(r, 503, "unavailable", "The stored password can't be read. Reset the device first.", NULL);
    if (!first && !web_logged_in(r)) return web_error(r, 401, "login", "Log in first", NULL);
    const char *password = field(j, "password"), *problem = password ? web_pass_problem(password) : "Type a password";
    if (!problem && is_network_password(password)) problem = "Choose another password than the hotspot's: everybody on the hotspot knows that one";
    if (problem) return web_error(r, 400, "invalid", problem, NULL);
    if (!first && web_check_pass(r, field(j, "old"), &sent) != ESP_OK) return sent;
    if (pass_store(password) != ESP_OK) return web_error(r, 500, "failed", "The password could not be stored", NULL);
    memset(web_sessions, 0, sizeof web_sessions);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_WEB, first ? "the setup page has a password now" : "the setup page's password was changed");
    return log_in(r);
}

static esp_err_t post_password(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    sent = set_password(r, j);
    drop(j);
    return sent;
}

static esp_err_t get_session(httpd_req_t *r) {
    segap_hotspot_t h = { 0 };
    segap_net_hotspot(&h);
    char address[16];
    snprintf(address, sizeof address, IPSTR, IP2STR(&h.ip));
    cJSON *j = cJSON_CreateObject();
    char login[64] = "";
    bool tailnet = web_by_tailnet(r, login), setup = pass_state == WEB_PASS_NONE && !tailnet;
    cJSON_AddBoolToObject(j, "setup", setup);
    cJSON_AddBoolToObject(j, "admitted", !setup || web_client(r).hotspot);
    cJSON_AddBoolToObject(j, "loggedIn", web_logged_in(r));
    if (tailnet) cJSON_AddStringToObject(j, "tailnet", login);
    cJSON_AddStringToObject(j, "product", segap_ident()->product);
    cJSON_AddStringToObject(j, "name", segap_ident()->hostname);
    if (setup) {        // where to go when this isn't the hotspot; its name is on the air anyway
        cJSON_AddStringToObject(j, "hotspot", h.ssid);
        cJSON_AddStringToObject(j, "address", h.ip.addr ? address : "");
    }
    return ok(r, j);
}

// ---------------------------------------------------------------- state and settings

static esp_err_t get_status(httpd_req_t *r) {
    segap_usb_watch(20);
    cJSON *s = segap_status_json();
    web_links(s);
    cJSON_AddBoolToObject(s, "tailnetLogin", web_tailnet_login());
    cJSON_AddBoolToObject(s, "password", pass_state == WEB_PASS_SET);
    return ok(r, s);
}

static esp_err_t get_settings(httpd_req_t *r) {
    char rev[SEGAP_REV_SIZE];
    cJSON *doc = segap_cfg_stored(rev), *j = doc ? web_doc_settings(doc) : NULL;
    drop(doc);
    cJSON_AddStringToObject(j, "rev", rev);
    return ok(r, j);
}

typedef struct { const char *ssid, *password, *address; } hotspot_edit_t;

static esp_err_t hotspot_edit(cJSON *doc, void *arg, segap_why_t *why) {
    const hotspot_edit_t *h = arg;
    const char *problem = web_doc_hotspot(doc, h->ssid, h->password, h->address);
    return problem ? segap_fail(why, ESP_FAIL, "%s", problem) : ESP_OK;
}

static esp_err_t post_hotspot(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    hotspot_edit_t h = { field(j, "ssid"), field(j, "password"), field(j, "address") };
    if (!h.ssid && !h.password && !h.address) sent = web_error(r, 400, "invalid", "ssid, password or address is required", NULL);
    else {
        segap_cfg_result_t res = { 0 };
        esp_err_t e = segap_cfg_edit(hotspot_edit, &h, SEGAP_BY_PAGE_TRIAL, &res);
        sent = web_cfg_answer(r, e, &res);
    }
    drop(j);
    return sent;
}

static esp_err_t get_scan(httpd_req_t *r) { return ok(r, web_job_scan_json()); }

static esp_err_t post_scan(httpd_req_t *r) {
    esp_err_t e = web_job_scan();
    if (e != ESP_OK) return web_error_from(r, e, "Something else is under way. Try again in a moment.", NULL);
    return reply(r, 202, web_job_scan_json());
}

static esp_err_t wifi_change(httpd_req_t *r, bool remove) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    const char *ssid = field(j, "ssid"), *password = remove ? NULL : field(j, "password");
    if (!ssid || !ssid[0]) sent = web_error(r, 400, "invalid", "Choose or type the network's name", NULL);
    else if (!remove && !password) sent = web_error(r, 400, "invalid", "The password is missing (\"\" for an open network)", NULL);
    else {
        segap_cfg_result_t res = { 0 };
        esp_err_t e = segap_cfg_set_wifi(ssid, password, SEGAP_BY_PAGE_TRIAL, &res);
        sent = web_cfg_answer(r, e, &res);
    }
    drop(j);
    return sent;
}

static esp_err_t post_wifi(httpd_req_t *r) { return wifi_change(r, false); }
static esp_err_t post_wifi_forget(httpd_req_t *r) { return wifi_change(r, true); }

// ---------------------------------------------------------------- the management server

static esp_err_t post_enroll(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    segap_why_t why = { 0 };
    const char *server = field(j, "server"), *code = field(j, "code");
    esp_err_t e = server && server[0] ? segap_agent_enroll(server, code && code[0] ? code : NULL, &why)
                                      : segap_fail(&why, ESP_ERR_INVALID_ARG, "Paste the enrollment link, or type the code and the server's address");
    drop(j);
    if (e != ESP_OK) return why_error(r, e, &why);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_WEB, "enrollment started from the setup page");
    return done(r);
}

static esp_err_t post_enroll_forget(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    bool tailnet = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(j, "tailscale"));
    drop(j);
    segap_agent_forget();
    if (tailnet) segap_ts_reset();
    segap_log(ESP_LOG_INFO, SEGAP_LOG_WEB, tailnet ? "left the management server and the tailnet" : "left the management server");
    return done(r);
}

// ---------------------------------------------------------------- HaLow boards

static esp_err_t get_board_job(httpd_req_t *r) { return ok(r, web_job_board_json()); }

static esp_err_t board_job(httpd_req_t *r, const char *serial, web_board_do_t what, web_role_t role, const char *password) {
    segap_why_t why = { 0 };
    esp_err_t e = web_job_board(serial, what, role, password, &why);
    return e == ESP_OK ? reply(r, 202, web_job_board_json()) : why_error(r, e, &why);
}

static esp_err_t post_board_role(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    const char *serial = field(j, "serial");
    web_role_t role;
    sent = serial && serial[0] && web_doc_role_parse(field(j, "role"), &role) ? board_job(r, serial, BOARD_ROLE, role, NULL)
         : web_error(r, 400, "invalid", "serial and role (gives, gets or off) are required", NULL);
    drop(j);
    return sent;
}

static esp_err_t post_board_password(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    const char *serial = field(j, "serial"), *password = field(j, "password");
    if (!serial || !serial[0] || !password) sent = web_error(r, 400, "invalid", "Type the HaLow board's new password", NULL);
    else if (!cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(j, "confirm"))) sent = web_error(r, 400, "invalid", "Confirm that the HaLow board gets a new password", NULL);
    else sent = board_job(r, serial, BOARD_PASSWORD, WEB_ROLE_IDLE, password);
    drop(j);
    return sent;
}

static esp_err_t post_board_login(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    segap_why_t why = { 0 };
    const char *serial = field(j, "serial"), *user = field(j, "user"), *password = field(j, "password");
    esp_err_t e = serial && user && user[0] && password ? segap_usb_login_set(serial, user, password, &why)
                                                        : segap_fail(&why, ESP_ERR_INVALID_ARG, "Type the HaLow board's user name and password");
    drop(j);
    return e == ESP_OK ? done(r) : why_error(r, e, &why);
}

// ---------------------------------------------------------------- diagnostics

static esp_err_t get_diag(httpd_req_t *r) { return ok(r, web_diag_json()); }
static esp_err_t get_ping(httpd_req_t *r) { return ok(r, web_job_ping_json()); }

static esp_err_t post_ping(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    segap_why_t why = { 0 };
    const char *target = field(j, "target"), *uplink = field(j, "uplink");
    esp_err_t e = web_job_ping(target ? target : "", uplink ? uplink : "", &why);
    drop(j);
    return e == ESP_OK ? reply(r, 202, web_job_ping_json()) : why_error(r, e, &why);
}

// ---------------------------------------------------------------- log, firmware, restart, reset

static esp_err_t get_log(httpd_req_t *r) {
    char query[64] = "", kind[8] = "app", lines[8] = "300";
    httpd_req_get_url_query_str(r, query, sizeof query);
    httpd_query_key_value(query, "kind", kind, sizeof kind);
    httpd_query_key_value(query, "lines", lines, sizeof lines);
    int n = atoi(lines);
    if (strcmp(kind, "app") && strcmp(kind, "radio") && strcmp(kind, "usb")) return web_error(r, 400, "invalid", "kind must be app, radio or usb", NULL);
    char *text = segap_log_read(kind, n < 1 ? 1 : n > 2000 ? 2000 : n);
    if (!text) return web_error(r, 503, "unavailable", "The log can't be read right now", NULL);
    web_head(r, 200);
    httpd_resp_set_type(r, "text/plain; charset=utf-8");
    esp_err_t e = httpd_resp_sendstr(r, text);
    free(text);
    return e;
}

static esp_err_t run_command(httpd_req_t *r, const cJSON *args) {
    char *out = NULL;
    segap_why_t why = { 0 };
    esp_err_t e = segap_console_run(field(args, "line"), cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(args, "dangerous")), 10000, &out, &why);
    if (e != ESP_OK) return web_error_from(r, e, why.text[0] ? why.text : "The command failed", NULL);
    cJSON *j = cJSON_CreateObject();
    cJSON_AddStringToObject(j, "output", out);
    free(out);
    return ok(r, j);
}

static esp_err_t post_console(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    const char *line = field(j, "line");
    if (line && line[0]) return web_later(r, run_command, j);
    drop(j);
    return web_error(r, 400, "invalid", "Type a command", NULL);
}

// The dump as it lies in the flash, for ESP-IDF's tools. It holds the tasks' stacks, and so perhaps passwords: only after the login.
static esp_err_t get_crash(httpd_req_t *r) {
    segap_crash_t c;
    if (!segap_crash(&c) || !c.size) return web_error(r, 404, "unavailable", "There is no crash dump", NULL);
    char *piece = malloc(4096), name[80];
    if (!piece) return web_error(r, 503, "unavailable", "Not enough memory", NULL);
    snprintf(name, sizeof name, "attachment; filename=\"crash-%s-%.8s.bin\"", c.version[0] ? c.version : "unknown", c.sha);
    web_head(r, 200);
    httpd_resp_set_type(r, "application/octet-stream");
    httpd_resp_set_hdr(r, "Content-Disposition", name);
    esp_err_t e = ESP_OK;
    size_t n = 1;
    for (uint32_t at = 0; e == ESP_OK && at < c.size; at += n) {
        n = 4096;
        e = segap_crash_read(at, piece, &n);
        if (e == ESP_OK && !n) e = ESP_FAIL;        // erased meanwhile
        if (e == ESP_OK) e = httpd_resp_send_chunk(r, piece, (ssize_t)n);
    }
    mbedtls_platform_zeroize(piece, 4096);
    free(piece);
    return e == ESP_OK ? httpd_resp_send_chunk(r, NULL, 0) : ESP_FAIL;      // broken off: the browser sees that it isn't complete
}

static esp_err_t post_crash_erase(httpd_req_t *r) {
    esp_err_t e = segap_crash_erase();
    return e == ESP_OK ? done(r) : web_error_from(r, e, "The crash dump could not be removed", NULL);
}

static esp_err_t post_tailnet_login(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    const cJSON *on = cJSON_GetObjectItemCaseSensitive(j, "on");
    bool ok_ = cJSON_IsBool(on), yes = cJSON_IsTrue(on);
    drop(j);
    if (!ok_) return web_error(r, 400, "invalid", "on must be true or false", NULL);
    if (!yes && pass_state != WEB_PASS_SET) return web_error(r, 409, "setup", "Choose a password for this page first: without one nobody could open it any more over the network", NULL);
    if (web_tailnet_login_set(yes) != ESP_OK) return web_error(r, 500, "failed", "It could not be stored", NULL);
    return done(r);
}

static esp_err_t post_remote(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(j, "on");
    bool right = cJSON_IsBool(v), on = cJSON_IsTrue(v);
    drop(j);
    if (!right) return web_error(r, 400, "invalid", "on must be true or false", NULL);
    esp_err_t e = segap_remote_allow(on);
    return e == ESP_OK ? done(r) : web_error_from(r, e, "The setting could not be saved", NULL);
}

// Releases on GitHub: started here, followed in status.update
static esp_err_t post_update_check(httpd_req_t *r) {
    segap_why_t why = { 0 };
    esp_err_t e = segap_release_check(&why);
    return e == ESP_OK ? done(r) : why_error(r, e, &why);
}

static esp_err_t post_update_install(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    segap_why_t why = { 0 };
    const char *v = field(j, "version");
    esp_err_t e = segap_release_install(v, &why);
    drop(j);
    if (e != ESP_OK) return why_error(r, e, &why);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_WEB, "a release is installed from the setup page");
    return done(r);
}

static esp_err_t post_firmware_keep(httpd_req_t *r) {
    esp_err_t e = segap_confirm_update();
    return e == ESP_OK ? done(r) : web_error_from(r, e, "The firmware could not be confirmed", NULL);
}

static esp_err_t post_restart(httpd_req_t *r) {
    esp_err_t sent = done(r);
    segap_restart("setup page", 1000);
    return sent;
}

static esp_err_t post_reset(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    const char *word = field(j, "confirm");
    bool sure = word && !strcmp(word, "reset");
    drop(j);
    if (!sure) return web_error(r, 400, "invalid", "confirm must be \"reset\"", NULL);
    sent = done(r);
    segap_log(ESP_LOG_WARN, SEGAP_LOG_WEB, "reset to a new board from the setup page");
    segap_factory_reset();
    return sent;
}

// ---------------------------------------------------------------- look again, and a look at the main USB port

static esp_err_t post_ethernet_look(httpd_req_t *r) { segap_eth_look(); return done(r); }
static esp_err_t post_gps_look(httpd_req_t *r) { segap_gps_look(); return done(r); }
static esp_err_t post_card_mount(httpd_req_t *r) { segap_store_mount(); return done(r); }

static esp_err_t post_console_computer(httpd_req_t *r) {
    cJSON *j = cJSON_CreateObject();
    cJSON_AddBoolToObject(j, "computer", segap_main_port_computer());
    return ok(r, j);
}

// ---------------------------------------------------------------- who gets where

static const struct { httpd_method_t method; const char *path; esp_err_t (*handler)(httpd_req_t *r); bool open; } routes[] = {
    { HTTP_GET, "session", get_session, true },
    { HTTP_POST, "login", post_login, true },
    { HTTP_POST, "password", post_password, true },     // checks the session itself: the first one has none
    { HTTP_POST, "logout", post_logout, false },
    { HTTP_GET, "status", get_status, false },
    { HTTP_GET, "settings", get_settings, false },
    { HTTP_GET, "config", web_get_config, false },
    { HTTP_PUT, "config", web_put_config, false },
    { HTTP_POST, "settings/keep", web_post_keep, false },
    { HTTP_POST, "settings/revert", web_post_revert, false },
    { HTTP_POST, "profile", web_post_profile, false },
    { HTTP_POST, "network", web_post_network, false },
    { HTTP_POST, "network/password", web_post_network_password, false },
    { HTTP_POST, "hotspot", post_hotspot, false },
    { HTTP_POST, "hotspot/state", web_post_hotspot_state, false },
    { HTTP_GET, "uplinks", web_get_uplinks, false },
    { HTTP_POST, "uplink/use", web_post_uplink_use, false },
    { HTTP_GET, "channels", web_get_channels, false },
    { HTTP_POST, "channels/survey", web_post_survey, false },
    { HTTP_GET, "map", web_get_map, false },
    { HTTP_GET, "wifi/scan", get_scan, false },
    { HTTP_POST, "wifi/scan", post_scan, false },
    { HTTP_POST, "wifi", post_wifi, false },
    { HTTP_POST, "wifi/forget", post_wifi_forget, false },
    { HTTP_POST, "enroll", post_enroll, false },
    { HTTP_POST, "enroll/forget", post_enroll_forget, false },
    { HTTP_GET, "board/job", get_board_job, false },
    { HTTP_POST, "board/role", post_board_role, false },
    { HTTP_POST, "board/password", post_board_password, false },
    { HTTP_POST, "board/login", post_board_login, false },
    { HTTP_POST, "board/login-read", web_post_board_login_read, false },
    { HTTP_POST, "board/clear", web_post_board_clear, false },
    { HTTP_POST, "board/try-again", web_post_board_try_again, false },
    { HTTP_GET, "board/config", web_get_board_config, false },
    { HTTP_POST, "board/config", web_post_board_config, false },
    { HTTP_GET, "board/config/state", web_get_board_config_state, false },
    { HTTP_POST, "board/halow-scan", web_post_board_scan, false },
    { HTTP_GET, "board/halow-channels", web_get_board_channels, false },
    { HTTP_POST, "board/restart", web_post_board_restart, false },
    { HTTP_GET, "board/firmware", web_get_board_firmware, false },
    { HTTP_POST, "board/firmware", web_post_board_firmware, false },
    { HTTP_POST, "usb/console-computer", post_console_computer, false },
    { HTTP_POST, "ethernet/look", post_ethernet_look, false },
    { HTTP_POST, "gps/look", post_gps_look, false },
    { HTTP_GET, "gps/raw", web_get_gps_raw, false },
    { HTTP_POST, "card/mount", post_card_mount, false },
    { HTTP_POST, "card/eject", web_post_card_eject, false },
    { HTTP_GET, "card/files", web_get_card_files, false },
    { HTTP_GET, "card/file", web_get_card_file, false },
    { HTTP_POST, "card/delete", web_post_card_delete, false },
    { HTTP_POST, "card/format", web_post_card_format, false },
    { HTTP_GET, "diagnostics", get_diag, false },
    { HTTP_GET, "ping", get_ping, false },
    { HTTP_POST, "ping", post_ping, false },
    { HTTP_GET, "log", get_log, false },
    { HTTP_POST, "firmware", web_job_upload, false },
    { HTTP_POST, "firmware/keep", post_firmware_keep, false },
    { HTTP_POST, "update/check", post_update_check, false },
    { HTTP_POST, "update/install", post_update_install, false },
    { HTTP_POST, "restart", post_restart, false },
    { HTTP_POST, "console", post_console, false },
    { HTTP_GET, "crash", get_crash, false },
    { HTTP_POST, "crash/erase", post_crash_erase, false },
    { HTTP_POST, "remote", post_remote, false },
    { HTTP_POST, "tailnet-login", post_tailnet_login, false },
    { HTTP_POST, "reset", post_reset, false },
};

// A request that changes something must come from our own page: another site can't add this header without being asked first,
// and we never allow it.
static bool from_page(httpd_req_t *r) {
    char with[16], origin[160], host[128];
    if (!web_header(r, "X-Requested-With", with, sizeof with) || strcmp(with, "segap")) return false;
    if (!web_header(r, "Origin", origin, sizeof origin) || !web_header(r, "Host", host, sizeof host)) return false;
    return !origin[0] || web_origin_ok(origin, host);
}

esp_err_t web_api(httpd_req_t *r) {
    const char *path = r->uri + strlen(WEB_API);
    size_t len = web_path_len(path), i;
    bool known = false;
    if (!web_host_check(r)) return web_error(r, 403, "forbidden", "Open this device by its address or its own name", NULL);
    for (i = 0; i < sizeof routes / sizeof *routes; i++) {
        if (strlen(routes[i].path) != len || strncmp(routes[i].path, path, len)) continue;
        known = true;
        if ((int)routes[i].method == r->method) break;
    }
    if (i == sizeof routes / sizeof *routes) {
        return known ? web_error(r, 405, "invalid", "Not this method", NULL) : web_error(r, 404, "unavailable", "There is no such call", NULL);
    }
    if (r->method != HTTP_GET && !from_page(r)) return web_error(r, 403, "forbidden", "Send the header X-Requested-With: segap", NULL);
    bool setup = pass_state == WEB_PASS_NONE && !web_by_tailnet(r, NULL);
    if (setup && routes[i].handler != get_session && !web_client(r).hotspot) {
        return web_error(r, 403, "setup_hotspot", "This device isn't set up yet. Connect to its hotspot to do that.", NULL);
    }
    if (!routes[i].open && !web_logged_in(r)) {
        return web_error(r, 401, setup ? "setup" : "login", setup ? "Choose a password first" : "Log in first", NULL);
    }
    return routes[i].handler(r);
}
