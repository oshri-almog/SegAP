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
    size_t json_n[2];
    uint32_t json_ms[2];
    bool answered;
    bool locked;                    // it answers, but not to this login: asked only every 5 minutes
    uint32_t answered_ms;
    char api_error[120];
    // only the task sg_board
    int probes, sets, restarts;
    uint32_t probe_ms, set_ms, restart_ms, lease_ms, link_ms;
    uint32_t next[2];               // 0 = now
    // console: one conversation at a time
    SemaphoreHandle_t talk;
    StreamBufferHandle_t ring;
    atomic_bool listening;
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
    b->has_link = b->known = b->answered = b->busy = b->lease = b->locked = false;
    b->op_error[0] = b->api_error[0] = b->link_error[0] = b->clash[0] = 0;
    memset(&b->st, 0, sizeof b->st);
    memset(&b->link, 0, sizeof b->link);
    b->serial[0] = 0;
    b->left_ms = 0;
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
        b->net_up = b->known = b->lease = b->locked = false;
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
        b->net_up = b->lease = b->known = b->answered = false;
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
    // what is still coming in belongs to something older
    for (int i = 0; i < 20 && xStreamBufferReceive(b->ring, old, sizeof old, pdMS_TO_TICKS(i ? 25 : 50)); i++) { }
}

static con_result_t hear(board_t *b, uint32_t id, con_parser_t *p, uint32_t timeout_ms) {
    char *part = heap_caps_malloc(1024, MALLOC_CAP_SPIRAM);
    if (!part) return CON_NO_MEMORY;
    con_result_t r = CON_WAIT;
    for (uint32_t t0 = usb_ms(); r == CON_WAIT && usb_ms() - t0 < timeout_ms;) {
        size_t n = xStreamBufferReceive(b->ring, part, 1024, pdMS_TO_TICKS(100));
        if (n) r = con_feed(p, part, n);
        else if (b->id != id) break;        // unplugged, or it restarts after its answer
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
    if (xSemaphoreTake(b->talk, pdMS_TO_TICKS(timeout_ms)) != pdTRUE) return segap_fail(why, ESP_ERR_INVALID_STATE, "The board's console is in use, try again");
    con_parser_t p;
    con_begin(&p, kind, line);
    listen_begin(b);
    esp_err_t e = send_line(id, line);
    if (e == ESP_OK) e = outcome(hear(b, id, &p, timeout_ms), &p, b->id != id, answer, why);
    else if (e == ESP_ERR_INVALID_STATE) segap_fail(why, e, "The board doesn't take input on its console");
    else segap_fail(why, e, e == ESP_ERR_NO_MEM ? "Not enough memory" : "The board was unplugged or restarted");
    atomic_store(&b->listening, false);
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
    free(a);
    bool ok = board_status_read(j, st);
    cJSON_Delete(j);
    if (!ok) return segap_fail(why, ESP_ERR_INVALID_RESPONSE, "The board on USB didn't answer like a HaLow board");
    take();
    board_t *b = by_serial(serial);
    if (b && b->id) { b->st = *st; b->known = true; }
    give();
    return ESP_OK;
}

// ---------------------------------------------------------------- switching a board's USB network on

static bool op_begin(const char *serial, uint32_t max_ms) {
    take();
    board_t *b = by_serial(serial);
    bool ok = b && b->id && !b->busy;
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

static esp_err_t set_lan(const char *serial, bool *already, segap_why_t *why) {
    board_status_t st;
    esp_err_t e = console_status(serial, &st, why);
    if (e != ESP_OK) return e;
    if (st.paused) return segap_fail(why, ESP_ERR_INVALID_STATE, "The board is in flashing or safe mode: unplug it and plug it in again, then try again");
    *already = !strcmp(st.mode, "lan");
    if (*already) return ESP_OK;
    char *a;
    e = talk(serial, SET_LAN, CON_OK, TALK_MS, &a, why);
    if (e != ESP_OK) return e;
    free(a);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: USB mode changed from \"%s\" to \"lan\", the board restarts", serial, st.mode);
    return ESP_OK;
}

typedef struct { const char *serial; bool halow; } add_t;
static esp_err_t add_link(cJSON *doc, void *arg, segap_why_t *why) {
    const add_t *a = arg;
    const char *p = board_link_add(doc, a->serial, a->halow);
    return p ? segap_fail(why, ESP_ERR_INVALID_ARG, "%s", p) : ESP_OK;
}

static esp_err_t link_make(const char *serial, bool halow, segap_why_t *why) {
    add_t a = { .serial = serial, .halow = halow };
    segap_cfg_result_t res = { 0 };
    esp_err_t e = segap_cfg_edit(add_link, &a, SEGAP_BY_BOARD, &res);
    if (e != ESP_OK) {
        const char *p = cJSON_GetStringValue(cJSON_GetArrayItem(res.problems, 0));
        segap_fail(why, e, "The board's USB link can't be added: %s", p ? p : esp_err_to_name(e));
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
    op_end(s, e == ESP_OK ? NULL : w.text, !already);
    if (e == ESP_OK) e = link_make(s, halow, &w);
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
    return board_serial(serial, s) ? login_read(s, out) : ESP_ERR_NOT_FOUND;
}

esp_err_t segap_usb_login_set(const char *serial, const char *user, const char *pass, segap_why_t *why) {
    char s[13], name[16], text[LOGIN_TEXT_MAX];
    if (!board_serial(serial, s)) return segap_fail(why, ESP_ERR_INVALID_ARG, "This is not a board's serial number (12 hex digits)");
    const char *p = board_login_problem(user ? user : "", pass ? pass : "");
    if (p) return segap_fail(why, ESP_ERR_INVALID_ARG, "%s", p);
    board_login_join(text, user ? user : "", pass ? pass : "");
    secret_name(s, name);
    esp_err_t e = segap_secret_set(name, text);
    usb_wipe(text, sizeof text);
    if (e != ESP_OK) return segap_fail(why, e, "The login can't be stored (%s)", esp_err_to_name(e));
    take();
    board_t *b = by_serial(s);
    if (b) { b->poll_now = b->login_new = true; b->api_error[0] = 0; }
    give();
    usb_boards_wake();
    return ESP_OK;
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

static bool read_config(void) {
    cJSON *doc = segap_cfg_get(NULL);
    if (!doc) return false;
    for (int i = 0; i < BOARDS; i++) {
        board_t *b = &boards[i];
        board_link_t l;
        take();
        char s[13];
        strcpy(s, b->serial);
        give();
        bool has = s[0] && board_link_find(doc, s, &l);
        take();
        if (!strcmp(s, b->serial)) {
            if (has && !b->has_link) b->sets = 0;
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
    if (c->has_link || !c->info.net || was_linked(c->serial)) return;
    if (c->link_ms && usb_ms() - c->link_ms < 300000) return;
    if (c->info.halow && c->known && strcmp(c->st.mode, "lan") != 0) return;
    if (c->info.halow && !c->known && c->info.console && c->probes < 3) return;
    b->link_ms = stamp();
    segap_why_t why = { "" };
    esp_err_t e = link_make(c->serial, c->info.halow, &why);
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

static void steer_net(board_t *b, const board_t *c) {
    bool want = c->has_link && c->link.enabled && c->link.router && c->info.net;
    int nif = want ? choose_nif(b, c->link.internet) : -1;
    if (nif >= 0 && !usb_nif(nif)) nif = -1;
    take();
    if (b->id == c->id && b->nif != nif) { b->nif = nif; b->lease = false; }
    give();
    usb_dev_net(c->id, nif);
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
    bool fresh = has && (!c->lease || memcmp(&c->ip, &l, sizeof l) != 0);
    take();
    if (b->id == c->id) {
        b->lease = has;
        if (has) b->ip = l;
        strlcpy(b->clash, why.text, sizeof b->clash);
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
    if (!c->info.halow || !c->lease || c->busy || c->locked) return;
    uint32_t now = usb_ms(), since = c->answered ? c->answered_ms : c->lease_ms;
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

// The config says that the board is the router, and it isn't: change it. At most twice, so as not to fight with somebody.
static void obey_config(board_t *b, const board_t *c) {
    if (!c->has_link || !c->link.enabled || !c->link.router || !c->info.console || !c->known || c->busy || c->st.paused || c->lease) return;
    if ((strcmp(c->st.mode, "off") != 0 && strcmp(c->st.mode, "wan") != 0) || c->sets >= 2) return;
    if (c->sets && usb_ms() - c->set_ms < 60000) return;
    b->sets++;
    b->set_ms = usb_ms();
    if (!op_begin(c->serial, OP_MS)) return;
    segap_why_t why = { "" };
    bool already = false;
    esp_err_t e = set_lan(c->serial, &already, &why);
    if (e != ESP_OK) segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: USB mode not changed: %s", c->serial, why.text);
    op_end(c->serial, e == ESP_OK ? NULL : why.text, !already);
}

static void track_op(board_t *b) {
    take();
    if (b->busy) {
        uint32_t now = usb_ms();
        if (board_op_over(b->id && b->net_up && b->lease, &b->away, now - b->busy_ms, b->busy_max)) b->busy = false;
    }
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
        b->locked = code == 401 || code == 429;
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
    if (c.poll_now) { take(); b->poll_now = b->login_new = false; give(); b->next[0] = b->next[1] = 0; }
    if (!c.id || !c.info.halow || !c.lease || c.busy || !ip.addr || (b->next[what] && (int32_t)(now - b->next[what]) < 0)) return;
    segap_login_t login;
    if (login_read(c.serial, &login) != ESP_OK) { b->next[what] = (now + 15000) | 1; return; }
    char *body;
    size_t n;
    const char *path = what == SEGAP_BOARD_STATUS ? "/api/status" : watched() ? "/api/clients?watch=1" : "/api/clients";
    int code = board_http_get(usb_nif(c.nif), ip, path, &login, &body, &n);
    usb_wipe(&login, sizeof login);
    keep_answer(b, &c, what, code, body, n);
    // The board locks out an address after several wrong logins: ask rarely until the login is changed
    uint32_t every = what == SEGAP_BOARD_STATUS && !watched() ? 15000 : 5000;
    if (code == 401 || code == 429) b->next[0] = b->next[1] = (usb_ms() + 300000) | 1;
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
    const board_view_t v = {
        .halow = c->info.halow, .has_net = c->info.net, .has_console = c->info.console, .link = c->has_link, .link_enabled = c->link.enabled,
        .net_up = c->net_up, .lease = c->lease, .attached_ms = now - c->first_ms, .net_up_ms = now - c->net_up_ms, .known = c->known, .st = c->st,
        .busy = c->busy, .op_error = c->op_error, .api_error = c->api_error, .link_error = c->clash[0] ? c->clash : c->link_error,
    };
    o->state = (segap_board_state_t)board_state(&v, o->error, sizeof o->error);
    if (c->lease) { o->ip = board_ip(c); o->own_ip = c->ip.ip; }
    o->up = c->net_up && c->lease && (!c->info.halow || (c->answered && (c->locked || now - c->answered_ms < ANSWERED_MS)));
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
    segap_flash_run(linked_flash, (void *)1);
    for (;;) {
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(500));
        follow_config();
        for (int i = 0; i < BOARDS; i++) {
            board_t *b = &boards[i];
            track_op(b);
            board_t c = snapshot(b);
            if (!c.id) continue;
            add_missing_link(b, &c);
            steer_net(b, &c);
            c = snapshot(b);
            look_at_lease(b, &c);
            report_uplink();        // before anything that may take seconds
            c = snapshot(b);
            watch_silence(b, &c);
            probe(b, &c);
            c = snapshot(b);
            obey_config(b, &c);
            poll_api(b, SEGAP_BOARD_STATUS);
            poll_api(b, SEGAP_BOARD_CLIENTS);
        }
        report_uplink();
    }
}

static void on_event(const segap_event_info_t *e, void *arg) {
    if (e->id != SEGAP_EVENT_CONFIG || !(e->flags & SEGAP_CFG_USB)) return;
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
