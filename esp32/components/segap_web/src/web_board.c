// HaLow boards: their own settings, login, search for networks, firmware. API.md. What asks the board waits for it, so it runs in sg_web.
#include <stdio.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "web_int.h"

static esp_err_t not_there(httpd_req_t *r) { return web_error(r, 503, "unavailable", "No HaLow board with this serial number is plugged in", NULL); }

// A copy of the board's state; NULL: it isn't plugged in. free()
static segap_usb_board_t *board_of(const char *serial) {
    segap_usb_board_t *b = heap_caps_calloc(1, sizeof *b, MALLOC_CAP_SPIRAM);
    if (b && serial && serial[0] && segap_usb_board(serial, b) == ESP_OK) return b;
    free(b);
    return NULL;
}

// The serial as segap_usb writes it
static bool plugged_in(const char *serial, char out[13]) {
    segap_usb_board_t *b = board_of(serial);
    if (b) strlcpy(out, b->serial, 13);
    free(b);
    return b;
}

// For a GET that waits: { serial, region? } from the query. False: answered, *sent.
static bool from_query(httpd_req_t *r, cJSON **args, esp_err_t *sent) {
    char serial[32], own[13];
    if (!web_query(r, "serial", serial, sizeof serial) || !serial[0]) { *sent = web_error(r, 400, "invalid", "serial is required", NULL); return false; }
    if (!plugged_in(serial, own)) { *sent = not_there(r); return false; }
    *args = cJSON_CreateObject();
    cJSON_AddStringToObject(*args, "serial", own);
    return true;
}

// For a POST: the request with the serial of a board that is there. NULL: answered, *sent.
static cJSON *for_board(httpd_req_t *r, int depth, esp_err_t *sent) {
    char own[13];
    cJSON *j = web_body(r, WEB_BODY, depth, sent);
    if (!j) return NULL;
    const char *serial = field(j, "serial");
    if (!serial || !serial[0]) *sent = web_error(r, 400, "invalid", "serial is required", NULL);
    else if (!plugged_in(serial, own)) *sent = not_there(r);
    else if (cJSON_ReplaceItemInObjectCaseSensitive(j, "serial", cJSON_CreateString(own))) return j;
    else *sent = web_error(r, 503, "unavailable", "Not enough memory", NULL);
    drop(j);
    return NULL;
}

// ---------------------------------------------------------------- its settings

static esp_err_t load_config(httpd_req_t *r, const cJSON *args) {
    char rev[17] = "";
    esp_err_t e = ESP_FAIL;
    segap_why_t why = { 0 };
    const char *serial = field(args, "serial");
    cJSON *config = segap_usb_config_get(serial, rev, &e, &why);
    if (!config) return why_error(r, e == ESP_OK ? ESP_FAIL : e, &why);
    cJSON *j = cJSON_CreateObject(), *owns;
    cJSON_AddStringToObject(j, "rev", rev);
    cJSON_AddItemToObject(j, "config", config);
    owns = cJSON_AddArrayToObject(j, "owns");
    segap_usb_board_t *b = board_of(serial);
    for (size_t i = 0; b && i < sizeof b->owns / sizeof *b->owns && b->owns[i][0]; i++) cJSON_AddItemToArray(owns, cJSON_CreateString(b->owns[i]));
    free(b);
    return ok(r, j);
}

esp_err_t web_get_board_config(httpd_req_t *r) {
    cJSON *args;
    esp_err_t sent;
    return from_query(r, &args, &sent) ? web_later(r, load_config, args) : sent;
}

static struct { job_state_t state; cJSON *args; char serial[13]; segap_why_t why; } change;     // until the board has accepted it, or not

static void do_change(int n) {
    (void)n;
    segap_why_t why = { 0 };
    web_take();
    cJSON *args = change.args;
    change.args = NULL;
    web_give();
    esp_err_t e = segap_usb_config_set(field(args, "serial"), cJSON_GetObjectItemCaseSensitive(args, "changes"), field(args, "ifRev"), &why);
    segap_log(e == ESP_OK ? ESP_LOG_INFO : ESP_LOG_WARN, SEGAP_LOG_WEB, "settings of HaLow board %s from the setup page: %s", field(args, "serial"),
              e == ESP_OK ? "sent" : why.text[0] ? why.text : "failed");
    drop(args);
    web_take();
    change.why = why;
    change.state = e == ESP_OK ? JOB_DONE : JOB_FAILED;
    web_give();
}

esp_err_t web_post_board_config(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = for_board(r, 10, &sent);
    if (!j) return sent;
    const cJSON *changes = cJSON_GetObjectItemCaseSensitive(j, "changes");
    const char *rev = field(j, "ifRev");
    if (!cJSON_IsObject(changes) || !changes->child || !rev || !rev[0]) {
        drop(j);
        return web_error(r, 400, "invalid", "changes and ifRev (the revision they were made from) are required", NULL);
    }
    web_take();
    bool busy = change.state == JOB_RUNNING;
    if (!busy) {
        strlcpy(change.serial, field(j, "serial"), sizeof change.serial);
        change.args = j;
        change.state = JOB_RUNNING;
    }
    web_give();
    if (busy) { drop(j); return web_error(r, 409, "busy", "Another HaLow board's settings are being sent. Try again in a moment.", NULL); }
    web_soon(do_change, 0);
    j = cJSON_CreateObject();
    cJSON_AddStringToObject(j, "state", "running");
    return reply(r, 202, j);
}

esp_err_t web_get_board_config_state(httpd_req_t *r) {
    static const char *const words[] = { "none", "running", "done", "undone", "failed" };
    char serial[32], own[13];
    if (!web_query(r, "serial", serial, sizeof serial) || !serial[0]) return web_error(r, 400, "invalid", "serial is required", NULL);
    // It restarts meanwhile and may be gone for a while: then its serial as it was given
    if (!plugged_in(serial, own)) strlcpy(own, serial, sizeof own);
    segap_why_t why = { 0 };
    segap_change_t s = SEGAP_CHANGE_NONE;
    web_take();
    bool mine = !strcmp(change.serial, own);
    if (mine && change.state == JOB_RUNNING) s = SEGAP_CHANGE_RUNNING;
    if (mine && change.state == JOB_FAILED) { s = SEGAP_CHANGE_FAILED; why = change.why; }
    web_give();
    if (s == SEGAP_CHANGE_NONE) s = segap_usb_config_state(own, &why);
    cJSON *j = cJSON_CreateObject();
    cJSON_AddStringToObject(j, "state", (size_t)s < sizeof words / sizeof *words ? words[s] : "failed");
    cJSON_AddStringToObject(j, "message", why.text);
    return ok(r, j);
}

// ---------------------------------------------------------------- login, settings that failed

esp_err_t web_post_board_clear(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = for_board(r, 4, &sent);
    if (!j) return sent;
    esp_err_t e = segap_usb_login_ask(field(j, "serial"));
    drop(j);
    return e == ESP_OK ? done(r) : web_error_from(r, e, "The HaLow board's login could not be asked for", NULL);
}

esp_err_t web_post_board_login_read(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = for_board(r, 4, &sent);
    if (!j) return sent;
    segap_why_t why = { 0 };
    esp_err_t e = web_job_board(field(j, "serial"), BOARD_LOGIN_READ, WEB_ROLE_IDLE, NULL, &why);
    drop(j);
    return e == ESP_OK ? reply(r, 202, web_job_board_json()) : why_error(r, e, &why);
}

esp_err_t web_post_board_try_again(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    segap_usb_try_again(field(j, "serial"));        // without a serial: all boards
    drop(j);
    return done(r);
}

// ---------------------------------------------------------------- questions whose answer takes long: asked again until it is there

#define ASKS 4
#define ANSWER_MS 60000                 // an answer that nobody fetched is thrown away then
static struct { job_state_t state; segap_ask_t what; char serial[13], arg[8]; esp_err_t e; segap_why_t why; cJSON *answer; int64_t at_ms; } asks[ASKS];

static void do_ask(int i) {
    segap_why_t why = { 0 };
    cJSON *answer = NULL;
    esp_err_t e = segap_usb_ask(asks[i].serial, asks[i].what, asks[i].arg[0] ? asks[i].arg : NULL, &answer, &why);     // ours while it runs
    web_take();
    asks[i].e = e;
    asks[i].why = why;
    asks[i].answer = answer;
    asks[i].at_ms = web_now_ms();
    asks[i].state = JOB_DONE;
    web_give();
}

static esp_err_t ask(httpd_req_t *r, segap_ask_t what, const char *serial, const char *arg) {
    int mine = -1, place = -1;
    web_take();
    for (int i = 0; i < ASKS; i++) {
        if (asks[i].state == JOB_DONE && web_now_ms() - asks[i].at_ms > ANSWER_MS) {
            cJSON_Delete(asks[i].answer);
            asks[i].answer = NULL;
            asks[i].state = JOB_IDLE;
        }
        if (asks[i].state == JOB_IDLE) place = i;
        else if (asks[i].what == what && !strcmp(asks[i].serial, serial) && !strcmp(asks[i].arg, arg)) mine = i;
    }
    if (mine >= 0 && asks[mine].state == JOB_DONE) {        // handed out once: the next question is a new one
        esp_err_t e = asks[mine].e;
        segap_why_t why = asks[mine].why;
        cJSON *answer = asks[mine].answer;
        asks[mine].answer = NULL;
        asks[mine].state = JOB_IDLE;
        web_give();
        if (e == ESP_OK) return ok(r, answer ? answer : cJSON_CreateObject());
        cJSON_Delete(answer);
        return why_error(r, e, &why);
    }
    if (mine < 0 && place >= 0) {
        asks[place].state = JOB_RUNNING;
        asks[place].what = what;
        strlcpy(asks[place].serial, serial, sizeof asks[place].serial);
        strlcpy(asks[place].arg, arg, sizeof asks[place].arg);
    }
    web_give();
    if (mine < 0 && place < 0) return web_error(r, 409, "busy", "Something else is under way. Try again in a moment.", NULL);
    if (mine < 0) web_soon(do_ask, place);
    cJSON *j = cJSON_CreateObject();
    cJSON_AddStringToObject(j, "state", "running");
    return reply(r, 202, j);
}

esp_err_t web_post_board_scan(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = for_board(r, 4, &sent);
    if (!j) return sent;
    sent = ask(r, SEGAP_ASK_HALOW_SCAN, field(j, "serial"), "");
    drop(j);
    return sent;
}

esp_err_t web_get_board_channels(httpd_req_t *r) {
    char serial[32], region[8], own[13];
    if (!web_query(r, "serial", serial, sizeof serial) || !serial[0]) return web_error(r, 400, "invalid", "serial is required", NULL);
    if (!web_query(r, "region", region, sizeof region) || (region[0] && (strlen(region) != 2 || strspn(region, "ABCDEFGHIJKLMNOPQRSTUVWXYZ") != 2))) {
        return web_error(r, 400, "invalid", "HaLow region must be two capital letters", NULL);
    }
    return plugged_in(serial, own) ? ask(r, SEGAP_ASK_HALOW_CHANNELS, own, region) : not_there(r);
}

// ---------------------------------------------------------------- restart and firmware: passed on, the answer is the board's

static esp_err_t pass_on(httpd_req_t *r, const cJSON *args) {
    segap_why_t why = { 0 };
    cJSON *answer = NULL;
    segap_ask_t what = (segap_ask_t)cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(args, "ask"));
    esp_err_t e = segap_usb_ask(field(args, "serial"), what, field(args, "version"), &answer, &why);
    if (what != SEGAP_ASK_FW) {
        segap_log(e == ESP_OK ? ESP_LOG_INFO : ESP_LOG_WARN, SEGAP_LOG_WEB, "HaLow board %s, %s from the setup page: %s", field(args, "serial"),
                  what == SEGAP_ASK_RESTART ? "restart" : "firmware", e == ESP_OK ? "done" : why.text[0] ? why.text : "failed");
    }
    if (e == ESP_OK) return ok(r, answer ? answer : cJSON_CreateObject());
    cJSON_Delete(answer);
    return why_error(r, e, &why);
}

static esp_err_t pass_later(httpd_req_t *r, segap_ask_t what, cJSON *args) {
    cJSON_DeleteItemFromObjectCaseSensitive(args, "ask");
    cJSON_AddNumberToObject(args, "ask", what);
    return web_later(r, pass_on, args);
}

esp_err_t web_post_board_restart(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = for_board(r, 4, &sent);
    return j ? pass_later(r, SEGAP_ASK_RESTART, j) : sent;
}

esp_err_t web_get_board_firmware(httpd_req_t *r) {
    cJSON *args;
    esp_err_t sent;
    return from_query(r, &args, &sent) ? pass_later(r, SEGAP_ASK_FW, args) : sent;
}

esp_err_t web_post_board_firmware(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = for_board(r, 4, &sent);
    if (!j) return sent;
    const char *what = field(j, "do");
    bool check = what && !strcmp(what, "check"), install = what && !strcmp(what, "install");
    if (check || install) return pass_later(r, check ? SEGAP_ASK_FW_CHECK : SEGAP_ASK_FW_INSTALL, j);
    drop(j);
    return web_error(r, 400, "invalid", "do must be check or install", NULL);
}
