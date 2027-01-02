// The tasks sg_poll0..3: one board each, so that a silent one delays nobody. Status and clients, the login for its page, positions to
// boards without a receiver; its settings are in board_change.c.
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "boards_int.h"

#define ASK_MS    20000         // so long the server may think about a login before admin/admin is tried
#define GPS_MS    30000
#define GPS_M     20

// ---------------------------------------------------------------- logins

static void secret_name(const char *serial, const char *kind, char out[16]) { snprintf(out, 16, "%s%s", kind, serial); }
#define NEXT "n."               // + serial: the login that counts once a change is confirmed

static esp_err_t read_secret(const char *serial, const char *kind, segap_login_t *o) {
    char name[16], text[LOGIN_TEXT_MAX];
    secret_name(serial, kind, name);
    esp_err_t e = segap_secret_get(name, text, sizeof text);
    if (e == ESP_OK && !board_login_split(text, o->user, o->pass)) e = ESP_ERR_NOT_FOUND;
    usb_wipe(text, sizeof text);
    return e;
}

static esp_err_t write_secret(const char *serial, const char *kind, const char *user, const char *pass) {
    char name[16], text[LOGIN_TEXT_MAX];
    secret_name(serial, kind, name);
    if (!pass) return segap_secret_set(name, NULL);
    board_login_join(text, user, pass);
    esp_err_t e = segap_secret_set(name, text);
    usb_wipe(text, sizeof text);
    return e;
}

esp_err_t board_login_read(const char *serial, segap_login_t *o, bool *stored) {
    memset(o, 0, sizeof *o);
    esp_err_t e = read_secret(serial, SEGAP_SECRET_BOARD, o);
    *stored = e == ESP_OK;
    if (e != ESP_ERR_NOT_FOUND) return e;
    strcpy(o->user, "admin");
    strcpy(o->pass, "admin");
    return ESP_OK;
}

void board_login_next(const char *serial, const char *user, const char *pass) { write_secret(serial, NEXT, user, pass); }

// on_board: the board itself has just been given this login, and forgets the wrong ones with its restart
esp_err_t board_login_store(const char *s, const char *user, const char *pass, bool on_board, segap_why_t *why) {
    esp_err_t e = write_secret(s, SEGAP_SECRET_BOARD, user, pass);
    if (e != ESP_OK) return segap_fail(why, e, "The login can't be stored (%s)", esp_err_to_name(e));
    if (!boards[0].talk) return ESP_OK;             // not started
    boards_take();
    board_t *b = board_by_serial(s);
    if (b) {
        if (on_board) memset(&b->logins, 0, sizeof b->logins);
        b->stored = 1;
        b->worked = on_board;
        b->poll_now = b->login_new = true;
        b->login_why[0] = 0;
        strcpy(b->api_error, board_may_try(&b->logins, usb_ms()) ? "" : "Too many wrong passwords: the new one is tried in a few minutes, before that the board would lock SegAP out");
    }
    boards_give();
    if (b && b->task) xTaskNotifyGive(b->task);
    return ESP_OK;
}

esp_err_t segap_usb_login_get(const char *serial, segap_login_t *out) {
    char s[13];
    memset(out, 0, sizeof *out);
    if (!board_serial(serial, s)) return ESP_ERR_NOT_FOUND;
    bool no = false, stored;
    if (boards[0].talk) {
        boards_take();
        const board_t *b = board_by_serial(s);
        no = b && (b->refused || !board_may_try(&b->logins, usb_ms()) || (b->stored == 0 && b->asked && !b->none && !b->fine_ms));
        boards_give();
    }
    return no ? ESP_ERR_NOT_ALLOWED : board_login_read(s, out, &stored);
}

esp_err_t segap_usb_login_set(const char *serial, const char *user, const char *pass, segap_why_t *why) {
    char s[13];
    if (!board_serial(serial, s)) return segap_fail(why, ESP_ERR_INVALID_ARG, "This is not a board's serial number (12 hex digits)");
    const char *p = board_login_problem(user ? user : "", pass ? pass : "");
    if (p) return segap_fail(why, ESP_ERR_INVALID_ARG, "%s", p);
    return board_login_store(s, user ? user : "", pass ? pass : "", false, why);
}

esp_err_t segap_usb_login_read(const char *serial, segap_why_t *why) {
    char *a, s[13];
    if (!board_serial(serial, s)) return segap_fail(why, ESP_ERR_INVALID_ARG, "This is not a board's serial number (12 hex digits)");
    esp_err_t e = board_talk(s, "config export", CON_JSON, TALK_MS, &a, why);
    if (e != ESP_OK) return e;
    cJSON *j = cJSON_Parse(a), *sys = cJSON_GetObjectItemCaseSensitive(j, "sys");
    usb_wipe(a, strlen(a));
    free(a);
    const char *user = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(sys, "admin_user")), *pass = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(sys, "admin_pass"));
    if (!user || !pass || !pass[0] || board_login_problem(user, pass)) e = segap_fail(why, ESP_ERR_INVALID_RESPONSE, "The board didn't tell its login over USB");
    else if ((e = board_login_store(s, user, pass, false, why)) == ESP_OK) segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: its login was read over USB", s);
    board_wipe_json(j);
    return e;
}

bool board_ask_server(board_t *b) {
    if (!boards_server()) return false;
    b->asked = b->asking = true;
    b->none = false;
    b->asked_ms = board_stamp();
    return true;
}

// Whether a request with a login may go out now. Without one of its own the server is asked before admin/admin is tried.
static bool may_ask(board_t *b, const board_t *c, uint32_t now) {
    if ((c->refused && !c->login_new) || !board_may_try(&c->logins, now)) return false;
    if (c->stored != 0 || c->fine_ms) return true;
    if (!c->asked) {
        boards_take();
        const bool asked = board_ask_server(b);
        boards_give();
        return !asked;
    }
    return c->none || !boards_server() || now - c->asked_ms >= ASK_MS;
}

// ---------------------------------------------------------------- requests

static bool use_next(const board_t *c) { return c->chg.on && c->chg.pass[0] && !c->chg.old_login && (!c->chg.restarts || c->id != c->chg.id); }

static void note_code(board_t *b, const board_t *c, int code, bool next) {
    boards_take();
    if (b->id == c->id) {
        const uint32_t now = board_stamp();
        if (code > 0) { b->answered = true; b->answered_ms = now; }
        board_tried(&b->logins, code, now);
        b->locked = code == 429;
        if (code >= 200 && code <= 299 && !b->fine_ms && b->look == LOOK_CANT) b->look = LOOK_UNKNOWN;      // with a login more is possible
        if (code >= 200 && code <= 299) { b->fine_ms = now; b->worked = true; b->refused = b->asked = b->asking = false; }
        if (code == 401 && next) b->chg.old_login = true;       // it has gone back to the login before
        else if (code == 401 && !b->login_new) {
            b->refused = true;
            b->fine_ms = 0;
            if (!b->asked) board_ask_server(b);
        }
    }
    boards_give();
}

int board_api(board_t *b, const board_t *c, const char *path, const char *body, uint32_t timeout_ms, char **answer, size_t *n) {
    *answer = NULL;
    *n = 0;
    const esp_ip4_addr_t ip = { board_ip_of(c) };
    if (!board_there(c) || !ip.addr) return 0;
    segap_login_t login;
    bool stored = false;
    const bool next = use_next(c);
    boards_take();
    b->login_new = false;
    boards_give();
    if (next) {
        memset(&login, 0, sizeof login);
        strcpy(login.user, c->chg.user_name);
        strcpy(login.pass, c->chg.pass);
    } else if (board_login_read(c->serial, &login, &stored) != ESP_OK) return 0;
    int code = board_http(usb_nif(c->slot), ip, path, body, &login, timeout_ms, answer, n);
    if (code == 401 && !next && read_secret(c->serial, NEXT, &login) == ESP_OK) {     // this device restarted in the middle of a change
        free(*answer);
        code = board_http(usb_nif(c->slot), ip, path, body, &login, timeout_ms, answer, n);
        if (code >= 200 && code <= 299 && board_login_store(c->serial, login.user, login.pass, true, NULL) == ESP_OK) {
            boards_take();
            b->login_new = false;
            b->passwords++;
            boards_give();
        }
        write_secret(c->serial, NEXT, NULL, NULL);
    }
    usb_wipe(&login, sizeof login);
    note_code(b, c, code, next);
    return code;
}

// ---------------------------------------------------------------- status and clients

static void tell_ability(board_t *b, const board_status_t *s, const char *serial) {
    segap_ability_board_t a = { .wifi = s->can_wifi, .halow_ap = s->can_ap && s->can_wan, .mesh = s->can_mesh, .client = s->can_client };
    strcpy(a.serial, serial);
    strcpy(a.kind, s->kind);
    if (!s->kind[0] || !memcmp(&a, &b->ability, sizeof a)) return;
    b->ability = a;
    segap_ability_board_set(&a);
}

// One of our own access points above this board: the internet would go round in a circle.
static void look_for_loop(board_t *b, const board_t *c, const cJSON *clients) {
    char own[BOARDS][13], name[33] = "";
    int n = 0;
    boards_take();
    for (int i = 0; i < BOARDS; i++) if (&boards[i] != b && boards[i].id && boards[i].has_link && !boards[i].l.router) strcpy(own[n++], boards[i].serial);
    boards_give();
    const bool loop = c->has_link && c->l.router && board_loop(clients, (const char (*)[13])own, n, name);
    boards_take();
    if (b->id == c->id) { b->loop = loop; strcpy(b->loop_name, name); }
    boards_give();
    if (loop && !c->loop) segap_log(ESP_LOG_ERROR, SEGAP_LOG_USB, "%s: %s gets its internet from this device: a loop, this board isn't used as an uplink", c->serial, name);
}

static void look_for_blocked(board_t *b, const board_t *c, const cJSON *clients) {
    segap_plan_t *p = segap_plan_get();
    if (!p) return;
    uint32_t ip[8];
    const int n = c->way.client && p->n_blocked ? board_blocked(clients, (const uint8_t (*)[6])p->blocked, p->n_blocked, ip, 8) : 0;
    segap_plan_free(p);
    boards_take();
    if (b->id == c->id) { memcpy(b->blocked, ip, (size_t)n * sizeof *ip); b->n_blocked = (uint8_t)n; }
    boards_give();
}

static void keep_answer(board_t *b, const board_t *c, int what, int code, char *body, size_t n) {
    board_status_t st;
    char error[sizeof b->api_error] = "";
    bool is_status = false;
    if (code >= 200 && code <= 299) {
        cJSON *j = body && con_json_depth_ok(body, n, JSON_DEPTH_MAX) ? cJSON_Parse(body) : NULL;
        if (!cJSON_IsObject(j)) strcpy(error, "The board sent an answer SegAP doesn't understand");
        is_status = what == SEGAP_BOARD_STATUS && board_status_read(j, &st);
        if (is_status) tell_ability(b, &st, c->serial);
        else if (what == SEGAP_BOARD_CLIENTS && j) { look_for_loop(b, c, j); look_for_blocked(b, c, j); }
        cJSON_Delete(j);
    } else {
        board_http_error(code, body, error, sizeof error);
    }
    boards_take();
    if (b->id == c->id) {
        if (code == 401 && !b->refused) error[0] = 0;       // the one before, or after, a change: the other one is tried next
        if (strcmp(error, b->api_error) && error[0]) segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: %s", b->serial, error);
        if (!b->login_new || code != 401) strcpy(b->api_error, error);
        if (is_status) { b->st = st; b->known = true; b->st_ms = board_stamp(); }
        if (code >= 200 && code <= 299 && !error[0]) {
            free(b->json[what]);
            b->json[what] = body;
            b->json_n[what] = n;
            b->json_ms[what] = board_stamp();
            body = NULL;
        }
    }
    boards_give();
    free(body);
}

static void poll(board_t *b, int what) {
    const board_t *c = board_copy(b);
    const uint32_t now = usb_ms();
    if (c->poll_now) { boards_take(); b->poll_now = false; b->next[0] = b->next[1] = 0; boards_give(); c = board_copy(b); }
    if (!c->id || c->busy || c->held) return;
    const bool no_login = c->refused || (c->asked && !c->fine_ms);
    if (what == SEGAP_BOARD_STATUS && c->info.console && no_login && (!b->next_console || (int32_t)(now - b->next_console) >= 0)) {
        board_status_t st;
        segap_why_t why = { "" };
        b->next_console = (now + 60000) | 1;
        const bool silent = b->silent_ms != 0;
        if (board_console_status(c->serial, &st, &why) == ESP_OK) tell_ability(b, &st, c->serial);
        else if (!silent && board_there(c)) b->silent_ms = 0;       // nobody waits for it: no reason to interrupt its network
        c = board_copy(b);
    }
    if (!c->id || !board_there(c) || (c->next[what] && (int32_t)(now - c->next[what]) < 0) || !may_ask(b, c, now)) return;
    char *body;
    size_t n;
    const char *path = what == SEGAP_BOARD_STATUS ? "/api/status" : boards_watched() ? "/api/clients?watch=1" : "/api/clients";
    const int code = board_api(b, c, path, NULL, 4000, &body, &n);
    keep_answer(b, c, what, code, body, n);
    const uint32_t done = usb_ms();
    uint32_t every = boards_watched() ? 5000 : 15000;
    if (c->chg.on) every = 3000;
    else if (code <= 0) every = done - c->net_up_ms < 60000 ? 5000 : 30000;
    boards_take();
    if (b->id == c->id) {
        if (code == 429) b->next[0] = b->next[1] = (done + 60000) | 1;      // locked out, by whomever behind our address
        else b->next[what] = (done + every) | 1;
    }
    boards_give();
}

// ---------------------------------------------------------------- without an address

// Over the console: what it is, and how it can be reached. A starting board needs time.
static void probe(board_t *b) {
    const board_t *c = board_copy(b);
    if (!c->id || !c->info.console || c->busy || c->held || board_there(c)) return;
    const uint32_t now = usb_ms(), age = now - c->first_ms;
    static const uint32_t at[] = { 8000, 16000, 27000 };
    bool due;
    if (!c->info.net) due = c->probes < 3 ? !c->known && age >= at[c->probes] : now - c->probe_ms > (c->known ? 300000 : 60000);
    else if (!c->has_link && !c->note.ours) due = !c->known && c->probes < 3 && (!c->probes || now - c->probe_ms > 5000);
    else due = now - c->reached_ms > 20000 && (!c->probes || now - c->probe_ms > 60000);
    if (!due) return;
    b->probes++;
    b->probe_ms = now;
    board_status_t st;
    segap_why_t why = { "" };
    if (board_console_status(c->serial, &st, &why) != ESP_OK) { segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: %s", c->serial, why.text); return; }
    tell_ability(b, &st, c->serial);
    way_t w = { .client = false };
    if (!strcmp(st.mode, "wan")) {
        cJSON *j = board_console_config(c->serial, NULL);
        const cJSON *u = cJSON_GetObjectItemCaseSensitive(cJSON_GetObjectItemCaseSensitive(cJSON_GetObjectItemCaseSensitive(j, "wan"), "ifs"), "usb");
        const char *ip = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(u, "ip")), *mask = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(u, "mask")),
                   *gw = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(u, "gw"));
        if (ip && mask && gw) w = (way_t){ .client = true, .at = { { esp_netif_htonl(board_ip4(gw)) }, { esp_netif_htonl(board_ip4(mask)) }, { esp_netif_htonl(board_ip4(ip)) } } };
        cJSON_Delete(j);
        if (!w.at.ip.addr || !w.at.peer.addr) return;       // it takes whatever address it gets: only its console reaches it
    } else if (strcmp(st.mode, "lan")) return;
    boards_take();
    if (b->id == c->id && !board_there(b)) { b->way = w; if (w.client) b->alt = w.at; }
    boards_give();
    usb_boards_wake();
}

// ---------------------------------------------------------------- position

static double metres(double lat1, double lon1, double lat2, double lon2) {
    const double k = 111320.0, x = (lon2 - lon1) * k * cos(lat1 * 0.017453292519943295), y = (lat2 - lat1) * k;
    return sqrt(x * x + y * y);
}

// Every 30 s, or after 20 m; never to the board it came from.
static void give_position(board_t *b) {
    const board_t *c = board_copy(b);
    const uint32_t now = usb_ms();
    if (!c->id || !c->known || !c->st.can_position || !c->fine_ms || !board_there(c) || c->busy || c->held || c->chg.on) return;
    segap_location_t l;
    bool have = boards_give_position() && segap_location(&l) && (l.live || !strcmp(l.source, "fixed")) && !(!strcmp(l.source, "board") && !strcmp(l.serial, c->serial));
    const bool due = !b->next_gps || (int32_t)(now - b->next_gps) >= 0;
    if (have ? !due && metres(b->gps_lat, b->gps_lon, l.lat, l.lon) < GPS_M : !b->gps_given) return;
    char body[240], *a;
    size_t n;
    if (!have) strcpy(body, "{\"clear\":true}");
    else {
        int k = snprintf(body, sizeof body, "{\"lat\":%.7f,\"lon\":%.7f,\"age_s\":%lu,\"ttl_s\":120,\"src\":\"segap\"", l.lat, l.lon, (unsigned long)(l.live ? l.age_ms / 1000 : 0));
        if (l.has_alt) k += snprintf(body + k, sizeof body - (size_t)k, ",\"alt_m\":%.1f", (double)l.alt_m);
        if (l.acc_m > 0) k += snprintf(body + k, sizeof body - (size_t)k, ",\"acc_m\":%.0f", (double)l.acc_m);
        snprintf(body + k, sizeof body - (size_t)k, "}");
    }
    const int code = board_api(b, c, "/api/gps/position", body, 4000, &a, &n);
    free(a);
    b->next_gps = (now + GPS_MS) | 1;
    if (code < 200 || code > 299) return;
    b->gps_given = have;
    if (have) { b->gps_lat = l.lat; b->gps_lon = l.lon; }
}

// ---------------------------------------------------------------- the task

static void reboot(board_t *b) {
    const board_t *c = board_copy(b);
    if (!c->reboot) return;
    boards_take();
    b->reboot = false;
    boards_give();
    char *a = NULL;
    segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: still silent, restarting it over its console", c->serial);
    board_talk(c->serial, "reboot", CON_TEXT, 1000, &a, NULL);
    free(a);
}

static void poll_task(void *arg) {
    board_t *b = arg;
    for (;;) {
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(500));
        if (!b->id && !b->chg.on) continue;
        if (b->stored < 0) {
            segap_login_t l;
            bool stored;
            const board_t *c = board_copy(b);
            if (board_login_read(c->serial, &l, &stored) == ESP_OK) { boards_take(); b->stored = stored; boards_give(); }
            usb_wipe(&l, sizeof l);
        }
        probe(b);
        reboot(b);
        board_console_check(b);
        poll(b, SEGAP_BOARD_STATUS);
        board_change_step(b);
        poll(b, SEGAP_BOARD_CLIENTS);
        give_position(b);
    }
}

void board_task_start(int slot) {
    static const char *const names[BOARDS] = { "sg_poll0", "sg_poll1", "sg_poll2", "sg_poll3" };
    TaskHandle_t t = NULL;      // the task stays: a board that restarts is back in seconds
    if (xTaskCreateWithCaps(poll_task, names[slot], 10240, &boards[slot], 4, &t, MALLOC_CAP_SPIRAM) == pdPASS) boards[slot].task = t;
}
