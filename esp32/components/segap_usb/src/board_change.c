// A board's settings: compares them with what the plan wants, writes what differs in one request, and keeps the change only when the
// board does its job afterwards. Runs in the board's own task; whose turn it is says sg_board (DESIGN.md 5 and 13).
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_random.h"
#include "boards_int.h"

#define CONFIRM_S          120
#define CONFIRM_INTERNET_S 300      // a HaLow client has to find its access point again. The board allows up to 900
#define CONSOLE_MS         150000   // given over the console: so long it may take to come back
#define HOUR_MS            3600000u
#define WRITES_AN_HOUR     3
#define CANT_MS            60000    // a board that can't have its settings is looked at again
#define CANT_CONSOLE_MS    600000   // over its console, which takes channels from others
#define FIRST_HTTP         "The board's firmware is too old for that: update it first"

void board_wipe_json(cJSON *j) {
    for (cJSON *x = j; x; x = x->next) {
        if (x->child) board_wipe_json(x->child), x->child = NULL;
        if (cJSON_IsString(x) && x->valuestring) usb_wipe(x->valuestring, strlen(x->valuestring));
    }
    cJSON_Delete(j);
}

static void wipe_text(char *t) { if (t) { usb_wipe(t, strlen(t)); cJSON_free(t); } }
static uint32_t fw_hash(const board_t *c) { return (uint32_t)board_hash(0, c->st.fw, strlen(c->st.fw)); }
static const char *text_of(const cJSON *o, const char *key) { const char *s = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(o, key)); return s ? s : ""; }

// ---------------------------------------------------------------- the end of a change

static const char *why_offline(const board_t *c) {
    if (c->l.halow.mode == SEGAP_HALOW_STA && !c->chg.joined) return "its HaLow didn't connect (name, password, or too far away)";
    if (c->l.halow.mode == SEGAP_HALOW_MESH_POINT && !c->chg.joined) return "it found no mesh (name, password or channel)";
    return "it had no internet with the new ones";
}

// HaLow names and passwords that an internet board couldn't connect with: the others aren't sent through the same five minutes one
// after the other, else the whole change runs out of time.
static uint64_t no_join;            // both under the lock
static uint32_t no_join_plan;
static uint64_t join_key(const segap_plan_link_t *l) {
    uint64_t h = board_hash(0, l->halow.ssid, sizeof l->halow.ssid);
    h = board_hash(h, l->halow.password, sizeof l->halow.password);
    h = board_hash(h, l->halow.region, sizeof l->halow.region);
    return board_hash(h, &l->halow.mode, sizeof l->halow.mode);
}

// error NULL: the board has its new settings for good.
static void finish(board_t *b, const board_t *c, const char *error) {
    const board_change_t g = c->chg;
    board_note_t n = c->note;
    n.wait_rev[0] = 0;
    if (!error) {
        if (!g.user) { n.ours = g.ours; n.done = g.hash; }
        n.failed = 0;
        n.why[0] = 0;
        segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: the board has its new settings", c->serial);
    } else if (!g.user) {
        n.failed = g.hash;
        n.failed_fw = fw_hash(c);
        strlcpy(n.why, error, sizeof n.why);
    }
    if (error) segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: %s", c->serial, error);
    if (error && !g.user && g.confirm && !g.joined && c->has_link && c->l.router && (c->l.halow.mode == SEGAP_HALOW_STA || c->l.halow.mode == SEGAP_HALOW_MESH_POINT)) {
        boards_take();
        no_join = join_key(&c->l);
        no_join_plan = c->number;
        boards_give();
    }
    if (g.pass[0]) {        // given over the console it stays on the board whatever became of the rest
        if ((!error || !g.confirm) && board_login_store(c->serial, g.user_name, g.pass, true, NULL) == ESP_OK) {
            boards_take();
            if (!strcmp(b->serial, c->serial)) b->passwords++;      // the agent tells the server
            boards_give();
        }
        board_login_next(c->serial, NULL, NULL);
    }
    board_note_save(c->serial, &n);
    boards_take();
    if (!strcmp(b->serial, c->serial)) {
        usb_wipe(&b->chg, sizeof b->chg);
        b->look = LOOK_UNKNOWN;         // read once more: what counts is what the board says
        if (g.user) {
            b->user_state = !error ? SEGAP_CHANGE_DONE : SEGAP_CHANGE_UNDONE;
            strlcpy(b->user_text, error ? error : "", sizeof b->user_text);
        }
    }
    boards_give();
    b->next_look = 0;
    usb_boards_wake();
}

// It is over, and nobody is to blame: taken back because something else is wanted now, or somebody else changed the board.
static void drop(board_t *b, const board_t *c) {
    board_note_t n = c->note;
    n.wait_rev[0] = 0;
    if (c->chg.pass[0]) board_login_next(c->serial, NULL, NULL);
    board_note_save(c->serial, &n);
    boards_take();
    if (!strcmp(b->serial, c->serial)) {
        if (b->chg.user) { b->user_state = SEGAP_CHANGE_UNDONE; strcpy(b->user_text, "Something else changed the board meanwhile"); }
        usb_wipe(&b->chg, sizeof b->chg);
        b->look = LOOK_UNKNOWN;
    }
    boards_give();
    b->next_look = 0;
    usb_boards_wake();
}

static void begin(board_t *b, const board_t *c, board_change_t *g, const way_t *way) {
    g->on = true;
    g->id = c->id;
    g->at = board_stamp();
    boards_take();
    if (!strcmp(b->serial, c->serial)) {
        g->moves = way != NULL;
        g->was = b->way;
        if (way) g->to = *way;
        b->chg = *g;
        b->go = false;
        b->look = LOOK_UNKNOWN;
        b->held_up_ms = 0;
        if (b->way.client) b->alt = b->way.at;
        if (way) b->way = *way;
        b->next[0] = (g->at + 2500) | 1;
        if (g->user) { b->user_state = SEGAP_CHANGE_RUNNING; b->user_text[0] = 0; }
    }
    boards_give();
    if (g->confirm && g->rev[0]) {
        board_note_t n = c->note;
        strcpy(n.wait_rev, g->rev);
        board_note_save(c->serial, &n);
    }
}

// ---------------------------------------------------------------- while it is under way

static void say_yes(board_t *b, const board_t *c) {
    char path[64], *a;
    size_t n;
    snprintf(path, sizeof path, "/api/config/confirm?rev=%s", c->chg.rev);
    const int code = board_api(b, c, path, "{}", 5000, &a, &n);
    free(a);
    if (code >= 200 && code <= 299) finish(b, c, NULL);         // else: its next status tells what is the matter
}

static void take_back(board_t *b, const board_t *c) {
    char *a;
    size_t n;
    const int code = board_api(b, c, "/api/config/revert", "{}", 5000, &a, &n);
    free(a);
    if (code < 200 || code > 299) return;
    segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: the change is taken back, something else is wanted now", c->serial);
    boards_take();
    b->chg.undo = b->chg.old_login = true;
    b->chg.restarts = true;
    b->chg.id = c->id;
    if (b->chg.moves) b->way = b->chg.was;
    boards_give();
}

// The last net for a change over the console, which the board can't take back itself: it becomes the router again.
static void router_again(board_t *b, const board_t *c) {
    char text[120];
    segap_why_t why = { "" };
    bool already = false;
    snprintf(text, sizeof text, "%.40s didn't come back as %s. Try again", c->l.name, c->owns[2][0] ? "an access point" : "a client of this device");
    if (board_op_begin(c->serial, OP_MS)) {
        esp_err_t e = board_set_lan(c->serial, &already, &why);
        board_op_end(c->serial, e == ESP_OK ? NULL : why.text, e == ESP_OK && !already);
        if (e != ESP_OK && usb_ms() - c->chg.at < 2 * CONSOLE_MS) return;       // once more
    }
    finish(b, c, text);
}

// It was unplugged in the middle: nobody waits for it. Its note and its second login stay, resume() goes on when it is back.
static void let_go(board_t *b, const board_t *c) {
    segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: unplugged while its settings were being changed", c->serial);
    boards_take();
    if (!strcmp(b->serial, c->serial)) {
        if (b->chg.user) { b->user_state = SEGAP_CHANGE_UNDONE; strcpy(b->user_text, "The board was unplugged meanwhile"); }
        usb_wipe(&b->chg, sizeof b->chg);
        b->look = LOOK_UNKNOWN;
        b->busy = false;
    }
    boards_give();
    usb_boards_wake();
}

static void follow(board_t *b, const board_t *c) {
    const board_change_t *g = &c->chg;
    const uint32_t now = usb_ms(), since = now - g->at;
    if (!c->id && since > 60000 && now - c->left_ms > 60000) { let_go(b, c); return; }      // a restart takes 15 s
    const bool back = c->id && (!g->restarts || c->id != g->id) && !c->busy;
    const bool told = back && c->known && (int32_t)(c->st_ms - g->at) > 0;
    char text[120];
    if (g->confirm && told && !c->st.restart_due) {
        if (!g->rev[0]) {       // its answer was lost
            if (c->st.wait_rev[0] && !strcmp(c->st.wait_prev, g->old_rev)) {
                boards_take();
                strcpy(b->chg.rev, c->st.wait_rev);
                boards_give();
            } else if (strcmp(c->st.rev, g->old_rev) || since > 30000) drop(b, c);
            return;
        }
        if (!strcmp(c->st.rev, g->old_rev)) {
            if (g->undo) { drop(b, c); return; }
            if (g->internet) snprintf(text, sizeof text, "It went back to its old settings: %s", why_offline(c));
            else if (g->client) snprintf(text, sizeof text, "%.40s didn't come back as %s and has its old settings again", c->l.name, c->owns[2][0] ? "an access point" : "a client of this device");
            else strcpy(text, "It went back to its old settings: it didn't answer in time with the new ones");
            finish(b, c, text);
            return;
        }
        if (strcmp(c->st.rev, g->rev)) { drop(b, c); return; }
        if (c->st.halow_up) { boards_take(); b->chg.joined = true; boards_give(); }
        if (!g->user && !g->undo && g->hash != c->want && c->number) { if (board_there(c)) take_back(b, c); return; }
        bool current;
        if (!g->undo && board_there(c) && c->way.client == g->client && (int32_t)(c->fine_ms - g->at) > 0 && (!g->internet || board_online(c, &current))) { say_yes(b, c); return; }
    }
    if (!g->confirm && back && since > 3000 && board_there(c) && c->way.client == g->client && (int32_t)(c->reached_ms - g->at) > 0) { finish(b, c, NULL); return; }
    if (since < g->limit) return;
    if (!g->confirm && g->client && back) { router_again(b, c); return; }
    snprintf(text, sizeof text, "%.40s didn't come back after the change: unplug it and plug it in again", c->l.name[0] ? c->l.name : c->serial);
    finish(b, c, text);
}

// This device restarted while a board waited for our word.
static bool resume(board_t *b, const board_t *c) {
    if (segap_safe_mode() != SEGAP_SAFE_NO || !c->note.wait_rev[0] || !c->known || !c->fine_ms || !c->number) return false;
    if (strcmp(c->note.wait_rev, c->st.wait_rev)) {     // it is over
        board_note_t n = c->note;
        n.wait_rev[0] = 0;
        board_note_save(c->serial, &n);
        return false;
    }
    board_change_t g = { .confirm = true, .internet = c->l.router && c->l.source, .client = c->way.client, .limit = CONFIRM_INTERNET_S * 1000 + 60000, .hash = c->want };
    g.ours = (uint8_t)(c->note.ours | (c->way.client ? OURS_CLIENT : 0) | (c->seg[0] >= 0 ? OURS_WIFI : 0) | (c->seg[1] >= 0 ? OURS_HALOW_LAN : 0) |
                       (c->l.halow.mode == SEGAP_HALOW_AP || c->l.halow.mode == SEGAP_HALOW_MESH_GW ? OURS_HALOW_AP : 0));
    strcpy(g.rev, c->st.wait_rev);
    strcpy(g.old_rev, c->st.wait_prev);
    begin(b, c, &g, NULL);
    return true;
}

// ---------------------------------------------------------------- comparing

typedef struct { cJSON *have; char rev[17]; bool http; } settings_t;

static bool read_settings(board_t *b, const board_t *c, bool secrets, settings_t *o, segap_why_t *why) {
    memset(o, 0, sizeof *o);
    o->http = board_there(c) && c->known && c->answered && c->fine_ms && c->st.rev[0];
    if (!o->http) return (o->have = board_console_config(c->serial, why)) != NULL;
    char *a = NULL;
    size_t n = 0;
    int code = secrets ? board_api(b, c, "/api/config?export=1", NULL, 5000, &a, &n) : 0;     // with its passwords, else a changed one would go unnoticed
    if (!secrets || code == 403) { free(a); code = board_api(b, c, "/api/config", NULL, 5000, &a, &n); }
    if (code >= 200 && code <= 299 && a && con_json_depth_ok(a, n, JSON_DEPTH_MAX)) o->have = cJSON_Parse(a);
    if (a) usb_wipe(a, n);
    free(a);
    strlcpy(o->rev, text_of(o->have, "rev"), sizeof o->rev);
    if (cJSON_IsObject(cJSON_GetObjectItemCaseSensitive(o->have, "usb"))) return true;
    cJSON_Delete(o->have);
    o->have = NULL;
    segap_fail(why, ESP_FAIL, "The board didn't tell its settings");
    return false;
}

// The channels of the board's HaLow region, for halow_plan.c. False: there is no way to learn them.
static bool learn_channels(board_t *b, const board_t *c, const cJSON *have) {
    char r[3];
    strlcpy(r, c->l.halow.region[0] ? c->l.halow.region : text_of(cJSON_GetObjectItemCaseSensitive(have, "halow"), "region"), sizeof r);
    if (strlen(r) != 2) return false;
    if (!halow_region_known(r)) {
        char path[32], *a = NULL;
        size_t n;
        snprintf(path, sizeof path, "/api/channels?region=%s", r);
        const int code = board_api(b, c, path, NULL, 5000, &a, &n);
        cJSON *j = code == 200 && a && con_json_depth_ok(a, n, JSON_DEPTH_MAX) ? cJSON_Parse(a) : NULL;
        halow_channel_t list[HALOW_CHANNELS];
        const int k = halow_channels_read(j, list, HALOW_CHANNELS);
        cJSON_Delete(j);
        free(a);
        if (!k) return false;
        halow_region_add(r, list, k);
    }
    boards_take();
    strcpy(b->region, r);
    boards_give();
    usb_boards_wake();
    return true;
}

static void new_password(char out[20]) {
    static const char set[] = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";       // nothing that looks alike
    for (int i = 0; i < 16; i++) {
        uint32_t r;
        do r = esp_random() & 63; while (r >= sizeof set - 1);
        out[i] = set[r];
    }
    out[16] = 0;
}

static bool too_often(const board_t *c, uint64_t hash, uint32_t now) {
    return c->wrote == hash && c->wrote_n >= WRITES_AN_HOUR && now - c->wrote_ms[0] < HOUR_MS;
}
static void count_write(board_t *b, uint64_t hash) {
    if (b->wrote != hash) { b->wrote = hash; b->wrote_n = 0; }
    if (b->wrote_n == WRITES_AN_HOUR) { memmove(b->wrote_ms, b->wrote_ms + 1, sizeof b->wrote_ms[0] * (WRITES_AN_HOUR - 1)); b->wrote_n--; }
    b->wrote_ms[b->wrote_n++] = usb_ms();
}

static void look_is(board_t *b, const board_t *c, board_look_t l, const char *rev, const char *text) {
    boards_take();
    if (b->id == c->id) {
        b->look = l;
        b->look_blind = false;
        if (l != LOOK_NEEDS) b->held_up_ms = 0;
        b->look_hash = c->want;
        b->look_ms = board_stamp();
        strlcpy(b->look_rev, rev, sizeof b->look_rev);
        strlcpy(b->cant, text ? text : "", sizeof b->cant);
        if (l != LOOK_NEEDS) b->go = false;
    }
    boards_give();
    usb_boards_wake();
}

static void failed(board_t *b, const board_t *c, uint64_t hash, const char *rev, const char *text) {
    board_note_t n = c->note;
    n.failed = hash;
    n.failed_fw = fw_hash(c);
    strlcpy(n.why, text, sizeof n.why);
    board_note_save(c->serial, &n);
    segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: its settings can't be changed: %s", c->serial, text);
    look_is(b, c, LOOK_FAILED, rev, text);
}

static void later(board_t *b, uint32_t ms, const char *why) {
    boards_take();
    b->go = false;
    if (why) strlcpy(b->op_error, why, sizeof b->op_error);
    boards_give();
    b->next_look = (usb_ms() + ms) | 1;
}

// ---------------------------------------------------------------- writing

static void log_change(const board_t *c, const cJSON *set) {        // which settings, never their values
    char t[160] = "";
    const cJSON *x, *y;
    cJSON_ArrayForEach(x, set) cJSON_ArrayForEach(y, x) {
        size_t n = strlen(t);
        snprintf(t + n, sizeof t - n, "%s%s.%s", n ? ", " : "", x->string, y->string);
    }
    segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: changing its settings: %s", c->serial, t);
}

// What its answer to POST /api/config says. 0: taken, or nobody knows; else the time until the next try; -1: refused, error says why.
static int read_answer(int code, const char *a, board_change_t *g, char *error, size_t size) {
    cJSON *j = a ? cJSON_Parse(a) : NULL;
    const char *e = text_of(j, "error");
    int r = 0;
    if (code >= 200 && code <= 299) {
        strlcpy(g->rev, text_of(j, "rev"), sizeof g->rev);
        g->restarts = !cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(j, "reboot"));
    } else if (code == 409 && !strcmp(e, "conflict")) r = 1000;
    else if (code == 409) { r = 30000; strlcpy(error, "The board waits for another change to be confirmed, or tries a new firmware: this one comes after it", size); }
    else if (code == 401 || code == 429) r = 5000;
    else if (code) { r = -1; board_http_error(code, a, error, size); }
    cJSON_Delete(j);
    return r;
}

// How the board is reached afterwards. Without a link only its radios are switched off: it stays as it is.
static way_t way_after(const board_t *c, const board_want_t *w) {
    if (!c->has_link || !c->l.enabled) return c->way;
    return w->client ? (way_t){ .client = true, .at = { c->l.ip, c->l.mask, c->l.peer } } : (way_t){ .client = false };
}

static void own_login(const board_t *c, cJSON *set, const cJSON *have, board_change_t *g) {
    cJSON *sys = cJSON_GetObjectItemCaseSensitive(set, "sys");
    if (!sys) sys = cJSON_AddObjectToObject(set, "sys");
    new_password(g->pass);
    strlcpy(g->user_name, text_of(cJSON_GetObjectItemCaseSensitive(have, "sys"), "admin_user"), sizeof g->user_name);
    cJSON_AddStringToObject(sys, "admin_pass", g->pass);
    board_login_next(c->serial, g->user_name, g->pass);         // kept before the board has it
}

static void write_http(board_t *b, const board_t *c, cJSON *set, const board_want_t *w, const settings_t *s) {
    bool current;
    const bool source = !w->client && c->has_link && c->l.router && c->l.source;
    const way_t way = way_after(c, w);
    board_change_t g = { .confirm = true, .restarts = true, .client = way.client, .internet = source && board_online(c, &current), .hash = w->hash, .ours = w->ours };
    const int confirm_s = source ? CONFIRM_INTERNET_S : CONFIRM_S;
    g.limit = (uint32_t)confirm_s * 1000 + 120000;
    strcpy(g.old_rev, s->rev);
    if (w->factory) own_login(c, set, s->have, &g);
    char path[80], *a = NULL, *body = cJSON_PrintUnformatted(set), error[120] = "";
    size_t n;
    snprintf(path, sizeof path, "/api/config?confirm_s=%d&if_rev=%s", confirm_s, s->rev);
    if (!body || !board_op_begin(c->serial, OP_MS)) { wipe_text(body); usb_wipe(&g, sizeof g); later(b, 2000, NULL); return; }
    log_change(c, set);
    const int code = board_api(b, c, path, body, 8000, &a, &n), r = read_answer(code, a, &g, error, sizeof error);
    wipe_text(body);
    free(a);
    board_op_end(c->serial, NULL, !r && g.restarts);
    if (!r) {
        count_write(b, w->hash);
        begin(b, c, &g, code && g.restarts ? &way : NULL);
    } else {
        if (g.pass[0]) board_login_next(c->serial, NULL, NULL);
        if (r < 0) failed(b, c, w->hash, s->rev, error);
        else {
            later(b, (uint32_t)r, error[0] ? error : NULL);
            if (error[0] && !b->held_up_ms) { boards_take(); b->held_up_ms = board_stamp(); boards_give(); }
        }
    }
    usb_wipe(&g, sizeof g);
}

// Without a login for its page, or with old firmware: nothing goes back by itself then. So never for the uplink in use.
static void write_console(board_t *b, const board_t *c, cJSON *set, const board_want_t *w, const cJSON *have) {
    bool current = false;
    if (c->has_link && c->l.router) board_online(c, &current);
    if (current) { look_is(b, c, LOOK_CANT, c->st.rev, c->st.can_confirm ? "To change it SegAP needs the board's login: it is the uplink in use" : FIRST_HTTP); return; }
    if (c->st.paused) { look_is(b, c, LOOK_CANT, c->st.rev, UNPLUG_FIRST); return; }
    board_change_t g = { .hash = w->hash, .ours = w->ours, .limit = CONSOLE_MS };
    if (w->factory) own_login(c, set, have, &g);
    char *json = cJSON_PrintUnformatted(set), *line = json ? heap_caps_malloc(strlen(json) + 12, MALLOC_CAP_SPIRAM) : NULL, *a = NULL;
    segap_why_t why = { "" };
    if (line) { strcpy(line, "config set "); strcat(line, json); }
    wipe_text(json);
    if (!line || !board_op_begin(c->serial, OP_MS)) {
        if (line) { usb_wipe(line, strlen(line)); free(line); }
        if (g.pass[0]) board_login_next(c->serial, NULL, NULL);
        usb_wipe(&g, sizeof g);
        later(b, 2000, NULL);
        return;
    }
    log_change(c, set);
    const esp_err_t e = board_talk(c->serial, line, CON_OK, TALK_MS, &a, &why);
    usb_wipe(line, strlen(line));
    free(line);
    const bool restarts = a && !strstr(a, "applied");
    free(a);
    board_op_end(c->serial, e == ESP_OK ? NULL : why.text, restarts);
    if (e == ESP_OK) {
        const way_t way = way_after(c, w);
        g.restarts = restarts;
        g.client = way.client;
        count_write(b, w->hash);
        begin(b, c, &g, restarts ? &way : NULL);
    } else if (e == ESP_FAIL) {
        if (g.pass[0]) board_login_next(c->serial, NULL, NULL);
        failed(b, c, w->hash, c->st.rev, why.text);
    } else later(b, 60000, NULL);       // it didn't answer: that is no refusal, and it may have the new password
    usb_wipe(&g, sizeof g);
}

// ---------------------------------------------------------------- one look at the board

static bool same_as_failed(const board_t *c, const cJSON *diff) {
    if (!c->has_link || !c->l.router || !cJSON_GetObjectItemCaseSensitive(diff, "halow")) return false;
    boards_take();
    const bool same = no_join && no_join_plan == c->number && no_join == join_key(&c->l);
    boards_give();
    return same;
}

static bool worth_a_look(const board_t *c, uint32_t now) {
    if (!c->id || c->info.kind != USB_IS_BOARD || !c->note_read || !c->number || c->busy || c->held || !c->known || c->st.restart_due) return false;
    if (!c->has_link && !(c->note.ours & (OURS_WIFI | OURS_HALOW_AP))) return false;
    if (c->next_look && (int32_t)(now - c->next_look) < 0) return false;
    const bool http = board_there(c) && c->answered && c->fine_ms, same = c->look != LOOK_UNKNOWN && c->look_hash == c->want && !strcmp(c->look_rev, c->st.rev);
    // What failed may work later: with the hour over, or, for LOOK_CANT, because the reason is gone (an answer got lost, another uplink is in use)
    const uint32_t old = now - c->look_ms, rest = c->look == LOOK_FAILED && c->note.failed != c->want ? HOUR_MS : c->look == LOOK_CANT ? http ? CANT_MS : CANT_CONSOLE_MS : UINT32_MAX;
    if (same && !c->go && !c->again && old <= rest && !(c->look_blind && http)) return false;
    if (http) return true;
    // its page doesn't help: the console does, once that is certain
    if (!c->info.console || (board_there(c) && !c->refused)) return false;
    return c->refused || now - c->reached_ms > 20000;       // one that restarts has no network for some seconds, and its page is the better way
}

void board_change_step(board_t *b) {
    const board_t *c = board_copy(b);
    if (c->chg.on) { follow(b, c); return; }
    if (c->id && resume(b, c)) return;
    if (!worth_a_look(c, usb_ms())) return;
    if (c->again) {
        boards_take();
        b->again = false;
        no_join = 0;
        boards_give();
        b->wrote_n = 0;
        board_note_t n = c->note;
        n.failed = 0;
        board_note_save(c->serial, &n);
        c = board_copy(b);
    }
    segap_plan_t *p = segap_plan_get();
    if (!p || p->number != c->number) { segap_plan_free(p); return; }       // sg_board follows first
    board_ask_t ask = c->ask;
    ask.plan = p;
    ask.link = c->link;
    board_want_t w;
    board_want(&ask, &c->st, NULL, &w);
    board_wipe_json(w.set);
    settings_t s;
    segap_why_t why = { "" };
    const char *const rev = c->st.rev;
    if (!read_settings(b, c, w.secrets, &s, &why)) { segap_plan_free(p); later(b, 10000, NULL); return; }
    if (s.http && strcmp(s.rev, rev)) {         // it changed since its last status: that one first
        segap_plan_free(p);
        board_wipe_json(s.have);
        later(b, 1000, NULL);
        boards_take();
        b->next[0] = 0;
        boards_give();
        return;
    }
    board_want(&ask, &c->st, s.have, &w);
    segap_plan_free(p);
    board_net_t nets[2];
    board_nets(s.have, nets);
    boards_take();
    memcpy(b->nets, nets, sizeof nets);
    strcpy(b->remark, w.note);
    boards_give();
    cJSON *diff = NULL;
    const char *const told = s.http ? s.rev : rev;
    const uint32_t now = usb_ms();
    if (w.hash != c->want) later(b, 1000, NULL);
    else if (w.problem[0]) look_is(b, c, LOOK_CANT, told, w.problem);
    else if (w.wait) later(b, 2000, NULL);
    else if (w.choose) {
        if (s.http ? !learn_channels(b, c, s.have) : true) look_is(b, c, LOOK_CANT, told, s.http ? "It doesn't tell the HaLow channels of its region: set the channel and the width" :
            rev[0] ? "To choose a HaLow channel SegAP needs the board's login: enter it, or set the region, the channel and the width" :
            "Its firmware can't tell its HaLow channels: update it, or set the region, the channel and the width");
        else later(b, 1000, NULL);
    } else {
        diff = board_diff(w.set, s.have, w.secrets && c->note.done != w.hash);
        if (!diff && w.factory) diff = cJSON_CreateObject();
        if (!diff) {
            board_note_t n = c->note;
            n.ours = w.ours;
            n.done = w.hash;
            n.failed = 0;
            board_note_save(c->serial, &n);
            look_is(b, c, LOOK_FINE, told, NULL);
            if (!s.http && w.secrets) { boards_take(); b->look_blind = true; boards_give(); }       // once its login works: with its passwords
        } else if (c->note.failed == w.hash && c->note.failed_fw == fw_hash(c)) look_is(b, c, LOOK_FAILED, told, c->note.why);
        else if (too_often(c, w.hash, now)) look_is(b, c, LOOK_FAILED, told, "Something else changes this board's settings again and again: SegAP waits an hour");
        else if (same_as_failed(c, diff)) failed(b, c, w.hash, told, "Not tried: another board couldn't connect with the same HaLow name and password");
        else if (!c->go) look_is(b, c, LOOK_NEEDS, told, NULL);
        else if (s.http && c->st.can_confirm) write_http(b, c, diff, &w, &s);
        else write_console(b, c, diff, &w, s.have);
    }
    board_wipe_json(diff);
    board_wipe_json(s.have);
    board_wipe_json(w.set);
}

// ---------------------------------------------------------------- changes by hand, from the pages (the caller's task)

static esp_err_t user_change(board_t *b, const board_t *c, const cJSON *changes, const char *if_rev, segap_why_t *why) {
    const char *own = board_owned(changes, c->owns);
    if (own) return segap_fail(why, ESP_ERR_INVALID_ARG, "\"%s\" comes from SegAP's configuration: change it there", own);
    const cJSON *sys = cJSON_GetObjectItemCaseSensitive(changes, "sys");
    if (cJSON_GetObjectItemCaseSensitive(sys, "admin_pass") || cJSON_GetObjectItemCaseSensitive(sys, "admin_user"))
        return segap_fail(why, ESP_ERR_INVALID_ARG, "The board's login isn't changed here, SegAP would lose it: use \"Set a new password\"");
    if (!c->st.can_confirm) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, FIRST_HTTP);
    if (segap_safe_mode() != SEGAP_SAFE_NO) return segap_fail(why, ESP_ERR_INVALID_STATE, "Safe mode: boards aren't changed now");
    if (c->chg.on || !board_op_begin(c->serial, OP_MS)) return segap_fail(why, ESP_ERR_INVALID_STATE, "Wait until the board has finished its last change");
    bool current;
    const bool source = c->has_link && c->l.router && c->l.source;
    board_change_t g = { .user = true, .confirm = true, .restarts = true, .client = c->way.client, .internet = source && board_online(c, &current) };
    const int confirm_s = source ? CONFIRM_INTERNET_S : CONFIRM_S;
    g.limit = (uint32_t)confirm_s * 1000 + 120000;
    strlcpy(g.old_rev, if_rev && if_rev[0] ? if_rev : c->st.rev, sizeof g.old_rev);
    char path[80], *a = NULL, *body = cJSON_PrintUnformatted(changes), error[120] = "";
    size_t n;
    snprintf(path, sizeof path, "/api/config?confirm_s=%d&if_rev=%s", confirm_s, g.old_rev);
    const int code = body ? board_api(b, c, path, body, 8000, &a, &n) : -1, r = read_answer(code, a, &g, error, sizeof error);
    wipe_text(body);
    free(a);
    board_op_end(c->serial, NULL, !r && g.restarts);
    if (!r) { begin(b, c, &g, NULL); return ESP_OK; }
    if (code == 401 || code == 429) return segap_fail(why, ESP_ERR_NOT_ALLOWED, "SegAP has no working login for this board");
    if (code == 409 && r == 1000) return segap_fail(why, ESP_ERR_INVALID_VERSION, "The board's settings changed meanwhile: load them again");
    return segap_fail(why, code == 409 ? ESP_ERR_INVALID_STATE : ESP_ERR_INVALID_ARG, "%s", error);
}

esp_err_t board_change_user(const char *serial, const cJSON *changes, const char *if_rev, segap_why_t *why) {
    for (const char *p = if_rev ? if_rev : ""; *p; p++) if (p - if_rev > 15 || !strchr("0123456789abcdefABCDEF", *p)) return segap_fail(why, ESP_ERR_INVALID_ARG, "ifRev isn't a revision of this board");
    if (!cJSON_IsObject(changes) || !changes->child) return segap_fail(why, ESP_ERR_INVALID_ARG, "There is nothing to change");
    board_t *c = heap_caps_malloc(sizeof *c, MALLOC_CAP_SPIRAM), *b = NULL;
    if (!c) return segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
    if (boards[0].talk) {
        boards_take();
        b = board_by_serial(serial);
        if (b) *c = *b;
        boards_give();
    }
    esp_err_t e = ESP_OK;
    if (!b || !c->id) e = segap_fail(why, ESP_ERR_NOT_FOUND, "This board isn't plugged in");
    else if (!board_there(c) || !c->fine_ms || !c->known) e = segap_fail(why, ESP_ERR_NOT_ALLOWED, "SegAP has no working login for this board, or can't reach it");
    else e = user_change(b, c, changes, if_rev, why);
    usb_wipe(c, sizeof *c);
    free(c);
    return e;
}

segap_change_t segap_usb_config_state(const char *serial, segap_why_t *why) {
    segap_change_t r = SEGAP_CHANGE_NONE;
    if (why) why->text[0] = 0;
    if (!boards[0].talk) return r;
    boards_take();
    const board_t *b = board_by_serial(serial);
    if (b) {
        r = b->user_state;
        if (why) strlcpy(why->text, b->user_text, sizeof why->text);
    }
    boards_give();
    return r;
}
