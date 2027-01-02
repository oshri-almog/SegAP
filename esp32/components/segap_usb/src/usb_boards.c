// The boards by serial number: what the plan wants of them, addresses, uplinks, whose turn it is, console conversations. segap/usb.h.
// The task sg_board never waits for a board: whatever takes time runs in the board's own task (board_poll.c, board_change.c).
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "nvs.h"
#include "boards_int.h"

_Static_assert((int)BS_STARTING == SEGAP_BOARD_STARTING && (int)BS_READY == SEGAP_BOARD_READY && (int)BS_NO_LEASE == SEGAP_BOARD_NO_LEASE &&
               (int)BS_CONSOLE == SEGAP_BOARD_CONSOLE && (int)BS_BUSY == SEGAP_BOARD_BUSY && (int)BS_OFF == SEGAP_BOARD_OFF && (int)BS_ERROR == SEGAP_BOARD_ERROR,
               "board_rules.h and segap/usb.h name the states in the same order");
_Static_assert((int)CON_JSON == SEGAP_ANSWER_JSON && (int)CON_OK == SEGAP_ANSWER_OK && (int)CON_TEXT == SEGAP_ANSWER_TEXT, "kinds of answers");

#define RING         (16 * 1024)    // console output that waits for its reader
#define ANSWERED_MS  60000
#define OWED_MS      30000          // a command that gave no answer in its time may still give it for that long
#define TURN_MS      5000           // longest wait for the console itself
#define SILENT_MS    12000          // after a command without any answer: then the board is asked once more. With its answer and a new start of USB the
                                    // console works again within 30 s
#define CURED_MS     120000         // between two new starts of a board's USB for its console, when the first one helped
#define NO_CURE_MS   1800000        // when it didn't
#define HOLD_MS      90000          // segap_usb_hold(): the longest
#define LEAVE_MS     20000          // a board that said it restarts is gone within a second or two
#define CLASH_MS     30000          // so long two networks have the same addresses before one of them moves
#define PLACE_MS     60000      // so long a board that left keeps its place: it may be restarting
#define SETTLE_MS    45000          // so long a change waits for a board that is plugged in and can't be asked

EXT_RAM_BSS_ATTR board_t boards[BOARDS];     // its atomic fields are only loaded and stored
static SemaphoreHandle_t lock;      // held for copying only
static TaskHandle_t task;
static segap_plan_t *plan;          // only sg_board
static uint32_t plan_ms;
static atomic_bool cfg_new = true, cfg_changed;
static atomic_uint watch_until;     // 0 = nobody looks
static atomic_bool srv_on, srv_logins, give_position;
static char linked[16][13];         // serials that got their link once (NVS); task sg_board
static int linked_n;
static bool safe;                   // safe mode: only one board is used, and none is changed

void boards_take(void) { xSemaphoreTake(lock, portMAX_DELAY); }
void boards_give(void) { xSemaphoreGive(lock); }
#define take boards_take
#define give boards_give
uint32_t board_stamp(void) { uint32_t t = usb_ms(); return t ? t : 1; }
#define stamp board_stamp
void usb_boards_wake(void) { if (task) xTaskNotifyGive(task); }
static void wake(const board_t *b) { if (b->task) xTaskNotifyGive(b->task); }
bool boards_watched(void) { uint32_t u = atomic_load(&watch_until); return u && (int32_t)(u - usb_ms()) > 0; }
bool boards_server(void) { return atomic_load(&srv_on) && atomic_load(&srv_logins); }
bool boards_give_position(void) { return atomic_load(&give_position); }
static esp_ip4_addr_t net_ip(uint32_t host_order) { return (esp_ip4_addr_t){ .addr = esp_netif_htonl(host_order) }; }
static uint32_t host(esp_ip4_addr_t ip) { return esp_netif_htonl(ip.addr); }

static board_t *by_id(uint32_t id) { for (int i = 0; id && i < BOARDS; i++) if (boards[i].id == id) return &boards[i]; return NULL; }
board_t *board_by_serial(const char *text) {
    char s[13];
    if (!board_serial(text, s)) return NULL;
    for (int i = 0; i < BOARDS; i++) if (!strcmp(boards[i].serial, s)) return &boards[i];
    return NULL;
}
#define by_serial board_by_serial

// Copies are large: each task has its own place for them.
const board_t *board_copy(const board_t *b) {
    static EXT_RAM_BSS_ATTR board_t own[BOARDS];
    board_t *c = &own[b - boards];
    take();
    *c = *b;
    give();
    return c;
}
static const board_t *look(int i) {         // only sg_board
    static EXT_RAM_BSS_ATTR board_t c;
    take();
    c = boards[i];
    give();
    return &c;
}

// ---------------------------------------------------------------- from the task sg_usb

static void forget(board_t *b) {        // before another board uses the place; its conversation lock, ring and task stay
    for (int i = 0; i < 2; i++) free(b->json[i]);
    SemaphoreHandle_t talk = b->talk;
    StreamBufferHandle_t ring = b->ring;
    TaskHandle_t t = b->task;
    bool listening = atomic_load(&b->listening);
    int8_t slot = b->slot;
    usb_wipe(b, sizeof *b);
    b->talk = talk;
    b->slot = slot;
    b->ring = ring;
    b->task = t;
    atomic_store(&b->listening, listening);
    b->link = b->seg[0] = b->seg[1] = b->stored = b->ask.link = -1;
}

static board_t *place_for(const char *serial) {
    board_t *b = by_serial(serial), *oldest = NULL;
    if (b) return b;
    for (int i = 0; i < BOARDS; i++) {
        if (!boards[i].serial[0]) { oldest = &boards[i]; break; }
        if (!boards[i].id && !boards[i].chg.on && usb_ms() - boards[i].left_ms > PLACE_MS && (!oldest || (int32_t)(boards[i].left_ms - oldest->left_ms) < 0)) oldest = &boards[i];
    }
    if (!oldest) return NULL;
    forget(oldest);
    strcpy(oldest->serial, serial);
    return oldest;
}

bool board_attached(uint32_t id, const usb_dev_info_t *info) {
    take();
    board_t *b = place_for(info->serial);
    if (b) {
        uint32_t now = stamp();
        // A board that restarts leaves twice within seconds: as a plain ESP32 and back. That is one start.
        bool again = b->left_ms && now - b->left_ms <= 5000;
        if (!again) { b->first_ms = now; b->restarts = 0; b->restart_ms = 0; }
        if (!again && !b->chg.on) b->asked = b->none = false;       // plugged in anew: the server may be asked again
        b->id = id;
        b->info = *info;
        b->net_up = b->known = b->lease = b->on = b->answered = false;
        b->reached_ms = now;
        b->link_error[0] = 0;
        b->silent_ms = 0;
        b->probes = 0;
        b->probe_ms = 0;
        b->next[0] = b->next[1] = b->next_look = 0;
        if (b->look == LOOK_CANT) b->look = LOOK_UNKNOWN;       // plugged in anew is what some of its reasons ask for
        if (b->worked) b->refused = false;      // a change of its login that wasn't confirmed is gone with this start
    }
    give();
    if (!b) return false;
    atomic_store(&cfg_new, true);       // its link has to be looked up
    segap_emit(SEGAP_EVENT_BOARD_ATTACHED, info->serial, 0, true);
    usb_boards_wake();
    return true;
}

void board_detached(uint32_t id) {
    char serial[13] = "";
    take();
    board_t *b = by_id(id);
    if (b) {
        b->id = 0;
        b->net_up = b->lease = b->known = b->answered = b->held = b->on = b->loop = b->go = false;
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

void board_console(uint32_t id, bool open) {
    board_t *b = by_id(id);
    if (b) atomic_store(&b->con_id, open ? id : 0);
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

// The port's channels are few: the console is claimed for each conversation.
static bool console_open(board_t *b, uint32_t id) {
    atomic_store(&b->con_id, 0);
    usb_dev_console(id, true);
    for (uint32_t t0 = usb_ms(); atomic_load(&b->con_id) != id; vTaskDelay(pdMS_TO_TICKS(20)))
        if (usb_ms() - t0 > 3000 || b->id != id) { usb_dev_console(id, false); return false; }
    return true;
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

static void noted(board_t *b, uint32_t id, bool answered) {     // with `talk` held
    if (answered) { b->silent_ms = 0; b->cured = true; }
    else if (!b->silent_ms && b->id == id) b->silent_ms = stamp();
}

// A board can fall silent on its console: nothing it is sent gets an answer any more, while the bus shows no fault and its network goes on. Seen
// with HaLowRouter 1.11.0 after minutes without a conversation; asking again and claiming the console anew didn't help, a new start of USB did
// (the board itself goes on running). A long command looks the same from here, so the board gets time and one more question first.
void board_console_check(board_t *b) {
    const uint32_t now = usb_ms();
    if (!b->silent_ms || now - b->silent_ms < SILENT_MS) return;
    take();
    const uint32_t id = b->id;
    const bool no_board = !b->info.net && !b->known;        // it may still start, or be something else
    const bool later = !id || !b->info.console || no_board || b->busy || b->held || b->chg.on || (b->cured_ms && now - b->cured_ms < (b->cured ? CURED_MS : NO_CURE_MS));
    give();
    if (later || xSemaphoreTake(b->talk, 0) != pdTRUE) return;
    if (!console_open(b, id)) b->silent_ms = stamp();       // no channel: again later
    else {
        con_parser_t p;
        board_status_t st;
        con_begin(&p, CON_JSON, "status");
        listen_begin(b);
        const bool answers = send_line(id, "status") == ESP_OK && hear(b, id, &p, TALK_MS) != CON_WAIT;
        cJSON *j = p.answer ? cJSON_Parse(p.answer) : NULL;
        if (board_status_read(j, &st)) b->owed_ms = 0;      // it came after everything older
        cJSON_Delete(j);
        con_free(&p);
        noted(b, id, answers);
        atomic_store(&b->listening, b->owed_ms != 0);
        usb_dev_console(id, false);
        if (!answers && b->id == id) {
            segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: its console gives no answer any more", b->serial);
            b->cured_ms = stamp();
            b->cured = false;
            usb_dev_replug(id);
        }
    }
    xSemaphoreGive(b->talk);
}

esp_err_t board_talk(const char *serial, const char *line, con_kind_t kind, uint32_t timeout_ms, char **answer, segap_why_t *why) {
    *answer = NULL;
    if (!con_line_ok(line)) return segap_fail(why, ESP_ERR_INVALID_ARG, "A console command is one line of 1 to %d characters", CON_SEND_MAX);
    if (!lock) return segap_fail(why, ESP_ERR_NOT_FOUND, "This board isn't plugged in");
    take();
    board_t *b = by_serial(serial);
    uint32_t id = b ? b->id : 0;
    bool console = id && b->info.console;
    give();
    if (!id) return segap_fail(why, ESP_ERR_NOT_FOUND, "This board isn't plugged in");
    if (!console || !b->ring) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This device has no console");
    uint32_t t0 = usb_ms(), turn = timeout_ms < TURN_MS ? timeout_ms : TURN_MS;
    if (xSemaphoreTake(b->talk, pdMS_TO_TICKS(turn)) != pdTRUE) return segap_fail(why, ESP_ERR_INVALID_STATE, "The board's console is in use, try again");
    if (!console_open(b, id)) {
        bool gone = b->id != id;
        xSemaphoreGive(b->talk);
        return gone ? segap_fail(why, ESP_ERR_NOT_FOUND, "The board was unplugged or restarted")
                    : segap_fail(why, ESP_ERR_INVALID_STATE, "Too many devices use this USB port at the moment: try again");
    }
    t0 = usb_ms() - t0;
    if (!owes_nothing(b, id, t0 < turn ? turn - t0 : 0)) {
        usb_dev_console(id, false);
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
    if (e == ESP_ERR_TIMEOUT || e == ESP_OK || e == ESP_FAIL) noted(b, id, e != ESP_ERR_TIMEOUT && (kind != CON_TEXT || e != ESP_OK || **answer));
    atomic_store(&b->listening, b->owed_ms != 0);
    usb_dev_console(id, false);
    con_free(&p);
    xSemaphoreGive(b->talk);
    return e;
}

esp_err_t segap_usb_console(const char *serial, const char *line, segap_answer_t kind, uint32_t timeout_ms, char **answer, segap_why_t *why) {
    return board_talk(serial, line, (con_kind_t)kind, timeout_ms, answer, why);
}

// The board's status over its console. Notes it down for the state shown.
esp_err_t board_console_status(const char *serial, board_status_t *st, segap_why_t *why) {
    char *a;
    esp_err_t e = board_talk(serial, "status", CON_JSON, TALK_MS, &a, why);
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
        b->st_ms = stamp();
        // While its API refuses the login this stands in for GET /api/status: without a status the server doesn't take
        // this device as the unit's way, so nobody could approve it there and the login could never come.
        if (b->refused || b->asked) {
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

cJSON *board_console_config(const char *serial, segap_why_t *why) {
    char *a;
    if (board_talk(serial, "config", CON_JSON, TALK_MS, &a, why) != ESP_OK) return NULL;
    cJSON *j = cJSON_Parse(a);          // the board leaves its passwords out
    free(a);
    if (cJSON_IsObject(cJSON_GetObjectItemCaseSensitive(j, "sys")) && cJSON_IsObject(cJSON_GetObjectItemCaseSensitive(j, "usb"))) return j;
    cJSON_Delete(j);
    segap_fail(why, ESP_ERR_INVALID_RESPONSE, "The board on USB didn't tell its settings");
    return NULL;
}

// ---------------------------------------------------------------- changes over the console

bool board_op_begin(const char *serial, uint32_t max_ms) {
    take();
    board_t *b = by_serial(serial);
    bool ok = b && b->id && !b->busy && !b->held;
    if (ok) { b->busy = true; b->away = false; b->busy_ms = stamp(); b->busy_max = max_ms; b->op_error[0] = 0; }
    give();
    return ok;
}

// error NULL: accepted. restarts: the board is busy until it is back.
void board_op_end(const char *serial, const char *error, bool restarts) {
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

esp_err_t board_set_lan(const char *serial, bool *already, segap_why_t *why) {
    board_status_t st;
    esp_err_t e = board_console_status(serial, &st, why);
    if (e != ESP_OK) return e;
    if (st.paused) return segap_fail(why, ESP_ERR_INVALID_STATE, UNPLUG_FIRST);
    *already = !strcmp(st.mode, "lan");
    if (*already) return ESP_OK;
    char *a;
    e = board_talk(serial, SET_LAN, CON_OK, TALK_MS, &a, why);
    if (e != ESP_OK) return e;
    free(a);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: USB mode changed from \"%s\" to \"lan\", the board restarts", serial, st.mode);
    return ESP_OK;
}

esp_err_t segap_usb_enable_network(const char *serial, segap_why_t *why) {
    char s[13] = "";
    if (lock) take();
    board_t *b = lock ? by_serial(serial) : NULL;
    bool there = b && b->id, console = there && b->info.console;
    if (there) strcpy(s, b->serial);
    if (lock) give();
    if (!there) return segap_fail(why, ESP_ERR_NOT_FOUND, "This board isn't plugged in");
    if (!console) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This device has no console");
    if (!board_op_begin(s, OP_MS)) return segap_fail(why, ESP_ERR_INVALID_STATE, "Wait until the board has finished its last change");
    segap_why_t w = { "" };
    bool already = false;
    esp_err_t e = board_set_lan(s, &already, &w);
    board_op_end(s, e == ESP_OK ? NULL : w.text, !already);
    return e == ESP_OK ? ESP_OK : segap_fail(why, e, "%s", w.text);
}

// The board's part of segap_usb_set_login. *restarts: the new password counts after its restart, which has begun.
static esp_err_t set_password(const char *serial, const char *pass, char user[65], bool *restarts, segap_why_t *why) {
    board_status_t st;
    esp_err_t e = board_console_status(serial, &st, why);
    if (e != ESP_OK) return e;
    if (st.paused) return segap_fail(why, ESP_ERR_INVALID_STATE, UNPLUG_FIRST);
    cJSON *c = board_console_config(serial, why);
    if (!c) return ESP_ERR_INVALID_RESPONSE;
    const char *u = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(cJSON_GetObjectItemCaseSensitive(c, "sys"), "admin_user"));
    strlcpy(user, u ? u : "admin", 65);
    cJSON_Delete(c);
    char *line = board_pass_line(pass), *a = NULL;
    if (!line) return segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
    e = board_talk(serial, line, CON_OK, TALK_MS, &a, why);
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
    bool there = b && b->id, console = there && b->info.console && b->info.kind == USB_IS_BOARD;
    if (there) strcpy(s, b->serial);
    if (lock) give();
    if (!there) return segap_fail(why, ESP_ERR_NOT_FOUND, "This board isn't plugged in");
    if (!console) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This device has no console");
    if (!board_op_begin(s, OP_MS)) return segap_fail(why, ESP_ERR_INVALID_STATE, "Wait until the board has finished its last change");
    segap_why_t w = { "" };
    bool restarts = false;
    esp_err_t e = set_password(s, password, user, &restarts, &w);
    if (e == ESP_OK) {
        segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: the board has a new admin password, set over USB", s);
        e = board_login_store(s, user, password, true, &w);     // while it is busy: nobody uses the new login before the restart
        take();
        if ((b = by_serial(s))) b->passwords++;
        give();
        board_op_end(s, NULL, restarts);
    } else {
        board_op_end(s, w.text, false);
    }
    return e == ESP_OK ? ESP_OK : segap_fail(why, e, "%s", w.text);
}

// ---------------------------------------------------------------- what is kept in flash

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

typedef struct { const char *serial; board_note_t *note; bool load; } note_io_t;
static esp_err_t note_flash(void *arg) {
    note_io_t *io = arg;
    nvs_handle_t h;
    size_t n = sizeof *io->note;
    esp_err_t e = nvs_open("segap_usb", io->load ? NVS_READONLY : NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    if (io->load) {
        e = nvs_get_blob(h, io->serial, io->note, &n);
        if (e != ESP_OK || n != sizeof *io->note || io->note->version != NOTE_VERSION) memset(io->note, 0, sizeof *io->note);
        io->note->why[sizeof io->note->why - 1] = io->note->wait_rev[sizeof io->note->wait_rev - 1] = 0;
    } else {
        e = nvs_set_blob(h, io->serial, io->note, n);
        if (e == ESP_OK) e = nvs_commit(h);
    }
    nvs_close(h);
    return e;
}

void board_note_save(const char *serial, const board_note_t *note) {
    board_note_t n = *note;
    n.version = NOTE_VERSION;
    take();
    board_t *b = by_serial(serial);
    bool same = b && b->note_read && !memcmp(&b->note, &n, sizeof n);
    if (b) b->note = n;
    give();
    if (!same && segap_flash_run(note_flash, &(note_io_t){ .serial = serial, .note = &n }) != ESP_OK)
        segap_log(ESP_LOG_ERROR, SEGAP_LOG_USB, "%s: what was set on the board can't be stored", serial);
}

static void note_load(int i) {
    const board_t *c = look(i);
    if (!c->serial[0] || c->note_read) return;
    board_note_t n = { 0 };
    char serial[13];
    strcpy(serial, c->serial);
    segap_flash_run(note_flash, &(note_io_t){ .serial = serial, .note = &n, .load = true });
    take();
    if (!strcmp(boards[i].serial, serial)) { boards[i].note = n; boards[i].note_read = true; }
    give();
}

// ---------------------------------------------------------------- HaLow channels

typedef struct {
    char id[17];                    // the link
    uint8_t ch, bw;
    bool blind;                     // chosen before it was known which channels the access points above use
    uint32_t khz;
    uint64_t asked;                 // hash of what the configuration says
} choice_t;
static choice_t choice[SEGAP_LINKS];
static bool choose_again[SEGAP_LINKS];  // choose_again: by the link's index, under the lock
static struct { char region[3]; int n; halow_channel_t *list; } regions[4];     // under the lock; lists stay for good

static esp_err_t choice_flash(void *arg) {
    nvs_handle_t h;
    size_t n = sizeof choice;
    esp_err_t e = nvs_open("segap_usb", arg ? NVS_READONLY : NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    if (!arg) { if ((e = nvs_set_blob(h, "halow", choice, n)) == ESP_OK) e = nvs_commit(h); }
    else if (nvs_get_blob(h, "halow", choice, &n) != ESP_OK || n != sizeof choice) memset(choice, 0, sizeof choice);
    nvs_close(h);
    return e;
}

static int region_of(const char *r) { for (int i = 0; i < 4; i++) if (r[0] && !strcmp(regions[i].region, r)) return i; return -1; }

bool halow_region_known(const char *r) { take(); bool ok = region_of(r) >= 0; give(); return ok; }

void halow_region_add(const char *r, const halow_channel_t *list, int n) {
    halow_channel_t *l = heap_caps_malloc((size_t)n * sizeof *l, MALLOC_CAP_SPIRAM);
    if (!l) return;
    memcpy(l, list, (size_t)n * sizeof *l);
    take();
    int i = region_of(r), at = i;
    for (int k = 0; at < 0 && k < 4; k++) if (!regions[k].region[0]) at = k;
    if (i < 0 && at >= 0) { strcpy(regions[at].region, r); regions[at].n = n; regions[at].list = l; l = NULL; }
    give();
    free(l);
}

static bool access_point(const segap_plan_link_t *l) { return l->enabled && !l->router && (l->halow.mode == SEGAP_HALOW_AP || l->halow.mode == SEGAP_HALOW_MESH_GW); }

static uint64_t asked_of(const segap_plan_link_t *l) {
    uint64_t h = board_hash(0, l->halow.region, strlen(l->halow.region));
    h = board_hash(h, &l->halow.channel, 1);
    return board_hash(h, &l->halow.bw, 1);
}

static choice_t *choice_of(const segap_plan_link_t *l) {
    for (int i = 0; i < SEGAP_LINKS; i++) if (!strcmp(choice[i].id, l->id) && choice[i].asked == asked_of(l)) return &choice[i];
    return NULL;
}

static void keep_choice(const segap_plan_link_t *l, uint8_t ch, uint8_t bw, uint32_t khz, bool blind) {
    int at = -1;
    for (int i = 0; i < SEGAP_LINKS; i++) if (!strcmp(choice[i].id, l->id)) at = i;
    for (int i = 0; at < 0 && i < SEGAP_LINKS; i++) {       // the place of a link that is gone
        bool used = false;
        for (int k = 0; k < plan->n_link; k++) used |= !strcmp(plan->link[k].id, choice[i].id);
        if (!used) at = i;
    }
    if (at < 0) return;
    choice[at] = (choice_t){ .ch = ch, .bw = bw, .khz = khz, .blind = blind, .asked = asked_of(l) };
    strlcpy(choice[at].id, l->id, sizeof choice[at].id);
}

static bool changing(void) { for (int i = 0; i < BOARDS; i++) if (boards[i].chg.on) return true; return false; }

// The channels of the access points that our HaLow clients are connected to. True: all of them are known.
static bool above(halow_air_t air[BOARDS], int *n) {
    bool all = true;
    *n = 0;
    take();
    for (int k = 0; k < plan->n_link; k++) {
        const segap_plan_link_t *l = &plan->link[k];
        const board_t *b = NULL;
        for (int i = 0; i < BOARDS; i++) if (boards[i].id && boards[i].has_link && boards[i].link == k && boards[i].known) b = &boards[i];
        if (!l->enabled || !l->router || !(l->halow.mode == SEGAP_HALOW_STA || (b && !strcmp(b->st.halow, "sta")))) continue;
        if (b && b->st.halow_khz) air[(*n)++] = (halow_air_t){ b->st.halow_khz, b->st.halow_bw ? b->st.halow_bw : 1 };
        else all = false;
    }
    give();
    return all;
}

// A choice made before that was known, and it was a bad one: once more.
static void look_again(const halow_air_t *air, int n_air, bool all) {
    for (int k = 0; k < plan->n_link; k++) {
        choice_t *c = access_point(&plan->link[k]) && !plan->link[k].halow.channel ? choice_of(&plan->link[k]) : NULL;
        if (!c || !c->blind || !c->khz) continue;
        bool hit = false;
        for (int i = 0; i < n_air; i++) hit |= abs((int)c->khz - (int)air[i].khz) < 500 * (c->bw + air[i].bw);
        if (hit) memset(c, 0, sizeof *c);
        else if (all) c->blind = false;
    }
}

// Chooses for all access points that have no channel yet, also for those that aren't plugged in, so that the next one fits in. Those
// that have one keep it, unless there is no room left beside them. Once chosen it stays until the configuration changes.
static void plan_channels(void) {
    if (!plan) return;
    halow_ap_t ap[SEGAP_LINKS] = { 0 };
    int link[SEGAP_LINKS], n = 0, open = 0;
    take();
    for (int k = 0; k < plan->n_link; k++) if (choose_again[k]) {
        choose_again[k] = false;
        choice_t *c = choice_of(&plan->link[k]);
        if (c) memset(c, 0, sizeof *c);
    }
    give();
    halow_air_t air[BOARDS];
    int n_air, any = -1, r[SEGAP_LINKS] = { -1, -1, -1, -1 };
    const bool all = above(air, &n_air);
    if (!changing()) look_again(air, n_air, all);
    for (int k = 0; k < plan->n_link; k++) {
        const segap_plan_link_t *l = &plan->link[k];
        if (!access_point(l) || (l->halow.region[0] && !halow_region_known(l->halow.region))) continue;   // learn_channels() asks for its list first
        link[n++] = k;
        open += !choice_of(l);
    }
    if (!open) return;
    take();
    for (int i = 0; i < BOARDS; i++) {
        const board_t *b = &boards[i];
        if (!b->id || !b->has_link) continue;
        for (int k = 0; k < n; k++) if (link[k] == b->link && (r[k] = region_of(b->region)) >= 0) any = r[k];
    }
    for (int k = 0; k < n; k++) {
        const int own = region_of(plan->link[link[k]].halow.region);
        if (own >= 0) r[k] = any = own;
    }
    give();
    if (any < 0) return;            // no board has told its channels yet
    for (int pass = 0; pass < 2; pass++) {
        bool moved = false;
        for (int k = 0; k < n; k++) {
            const segap_plan_link_t *l = &plan->link[link[k]];
            const choice_t *c = pass ? NULL : choice_of(l);
            const int at = r[k] >= 0 ? r[k] : any;
            ap[k] = (halow_ap_t){ .list = regions[at].list, .n = regions[at].n, .channel = c ? c->ch : l->halow.channel, .bw = c ? c->bw : l->halow.bw };
            moved |= c != NULL;
        }
        int bad, shared = halow_choose(ap, n, air, n_air, &bad);
        if (shared < 0) {           // its region has no such channel: as it is, the board says so itself
            const segap_plan_link_t *l = &plan->link[link[bad]];
            keep_choice(l, l->halow.channel ? l->halow.channel : 1, l->halow.bw ? l->halow.bw : 1, 0, false);
            break;
        }
        if (shared && moved && !pass) { if (changing()) return; continue; }
        for (int k = 0; k < n; k++) {
            uint32_t khz = 0;
            for (int m = 0; m < ap[k].n; m++) if (ap[k].list[m].ch == ap[k].channel && ap[k].list[m].bw == ap[k].bw) khz = ap[k].list[m].khz;
            keep_choice(&plan->link[link[k]], ap[k].channel, ap[k].bw, khz, !all);
            segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: HaLow channel %d, %d MHz%s", plan->link[link[k]].name, ap[k].channel, ap[k].bw, shared ? " (too few channels: shared)" : "");
        }
        take();
        for (int i = 0; i < BOARDS; i++) boards[i].shares = shared > 0;
        give();
        break;
    }
    segap_flash_run(choice_flash, NULL);
    atomic_store(&cfg_new, true);
}

// ---------------------------------------------------------------- the plan

static bool hotspots = true;         // false after "Stop"

static void fill_ask(const board_t *c, int link, board_ask_t *a) {
    memset(a, 0, sizeof *a);
    a->link = link;
    a->hotspots = hotspots;
    a->ours = c->note.ours;
    a->usb_third = c->ask.usb_third;
    take();
    for (int k = 0; k < plan->n_link; k++) {        // our own HaLow access points, but not this board
        const segap_plan_link_t *l = &plan->link[k];
        if (k == link || !access_point(l) || a->n_own == BOARDS) continue;
        strlcpy(a->halow_own[a->n_own], l->halow.ssid, sizeof a->halow_own[0]);
        for (int i = 0; i < BOARDS; i++) {
            const board_t *b = &boards[i];
            if (!b->has_link || b->link != k) continue;
            if (b->known) memcpy(a->own[a->n_own], b->st.halow_bssid, 6);
            a->own_starts |= b->chg.on || (b->id && !b->known);
        }
        a->n_own++;
    }
    give();
    if (link < 0) return;
    const choice_t *h = access_point(&plan->link[link]) ? choice_of(&plan->link[link]) : NULL;
    if (h) { a->halow_channel = h->ch; a->halow_bw = h->bw; }
    else if (access_point(&plan->link[link]) && plan->link[link].halow.channel && plan->link[link].halow.bw) {      // typed in: nothing to choose
        a->halow_channel = plan->link[link].halow.channel;
        a->halow_bw = plan->link[link].halow.bw;
    }
    for (int i = 0; i < plan->n_seg; i++) if (plan->seg[i].link == link && plan->seg[i].on == SEGAP_ON_BOARD_WIFI && !plan->seg[i].channel) a->wifi_channel = segap_net_auto_channel(plan->seg[i].name);
}

// What the plan says about the board in this place.
static void set_want(int i) {
    const board_t *c = look(i);
    if (!c->serial[0] || !plan) return;
    char serial[13];
    strcpy(serial, c->serial);
    const int link = segap_plan_link_by_serial(plan, serial);
    board_ask_t a;
    board_want_t w;
    fill_ask(c, link, &a);
    a.plan = plan;
    board_want(&a, &c->st, NULL, &w);
    board_wipe_json(w.set);
    a.plan = NULL;
    char owns[4][16];
    board_owns(plan, link, owns);
    board_t *b = &boards[i];
    bool other = false;
    take();
    if (!strcmp(b->serial, serial)) {
        other = b->want != w.hash || b->number != plan->number;
        b->has_link = link >= 0;
        b->link = (int8_t)link;
        if (link >= 0) b->l = plan->link[link];
        else usb_wipe(&b->l, sizeof b->l);
        for (int k = 0; k < 2; k++) { b->seg[k] = w.seg[k]; if (w.seg[k] >= 0) b->s[k] = plan->seg[w.seg[k]]; }
        memcpy(b->owns, owns, sizeof owns);
        b->ask = a;
        if (!b->want) b->hold_start = !atomic_load(&cfg_changed);
        else if (b->want != w.hash && b->number != plan->number) b->hold_start = false;
        b->want = w.hash;
        b->number = plan->number;
        if (!b->way_known) {        // most often it has its settings already
            b->way_known = true;
            b->way.client = link >= 0 && !b->l.router && b->l.ip.addr;
            b->way.at = (usb_fixed_t){ b->l.ip, b->l.mask, b->l.peer };
            if (!b->way.client) memset(&b->way.at, 0, sizeof b->way.at);
        }
    }
    give();
    if (other) wake(b);
}

// A board with its network on gets a link, once. One in "wan" doesn't: somebody set that up for another router.
static esp_err_t new_link(cJSON *doc, void *arg, segap_why_t *why) {
    segap_uplink_t *u = heap_caps_malloc(SEGAP_UPLINKS * sizeof *u, MALLOC_CAP_SPIRAM);
    bool online = false;
    for (size_t i = 0, n = u ? segap_net_uplinks(u, SEGAP_UPLINKS) : 0; i < n; i++) online |= u[i].up;
    free(u);
    const char *p = board_link_add(doc, arg, !online);      // without any other way out it becomes one, so that a new device comes online
    return p ? segap_fail(why, ESP_ERR_INVALID_ARG, "%s", p) : ESP_OK;
}

static void add_missing_link(int i) {
    const board_t *c = look(i);
    if (c->has_link || !c->info.net || c->info.kind != USB_IS_BOARD || !plan || was_linked(c->serial)) return;
    if (c->link_ms && usb_ms() - c->link_ms < 300000) return;
    if (c->known && strcmp(c->st.mode, "lan") != 0) return;
    if (!c->known && c->info.console && c->probes < 3) return;
    boards[i].link_ms = stamp();
    char serial[13];
    strcpy(serial, c->serial);
    segap_cfg_result_t res = { 0 };
    esp_err_t e = segap_cfg_edit(new_link, serial, SEGAP_BY_BOARD, &res);
    if (e == ESP_OK) {
        remember_linked(serial);
        segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: a USB link was added", serial);
    } else if (e == ESP_ERR_INVALID_STATE) {
        boards[i].link_ms = (usb_ms() - 295000) | 1;        // another change is on trial: once that is over, looked at every 5 s
    } else {
        const char *p = cJSON_GetStringValue(cJSON_GetArrayItem(res.problems, 0));
        take();
        snprintf(boards[i].link_error, sizeof boards[i].link_error, "No USB link was made for this board: %s", p ? p : esp_err_to_name(e));
        give();
        segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: %s", serial, boards[i].link_error);
    }
    cJSON_Delete(res.problems);
}

// ---------------------------------------------------------------- addresses

uint32_t board_ip_of(const board_t *c) { return c->ip.gw.addr ? c->ip.gw.addr : c->ip.server.addr; }
bool board_client_there(const board_t *c) { return c->id && c->on && c->way.client && c->net_up && usb_nif_peer_ms(c->slot) < BOARD_PEER_MS; }
bool board_there(const board_t *c) { return c->way.client ? board_client_there(c) : c->id && c->on && c->net_up && c->lease; }

// Our own network towards a client must not be one that is in use elsewhere: that uplink would be cut off.
static bool own_net_free(const way_t *w, const esp_netif_t *own, segap_why_t *why) {
    if (!w->at.ip.addr) { segap_fail(why, ESP_FAIL, "Its USB link has no usable addresses: set them in the configuration"); return false; }
    return !segap_net_clash(w->at.ip, w->at.mask, own, why);
}

// The board is silent the way we look for it: it may be the other way round, because it went back to older settings, or its new ones
// were never given.
static way_t other_way(const board_t *c) {
    if (c->chg.on && c->chg.moves) return c->way.client == c->chg.to.client && c->way.at.ip.addr == c->chg.to.at.ip.addr ? c->chg.was : c->chg.to;
    if (c->way.client) return (way_t){ .client = false };
    const usb_fixed_t link = { c->l.ip, c->l.mask, c->l.peer };
    if (c->has_link && !c->l.router && link.ip.addr) return (way_t){ .client = true, .at = link };
    return c->alt.ip.addr ? (way_t){ .client = true, .at = c->alt } : c->way;
}

static bool allowed(const board_t *c) {
    if (!safe) return true;
    char name[SEGAP_NAME];
    snprintf(name, sizeof name, "usb:%s", c->l.id);
    return c->has_link && segap_safe_allows(name);
}

static void steer_net(int i) {
    const board_t *c = look(i);
    if (!c->id || !c->way_known) return;
    const bool radios = c->note.ours & (OURS_WIFI | OURS_HALOW_AP);         // its link is off or gone: they have to be switched off
    bool on = c->info.net && c->info.kind == USB_IS_BOARD && ((c->has_link && c->l.enabled) || radios) && allowed(c) && usb_nif(i);
    way_t w = c->way;
    const uint32_t now = usb_ms(), patience = c->chg.on ? 30000 : w.client ? 8000 : 12000;
    if (on && c->on && c->net_up && !board_there(c) && now - c->net_up_ms > patience && now - c->reached_ms > patience) w = other_way(c);
    segap_why_t why = { "" };
    if (on && w.client && !own_net_free(&w, usb_nif(i), &why)) on = false;
    const bool other = on && usb_nif_fixed(i, w.client ? &w.at : NULL);
    const uint32_t id = c->id;
    board_t *b = &boards[i];
    take();
    if (b->id == id) {
        if (w.client && !on) strlcpy(b->clash, why.text, sizeof b->clash);
        else if (b->on != on) b->clash[0] = 0;
        if (b->on != on || other) b->lease = false;
        b->on = on;
        b->way = w;
    }
    give();
    if (other) usb_dev_net_restart(id);
    usb_dev_net(id, on ? i : -1);
}

// A client says nothing while it has nothing to do: ask it.
static void ask_client(int i) {
    const board_t *c = look(i);
    if (!c->on || !c->way.client || !c->net_up) return;
    const uint32_t now = usb_ms(), seen = usb_nif_peer_ms(i);
    if (now - c->ask_ms < (seen == UINT32_MAX ? 1000 : 5000) || seen < 5000) return;
    boards[i].ask_ms = now;
    usb_nif_ask_peer(i);
}

// Two boards came with the same addresses (1 in 80), or something else has them: the later board moves. It restarts for that.
static void look_at_clash(int i, bool clash) {
    const board_t *c = look(i);
    board_t *b = &boards[i];
    const esp_ip4_addr_t ip = c->ip.ip, mask = c->ip.mask;
    const uint32_t since = c->clash_ms, now = usb_ms();
    const bool move = c->lease && !c->way.client && c->has_link && c->l.router && !c->chg.on;
    bool taken[256] = { 0 }, earlier = false, later = false;
    take();
    for (int k = 0; k < BOARDS; k++) {
        const board_t *o = &boards[k];
        if (o->ask.usb_third) taken[o->ask.usb_third] = true;
        if (k == i || !o->id || !o->lease || o->way.client) continue;
        taken[host(o->ip.ip) >> 8 & 255] = true;
        if (((o->ip.ip.addr ^ ip.addr) & o->ip.mask.addr & mask.addr) == 0) { if (k < i) earlier = true; else later = true; }
    }
    give();
    if (!move || !(earlier || (clash && !later))) { b->clash_ms = 0; return; }
    if (!since) { b->clash_ms = now | 1; return; }
    if (now - since < CLASH_MS) return;
    b->clash_ms = 0;
    for (int n = 170; n < 250; n++) {
        if (taken[n] || n == 178 || segap_net_clash(net_ip(0xC0A80001u | (uint32_t)n << 8), net_ip(0xFFFFFF00u), NULL, NULL)) continue;
        take();
        b->ask.usb_third = (uint8_t)n;
        give();
        atomic_store(&cfg_new, true);
        return;
    }
}

static void look_at_lease(int i) {
    const board_t *c = look(i);
    usb_lease_t l;
    segap_why_t why = { "" };
    bool has = c->net_up && c->on && usb_nif_lease(i, &l), clash = false;
    if (has && !board_mask_ok(host(l.mask))) {
        has = false;
        strlcpy(why.text, "The board gives an address with an unusable subnet mask", sizeof why.text);
    } else if (has && !(clash = segap_net_clash(l.ip, l.mask, usb_nif(i), &why))) {
        why.text[0] = 0;
    }
    uint8_t not_behind = 0;
    for (int k = 0; c->way.client && c->has_link && has && k < c->l.n_behind && k < 8; k++) {
        segap_why_t w = { "" };
        if (!segap_net_clash(c->l.behind[k].ip, c->l.behind[k].mask, usb_nif(i), &w)) continue;
        not_behind |= (uint8_t)(1u << k);
        if (!why.text[0]) segap_fail(&why, ESP_FAIL, "Not routed: %s", w.text);
    }
    const bool fresh = has && (!c->lease || memcmp(&c->ip, &l, sizeof l) != 0), client = c->way.client;
    const uint32_t id = c->id;
    board_t *b = &boards[i];
    take();
    if (b->id == id) {
        b->lease = has;
        b->not_behind = not_behind;
        if (has) b->ip = l;
        if (has && !client) b->reached_ms = stamp();
        if (!client || has) strlcpy(b->clash, why.text, sizeof b->clash);     // without a network steer_net has said why
        if (fresh) { b->lease_ms = stamp(); b->answered = false; b->next[0] = b->next[1] = 0; }
    }
    give();
    c = look(i);
    if (board_client_there(c)) { take(); if (b->id == id) b->reached_ms = stamp(); give(); }
    look_at_clash(i, clash);
    if (!fresh) return;
    c = look(i);
    const esp_ip4_addr_t from = { board_ip_of(c) };
    segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: address " IPSTR ", the board is " IPSTR, c->serial, IP2STR(&l.ip), IP2STR(&from));
    wake(b);
}

// A board that has an address but whose API is silent: its link is started over, at growing intervals; the third time it is plugged
// out and in again without touching the others, and the fourth time it is restarted over its console.
static void watch_silence(int i) {
    const board_t *c = look(i);
    board_t *b = &boards[i];
    const uint32_t now = usb_ms();
    uint32_t since = c->answered ? c->answered_ms : c->lease_ms;
    if (c->busy || c->held || c->chg.on) b->left_alone_ms = now;
    if (!c->lease || c->busy || c->held || c->chg.on || c->refused || c->asked || board_client_there(c)) return;
    if (c->left_alone_ms && now - c->left_alone_ms < now - since) since = c->left_alone_ms;
    if (c->answered && now - c->answered_ms < 20000) { b->restarts = 0; return; }
    if (!board_silent_restart(now - since, now - c->restart_ms, c->restarts)) return;
    const int n = ++b->restarts;
    b->restart_ms = now;
    segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: silent for %lu s, starting the link over (%d)", c->serial, (unsigned long)((now - since) / 1000), n);
    if (n % 4 == 3) usb_dev_replug(c->id);
    else if (n % 4) usb_dev_net_restart(c->id);
    else { take(); b->reboot = true; give(); wake(b); }
}

static void track_op(int i) {
    board_t *b = &boards[i];
    take();
    const uint32_t now = usb_ms();
    const bool ready = b->id && b->net_up && b->on && (b->way.client ? usb_nif_peer_ms(i) < BOARD_PEER_MS : b->lease);
    if (b->busy && board_op_over(ready, &b->away, now - b->busy_ms, b->busy_max)) b->busy = false;
    if (b->held && now - b->held_ms >= b->held_max) b->held = false;
    give();
}

// ---------------------------------------------------------------- what may pass

static bool side_of(const board_t *c, segap_side_t *s) {
    memset(s, 0, sizeof *s);
    s->link = -1;
    if (!c->id || !c->on || !c->net_up || !c->lease) return false;
    s->netif = usb_nif(c->slot);
    s->ip = c->ip.ip;
    s->mask = c->ip.mask;
    s->peer = (esp_ip4_addr_t){ board_ip_of(c) };
    s->client = c->way.client;
    s->not_behind = c->not_behind;
    for (int i = 0; c->known && i < 6; i++) if (c->st.own[i] != host(s->peer)) s->own[i] = net_ip(c->st.own[i]);
    // While the board is still, or again, the other way round than its link says, nothing passes.
    if (!c->has_link || !c->l.enabled || c->l.router == c->way.client) return true;
    if (c->way.client && c->ip.ip.addr != c->l.ip.addr) return true;
    s->link = c->link;
    for (int k = 0; k < 2 && s->client; k++)
        if (c->seg[k] >= 0 && c->nets[k].ip && c->nets[k].ip == host(c->s[k].ip) && c->nets[k].mask == host(c->s[k].mask)) s->segs |= 1u << c->seg[k];
    return true;
}

static void share_sides(void) {
    static segap_side_t last[BOARDS];       // only in this task
    static size_t last_n = BOARDS + 1;
    static uint32_t last_plan;
    if (!plan) return;
    segap_side_t now[BOARDS];
    size_t n = 0;
    memset(now, 0, sizeof now);
    for (int i = 0; i < BOARDS; i++) if (side_of(look(i), &now[n])) n++; else memset(&now[n], 0, sizeof now[n]);
    if (n == last_n && plan->number == last_plan && !memcmp(now, last, sizeof now)) return;
    memcpy(last, now, sizeof now);
    last_n = n;
    last_plan = plan->number;
    segap_net_sides(now, n, plan->number);
}

static bool leads_to(const board_t *b, uint32_t ip);

// Older boards don't know who is blocked, so segap_net drops what comes from the addresses these devices have now.
static void share_blocked(void) {
    static esp_ip4_addr_t last[32];         // only in this task
    static size_t last_n;
    esp_ip4_addr_t now[32];
    size_t n = 0;
    for (int i = 0; i < BOARDS; i++) {
        const board_t *c = look(i);
        for (int k = 0; k < c->n_blocked; k++) {
            const esp_ip4_addr_t ip = net_ip(c->blocked[k]);
            if (c->way.client && leads_to(c, ip.addr)) now[n++] = ip;       // not one of the same number behind somebody's router
        }
    }
    if (n == last_n && !memcmp(now, last, n * sizeof *now)) return;
    memcpy(last, now, n * sizeof *now);
    last_n = n;
    segap_net_blocked(now, n);
}

// ---------------------------------------------------------------- state, uplinks, networks

static const char *failed_text(const board_t *c) { return c->look == LOOK_FAILED || c->look == LOOK_CANT ? c->cant : ""; }

static segap_login_state_t login_state(const board_t *c, uint32_t now) {
    if (c->locked || !board_may_try(&c->logins, now)) return SEGAP_LOGIN_LOCKED;
    if (c->fine_ms && !c->refused) return SEGAP_LOGIN_OK;
    if (c->asked && !c->none && boards_server()) return SEGAP_LOGIN_ASKED;
    return c->refused ? SEGAP_LOGIN_REFUSED : SEGAP_LOGIN_UNKNOWN;
}

// c may be the board itself, under the lock
static void view(const board_t *c, segap_usb_board_t *o) {
    const uint32_t now = usb_ms();
    memset(o, 0, sizeof *o);
    strcpy(o->serial, c->serial);
    strlcpy(o->link_id, c->l.id, sizeof o->link_id);
    const char *name = c->has_link && c->l.name[0] ? c->l.name : c->st.hostname[0] ? c->st.hostname : c->serial;
    strlcpy(o->name, name, sizeof o->name);
    strcpy(o->mode, c->st.mode);
    strcpy(o->fw, c->st.fw);
    o->passwords = c->passwords;
    const board_view_t v = {
        .halow = c->info.kind == USB_IS_BOARD, .has_net = c->info.net, .has_console = c->info.console, .link = c->has_link, .link_enabled = c->l.enabled,
        .client = c->way.client, .peer_ms = c->on ? usb_nif_peer_ms(c->slot) : BOARD_NEVER,
        .net_up = c->net_up, .lease = c->lease, .attached_ms = now - c->first_ms, .net_up_ms = now - c->net_up_ms, .known = c->known, .st = c->st,
        .busy = c->busy, .op_error = c->op_error, .api_error = c->api_error, .link_error = c->clash[0] ? c->clash : c->link_error, .failed = failed_text(c),
    };
    o->state = (segap_board_state_t)board_state(&v, o->error, sizeof o->error);
    if (c->has_link && !allowed(c)) strcpy(o->error, "Safe mode: this board isn't used");
    if (c->lease) { o->ip.addr = board_ip_of(c); o->own_ip = c->ip.ip; }
    o->up = c->net_up && c->lease && (!v.client || v.peer_ms < BOARD_PEER_MS) && (c->refused || c->asked || (c->answered && now - c->answered_ms < ANSWERED_MS));
    strlcpy(o->where, c->info.where, sizeof o->where);
    strcpy(o->board, c->st.kind);
    o->can_wifi = c->st.can_wifi;
    o->can_client = c->st.can_client;
    o->can_ap = c->st.can_ap && c->st.can_wan;
    o->can_mesh = c->st.can_mesh;
    o->can_isolate = c->st.can_isolate;
    o->can_position = c->st.can_position;
    strcpy(o->halow, c->st.halow);
    o->halow_up = c->st.halow_up;
    o->halow_khz = c->st.halow_khz;
    o->halow_rssi = c->st.halow_rssi;
    o->login = login_state(c, now);
    strcpy(o->login_why, c->login_why);
    o->pending = c->look == LOOK_NEEDS || (c->chg.on && !c->chg.user);
    strlcpy(o->failed, failed_text(c), sizeof o->failed);
    o->factory_login = c->st.factory_login;
    memcpy(o->owns, c->owns, sizeof o->owns);
}

bool board_online(const board_t *c, bool *current) {
    char name[SEGAP_NAME];
    snprintf(name, sizeof name, "usb:%s", c->l.id);
    segap_uplink_t *u = heap_caps_malloc(SEGAP_UPLINKS * sizeof *u, MALLOC_CAP_SPIRAM);
    bool online = false;
    *current = false;
    for (size_t i = 0, n = u ? segap_net_uplinks(u, SEGAP_UPLINKS) : 0; i < n; i++)
        if (!strcmp(u[i].name, name)) { online = u[i].up && u[i].internet == 1; *current = u[i].current; }
    free(u);
    return online;
}

static bool uplink_state(const board_t *c, char problem[96]) {
    segap_usb_board_t o;
    view(c, &o);
    problem[0] = 0;
    const char *p = "";
    if (!c->id) p = c->chg.on ? "The board is restarting after a change" : "The board isn't plugged in";
    else if (c->loop) { snprintf(problem, 96, "%.40s gets its internet from this device: a loop", c->loop_name); return false; }
    else if (o.state == SEGAP_BOARD_READY && c->way.client) p = o.error[0] ? o.error : "The board still gets its internet from this device";
    else if (o.state == SEGAP_BOARD_READY) p = c->ip.gw.addr ? "" : "The board offers no way to the internet (its setting usb.offer_gateway)";
    else if (o.state == SEGAP_BOARD_BUSY) p = "The board is restarting after a change";
    else if (o.state == SEGAP_BOARD_STARTING) p = "The board is starting";
    else if (o.state == SEGAP_BOARD_CONSOLE && !o.error[0]) p = "USB networking is off on the board";
    else p = o.error[0] ? o.error : "The board isn't ready";
    strlcpy(problem, p, 96);
    return !p[0];
}

// Each board that gives internet is an uplink "usb:<link>". What it is worth is reported only when it changes.
static void report_uplinks(void) {
    static struct { char name[SEGAP_NAME], label[49], problem[96]; bool up, told; uint32_t ip, gw; } last[BOARDS];
    for (int pass = 0; pass < 2; pass++) for (int i = 0; i < BOARDS; i++) {
        const board_t *c = look(i);
        char name[SEGAP_NAME] = "";
        if (c->has_link && c->l.enabled && c->l.router && c->l.source && allowed(c)) snprintf(name, sizeof name, "usb:%s", c->l.id);
        if (!pass) {        // first take away, then add: a board may have changed its place
            if (!last[i].name[0] || !strcmp(last[i].name, name)) continue;
            segap_net_uplink_remove(usb_nif(i));
            memset(&last[i], 0, sizeof last[i]);
            continue;
        }
        if (!name[0] || !usb_nif(i)) continue;
        if (strcmp(last[i].name, name) || strcmp(last[i].label, c->l.name)) {
            if (segap_net_uplink_add(name, c->l.name, usb_nif(i)) != ESP_OK) continue;
            strcpy(last[i].name, name);
            strcpy(last[i].label, c->l.name);
            last[i].told = false;
        }
        char problem[96];
        const bool up = uplink_state(c, problem);
        if (last[i].told && up == last[i].up && !strcmp(problem, last[i].problem) && (!up || (c->ip.ip.addr == last[i].ip && c->ip.gw.addr == last[i].gw))) continue;
        last[i].told = true;
        last[i].up = up;
        last[i].ip = c->ip.ip.addr;
        last[i].gw = c->ip.gw.addr;
        strcpy(last[i].problem, problem);
        segap_net_uplink_update(usb_nif(i), up, up ? NULL : problem);
    }
}

// What the networks on boards do: for the page, the server and the routes.
static void tell_segment(const board_t *c, int k, const segap_plan_seg_t *s, const char *link_name) {
    char t[120] = "";
    bool up = false;
    uint8_t ch = 0, clients = 0;
    if (!c || !c->id) snprintf(t, sizeof t, "%.48s %s", link_name, c && c->chg.on ? "is restarting after a change" : "isn't plugged in");
    else {
        segap_usb_board_t o;
        view(c, &o);
        const bool given = c->way.client && c->nets[k].ip && c->nets[k].ip == host(s->ip);
        up = given && o.state == SEGAP_BOARD_READY && c->known && (k ? c->st.halow_up : c->st.wifi_up);
        ch = k ? c->st.halow_channel : c->st.wifi_channel;
        if (k && !ch) ch = c->ask.halow_channel;        // a mesh gateway doesn't say it
        clients = k ? c->st.halow_clients : c->st.wifi_clients;
        if (!up) ch = clients = 0;
        const char *p = failed_text(c);
        if (!p[0] && o.state != SEGAP_BOARD_READY) p = o.state == SEGAP_BOARD_BUSY ? "The board is restarting after a change" : o.state == SEGAP_BOARD_STARTING ? "The board is starting" : o.error;
        else if (!p[0] && c->look == LOOK_NEEDS) p = c->hold_start ? "Its settings are changed once the new firmware has proved itself" : "Its settings are still to be changed";
        else if (!p[0] && !up && !k && !hotspots && !c->chg.on) p = "Switched off until the next restart";
        else if (!p[0] && !up) p = o.error[0] ? o.error : c->chg.on || !given ? "The board is taking its new settings" : "Its radio is starting";
        if (!p[0]) p = c->remark[0] ? c->remark : k && c->shares ? "Too few HaLow channels in this region: it shares one with another board" : "";
        strlcpy(t, p, sizeof t);
    }
    static struct { char on[SEGAP_NAME], text[120]; bool up; uint8_t ch, clients; uint32_t plan; } last[2 * SEGAP_LINKS];
    const int at = s->link * 2 + k;
    if (last[at].plan == plan->number && !strcmp(last[at].on, s->name) && last[at].up == up && last[at].ch == ch && last[at].clients == clients && !strcmp(last[at].text, t)) return;
    last[at].plan = plan->number;
    strcpy(last[at].on, s->name);
    strcpy(last[at].text, t);
    last[at].up = up;
    last[at].ch = ch;
    last[at].clients = clients;
    segap_net_segment_note(s->name, up, ch, clients, t[0] ? t : NULL);
}

static void tell_segments(void) {
    for (int i = 0; plan && i < plan->n_seg; i++) {
        const segap_plan_seg_t *s = &plan->seg[i];
        if (s->link < 0 || s->link >= SEGAP_LINKS) continue;
        const board_t *c = NULL;
        for (int k = 0; k < BOARDS && !c; k++) if (boards[k].has_link && boards[k].link == s->link) c = look(k);
        tell_segment(c, s->on == SEGAP_ON_BOARD_HALOW, s, plan->link[s->link].name);
    }
}

// ---------------------------------------------------------------- whose turn it is

static int rank(const board_t *c) {     // access points first, then the boards that give internet, the uplink in use last
    bool current;
    if (!c->l.router) return 0;
    board_online(c, &current);
    return current ? 2 : 1;
}

// Nothing more will come of it by itself, or it is finished.
static bool settled(const board_t *c, uint32_t now) {
    if (c->chg.on) return false;
    if (!c->id || c->info.kind != USB_IS_BOARD || (!c->has_link && !c->note.ours) || safe) return true;
    if (c->hold_start) return true;
    const bool looked = c->look_hash == c->want && c->look != LOOK_UNKNOWN;
    if (looked && c->look != LOOK_NEEDS) return true;
    if (c->held_up_ms && now - c->held_up_ms > SETTLE_MS) return true;      // somebody else's change, up to 15 minutes: ours comes after it
    if (looked || c->busy || c->go) return false;
    return now - plan_ms > SETTLE_MS && now - c->first_ms > SETTLE_MS;      // it can't be asked: its state says why
}

// One board at a time. What fails there then touches as little as possible.
static void give_turn(void) {
    segap_update_status_t u;
    segap_update_status(&u);
    const uint32_t now = usb_ms();
    int best = -1, best_rank = 9;
    bool wait = false;
    for (int i = 0; i < BOARDS; i++) {
        const board_t *c = look(i);
        if (c->chg.on || c->go) return;
        if (!c->id || c->busy || c->held) continue;
        if (!u.trial && c->hold_start) { take(); boards[i].hold_start = false; give(); }
        const bool looked = c->look_hash == c->want && c->look != LOOK_UNKNOWN;
        if (!looked) { wait |= !c->l.router && !settled(c, now); continue; }        // it may be one that goes before
        if (c->look != LOOK_NEEDS || (u.trial && c->hold_start)) continue;
        if (c->next_look && (int32_t)(now - c->next_look) < 0) continue;        // it can't just now: the others meanwhile
        const int r = rank(c);
        if (r < best_rank) { best = i; best_rank = r; }
    }
    if (best < 0 || (wait && best_rank > 0) || safe) return;
    take();
    boards[best].go = true;
    give();
    wake(&boards[best]);
}

static void close_step(void) {
    static uint32_t closed;
    if (!plan || (closed == plan->number && !(segap_cfg_steps() & SEGAP_STEP_BOARDS))) return;
    const uint32_t now = usb_ms();
    for (int i = 0; i < BOARDS; i++) {
        const board_t *c = look(i);
        if (c->serial[0] && (c->number != plan->number || !settled(c, now))) return;
    }
    closed = plan->number;
    segap_cfg_step_done(SEGAP_STEP_BOARDS, closed);
}

// ---------------------------------------------------------------- the task

static void new_wants(void) {
    for (int i = 0; i < BOARDS; i++) { note_load(i); set_want(i); }
}

// A new plan takes effect on all links at once, before anything else.
static void follow_plan(void) {
    if (!atomic_exchange(&cfg_new, false)) return;
    segap_plan_t *p = segap_plan_get();
    if (!p) { atomic_store(&cfg_new, true); return; }       // no memory, or too early: again in the next round
    if (!plan || p->number != plan->number) plan_ms = stamp();
    segap_plan_free(plan);
    plan = p;
    atomic_store(&give_position, p->gps.give_boards);
    new_wants();
    for (int i = 0; i < BOARDS; i++) {
        steer_net(i);
        const board_t *c = look(i);
        if (c->has_link && c->serial[0]) remember_linked(c->serial);        // also one the server or the page made: once deleted it stays deleted
    }
    share_sides();
    report_uplinks();
}

static void board_task(void *arg) {
    segap_flash_run(linked_flash, (void *)1);
    segap_flash_run(choice_flash, (void *)1);
    const int watch = segap_watch_add("sg_board", 180);
    uint32_t slow = 0;
    for (;;) {
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(500));
        segap_alive(watch);
        follow_plan();
        const uint32_t now = usb_ms();
        const bool wanted = segap_net_hotspot_wanted(), other = wanted != hotspots;
        hotspots = wanted;
        if (plan && (other || now - slow >= 5000)) {
            slow = now;
            new_wants();
            plan_channels();
        }
        for (int i = 0; i < BOARDS; i++) {
            track_op(i);
            if (boards[i].id && !boards[i].task) board_task_start(i);
            if (!boards[i].id) continue;
            add_missing_link(i);
            steer_net(i);
            look_at_lease(i);
            ask_client(i);
            watch_silence(i);
        }
        share_sides();
        share_blocked();
        report_uplinks();
        tell_segments();
        give_turn();
        close_step();
    }
}

static void on_event(const segap_event_info_t *e, void *arg) {
    if (e->id == SEGAP_EVENT_CONFIG && (e->flags & (SEGAP_CFG_USB | SEGAP_CFG_HOTSPOT))) atomic_store(&cfg_changed, true);
    else if (e->id != SEGAP_EVENT_HOTSPOT && e->id != SEGAP_EVENT_CONFIG) return;
    atomic_store(&cfg_new, true);
    usb_boards_wake();
}

static bool make_places(void) {
    lock = xSemaphoreCreateMutex();
    for (int i = 0; lock && i < BOARDS; i++) {
        board_t *b = &boards[i];
        b->slot = (int8_t)i;
        forget(b);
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
    segap_on_reset("segap_usb");
    if (!segap_board()->usb_host) {
        segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "this device has no USB host port");
        return ESP_OK;
    }
    safe = segap_safe_mode() != SEGAP_SAFE_NO;
    if (!segap_safe_allows("usb")) {
        const bool adapter = segap_safe_allows("usbeth");       // the driver alone: no board is announced then
        segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, adapter ? "safe mode: HaLow boards aren't used" : "safe mode: the USB port isn't used");
        return adapter ? usb_dev_start() : ESP_OK;
    }
    esp_err_t e = usb_nif_start();
    if (e != ESP_OK) return e;
    segap_listen(on_event, NULL);
    if ((e = usb_dev_start()) != ESP_OK) return e;
    if (xTaskCreateWithCaps(board_task, "sg_board", 10240, NULL, 5, &task, MALLOC_CAP_SPIRAM) != pdPASS) return ESP_ERR_NO_MEM;
    segap_cfg_follower(SEGAP_STEP_BOARDS);      // only with the task that closes the step
    return ESP_OK;
}

// ---------------------------------------------------------------- segap/usb.h: reading

size_t segap_usb_boards(segap_usb_board_t *out, size_t max) {
    size_t n = 0;
    if (!lock) return 0;
    take();
    for (int i = 0; i < BOARDS && n < max; i++) if (boards[i].id) view(&boards[i], &out[n++]);
    give();
    return n;
}

esp_err_t segap_usb_board(const char *serial, segap_usb_board_t *out) {
    memset(out, 0, sizeof *out);
    if (!lock) return ESP_ERR_NOT_FOUND;
    take();
    const board_t *b = by_serial(serial);
    const bool there = b && b->id;
    if (there) view(b, out);
    give();
    return there ? ESP_OK : ESP_ERR_NOT_FOUND;
}

esp_netif_t *segap_usb_netif(const char *serial) {
    if (!lock) return NULL;
    take();
    const board_t *b = by_serial(serial);
    const int nif = b && b->id && b->on ? b->slot : -1;
    give();
    return nif < 0 ? NULL : usb_nif(nif);
}

static bool in_net(uint32_t ip, esp_ip4_addr_t net, esp_ip4_addr_t mask) { return mask.addr && ((ip ^ net.addr) & mask.addr) == 0; }

static bool leads_to(const board_t *b, uint32_t ip) {
    if (!b->id || !b->on || !b->net_up || !b->lease || ip == b->ip.ip.addr) return false;
    bool in = in_net(ip, b->ip.ip, b->ip.mask);
    if (!b->way.client || !b->has_link || b->l.router) return in;
    for (int k = 0; k < 2; k++) in |= b->seg[k] >= 0 && in_net(ip, b->s[k].ip, b->s[k].mask);
    for (int k = 0; k < b->l.n_behind; k++) in |= in_net(ip, b->l.behind[k].ip, b->l.behind[k].mask);
    return in;
}

bool segap_usb_way(esp_ip4_addr_t ip, segap_usb_board_t *board, esp_netif_t **netif) {
    int nif = -1;
    if (lock && ip.addr) {
        take();
        for (int i = 0; i < BOARDS && nif < 0; i++) if (leads_to(&boards[i], ip.addr)) {
            view(&boards[i], board);
            if (board->state == SEGAP_BOARD_READY) nif = i;
        }
        give();
    }
    if (nif < 0) { memset(board, 0, sizeof *board); return false; }
    if (netif) *netif = usb_nif(nif);
    return true;
}

char *segap_usb_board_text(const char *serial, segap_board_json_t what, size_t *n, uint32_t *age_ms) {
    if (!lock || (what != SEGAP_BOARD_STATUS && what != SEGAP_BOARD_CLIENTS)) return NULL;
    char *t = NULL;
    take();
    const board_t *b = by_serial(serial);
    if (b && b->json[what] && (t = heap_caps_malloc(b->json_n[what] + 1, MALLOC_CAP_SPIRAM))) {
        memcpy(t, b->json[what], b->json_n[what] + 1);
        if (n) *n = b->json_n[what];
        if (age_ms) *age_ms = usb_ms() - b->json_ms[what];
    }
    give();
    return t;
}

cJSON *segap_usb_board_json(const char *serial, segap_board_json_t what, uint32_t *age_ms) {
    char *t = segap_usb_board_text(serial, what, NULL, age_ms);
    cJSON *j = t ? cJSON_Parse(t) : NULL;
    free(t);
    return j;
}

void segap_usb_watch(uint32_t seconds) {
    if (seconds > 600) seconds = 600;
    const bool was = boards_watched();
    atomic_store(&watch_until, seconds ? (usb_ms() + seconds * 1000) | 1 : 0);
    if (!seconds || was || !lock) return;
    take();
    for (int i = 0; i < BOARDS; i++) boards[i].poll_now = true;
    give();
    for (int i = 0; i < BOARDS; i++) wake(&boards[i]);
}

bool segap_usb_problem(segap_why_t *out) { return usb_dev_problem(out->text, sizeof out->text); }

// Also "Choose channels again": a HaLow channel that SegAP chose is looked for anew.
void segap_usb_try_again(const char *serial) {
    if (!lock) return;
    take();
    for (int i = 0; i < BOARDS; i++) {
        board_t *b = &boards[i];
        if (!b->serial[0] || (serial && by_serial(serial) != b)) continue;
        b->again = true;
        if (b->has_link) choose_again[b->link] = true;
    }
    give();
    for (int i = 0; i < BOARDS; i++) wake(&boards[i]);
}

// ---------------------------------------------------------------- the server and logins

void segap_usb_server(bool connected, bool answers_logins) {
    const bool was = atomic_exchange(&srv_on, connected);
    atomic_store(&srv_logins, answers_logins);
    if (!connected || was || !lock) return;
    take();
    for (int i = 0; i < BOARDS; i++) if (boards[i].id && boards[i].refused) board_ask_server(&boards[i]);     // a new connection: once more
    give();
    for (int i = 0; i < BOARDS; i++) wake(&boards[i]);
}

bool segap_usb_login_wanted(char serial[13], char tried[8]) {
    bool found = false;
    if (!lock) return false;
    take();
    for (int i = 0; i < BOARDS && !found; i++) {
        board_t *b = &boards[i];
        if (!b->id || !b->asking) continue;
        b->asking = false;
        strcpy(serial, b->serial);
        strcpy(tried, !b->refused ? "none" : b->stored == 1 ? "stored" : "default");
        found = true;
    }
    give();
    return found;
}

void segap_usb_login_none(const char *serial, const char *code, const char *message) {
    if (!lock) return;
    take();
    board_t *b = by_serial(serial);
    if (b) {
        b->none = true;
        strlcpy(b->login_why, message && message[0] ? message : code ? code : "", sizeof b->login_why);
    }
    give();
    if (b) wake(b);
}

esp_err_t segap_usb_login_ask(const char *serial) {
    if (!lock) return ESP_ERR_NOT_FOUND;
    char s[13] = "";
    bool drop = false;
    take();
    board_t *b = by_serial(serial);
    if (b && b->id) {
        strcpy(s, b->serial);
        drop = b->refused && b->stored == 1;
    }
    give();
    if (!s[0]) return ESP_ERR_NOT_FOUND;
    if (!boards_server()) return ESP_ERR_INVALID_STATE;
    if (drop) {
        char name[16];
        snprintf(name, sizeof name, SEGAP_SECRET_BOARD "%s", s);
        segap_secret_set(name, NULL);
    }
    take();
    if ((b = by_serial(s))) {
        if (drop) { b->stored = 0; b->refused = b->login_new = false; }
        b->login_why[0] = b->api_error[0] = 0;
        board_ask_server(b);
    }
    give();
    if (b) wake(b);
    return ESP_OK;
}
