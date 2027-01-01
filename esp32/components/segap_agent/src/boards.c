#include "boards.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_random.h"
#include "segap_int.h"
#include "text.h"

#define TALK_MS   4000
#define PASS_LEN  16
#define SETTLE_MS 120000        // after a change of its settings: until its new state is known
#define PENDING   "p."          // secret store: + the board's serial, the login that was sent without an answer yet: "user\npassword"

typedef struct {
    char serial[13], server_key[65];
    char admin[64], ap[64];     // the new passwords, "" = none
    bool set_admin, set_ap, update_known, update;
} plan_t;

// ---------------------------------------------------------------- arguments

static bool refuse(segap_why_t *why, const char *text) {
    segap_fail(why, ESP_ERR_INVALID_ARG, "%s", text);
    return false;
}

static bool flag(const cJSON *a, const char *key, bool *out, segap_why_t *why) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(a, key);
    *out = !v || cJSON_IsTrue(v);
    if (!v || cJSON_IsBool(v)) return true;
    segap_fail(why, ESP_ERR_INVALID_ARG, "%s must be true or false", key);
    return false;
}

static bool password(const cJSON *a, const char *key, bool wanted, size_t min, char out[64], segap_why_t *why) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(a, key);
    if (!v || cJSON_IsNull(v)) return true;
    const char *s = cJSON_IsString(v) ? v->valuestring : "";
    size_t n = strlen(s);
    bool plain = n >= min && n <= 63;
    for (size_t i = 0; plain && i < n; i++) plain = s[i] >= 32 && s[i] <= 126;
    if (wanted && plain) {
        strcpy(out, s);
        return true;
    }
    if (!wanted) segap_fail(why, ESP_ERR_INVALID_ARG, "%s is given, but it is not to be set", key);
    else segap_fail(why, ESP_ERR_INVALID_ARG, "%s must be %u-63 plain ASCII characters", key, (unsigned)min);
    return false;
}

static bool read_plan(const cJSON *a, plan_t *p, segap_why_t *why) {
    const cJSON *key = cJSON_GetObjectItemCaseSensitive(a, "serverPub"), *update = cJSON_GetObjectItemCaseSensitive(a, "autoUpdate");
    memset(p, 0, sizeof *p);
    if (!ag_serial_ok(ag_json_str(a, "serial"), p->serial)) return refuse(why, "serial is not an RC32 serial number");
    if (key && !cJSON_IsNull(key)) {
        if (!cJSON_IsString(key) || !ag_hex_ok(key->valuestring, 64)) return refuse(why, "serverPub must be 64 lowercase hex digits");
        strcpy(p->server_key, key->valuestring);
    }
    if (update && !cJSON_IsNull(update) && !cJSON_IsBool(update)) return refuse(why, "autoUpdate must be true, false or null");
    p->update_known = !cJSON_IsNull(update);
    p->update = !cJSON_IsFalse(update);
    return flag(a, "setAdminPass", &p->set_admin, why) && flag(a, "setApPass", &p->set_ap, why) &&
           password(a, "adminPass", p->set_admin, 4, p->admin, why) && password(a, "apPass", p->set_ap, 8, p->ap, why);
}

// No characters that look alike: somebody may have to type it at the unit.
static void make_password(char out[64]) {
    static const char letters[] = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
    enum { N = sizeof letters - 1 };
    for (int i = 0; i < PASS_LEN; ) {
        uint8_t r;
        esp_fill_random(&r, 1);
        if (r < 256 / N * N) out[i++] = letters[r % N];
    }
    out[PASS_LEN] = 0;
}

// ---------------------------------------------------------------- the conversation

static cJSON *ask(const char *serial, const char *line, esp_err_t *e, segap_why_t *why) {
    char *text;
    *e = segap_usb_console(serial, line, SEGAP_ANSWER_JSON, TALK_MS, &text, why);
    if (*e != ESP_OK) return NULL;
    cJSON *o = ag_json_parse(text, strlen(text));
    ag_wipe(text, strlen(text));
    free(text);
    if (!o) *e = segap_fail(why, ESP_ERR_NOT_FOUND, "The board's answer can't be read");
    return o;
}

// Before anything is changed: every failure but a console in use means that there is nobody to talk to.
static esp_err_t no_board(esp_err_t e) { return e == ESP_ERR_INVALID_STATE || e == ESP_ERR_NO_MEM ? e : ESP_ERR_NOT_FOUND; }

// The answer to "mgmt pair" as the board gave it, or NULL. The server checks the proof; here only that it is this board's.
static cJSON *pair_key(const plan_t *p, esp_err_t *e, segap_why_t *why) {
    char line[80], *text, fm[13];
    snprintf(line, sizeof line, "mgmt pair %s", p->server_key);
    *e = segap_usb_console(p->serial, line, SEGAP_ANSWER_JSON, TALK_MS, &text, why);
    if (*e == ESP_FAIL) {
        segap_why_t said = *why;
        segap_fail(why, ESP_FAIL, "Pairing: %.180s", said.text);
        return NULL;
    }
    if (*e != ESP_OK) {
        *e = no_board(*e);
        return NULL;
    }
    cJSON *o = ag_json_parse(text, strlen(text)), *raw = NULL;
    const char *said = ag_json_str(o, "error");
    if (!o) segap_fail(why, ESP_FAIL, "Pairing: the board's answer can't be read");
    else if (cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(o, "ok"))) segap_fail(why, ESP_FAIL, "The board refused to pair: %.150s", *said ? said : "no reason given");
    else if (!ag_hex_ok(ag_json_str(o, "pub"), 64) || !ag_hex_ok(ag_json_str(o, "kid"), 16) || !ag_hex_ok(ag_json_str(o, "proof"), 64) || !ag_serial_ok(ag_json_str(o, "fm"), fm))
        segap_fail(why, ESP_FAIL, "Pairing: the board's answer lacks its key, kid or proof");
    else if (strcmp(fm, p->serial)) segap_fail(why, ESP_FAIL, "Pairing: the board answered for another unit (%s)", fm);
    else raw = cJSON_CreateRaw(text);
    cJSON_Delete(o);
    free(text);
    if (!raw) *e = ESP_FAIL;
    return raw;
}

static void pending_name(const char *serial, char out[16]) { snprintf(out, 16, PENDING "%s", serial); }

static esp_err_t pending_set(const char *serial, const char *user, const char *pass) {
    char name[16], login[65 + 64];
    pending_name(serial, name);
    snprintf(login, sizeof login, "%s\n%s", user, pass);
    esp_err_t e = segap_secret_set(name, login);
    ag_wipe(login, sizeof login);
    return e;
}

static void pending_drop(const char *serial) {
    char name[16];
    pending_name(serial, name);
    segap_secret_set(name, NULL);
}

// "config set {...}" with what is to be changed; its keys go into `keys`. "" = nothing.
static char *set_line(const plan_t *p, cJSON *keys) {
    cJSON *o = cJSON_CreateObject();
    if (p->update_known || p->admin[0]) {
        cJSON *sys = cJSON_AddObjectToObject(o, "sys");
        if (p->update_known) {
            cJSON_AddBoolToObject(sys, "auto_update", p->update);
            cJSON_AddItemToArray(keys, cJSON_CreateString("sys.auto_update"));
        }
        if (p->admin[0]) {
            cJSON_AddStringToObject(sys, "admin_pass", p->admin);
            cJSON_AddItemToArray(keys, cJSON_CreateString("sys.admin_pass"));
        }
    }
    if (p->ap[0]) {
        cJSON_AddStringToObject(cJSON_AddObjectToObject(o, "wifi"), "ap_pass", p->ap);
        cJSON_AddItemToArray(keys, cJSON_CreateString("wifi.ap_pass"));
    }
    char *json = cJSON_PrintUnformatted(o), *line = NULL;
    cJSON_Delete(o);
    if (json) {
        size_t n = strlen(json) + 12;
        line = malloc(n);
        if (line && cJSON_GetArraySize(keys)) snprintf(line, n, "config set %s", json);
        else if (line) line[0] = 0;
        ag_wipe(json, strlen(json));
        free(json);
    }
    return line;
}

// Sends the settings. ESP_OK: the board took them. ESP_FAIL: it refused them, nothing changed. Else no answer: they may count.
static esp_err_t set(const plan_t *p, const char *user, const char *line, bool *reboot, segap_why_t *why) {
    char *text = NULL;
    esp_err_t e;
    // Kept before it is sent: when the answer is lost, SegAP still knows what to try
    if (p->admin[0] && pending_set(p->serial, user, p->admin) != ESP_OK) return segap_fail(why, ESP_FAIL, "The new password can't be stored on this board: nothing was changed");
    e = segap_usb_console(p->serial, line, SEGAP_ANSWER_OK, TALK_MS, &text, why);
    if (e == ESP_OK) *reboot = strcmp(text, "saved, applied") != 0;
    free(text);
    if (p->admin[0] && (e == ESP_FAIL || e == ESP_ERR_INVALID_STATE || e == ESP_ERR_INVALID_ARG)) pending_drop(p->serial);     // refused, or never sent
    return e;
}

static void keep_login(const plan_t *p, const char *user) {
    segap_why_t why = { "" };
    // Not stored: the server gets the password all the same, and it stays aside here
    if (segap_usb_login_set(p->serial, user, p->admin, &why) == ESP_OK) pending_drop(p->serial);
    else segap_log(ESP_LOG_ERROR, SEGAP_LOG_AGENT, "%s: %s", p->serial, why.text);
}

static void add_null(cJSON *o, const char *key, const char *text) {
    if (text) cJSON_AddStringToObject(o, key, text);
    else cJSON_AddNullToObject(o, key);
}

// What is there before the change.
typedef struct { char fw[41], board[41], user[65]; bool mgmt, no_wifi, our_wifi; } facts_t;

static esp_err_t look(const char *serial, facts_t *f, segap_why_t *why) {
    esp_err_t e;
    cJSON *o = ask(serial, "status", &e, why);
    if (!o) return no_board(e);
    const cJSON *sys = cJSON_GetObjectItemCaseSensitive(o, "sys"), *usb = cJSON_GetObjectItemCaseSensitive(o, "usb"), *caps = cJSON_GetObjectItemCaseSensitive(sys, "caps");
    ag_clip(f->fw, ag_json_str(sys, "fw"), sizeof f->fw - 1);
    ag_clip(f->board, ag_json_str(sys, "board"), sizeof f->board - 1);
    f->mgmt = cJSON_IsObject(cJSON_GetObjectItemCaseSensitive(caps, "mgmt"));
    f->no_wifi = cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(caps, "wifi"));
    segap_usb_board_t b;
    if (segap_usb_board(serial, &b) == ESP_OK) for (size_t i = 0; i < sizeof b.owns / sizeof *b.owns; i++) f->our_wifi |= !strcmp(b.owns[i], "wifi");
    if (!f->fw[0] || !cJSON_IsObject(usb)) e = segap_fail(why, ESP_ERR_NOT_FOUND, "The board on USB doesn't answer like a HaLow board");
    else if (*ag_json_str(usb, "paused"))         // "maintenance" or "safe_mode"
        e = segap_fail(why, ESP_ERR_NOT_FOUND, "The board is in flashing or safe mode: unplug it and plug it in again, then try again");
    cJSON_Delete(o);
    if (e != ESP_OK) return e;
    if (!(o = ask(serial, "config", &e, why))) return no_board(e);
    const char *user = ag_json_str(cJSON_GetObjectItemCaseSensitive(o, "sys"), "admin_user");
    if (*user && strlen(user) < sizeof f->user) strcpy(f->user, user);
    cJSON_Delete(o);
    if (f->user[0]) return ESP_OK;
    segap_login_t l;
    strcpy(f->user, segap_usb_login_get(serial, &l) == ESP_OK && l.user[0] ? l.user : "admin");
    ag_wipe(&l, sizeof l);
    return ESP_OK;
}

static cJSON *prepare(plan_t *p, bool *reboot, esp_err_t *e, segap_why_t *why) {
    facts_t f = { 0 };
    if ((*e = look(p->serial, &f, why)) != ESP_OK) return NULL;
    cJSON *pair = NULL;
    if (p->server_key[0] && f.mgmt && !(pair = pair_key(p, e, why))) return NULL;
    if (p->set_admin && !p->admin[0]) make_password(p->admin);
    if (f.no_wifi || f.our_wifi) p->ap[0] = 0;       // our_wifi: it carries a network of this device, whose password it keeps
    else if (p->set_ap && !p->ap[0]) make_password(p->ap);

    cJSON *keys = cJSON_CreateArray();
    char *line = set_line(p, keys);
    bool any = !line || line[0];
    segap_why_t refused = { "" };
    *e = !line ? segap_fail(&refused, ESP_ERR_NO_MEM, "Not enough memory") : any ? set(p, f.user, line, reboot, &refused) : ESP_OK;
    if (line) ag_wipe(line, strlen(line));
    free(line);
    bool applied = any && *e == ESP_OK;
    if (applied && p->admin[0]) keep_login(p, f.user);
    if (*e != ESP_OK && !pair) {        // nothing was paired: a plain refusal
        cJSON_Delete(keys);
        segap_fail(why, *e, "%s", refused.text);
        if (*e != ESP_ERR_INVALID_STATE && *e != ESP_ERR_NO_MEM) *e = ESP_FAIL;
        return NULL;
    }
    segap_log(ESP_LOG_INFO, SEGAP_LOG_AGENT, "%s: %s%s%s", p->serial, pair ? "paired with the server" : "not paired", applied ? ", new settings" : "",
        *e != ESP_OK ? ", its settings were not changed" : "");
    *e = ESP_OK;                        // paired: the server must get the answer whatever happened to the settings
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "serial", p->serial);
    cJSON_AddStringToObject(o, "fw", f.fw);
    cJSON_AddStringToObject(o, "board", f.board);
    cJSON_AddBoolToObject(o, "mgmt", f.mgmt);
    cJSON_AddItemToObject(o, "pair", pair ? pair : cJSON_CreateNull());
    add_null(o, "pairSkipped", pair ? NULL : p->server_key[0] ? "unsupported" : "no_server_pub");
    cJSON *c = cJSON_AddObjectToObject(o, "config");
    cJSON_AddItemToObject(c, "keys", keys);
    cJSON_AddBoolToObject(c, "applied", applied);
    cJSON_AddBoolToObject(c, "reboot", *reboot);
    add_null(c, "error", refused.text[0] ? refused.text : NULL);
    if (applied && p->admin[0]) {
        cJSON *l = cJSON_AddObjectToObject(o, "login");
        cJSON_AddStringToObject(l, "user", f.user);
        cJSON_AddStringToObject(l, "pass", p->admin);
    } else cJSON_AddNullToObject(o, "login");
    add_null(o, "apPass", applied && p->ap[0] ? p->ap : NULL);
    add_null(o, "apSkipped", p->set_ap && f.no_wifi ? "no_wifi" : NULL);
    return o;
}

cJSON *boards_pair(const cJSON *args, uint32_t timeout_ms, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    segap_usb_board_t b;
    plan_t p;
    cJSON *o = NULL;
    if (!read_plan(args, &p, why)) *e = ESP_ERR_INVALID_ARG;
    else if (timeout_ms < PAIR_MIN_TIMEOUT) *e = segap_fail(why, ESP_ERR_INVALID_ARG, "usb.pair needs timeoutMs of at least %d", PAIR_MIN_TIMEOUT);
    else if (left_ms < PAIR_MIN_TIMEOUT * 2 / 3) *e = segap_fail(why, ESP_ERR_INVALID_STATE, "This board was busy with other requests, try again");
    else if (segap_usb_board(p.serial, &b) != ESP_OK) *e = segap_fail(why, ESP_ERR_NOT_FOUND, "No HaLow board %s on this board's USB", p.serial);
    else if ((*e = segap_usb_hold(p.serial, why)) == ESP_OK) {
        bool reboot = false;
        o = prepare(&p, &reboot, e, why);
        segap_usb_release(p.serial, reboot);
    }
    ag_wipe(&p, sizeof p);
    return o;
}

// ---------------------------------------------------------------- afterwards

static size_t all_boards(segap_usb_board_t **out) {
    *out = ag_big_alloc(SEGAP_USB_BOARDS * sizeof **out);
    return *out ? segap_usb_boards(*out, SEGAP_USB_BOARDS) : 0;
}

void boards_try_pending(void) {
    segap_usb_board_t *b;
    size_t n = all_boards(&b);
    for (size_t i = 0; i < n; i++) {
        char name[16], login[65 + 64], *pass;
        if (!strstr(b[i].error, "wrong RC32 password")) continue;
        pending_name(b[i].serial, name);
        if (segap_secret_get(name, login, sizeof login) != ESP_OK) continue;
        if ((pass = strchr(login, '\n'))) *pass++ = 0;
        if (pass && segap_usb_login_set(b[i].serial, login, pass, NULL) == ESP_OK) {
            pending_drop(b[i].serial);
            segap_log(ESP_LOG_INFO, SEGAP_LOG_AGENT, "%s refuses its login: trying the password that was sent to it without an answer", b[i].serial);
        }
        ag_wipe(login, sizeof login);
    }
    free(b);
}

static cJSON *change_of(const segap_usb_board_t *b, const char *key) {
    cJSON *o = cJSON_CreateObject(), *keys;
    cJSON_AddStringToObject(o, "serial", b->serial);
    ag_add_text(o, "linkId", b->link_id, 16);
    cJSON_AddStringToObject(o, "via", "console");
    keys = cJSON_AddArrayToObject(o, "keys");
    cJSON_AddItemToArray(keys, cJSON_CreateString(key));
    cJSON_AddTrueToObject(o, "reboot");
    return o;
}

// A new admin password set by somebody at this board, once the board is back.
static cJSON *new_password(const segap_usb_board_t *b, size_t n) {
    static struct { char serial[13]; uint32_t told; } seen[SEGAP_USB_BOARDS];
    for (size_t i = 0; i < n; i++) {
        size_t at = 0, k;
        while (at < SEGAP_USB_BOARDS && strcmp(seen[at].serial, b[i].serial)) at++;
        if (at == SEGAP_USB_BOARDS) {               // in the place of one that isn't plugged in
            for (at = 0; at < SEGAP_USB_BOARDS - 1; at++) {
                for (k = 0; k < n && strcmp(seen[at].serial, b[k].serial); k++) { }
                if (k == n) break;
            }
            strcpy(seen[at].serial, b[i].serial);
            seen[at].told = 0;
        }
        if (b[i].passwords < seen[at].told) seen[at].told = b[i].passwords;     // segap_usb had forgotten it meanwhile
        if (b[i].passwords == seen[at].told || b[i].state == SEGAP_BOARD_BUSY || b[i].state == SEGAP_BOARD_STARTING) continue;
        seen[at].told = b[i].passwords;
        return change_of(&b[i], "sys.admin_pass");
    }
    return NULL;
}

cJSON *boards_switched(int64_t now_ms) {
    static struct { char serial[13], mode[8]; bool pending; int64_t until; } change[SEGAP_USB_BOARDS];   // mode: the one before
    segap_usb_board_t *b;
    size_t n = all_boards(&b);
    cJSON *o = new_password(b, n);
    for (size_t i = 0; i < n && !o; i++) {
        int at = 0, empty = 0;
        for (; at < SEGAP_USB_BOARDS && strcmp(change[at].serial, b[i].serial); at++) if (now_ms >= change[at].until) empty = at;
        bool known = at < SEGAP_USB_BOARDS && now_ms < change[at].until;
        if (b[i].state == SEGAP_BOARD_BUSY) {       // SegAP changes its settings: what it says is still the old mode
            if (!known && b[i].mode[0]) {
                if (at == SEGAP_USB_BOARDS) at = empty;
                strcpy(change[at].serial, b[i].serial);
                strcpy(change[at].mode, b[i].mode);
                change[at].pending = false;
                known = true;
            }
            if (known) change[at].until = now_ms + SETTLE_MS;
            if (known && b[i].pending) change[at].pending = true;
            continue;
        }
        if (!known) continue;
        if (change[at].pending) {       // the configuration went to the board: all it owns may be new, unless the board took it back
            if (b[i].state != SEGAP_BOARD_READY || b[i].pending) continue;
            change[at].until = 0;
            if (b[i].failed[0] || !b[i].owns[0][0]) continue;
            o = change_of(&b[i], b[i].owns[0]);
            cJSON_ReplaceItemInObjectCaseSensitive(o, "via", cJSON_CreateString("api"));
            cJSON *keys = cJSON_GetObjectItemCaseSensitive(o, "keys");
            for (size_t k = 1; k < sizeof b->owns / sizeof *b->owns && b[i].owns[k][0]; k++) cJSON_AddItemToArray(keys, cJSON_CreateString(b[i].owns[k]));
            continue;
        }
        // Back again it says the old mode until it was asked, but one whose network was off has it only after a change
        bool told = b[i].mode[0] && strcmp(b[i].mode, change[at].mode);
        if (!told && !(b[i].state == SEGAP_BOARD_READY && !strcmp(change[at].mode, "off"))) continue;
        change[at].until = 0;
        o = change_of(&b[i], "usb.mode");
        if (told && !strcmp(b[i].mode, "wan")) cJSON_AddItemToArray(cJSON_GetObjectItemCaseSensitive(o, "keys"), cJSON_CreateString("wan.ifs.usb"));
    }
    free(b);
    return o;
}
