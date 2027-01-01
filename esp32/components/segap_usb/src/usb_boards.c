// The boards by serial number: what the config wants, addresses, console conversations, their API, logins. segap/usb.h.
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "freertos/stream_buffer.h"
#include "freertos/task.h"
#include "nvs.h"
#include "board_rules.h"
#include "console_parse.h"
#include "usb_int.h"

_Static_assert((int)BS_STARTING == SEGAP_BOARD_STARTING && (int)BS_READY == SEGAP_BOARD_READY && (int)BS_NO_LEASE == SEGAP_BOARD_NO_LEASE &&
               (int)BS_CONSOLE == SEGAP_BOARD_CONSOLE && (int)BS_BUSY == SEGAP_BOARD_BUSY && (int)BS_OFF == SEGAP_BOARD_OFF && (int)BS_ERROR == SEGAP_BOARD_ERROR,
               "board_rules.h and segap/usb.h name the states in the same order");
_Static_assert((int)CON_JSON == SEGAP_ANSWER_JSON && (int)CON_OK == SEGAP_ANSWER_OK && (int)CON_TEXT == SEGAP_ANSWER_TEXT, "kinds of answers");

#define BOARDS       SEGAP_USB_BOARDS
#define RING         (16 * 1024)    // console output that waits for its reader
#define TALK_MS      4000
#define OP_MS        120000         // a board is back about 15 s after a change; the longest wait
#define SET_LAN      "config set {\"usb\":{\"mode\":\"lan\"}}"
#define ANSWERED_MS  60000
#define OWED_MS      30000          // a command that gave no answer in its time may still give it for that long
#define TURN_MS      5000           // longest wait for the console itself
#define HOLD_MS      90000          // segap_usb_hold(): the longest
#define LEAVE_MS     20000          // a board that said it restarts is gone within a second or two
#define UNPLUG_FIRST "The board is in flashing or safe mode: unplug it and plug it in again, then try again"
_Static_assert(BOARD_BEHIND == sizeof ((segap_halow_side_t *)0)->behind / sizeof ((segap_halow_side_t *)0)->behind[0], "networks behind a board");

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
    bool busy, away;                // its settings are being changed: segap_usb_enable_network() or this task
    uint32_t busy_ms, busy_max;
    char op_error[120];
    bool held;                      // segap_usb_hold()
    uint32_t held_ms, held_max;
    uint32_t passwords;
    bool poll_now, login_new;
    // set by the task sg_board, under the lock
    board_link_t link;
    bool has_link;
    int nif;
    bool lease;
    usb_lease_t ip;
    char clash[100];
    bool known;
    board_status_t st;
    char *json[2];                  // PSRAM
    uint32_t next_console;          // the status over the console while the API refuses the login
    size_t json_n[2];
    uint32_t json_ms[2];
    bool answered;
    bool refused;                   // it refused the stored login: not sent again until there is another one
    board_tries_t logins;
    uint32_t answered_ms;
    char api_error[120];
    // only the task sg_board
    board_turn_t turn;
    uint32_t turn_id;               // the device turn has looked at
    bool gave;                      // it was the internet source until the config made it our client
    uint32_t ask_ms;
    int probes, sets, restarts;
    uint32_t probe_ms, set_ms, restart_ms, lease_ms, link_ms;
    uint32_t left_alone_ms;         // the last moment at which nobody asked its API on purpose
    uint32_t next[2];               // 0 = now
    // console: one conversation at a time
    SemaphoreHandle_t talk;
    StreamBufferHandle_t ring;
    atomic_bool listening;
    uint32_t owed_ms, owed_id;      // since then this device still owes an answer to a command (0 = none), and is listened to. Under `talk`
} board_t;

static board_t boards[BOARDS];
static SemaphoreHandle_t lock;      // held for copying only
static TaskHandle_t task;
static atomic_bool cfg_new = true;
static atomic_uint follow_want, follow_done;    // segap_usb_follow
static atomic_uint watch_until;     // 0 = nobody looks
static char linked[16][13];         // serials that got their link once (NVS); task sg_board
static int linked_n;

static void take(void) { xSemaphoreTake(lock, portMAX_DELAY); }
static void give(void) { xSemaphoreGive(lock); }
static uint32_t stamp(void) { uint32_t t = usb_ms(); return t ? t : 1; }
void usb_boards_wake(void) { if (task) xTaskNotifyGive(task); }

static board_t *by_id(uint32_t id) { for (int i = 0; id && i < BOARDS; i++) if (boards[i].id == id) return &boards[i]; return NULL; }
static board_t *by_serial(const char *text) {
    char s[13];
    if (!board_serial(text, s)) return NULL;
    for (int i = 0; i < BOARDS; i++) if (!strcmp(boards[i].serial, s)) return &boards[i];
    return NULL;
}

// ---------------------------------------------------------------- from the task sg_usb

static void forget(board_t *b) {        // before another board uses the place; its conversation lock and ring stay
    for (int i = 0; i < 2; i++) { free(b->json[i]); b->json[i] = NULL; b->json_ms[i] = 0; }
    b->has_link = b->known = b->answered = b->busy = b->held = b->lease = b->refused = b->login_new = false;
    b->passwords = 0;
    memset(&b->logins, 0, sizeof b->logins);
    memset(&b->turn, 0, sizeof b->turn);
    b->op_error[0] = b->api_error[0] = b->link_error[0] = b->clash[0] = 0;
    memset(&b->st, 0, sizeof b->st);
    memset(&b->link, 0, sizeof b->link);
    b->serial[0] = 0;
    b->left_ms = b->set_ms = b->link_ms = b->next_console = 0;
    b->sets = 0;
    b->gave = false;
}

static board_t *place_for(const char *serial) {
    board_t *b = by_serial(serial), *oldest = NULL;
    if (b) return b;
    for (int i = 0; i < BOARDS; i++) {
        if (!boards[i].serial[0]) { oldest = &boards[i]; break; }
        if (!boards[i].id && (!oldest || (int32_t)(boards[i].left_ms - oldest->left_ms) < 0)) oldest = &boards[i];
    }
    if (!oldest) return NULL;
    forget(oldest);
    strcpy(oldest->serial, serial);
    return oldest;
}

void board_attached(uint32_t id, const usb_dev_info_t *info) {
    take();
    board_t *b = place_for(info->serial);
    if (b) {
        uint32_t now = stamp();
        // A board that restarts leaves twice within seconds: as a plain ESP32 and back. That is one start.
        if (!b->left_ms || now - b->left_ms > 5000) b->first_ms = now;
        b->id = id;
        b->info = *info;
        b->net_up = b->known = b->lease = false;
        b->link_error[0] = 0;
        b->nif = -1;
        b->probes = b->restarts = 0;
        b->probe_ms = b->restart_ms = 0;
        b->next[0] = b->next[1] = 0;
    }
    give();
    if (!b) return;
    atomic_store(&cfg_new, true);       // its link has to be looked up
    segap_emit(SEGAP_EVENT_BOARD_ATTACHED, info->serial, 0, true);
    usb_boards_wake();
}

void board_detached(uint32_t id) {
    char serial[13] = "";
    take();
    board_t *b = by_id(id);
    if (b) {
        b->id = 0;
        b->net_up = b->lease = b->known = b->answered = b->held = false;
        b->away = true;
        b->left_ms = stamp();
        strcpy(serial, b->serial);
    }
    give();
    if (!b) return;
    segap_emit(SEGAP_EVENT_BOARD_DETACHED, serial, 0, true);
    usb_boards_wake();
}

void board_net(uint32_t id, bool up, const char *error) {
    take();
    board_t *b = by_id(id);
    if (b) {
        if (up && !b->net_up) b->net_up_ms = stamp();
        b->net_up = up;
        strlcpy(b->link_error, error ? error : "", sizeof b->link_error);
    }
    give();
    usb_boards_wake();
}

void board_printed(uint32_t id, const uint8_t *data, size_t n) {
    board_t *b = by_id(id);         // ids change only in this task
    // Outside a conversation it is only read away: a board that isn't read overwrites its newest output
    if (b && b->ring && atomic_load(&b->listening)) xStreamBufferSend(b->ring, data, n, 0);
}

// ---------------------------------------------------------------- console

static void listen_begin(board_t *b) {
    char old[256];
    atomic_store(&b->listening, true);
    // what is still coming in belongs to something older; at most a full ring
    for (int i = 0; i < RING / (int)sizeof old && xStreamBufferReceive(b->ring, old, sizeof old, pdMS_TO_TICKS(i ? 25 : 50)); i++) { }
}

static con_result_t hear(board_t *b, uint32_t id, con_parser_t *p, uint32_t timeout_ms) {
    char *part = heap_caps_malloc(1024, MALLOC_CAP_SPIRAM);
    if (!part) return CON_NO_MEMORY;
    con_result_t r = CON_WAIT;
    int quiet = 0;
    for (uint32_t t0 = usb_ms(); r == CON_WAIT && usb_ms() - t0 < timeout_ms;) {
        size_t n = xStreamBufferReceive(b->ring, part, 1024, pdMS_TO_TICKS(100));
        if (n) { r = con_feed(p, part, n); quiet = 0; }
        else if (b->id != id || (p->answered && ++quiet == 3)) break;       // unplugged, or it restarts after its answer; a text that is over
    }
    if (r == CON_WAIT) r = con_end(p);
    usb_wipe(part, 1024);
    free(part);
    return r;
}

static esp_err_t send_line(uint32_t id, const char *line) {
    size_t n = strlen(line) + 2;
    char *t = heap_caps_malloc(n + 1, MALLOC_CAP_SPIRAM);
    if (!t) return ESP_ERR_NO_MEM;
    snprintf(t, n + 1, "\n%s\n", line);     // the first line end closes what may be left in the board's input
    return usb_dev_say(id, t, n);
}

static esp_err_t outcome(con_result_t r, con_parser_t *p, bool gone, char **answer, segap_why_t *why) {
    switch (r) {
    case CON_DONE: *answer = p->answer; p->answer = NULL; return ESP_OK;
    case CON_REFUSED: return segap_fail(why, ESP_FAIL, "The board refused: %s", p->answer);
    case CON_UNKNOWN: return segap_fail(why, ESP_FAIL, "The board's firmware doesn't know this command");
    case CON_NO_MEMORY: return segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
    default: break;
    }
    if (gone) return segap_fail(why, ESP_ERR_NOT_FOUND, "The board was unplugged or restarted");
    return segap_fail(why, ESP_ERR_TIMEOUT, "The board didn't answer on its USB console");
}

// The board runs one command after the other: what an older one still prints would be taken for this one's answer. False: not over yet.
static bool owes_nothing(board_t *b, uint32_t id, uint32_t timeout_ms) {
    uint32_t gone = b->owed_ms && b->owed_id == id ? usb_ms() - b->owed_ms : OWED_MS;
    if (gone < OWED_MS) {
        con_parser_t p;
        con_begin(&p, CON_TEXT, "");
        hear(b, id, &p, timeout_ms < OWED_MS - gone ? timeout_ms : OWED_MS - gone);
        bool over = p.answered || usb_ms() - b->owed_ms >= OWED_MS;
        con_free(&p);
        if (!over) return false;
    }
    b->owed_ms = 0;
    return true;
}

static esp_err_t talk(const char *serial, const char *line, con_kind_t kind, uint32_t timeout_ms, char **answer, segap_why_t *why) {
    *answer = NULL;
    if (!con_line_ok(line)) return segap_fail(why, ESP_ERR_INVALID_ARG, "A console command is one line of 1 to %d characters", CON_SEND_MAX);
    take();
    board_t *b = by_serial(serial);
    uint32_t id = b ? b->id : 0;
    bool console = id && b->info.console;
    give();
    if (!id) return segap_fail(why, ESP_ERR_NOT_FOUND, "This board isn't plugged in");
    if (!console || !b->ring) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This device has no console");
    uint32_t t0 = usb_ms(), turn = timeout_ms < TURN_MS ? timeout_ms : TURN_MS;
    if (xSemaphoreTake(b->talk, pdMS_TO_TICKS(turn)) != pdTRUE) return segap_fail(why, ESP_ERR_INVALID_STATE, "The board's console is in use, try again");
    t0 = usb_ms() - t0;
    if (!owes_nothing(b, id, t0 < turn ? turn - t0 : 0)) {
        xSemaphoreGive(b->talk);
        return segap_fail(why, ESP_ERR_INVALID_STATE, "The board still works on the command before this one: try again in half a minute");
    }
    con_parser_t p;
    con_begin(&p, kind, line);
    listen_begin(b);
    esp_err_t e = send_line(id, line);
    if (e == ESP_OK) e = outcome(hear(b, id, &p, timeout_ms), &p, b->id != id, answer, why);
    else if (e == ESP_ERR_INVALID_STATE) segap_fail(why, e, "The board doesn't take input on its console");
    else segap_fail(why, e, e == ESP_ERR_NO_MEM ? "Not enough memory" : "The board was unplugged or restarted");
    if (kind == CON_TEXT && e == ESP_OK && !p.answered && strcmp(line, "log")) { b->owed_ms = stamp(); b->owed_id = id; }     // the log has no such line
    atomic_store(&b->listening, b->owed_ms != 0);
    con_free(&p);
    xSemaphoreGive(b->talk);
    return e;
}

esp_err_t segap_usb_console(const char *serial, const char *line, segap_answer_t kind, uint32_t timeout_ms, char **answer, segap_why_t *why) {
    return talk(serial, line, (con_kind_t)kind, timeout_ms, answer, why);
}

// The board's status over its console. Notes it down for the state shown.
static esp_err_t console_status(const char *serial, board_status_t *st, segap_why_t *why) {
    char *a;
    esp_err_t e = talk(serial, "status", CON_JSON, TALK_MS, &a, why);
    if (e != ESP_OK) return e;
    cJSON *j = cJSON_Parse(a);
    bool ok = board_status_read(j, st);
    cJSON_Delete(j);
    if (!ok) {
        free(a);
        return segap_fail(why, ESP_ERR_INVALID_RESPONSE, "The board on USB didn't answer like a HaLow board");
    }
    take();
    board_t *b = by_serial(serial);
    if (b && b->id) {
        b->st = *st;
        b->known = true;
        // While its API refuses the login this stands in for GET /api/status: without a status the server doesn't take
        // this device as the unit's way, so nobody could approve it there and the login could never come.
        if (b->refused) {
            free(b->json[SEGAP_BOARD_STATUS]);
            b->json[SEGAP_BOARD_STATUS] = a;
            b->json_n[SEGAP_BOARD_STATUS] = strlen(a);
            b->json_ms[SEGAP_BOARD_STATUS] = stamp();
            a = NULL;
        }
    }
    give();
    free(a);
    return ESP_OK;
}

static esp_err_t console_config(const char *serial, board_config_t *c, segap_why_t *why) {
    char *a;
    esp_err_t e = talk(serial, "config", CON_JSON, TALK_MS, &a, why);
    if (e != ESP_OK) return e;
    cJSON *j = cJSON_Parse(a);          // the board leaves its passwords out
    free(a);
    bool ok = board_config_read(j, c);
    cJSON_Delete(j);
    return ok ? ESP_OK : segap_fail(why, ESP_ERR_INVALID_RESPONSE, "The board on USB didn't tell its settings");
}

// ---------------------------------------------------------------- switching a board's USB network on

static bool op_begin(const char *serial, uint32_t max_ms) {
    take();
    board_t *b = by_serial(serial);
    bool ok = b && b->id && !b->busy && !b->held;
    if (ok) { b->busy = true; b->away = false; b->busy_ms = stamp(); b->busy_max = max_ms; b->op_error[0] = 0; }
    give();
    return ok;
}

// error NULL: accepted. restarts: the board is busy until it is back.
static void op_end(const char *serial, const char *error, bool restarts) {
    take();
    board_t *b = by_serial(serial);
    if (b) {
        strlcpy(b->op_error, error ? error : "", sizeof b->op_error);
        if (error || !restarts) b->busy = false;
        else b->busy_ms = stamp();
    }
    give();
    usb_boards_wake();
}

esp_err_t segap_usb_hold(const char *serial, segap_why_t *why) {
    if (!lock) return segap_fail(why, ESP_ERR_NOT_FOUND, "This board isn't plugged in");
    take();
    board_t *b = by_serial(serial);
    bool there = b && b->id, ok = there && !b->busy && !b->held;
    if (ok) { b->held = true; b->held_ms = stamp(); b->held_max = HOLD_MS; }
    give();
    if (!there) return segap_fail(why, ESP_ERR_NOT_FOUND, "This board isn't plugged in");
    return ok ? ESP_OK : segap_fail(why, ESP_ERR_INVALID_STATE, "Wait until the board has finished its last change");
}

void segap_usb_release(const char *serial, bool restarts) {
    if (!lock) return;
    take();
    board_t *b = by_serial(serial);
    if (b && b->held) {             // not held any more: it has restarted already
        b->held = restarts;
        b->held_ms = stamp();
        b->held_max = LEAVE_MS;
        if (restarts && b->login_new) {     // with its restart it forgets the wrong logins, too
            memset(&b->logins, 0, sizeof b->logins);
            b->api_error[0] = 0;
        }
    }
    give();
    usb_boards_wake();
}

static esp_err_t set_lan(const char *serial, bool *already, segap_why_t *why) {
    board_status_t st;
    esp_err_t e = console_status(serial, &st, why);
    if (e != ESP_OK) return e;
    if (st.paused) return segap_fail(why, ESP_ERR_INVALID_STATE, UNPLUG_FIRST);
    *already = !strcmp(st.mode, "lan");
    if (*already) return ESP_OK;
    char *a;
    e = talk(serial, SET_LAN, CON_OK, TALK_MS, &a, why);
    if (e != ESP_OK) return e;
    free(a);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: USB mode changed from \"%s\" to \"lan\", the board restarts", serial, st.mode);
    return ESP_OK;
}

// Makes the board our client: the router's address and its own, fixed.
static turn_result_t set_wan(const char *serial, const board_link_t *l, bool *was_router, segap_why_t *why) {
    board_status_t st;
    board_config_t c;
    *was_router = false;
    if (console_status(serial, &st, why) != ESP_OK) return TURN_FAILED;
    *was_router = strcmp(st.mode, "wan") != 0;
    if (st.paused) { segap_fail(why, ESP_FAIL, UNPLUG_FIRST); return TURN_PAUSED; }
    if (!st.can_wan) { segap_fail(why, ESP_FAIL, "This board's firmware can't take its internet from USB: update it first"); return TURN_REFUSED; }
    if (console_config(serial, &c, why) != ESP_OK) return TURN_FAILED;
    if (board_wan_done(&c, l)) return TURN_SAME;
    if (!*was_router && segap_cfg_newer()) return TURN_SAME;     // our client already, as the newer version has set it up
    char *line = board_wan_line(&c, l), *a = NULL;
    esp_err_t e = line ? talk(serial, line, CON_OK, TALK_MS, &a, why) : segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
    free(line);
    free(a);
    if (e == ESP_OK) segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: USB mode changed from \"%s\" to \"wan\", the board restarts", serial, st.mode);
    return e == ESP_OK ? TURN_SENT : e == ESP_FAIL ? TURN_REFUSED : TURN_FAILED;
}

typedef struct { const char *serial; bool halow, source; } add_t;
static esp_err_t add_link(cJSON *doc, void *arg, segap_why_t *why) {
    const add_t *a = arg;
    const char *p = board_link_add(doc, a->serial, a->halow);
    if (!p) p = board_link_to_router(doc, a->serial, a->source);
    return p ? segap_fail(why, ESP_ERR_INVALID_ARG, "%s", p) : ESP_OK;
}

// source: it becomes the internet source again, unless another one is
static esp_err_t link_make(const char *serial, bool halow, bool source, segap_why_t *why) {
    add_t a = { .serial = serial, .halow = halow, .source = source };
    segap_cfg_result_t res = { 0 };
    esp_err_t e = segap_cfg_edit(add_link, &a, SEGAP_BY_BOARD, &res);
    if (e != ESP_OK) {
        const char *p = cJSON_GetStringValue(cJSON_GetArrayItem(res.problems, 0));
        segap_fail(why, e, "The board's USB link can't be changed: %s", p ? p : esp_err_to_name(e));
    }
    cJSON_Delete(res.problems);
    atomic_store(&cfg_new, true);
    usb_boards_wake();
    return e;
}

esp_err_t segap_usb_enable_network(const char *serial, segap_why_t *why) {
    take();
    board_t *b = by_serial(serial);
    bool there = b && b->id, console = there && b->info.console, halow = there && b->info.halow;
    char s[13] = "";
    if (there) strcpy(s, b->serial);
    give();
    if (!there) return segap_fail(why, ESP_ERR_NOT_FOUND, "This board isn't plugged in");
    if (!console) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This device has no console");
    if (!op_begin(s, OP_MS)) return segap_fail(why, ESP_ERR_INVALID_STATE, "Wait until the board has finished its last change");
    segap_why_t w = { "" };
    bool already = false;
    esp_err_t e = set_lan(s, &already, &w);
    const segap_why_t refused = w;
    bool done = e == ESP_OK;
    if (done) e = link_make(s, halow, false, &w);      // while it is busy, else a link with the other direction would turn it back
    op_end(s, done ? NULL : refused.text, !already);
    if (e != ESP_OK) return segap_fail(why, e, "%s", w.text);
    return ESP_OK;
}

// ---------------------------------------------------------------- logins

static void secret_name(const char *serial, char out[16]) { snprintf(out, 16, SEGAP_SECRET_BOARD "%s", serial); }

static esp_err_t login_read(const char *serial, segap_login_t *o) {
    char name[16], text[LOGIN_TEXT_MAX];
    memset(o, 0, sizeof *o);
    secret_name(serial, name);
    esp_err_t e = segap_secret_get(name, text, sizeof text);
    if (e == ESP_ERR_NOT_FOUND || (e == ESP_OK && !board_login_split(text, o->user, o->pass))) {
        strcpy(o->user, "admin");
        strcpy(o->pass, "admin");
        e = ESP_OK;
    }
    usb_wipe(text, sizeof text);
    return e;
}

esp_err_t segap_usb_login_get(const char *serial, segap_login_t *out) {
    char s[13];
    memset(out, 0, sizeof *out);
    if (!board_serial(serial, s)) return ESP_ERR_NOT_FOUND;
    if (lock) take();
    const board_t *b = lock ? by_serial(s) : NULL;
    bool refused = b && (b->refused || !board_may_try(&b->logins, usb_ms()));
    if (lock) give();
    return refused ? ESP_ERR_NOT_ALLOWED : login_read(s, out);
}

// on_board: the board itself has just been given this login, and forgets the wrong ones with its restart
static esp_err_t login_store(const char *s, const char *user, const char *pass, bool on_board, segap_why_t *why) {
    char name[16], text[LOGIN_TEXT_MAX];
    board_login_join(text, user, pass);
    secret_name(s, name);
    esp_err_t e = segap_secret_set(name, text);
    usb_wipe(text, sizeof text);
    if (e != ESP_OK) return segap_fail(why, e, "The login can't be stored (%s)", esp_err_to_name(e));
    if (!lock) return ESP_OK;
    take();
    board_t *b = by_serial(s);
    if (b) {
        if (on_board) memset(&b->logins, 0, sizeof b->logins);
        b->poll_now = b->login_new = true;
        strcpy(b->api_error, board_may_try(&b->logins, usb_ms()) ? "" : "Too many wrong passwords: the new one is tried in a few minutes, before that the board would lock SegAP out");
    }
    give();
    usb_boards_wake();
    return ESP_OK;
}

esp_err_t segap_usb_login_set(const char *serial, const char *user, const char *pass, segap_why_t *why) {
    char s[13];
    if (!board_serial(serial, s)) return segap_fail(why, ESP_ERR_INVALID_ARG, "This is not a board's serial number (12 hex digits)");
    const char *p = board_login_problem(user ? user : "", pass ? pass : "");
    if (p) return segap_fail(why, ESP_ERR_INVALID_ARG, "%s", p);
    return login_store(s, user ? user : "", pass ? pass : "", false, why);
}

// The board's part of segap_usb_set_login. *restarts: the new password counts after its restart, which has begun.
static esp_err_t set_password(const char *serial, const char *pass, char user[65], bool *restarts, segap_why_t *why) {
    board_status_t st;
    board_config_t c;
    esp_err_t e = console_status(serial, &st, why);
    if (e != ESP_OK) return e;
    if (st.paused) return segap_fail(why, ESP_ERR_INVALID_STATE, UNPLUG_FIRST);
    e = console_config(serial, &c, why);
    if (e != ESP_OK) return e;
    strcpy(user, c.user);
    char *line = board_pass_line(pass), *a = NULL;
    if (!line) return segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
    e = talk(serial, line, CON_OK, TALK_MS, &a, why);
    usb_wipe(line, strlen(line));
    free(line);
    *restarts = a && !strstr(a, "applied");
    free(a);
    if (e == ESP_ERR_TIMEOUT || e == ESP_ERR_NOT_FOUND) return segap_fail(why, e, "The board didn't confirm the new password and may or may not have it: try again");
    return e;
}

esp_err_t segap_usb_set_login(const char *serial, const char *password, segap_why_t *why) {
    const char *p = board_pass_problem(password ? password : "");
    if (p) return segap_fail(why, ESP_ERR_INVALID_ARG, "%s", p);
    char s[13] = "", user[65] = "";
    if (lock) take();
    board_t *b = lock ? by_serial(serial) : NULL;
    bool there = b && b->id, console = there && b->info.console && b->info.halow;
    if (there) strcpy(s, b->serial);
    if (lock) give();
    if (!there) return segap_fail(why, ESP_ERR_NOT_FOUND, "This board isn't plugged in");
    if (!console) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This device has no console");
    if (!op_begin(s, OP_MS)) return segap_fail(why, ESP_ERR_INVALID_STATE, "Wait until the board has finished its last change");
    segap_why_t w = { "" };
    bool restarts = false;
    esp_err_t e = set_password(s, password, user, &restarts, &w);
    if (e == ESP_OK) {
        segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: the board has a new admin password, set over USB", s);
        e = login_store(s, user, password, true, &w);     // while it is busy: nobody uses the new login before the restart
        take();
        if ((b = by_serial(s))) b->passwords++;
        give();
        op_end(s, NULL, restarts);
    } else {
        op_end(s, w.text, false);
    }
    return e == ESP_OK ? ESP_OK : segap_fail(why, e, "%s", w.text);
}

// ---------------------------------------------------------------- the task: config and links

static esp_err_t linked_flash(void *arg) {      // arg: load instead of store
    nvs_handle_t h;
    esp_err_t e = nvs_open("segap_usb", arg ? NVS_READONLY : NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    size_t n = sizeof linked;
    if (arg) {
        e = nvs_get_blob(h, "linked", linked, &n);
        linked_n = e == ESP_OK ? (int)(n / sizeof linked[0]) : 0;
        for (int i = 0; i < linked_n; i++) linked[i][12] = 0;
    } else {
        e = nvs_set_blob(h, "linked", linked, (size_t)linked_n * sizeof linked[0]);
        if (e == ESP_OK) e = nvs_commit(h);
    }
    nvs_close(h);
    return e;
}

static bool was_linked(const char *serial) {
    for (int i = 0; i < linked_n; i++) if (!strcmp(linked[i], serial)) return true;
    return false;
}

static void remember_linked(const char *serial) {
    if (was_linked(serial)) return;
    const int max = sizeof linked / sizeof linked[0];
    if (linked_n == max) { memmove(linked, linked + 1, sizeof linked[0] * (size_t)(max - 1)); linked_n--; }
    strcpy(linked[linked_n++], serial);
    segap_flash_run(linked_flash, NULL);
}

// The link that gives the internet: the first one whose board is there. A newer version's configuration may name several.
static void find_source(const cJSON *doc, char serial[13]) {
    const cJSON *l;
    char s[13];
    board_link_t k;
    serial[0] = 0;
    cJSON_ArrayForEach(l, cJSON_GetObjectItemCaseSensitive(doc, "usbLinks")) {
        const cJSON *v = cJSON_GetObjectItemCaseSensitive(l, "serial");
        if (!cJSON_IsString(v) || !board_serial(v->valuestring, s) || !board_link_find(doc, s, &k) || !k.internet || !k.enabled) continue;
        take();
        const board_t *b = by_serial(s);
        bool there = b && b->id;
        give();
        if (there) { strcpy(serial, s); return; }
    }
}

static bool read_config(void) {
    cJSON *doc = segap_cfg_get(NULL);
    if (!doc) return false;
    char source[13];
    find_source(doc, source);
    for (int i = 0; i < BOARDS; i++) {
        board_t *b = &boards[i];
        board_link_t l;
        take();
        char s[13];
        strcpy(s, b->serial);
        give();
        bool has = s[0] && board_link_find(doc, s, &l);
        if (has && source[0] && strcmp(s, source)) l.internet = false;
        take();
        if (!strcmp(s, b->serial)) {
            if (has && b->has_link && b->link.router && !l.router) b->gave = b->link.internet;
            if (has && (!b->has_link || !board_link_same(&l, &b->link))) {
                b->sets = 0;
                b->set_ms = 0;
                memset(&b->turn, 0, sizeof b->turn);
            }
            b->has_link = has;
            if (has) b->link = l;
            else memset(&b->link, 0, sizeof b->link);
        }
        give();
        if (has) remember_linked(s);        // also one the server or the page made: once deleted it stays deleted
    }
    cJSON_Delete(doc);
    return true;
}

static board_t snapshot(const board_t *b) { take(); board_t c = *b; give(); return c; }

// A board with its network on gets a link, once. One in "wan" doesn't: somebody set that up for another router.
static void add_missing_link(board_t *b, const board_t *c) {
    if (segap_cfg_newer()) return;      // what a new board is for is up to the version that wrote the configuration
    if (c->has_link || !c->info.net || was_linked(c->serial)) return;
    if (c->link_ms && usb_ms() - c->link_ms < 300000) return;
    if (c->info.halow && c->known && strcmp(c->st.mode, "lan") != 0) return;
    if (c->info.halow && !c->known && c->info.console && c->probes < 3) return;
    b->link_ms = stamp();
    segap_why_t why = { "" };
    esp_err_t e = link_make(c->serial, c->info.halow, false, &why);
    if (e == ESP_OK) {
        remember_linked(c->serial);
        segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: a USB link was added", c->serial);
        return;
    }
    segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: %s", c->serial, why.text);
    take();
    strlcpy(b->link_error, why.text, sizeof b->link_error);
    give();
}

// Interface 0 belongs to the internet source, so that the uplink "usb" is always the same one.
static int choose_nif(const board_t *b, bool internet) {
    if (internet) {
        for (int i = 0; i < BOARDS; i++) if (&boards[i] != b && boards[i].id && boards[i].nif == 0) return -1;     // until the other let go
        return 0;
    }
    if (b->nif > 0) return b->nif;
    for (int n = 1; n < USB_NIFS; n++) {
        bool used = false;
        for (int i = 0; i < BOARDS; i++) used |= &boards[i] != b && boards[i].id && boards[i].nif == n;
        if (!used) return n;
    }
    return -1;
}

static esp_ip4_addr_t net_ip(uint32_t host_order) { return (esp_ip4_addr_t){ .addr = esp_netif_htonl(host_order) }; }

// Our own network towards a client must not be one that is in use elsewhere: that uplink would be cut off.
static bool own_net_free(const board_link_t *l, const esp_netif_t *own, segap_why_t *why) {
    if (!l->ip) { segap_fail(why, ESP_FAIL, "Its USB link has no usable addresses: set them in the configuration"); return false; }
    return !segap_net_clash(net_ip(l->ip), net_ip(l->mask), own, why);
}

static void steer_net(board_t *b, const board_t *c) {
    bool client = c->has_link && !c->link.router;
    bool want = c->has_link && c->link.enabled && c->info.net && (!client || c->info.halow);
    int nif = want ? choose_nif(b, c->link.internet) : -1;
    if (nif >= 0 && !usb_nif(nif)) nif = -1;
    segap_why_t why = { "" };
    if (nif >= 0 && client && !own_net_free(&c->link, usb_nif(nif), &why)) nif = -1;
    const usb_fixed_t fixed = { .ip = net_ip(c->link.ip), .mask = net_ip(c->link.mask), .peer = net_ip(c->link.peer) };
    bool other = nif >= 0 && usb_nif_fixed(nif, client ? &fixed : NULL);
    take();
    if (b->id == c->id) {
        if (client && nif < 0) strlcpy(b->clash, why.text, sizeof b->clash);
        else if (b->nif != nif) b->clash[0] = 0;
        if (b->nif != nif || other) { b->nif = nif; b->lease = false; }
    }
    give();
    if (other) usb_dev_net_restart(c->id);
    usb_dev_net(c->id, nif);
}

static bool client_there(const board_t *c) { return c->net_up && c->nif >= 0 && usb_nif_peer_ms(c->nif) < BOARD_PEER_MS; }

// A client says nothing while it has nothing to do: ask it.
static void ask_client(board_t *b, const board_t *c) {
    if (!c->has_link || c->link.router || !c->net_up || c->nif < 0) return;
    uint32_t now = usb_ms(), seen = usb_nif_peer_ms(c->nif);
    if (now - b->ask_ms < (seen == UINT32_MAX ? 1000 : 5000) || seen < 5000) return;
    b->ask_ms = now;
    usb_nif_ask_peer(c->nif);
}

// ---------------------------------------------------------------- the task: what may pass

static bool side_of(const board_t *c, segap_halow_side_t *s) {
    if (!c->id || c->nif < 0 || !c->net_up || !c->lease) return false;
    s->netif = usb_nif(c->nif);
    s->ip = c->ip.ip;
    s->mask = c->ip.mask;
    s->client = c->has_link && !c->link.router;
    if (!s->client) return true;
    if (s->ip.addr != net_ip(c->link.ip).addr) return false;    // the link hasn't started over yet
    s->internet = c->link.share;
    s->to_hotspot = c->link.to_hotspot;
    s->from_hotspot = c->link.from_hotspot;
    for (int i = 0; i < c->link.n_behind; i++) {        // one that is also elsewhere isn't routed: look_at_lease says so
        esp_ip4_addr_t ip = net_ip(c->link.behind[i].ip), mask = net_ip(c->link.behind[i].mask);
        if (segap_net_clash(ip, mask, s->netif, NULL)) continue;
        s->behind[s->n_behind].ip = ip;
        s->behind[s->n_behind++].mask = mask;
    }
    return true;
}

static void share_sides(void) {
    static segap_halow_side_t last[BOARDS];     // both only in this task
    static size_t last_n;
    segap_halow_side_t now[BOARDS];
    size_t n = 0;
    memset(now, 0, sizeof now);
    for (int i = 0; i < BOARDS; i++) {
        board_t c = snapshot(&boards[i]);
        if (side_of(&c, &now[n])) n++;
    }
    if (n == last_n && !memcmp(now, last, sizeof now)) return;
    memcpy(last, now, sizeof now);
    last_n = n;
    segap_net_halow_sides(now, n);
}

// ---------------------------------------------------------------- the task: address

static void look_at_lease(board_t *b, const board_t *c) {
    usb_lease_t l;
    segap_why_t why = { "" };
    bool has = c->net_up && c->nif >= 0 && usb_nif_lease(c->nif, &l);
    if (has && !board_mask_ok(esp_netif_htonl(l.mask.addr))) {
        has = false;
        strlcpy(why.text, "The board gives an address with an unusable subnet mask", sizeof why.text);
    } else if (has && !segap_net_clash(l.ip, l.mask, usb_nif(c->nif), &why)) {
        why.text[0] = 0;
    }
    bool client = c->has_link && !c->link.router;
    for (int i = 0; client && has && !why.text[0] && i < c->link.n_behind; i++) {
        segap_why_t w = { "" };
        if (segap_net_clash(net_ip(c->link.behind[i].ip), net_ip(c->link.behind[i].mask), usb_nif(c->nif), &w))
            segap_fail(&why, ESP_FAIL, "Not routed: %s", w.text);
    }
    bool fresh = has && (!c->lease || memcmp(&c->ip, &l, sizeof l) != 0);
    take();
    if (b->id == c->id) {
        b->lease = has;
        if (has) b->ip = l;
        if (!client || has) strlcpy(b->clash, why.text, sizeof b->clash);     // without a network steer_net has said why
        if (fresh) { b->lease_ms = stamp(); b->answered = false; }
    }
    give();
    if (!fresh) return;
    b->next[0] = b->next[1] = 0;
    const esp_ip4_addr_t from = l.gw.addr ? l.gw : l.server;
    segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: address " IPSTR ", the board is " IPSTR, c->serial, IP2STR(&l.ip), IP2STR(&from));
}

static esp_ip4_addr_t board_ip(const board_t *c) { return c->ip.gw.addr ? c->ip.gw : c->ip.server; }

// A board that gave an address but is silent: start the link over, at growing intervals.
static void watch_silence(board_t *b, const board_t *c) {
    uint32_t now = usb_ms(), since = c->answered ? c->answered_ms : c->lease_ms;
    if (c->busy || c->held) b->left_alone_ms = now;
    if (!c->info.halow || !c->lease || c->busy || c->held || c->refused || client_there(c)) return;
    if (c->left_alone_ms && now - c->left_alone_ms < now - since) since = c->left_alone_ms;
    if (c->answered && now - c->answered_ms < 20000) { b->restarts = 0; return; }
    if (!board_silent_restart(now - since, now - b->restart_ms, b->restarts)) return;
    b->restarts++;
    b->restart_ms = now;
    segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: silent for %lu s, starting the link over (%d)", c->serial, (unsigned long)((now - since) / 1000), b->restarts);
    usb_dev_net_restart(c->id);
}

// ---------------------------------------------------------------- the task: console

static void probe(board_t *b, const board_t *c) {
    if (!c->info.console || c->known || c->busy) return;
    uint32_t now = usb_ms(), age = now - c->first_ms;
    // A starting board needs time. Three tries, and more once its network is up without giving an address.
    static const uint32_t at[] = { 8000, 16000, 27000 };
    bool due;
    if (!c->info.net) due = c->probes < 3 ? age >= at[c->probes] : now - c->probe_ms > 300000;
    else if (!c->has_link) due = c->probes < 3 && (!c->probes || now - c->probe_ms > 5000);
    else due = c->net_up && !c->lease && now - c->net_up_ms > BOARD_LEASE_MS && (!c->probes || now - c->probe_ms > 60000);
    if (!due) return;
    b->probes++;
    b->probe_ms = now;
    board_status_t st;
    segap_why_t why = { "" };
    if (console_status(c->serial, &st, &why) != ESP_OK) segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: %s", c->serial, why.text);
}

// ---------------------------------------------------------------- the task: the direction

static void op_error(const char *serial, const char *text) {
    take();
    board_t *b = by_serial(serial);
    if (b) strlcpy(b->op_error, text, sizeof b->op_error);
    give();
}

static void make_client(board_t *b, const board_t *c) {
    if (!op_begin(c->serial, OP_MS)) return;
    segap_why_t why = { "" };
    bool was_router = false;
    turn_result_t r = set_wan(c->serial, &c->link, &was_router, &why);
    board_turn_result(&b->turn, r, was_router, usb_ms());
    if (r != TURN_SAME && r != TURN_SENT) segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: USB mode not changed: %s", c->serial, why.text);
    bool fine = r == TURN_SAME || r == TURN_SENT || (r == TURN_FAILED && client_there(c));      // it is our client: no need to ask it
    op_end(c->serial, fine ? NULL : why.text, r == TURN_SENT);
}

// It didn't work: the board is the router again, first on the board, then in the configuration.
static void make_router_again(board_t *b, const board_t *c) {
    segap_why_t why = { "" };
    if (segap_cfg_newer()) {        // it would contradict the networks that the newer version has put on this board
        b->turn = (board_turn_t){ .done = true };
        op_error(c->serial, "The board isn't this board's client. A newer firmware wrote the settings: nothing is changed");
        segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: not our client, and left as it is: a newer firmware wrote the configuration", c->serial);
        return;
    }
    if (!b->turn.back_sent) {
        bool already = false;
        if (!op_begin(c->serial, OP_MS)) return;
        esp_err_t e = set_lan(c->serial, &already, &why);
        op_end(c->serial, e == ESP_OK ? NULL : why.text, !already);
        if (e != ESP_OK) { board_turn_wait(&b->turn, usb_ms()); return; }
        op_error(c->serial, "The board didn't come back as this board's client: it is the router again");
        b->turn.back_sent = true;
    }
    esp_err_t e = link_make(c->serial, true, b->gave, &why);
    if (e == ESP_ERR_INVALID_STATE) { board_turn_wait(&b->turn, usb_ms()); return; }    // a change on trial: it may be taken back anyway
    b->turn = (board_turn_t){ .done = true };
    if (e != ESP_OK) segap_log(ESP_LOG_ERROR, SEGAP_LOG_USB, "%s: %s", c->serial, why.text);
    else {
        char reason[sizeof b->op_error];        // there in every case
        take();
        strcpy(reason, b->op_error);
        give();
        segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: its USB link says again that the board is the router: %s", c->serial, reason);
    }
}

static void obey_client(board_t *b, const board_t *c) {
    if (!c->has_link || c->link.router || !c->link.enabled || !c->link.ip || !c->info.halow || !c->info.console) return;
    if (b->turn_id != c->id) {          // plugged in, or back after a restart: look once whether it has the settings
        b->turn_id = c->id;
        if (!b->turn.sent && !b->turn.back) memset(&b->turn, 0, sizeof b->turn);
    }
    uint32_t now = usb_ms();
    if (c->nif < 0 && c->clash[0] && !b->turn.back) {      // the link is down because of its addresses: that is no fault of the board's
        if (b->turn.sent) b->turn.at = now;
        return;
    }
    const turn_input_t in = {
        .talks = c->info.net ? now - c->first_ms >= 3000 : c->known && !strcmp(c->st.mode, "off"),
        .busy = c->busy, .net_up = c->net_up && c->nif >= 0, .net_up_ms = now - c->net_up_ms, .attached_ms = now - c->first_ms,
        .peer_ms = c->nif >= 0 ? usb_nif_peer_ms(c->nif) : BOARD_NEVER,
    };
    switch (board_turn_step(&b->turn, &in, now)) {
    case TURN_SEND: make_client(b, c); break;
    case TURN_BACK: make_router_again(b, c); break;
    default: break;
    }
}

// The config says that the board is the router, and it isn't: change it. At most twice, so as not to fight with somebody; a try
// that failed doesn't count, for in the wrong mode the board, and what is reached through it, stays out of reach.
static void obey_config(board_t *b, const board_t *c) {
    if (!c->has_link || !c->link.enabled || !c->link.router || !c->info.console || !c->known || c->busy || c->st.paused || c->lease) return;
    if ((strcmp(c->st.mode, "off") != 0 && strcmp(c->st.mode, "wan") != 0) || c->sets >= 2) return;
    if (c->set_ms && usb_ms() - c->set_ms < 60000) return;
    if (!op_begin(c->serial, OP_MS)) return;
    b->set_ms = stamp();
    segap_why_t why = { "" };
    bool already = false;
    esp_err_t e = set_lan(c->serial, &already, &why);
    if (e == ESP_OK) b->sets++;
    else if (strncmp(c->op_error, why.text, sizeof c->op_error - 1)) segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: USB mode not changed: %s", c->serial, why.text);
    op_end(c->serial, e == ESP_OK ? NULL : why.text, !already);
}

static void track_op(board_t *b) {
    take();
    if (b->busy) {
        uint32_t now = usb_ms();
        if (board_op_over(b->id && b->net_up && b->lease, &b->away, now - b->busy_ms, b->busy_max)) b->busy = false;
    }
    if (b->held && usb_ms() - b->held_ms >= b->held_max) b->held = false;
    give();
}

// ---------------------------------------------------------------- the task: API

static bool watched(void) { uint32_t u = atomic_load(&watch_until); return u && (int32_t)(u - usb_ms()) > 0; }

static void keep_answer(board_t *b, const board_t *c, int what, int code, char *body, size_t n) {
    board_status_t st;
    char error[sizeof b->api_error] = "";
    bool is_status = false;
    if (code >= 200 && code <= 299) {
        cJSON *j = body && con_json_depth_ok(body, n, JSON_DEPTH_MAX) ? cJSON_Parse(body) : NULL;
        if (!cJSON_IsObject(j)) strcpy(error, "The board sent an answer SegAP doesn't understand");
        is_status = what == SEGAP_BOARD_STATUS && board_status_read(j, &st);
        cJSON_Delete(j);
    } else {
        board_http_error(code, body, error, sizeof error);
    }
    take();
    if (b->id == c->id) {
        if (code > 0) { b->answered = true; b->answered_ms = stamp(); }
        board_tried(&b->logins, code, stamp());
        if (!b->login_new) b->refused = code == 401;
        if (strcmp(error, b->api_error) && error[0]) segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: %s", b->serial, error);
        if (!b->login_new || code != 401) strcpy(b->api_error, error);
        if (is_status) { b->st = st; b->known = true; }
        if (!error[0]) {
            free(b->json[what]);
            b->json[what] = body;
            b->json_n[what] = n;
            b->json_ms[what] = stamp();
            body = NULL;
        }
    }
    give();
    free(body);
}

static void poll_api(board_t *b, int what) {
    board_t c = snapshot(b);
    esp_ip4_addr_t ip = board_ip(&c);
    uint32_t now = usb_ms();
    if (c.poll_now) { take(); b->poll_now = false; give(); b->next[0] = b->next[1] = 0; }
    if (what == SEGAP_BOARD_STATUS && c.id && c.info.console && c.refused && !c.busy && !c.held && (!b->next_console || (int32_t)(now - b->next_console) >= 0)) {
        board_status_t st;
        segap_why_t why = { "" };
        b->next_console = (now + 60000) | 1;
        console_status(c.serial, &st, &why);
    }
    if (!c.id || !c.info.halow || !c.lease || c.busy || c.held || !ip.addr || (b->next[what] && (int32_t)(now - b->next[what]) < 0)) return;
    if ((c.refused && !c.login_new) || !board_may_try(&c.logins, now) || (!c.link.router && !client_there(&c))) return;
    if (c.login_new) { take(); b->login_new = false; give(); }
    segap_login_t login;
    if (login_read(c.serial, &login) != ESP_OK) { b->next[what] = (now + 15000) | 1; return; }
    char *body;
    size_t n;
    const char *path = what == SEGAP_BOARD_STATUS ? "/api/status" : watched() ? "/api/clients?watch=1" : "/api/clients";
    int code = board_http_get(usb_nif(c.nif), ip, path, &login, &body, &n);
    usb_wipe(&login, sizeof login);
    keep_answer(b, &c, what, code, body, n);
    uint32_t every = what == SEGAP_BOARD_STATUS && !watched() ? 15000 : 5000;
    if (code == 429) b->next[0] = b->next[1] = (usb_ms() + 60000) | 1;      // locked out, by whomever behind our address
    else b->next[what] = (now + every) | 1;
}

// ---------------------------------------------------------------- the task

static void view(const board_t *c, segap_usb_board_t *o) {
    uint32_t now = usb_ms();
    memset(o, 0, sizeof *o);
    strcpy(o->serial, c->serial);
    strcpy(o->link_id, c->link.id);
    const char *name = c->has_link && c->link.name[0] ? c->link.name : c->st.hostname[0] ? c->st.hostname : c->serial;
    strlcpy(o->name, name, sizeof o->name);
    strcpy(o->mode, c->st.mode);
    strcpy(o->fw, c->st.fw);
    o->passwords = c->passwords;
    const board_view_t v = {
        .halow = c->info.halow, .has_net = c->info.net, .has_console = c->info.console, .link = c->has_link, .link_enabled = c->link.enabled,
        .client = c->has_link && !c->link.router, .peer_ms = c->nif >= 0 ? usb_nif_peer_ms(c->nif) : BOARD_NEVER,
        .net_up = c->net_up, .lease = c->lease, .attached_ms = now - c->first_ms, .net_up_ms = now - c->net_up_ms, .known = c->known, .st = c->st,
        .busy = c->busy, .op_error = c->op_error, .api_error = c->api_error, .link_error = c->clash[0] ? c->clash : c->link_error,
    };
    o->state = (segap_board_state_t)board_state(&v, o->error, sizeof o->error);
    if (c->lease) { o->ip = board_ip(c); o->own_ip = c->ip.ip; }
    o->up = c->net_up && c->lease && (!v.client || client_there(c)) && (!c->info.halow || c->refused || (c->answered && now - c->answered_ms < ANSWERED_MS));
}

// What the uplink "usb" is worth, and why not. Reported only when it changes.
static void report_uplink(void) {
    static segap_uplink_t last;         // only up, ip, gateway and problem are used
    static bool told;
    segap_uplink_t u = { 0 };
    char t[160];
    bool any = false;
    for (int i = 0; i < BOARDS; i++) {
        board_t c = snapshot(&boards[i]);
        if (!c.id) continue;
        any = true;
        if (!c.has_link || !c.link.internet) continue;
        segap_usb_board_t o;
        view(&c, &o);
        u.up = o.state == SEGAP_BOARD_READY && c.nif == 0 && c.ip.gw.addr;
        u.ip = c.ip.ip;
        u.gateway = c.ip.gw;
        if (o.state == SEGAP_BOARD_READY && !c.ip.gw.addr) strcpy(u.problem, "The board offers no way to the internet (its setting usb.offer_gateway)");
        else if (o.state == SEGAP_BOARD_BUSY) strcpy(u.problem, "The board is restarting after a change");
        else if (o.state == SEGAP_BOARD_STARTING) strcpy(u.problem, "The board is starting");
        else if (o.state == SEGAP_BOARD_CONSOLE && !o.error[0]) strcpy(u.problem, "USB networking is off on the board");
        else if (o.state == SEGAP_BOARD_OFF) strcpy(u.problem, "Its USB link is switched off");
        else if (!u.up) strlcpy(u.problem, o.error, sizeof u.problem);
        if (u.up) u.problem[0] = 0;
    }
    if (!u.up && !u.problem[0]) {
        if (!any && usb_dev_problem(t, sizeof t)) strlcpy(u.problem, t, sizeof u.problem);
        else strcpy(u.problem, any ? "No USB link is set as the internet source" : "Nothing is plugged into the USB port");
    }
    if (told && u.up == last.up && u.ip.addr == last.ip.addr && u.gateway.addr == last.gateway.addr && !strcmp(u.problem, last.problem)) return;
    told = true;
    last = u;
    segap_net_uplink_update(usb_nif(0), u.up, u.up ? NULL : u.problem);
}

// A new configuration takes effect on all links at once, before anything that may take seconds.
static void follow_config(void) {
    if (!atomic_exchange(&cfg_new, false)) return;
    unsigned ticket = atomic_load(&follow_want);    // before reading: what is asked for later is not covered
    if (!read_config()) { atomic_store(&cfg_new, true); return; }       // no memory: again in the next round
    for (int i = 0; i < BOARDS; i++) {
        board_t c = snapshot(&boards[i]);
        if (c.id) steer_net(&boards[i], &c);
    }
    share_sides();
    report_uplink();
    atomic_store(&follow_done, ticket);
}

uint32_t segap_usb_follow(void) {
    uint32_t ticket = atomic_fetch_add(&follow_want, 1) + 1;
    atomic_store(&cfg_new, true);
    usb_boards_wake();
    return ticket;
}

bool segap_usb_followed(uint32_t ticket) { return !task || (int32_t)(atomic_load(&follow_done) - ticket) >= 0; }

static void board_task(void *arg) {
    int watch = segap_watch_add("sg_board", SEGAP_WATCH_S);
    const bool safe = segap_safe_mode() != SEGAP_SAFE_NO;       // then no board gets other settings
    segap_flash_run(linked_flash, (void *)1);
    for (;;) {
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(500));
        follow_config();
        for (int i = 0; i < BOARDS; i++) {
            board_t *b = &boards[i];
            segap_alive(watch);     // one board may hold us up for a minute
            track_op(b);
            board_t c = snapshot(b);
            if (!c.id) continue;
            if (!safe) add_missing_link(b, &c);
            steer_net(b, &c);
            c = snapshot(b);
            look_at_lease(b, &c);
            share_sides();
            report_uplink();        // before anything that may take seconds
            c = snapshot(b);
            ask_client(b, &c);
            watch_silence(b, &c);
            probe(b, &c);
            c = snapshot(b);
            if (!safe) { obey_config(b, &c); obey_client(b, &c); }
            poll_api(b, SEGAP_BOARD_STATUS);
            poll_api(b, SEGAP_BOARD_CLIENTS);
        }
        share_sides();
        report_uplink();
    }
}

static void on_event(const segap_event_info_t *e, void *arg) {
    if (e->id != SEGAP_EVENT_CONFIG || !(e->flags & (SEGAP_CFG_USB | SEGAP_CFG_HOTSPOT))) return;   // the hotspot's network says who may reach a board
    atomic_store(&cfg_new, true);
    usb_boards_wake();
}

static bool make_places(void) {
    lock = xSemaphoreCreateMutex();
    for (int i = 0; lock && i < BOARDS; i++) {
        board_t *b = &boards[i];
        b->nif = -1;
        b->talk = xSemaphoreCreateMutex();
        uint8_t *mem = heap_caps_malloc(RING + 1, MALLOC_CAP_SPIRAM);
        static StaticStreamBuffer_t heads[BOARDS];
        if (!b->talk || !mem) return false;
        b->ring = xStreamBufferCreateStatic(RING, 1, mem, &heads[i]);
    }
    return lock != NULL;
}

esp_err_t segap_usb_start(void) {
    if (!make_places()) return ESP_ERR_NO_MEM;
    if (!segap_board()->usb_host) {
        segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "this board has no USB host port");
        return ESP_OK;
    }
    if (!segap_safe_allows("usb")) {
        segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "safe mode: the USB port stays off");
        return ESP_OK;
    }
    esp_err_t e = usb_nif_start();
    if (e == ESP_OK) e = segap_net_uplink_add("usb", usb_nif(0));
    if (e != ESP_OK) return e;
    segap_listen(on_event, NULL);
    e = usb_dev_start();
    if (e != ESP_OK) {
        segap_net_uplink_update(usb_nif(0), false, "The board's USB port doesn't start");
        return e;
    }
    return xTaskCreateWithCaps(board_task, "sg_board", 10240, NULL, 5, &task, MALLOC_CAP_SPIRAM) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}

// ---------------------------------------------------------------- segap/usb.h: reading

size_t segap_usb_boards(segap_usb_board_t *out, size_t max) {
    size_t n = 0;
    for (int i = 0; lock && i < BOARDS && n < max; i++) {
        board_t c = snapshot(&boards[i]);
        if (c.id) view(&c, &out[n++]);
    }
    return n;
}

esp_err_t segap_usb_board(const char *serial, segap_usb_board_t *out) {
    memset(out, 0, sizeof *out);
    if (!lock) return ESP_ERR_NOT_FOUND;
    take();
    const board_t *b = by_serial(serial);
    board_t c = { 0 };
    if (b) c = *b;
    give();
    if (!c.id) return ESP_ERR_NOT_FOUND;
    view(&c, out);
    return ESP_OK;
}

esp_netif_t *segap_usb_netif(const char *serial) {
    if (!lock) return NULL;
    take();
    const board_t *b = by_serial(serial);
    int nif = b && b->id ? b->nif : -1;
    give();
    return nif < 0 ? NULL : usb_nif(nif);
}

bool segap_usb_way(esp_ip4_addr_t ip, segap_usb_board_t *board, esp_netif_t **netif) {
    for (int i = 0; lock && ip.addr && i < BOARDS; i++) {
        board_t c = snapshot(&boards[i]);
        segap_halow_side_t s = { 0 };
        if (!side_of(&c, &s) || ip.addr == s.ip.addr) continue;
        bool in = ((ip.addr ^ s.ip.addr) & s.mask.addr) == 0;
        for (int k = 0; k < s.n_behind; k++) in |= ((ip.addr ^ s.behind[k].ip.addr) & s.behind[k].mask.addr) == 0;
        view(&c, board);
        if (!in || board->state != SEGAP_BOARD_READY) continue;
        if (netif) *netif = s.netif;
        return true;
    }
    memset(board, 0, sizeof *board);
    return false;
}

cJSON *segap_usb_board_json(const char *serial, segap_board_json_t what, uint32_t *age_ms) {
    if (!lock || (what != SEGAP_BOARD_STATUS && what != SEGAP_BOARD_CLIENTS)) return NULL;
    char *t = NULL;
    take();
    const board_t *b = by_serial(serial);
    if (b && b->json[what] && (t = heap_caps_malloc(b->json_n[what] + 1, MALLOC_CAP_SPIRAM))) {
        memcpy(t, b->json[what], b->json_n[what] + 1);
        if (age_ms) *age_ms = usb_ms() - b->json_ms[what];
    }
    give();
    cJSON *j = t ? cJSON_Parse(t) : NULL;
    free(t);
    return j;
}

void segap_usb_watch(uint32_t seconds) {
    if (seconds > 600) seconds = 600;
    bool was = watched();
    atomic_store(&watch_until, seconds ? (usb_ms() + seconds * 1000) | 1 : 0);
    if (!seconds || was || !lock) return;
    take();
    for (int i = 0; i < BOARDS; i++) boards[i].poll_now = true;
    give();
    usb_boards_wake();
}

bool segap_usb_problem(segap_why_t *out) { return usb_dev_problem(out->text, sizeof out->text); }
