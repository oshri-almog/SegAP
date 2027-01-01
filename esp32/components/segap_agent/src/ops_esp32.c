#include "ops_esp32.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "text.h"

#define PIECE_MAX   196608      // of a file, decoded: STORAGE_PIECE_BYTES
#define LOOK_MS     10000       // for the Ethernet module
#define PAGE        100         // names asked for at once

static cJSON *wrong(esp_err_t *e, segap_why_t *why, const char *text) {
    *e = segap_fail(why, ESP_ERR_INVALID_ARG, "%s", text);
    return NULL;
}
static cJSON *bad(esp_err_t *e) { *e = ESP_ERR_INVALID_ARG; return NULL; }        // why is filled already
static cJSON *done(esp_err_t e) { return e == ESP_OK ? cJSON_CreateObject() : NULL; }

// ---------------------------------------------------------------- uplinks, ports, radio, GPS

// The telemetry calls a board's uplink "usb.<link>", the configuration "usb:<link>": both are fine here.
static bool uplink_arg(const cJSON *args, char name[SEGAP_NAME], segap_why_t *why) {
    const char *s;
    if (!ag_arg_text(args, "name", SEGAP_NAME - 1, &s, why)) return false;
    strcpy(name, s);
    if (!strncmp(name, "usb.", 4)) name[3] = ':';
    return true;
}

cJSON *esp32_uplink_use(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)left_ms;
    char name[SEGAP_NAME];
    if (!uplink_arg(args, name, why)) return bad(e);
    return done(*e = segap_net_uplink_use(strcmp(name, "auto") ? name : NULL, why));
}

cJSON *esp32_uplink_fault(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)left_ms;
    static const char *const words[] = { "none", "link", "gateway", "internet" };      // segap_fault_t
    char name[SEGAP_NAME];
    const char *fault = ag_json_str(args, "fault");
    int seconds, f = 0;
    if (!uplink_arg(args, name, why)) return bad(e);
    while (f < 4 && strcmp(fault, words[f])) f++;
    if (f == 4) return wrong(e, why, "fault must be none, link, gateway or internet");
    if (!ag_arg_int(args, "seconds", f ? 1 : 0, 3600, f ? 300 : 0, &seconds, why)) return bad(e);
    return done(*e = segap_net_uplink_fault(name, (segap_fault_t)f, (uint32_t)seconds, why));
}

cJSON *esp32_port_look(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)args; (void)e; (void)why;
    static const char *const words[] = { "OFF", "LOOKING", "NONE", "RUNNING", "SILENT" };
    char model[16] = "";
    segap_why_t problem = { 0 };
    segap_eth_state_t s;
    uint32_t wait = left_ms > LOOK_MS + 2000 ? LOOK_MS : left_ms > 3000 ? left_ms - 2000 : 1000, at = 0;
    segap_eth_look();
    do {
        usleep(200000);
        problem.text[0] = 0;
        s = segap_eth_state(model, &problem);
    } while (s == SEGAP_ETH_LOOKING && (at += 200) < wait);
    if (s == SEGAP_ETH_OFF && !problem.text[0]) {
        segap_plan_t *p = segap_plan_get();
        const bool module = p && p->eth.module[0] && strcmp(p->eth.module, "none");
        bool named = p && segap_plan_seg_by_name(p, "eth") >= 0;
        for (int i = 0; p && i < p->n_uplink; i++) named |= !strcmp(p->uplink[i].name, "eth");
        segap_plan_free(p);
        strcpy(problem.text, named && !module ? "No Ethernet module is set: choose it, or \"Find it by itself\"" : "Ethernet isn't in use: name it in a network or in the uplinks first");
    }
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "state", words[s]);
    ag_add_text(o, "model", model, 80);
    ag_add_text(o, "error", problem.text, 200);
    return o;
}

cJSON *esp32_survey(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)left_ms;
    const char *band = ag_json_str(args, "band");
    segap_channel_t c[40];
    size_t n = sizeof c / sizeof *c;
    if (strcmp(band, "2g") && strcmp(band, "5g")) return wrong(e, why, "band must be 2g or 5g");
    if ((*e = segap_net_survey(*band == '5', c, &n, why)) != ESP_OK) return NULL;
    cJSON *o = cJSON_CreateObject(), *list = cJSON_AddArrayToObject(o, "channels");
    for (size_t i = 0; i < n && i < sizeof c / sizeof *c; i++) {
        cJSON *x = cJSON_CreateObject();
        cJSON_AddNumberToObject(x, "channel", c[i].channel);
        cJSON_AddNumberToObject(x, "networks", c[i].networks);
        ag_add_int(x, "strongest", c[i].strongest, c[i].networks > 0);
        cJSON_AddBoolToObject(x, "best", c[i].best);
        cJSON_AddItemToArray(list, x);
    }
    return o;
}

cJSON *esp32_gps_look(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)args; (void)left_ms; (void)e; (void)why;
    segap_gps_look();
    return tel_gps();
}

// ---------------------------------------------------------------- HaLow boards

cJSON *esp32_usb_apply(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)left_ms;
    const cJSON *given = cJSON_GetObjectItemCaseSensitive(args, "serial");
    char serial[13];
    bool one = given && !cJSON_IsNull(given);
    if (one) {
        if (!ag_serial_ok(ag_json_str(args, "serial"), serial)) return wrong(e, why, "serial must be a board's serial number: 12 hex digits");
        segap_usb_board_t *b = ag_big_alloc(sizeof *b);
        if (!b) *e = segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
        else if ((*e = segap_usb_board(serial, b)) != ESP_OK) segap_fail(why, *e, "The board %s isn't plugged in", serial);
        free(b);
        if (*e != ESP_OK) return NULL;
    }
    segap_usb_try_again(one ? serial : NULL);
    return cJSON_CreateObject();
}

cJSON *esp32_login_none(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)left_ms;
    const char *code;
    char serial[13], message[120];
    if (!ag_serial_ok(ag_json_str(args, "serial"), serial)) return wrong(e, why, "serial must be a board's serial number: 12 hex digits");
    if (!ag_arg_text(args, "code", 16, &code, why)) return bad(e);
    ag_clip(message, ag_json_str(args, "message"), sizeof message - 1);
    segap_usb_login_none(serial, code, message);
    return cJSON_CreateObject();
}

// ---------------------------------------------------------------- the SD card

// Page by page, because the card may give fewer names at once than asked for. NULL: *e, why.
cJSON *esp32_files(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)left_ms;
    const char *dir = ag_json_str(args, "dir");
    int from, max;
    if (strlen(dir) > 100) return wrong(e, why, "dir is too long");
    if (!ag_arg_int(args, "from", 0, 1000000, 0, &from, why) || !ag_arg_int(args, "max", 1, 1000, 200, &max, why)) return bad(e);
    cJSON *files = segap_store_list(dir, from, max, why);
    if (!files) {
        *e = ESP_ERR_NOT_FOUND;
        if (!why->text[0]) segap_fail(why, *e, "The SD card can't be read");
        return NULL;
    }
    int n = cJSON_GetArraySize(files);
    cJSON *rest = n ? segap_store_list(dir, from + n, 1, NULL) : NULL, *o = cJSON_CreateObject();
    cJSON_AddItemToObject(o, "files", files);
    cJSON_AddBoolToObject(o, "more", cJSON_GetArraySize(rest) > 0);
    cJSON_Delete(rest);
    return o;
}

// What the directory says; -1 = not there
static double size_of(const char *path) {
    char dir[101];
    const char *name = strrchr(path, '/');
    if (!name || name - path > 100) return -1;
    memcpy(dir, path, name - path);
    dir[name++ - path] = 0;
    double size = -1;
    for (int from = 0, n = 1; size < 0 && n; from += n) {
        cJSON *page = segap_store_list(dir, from, PAGE, NULL);
        const cJSON *f, *s;
        n = cJSON_GetArraySize(page);
        cJSON_ArrayForEach(f, page)
            if (!strcmp(ag_json_str(f, "name"), name) && cJSON_IsNumber(s = cJSON_GetObjectItemCaseSensitive(f, "size"))) size = s->valuedouble;
        cJSON_Delete(page);
    }
    return size;
}

cJSON *esp32_file_read(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)left_ms;
    const char *path;
    int at, want;
    if (!ag_arg_text(args, "path", 150, &path, why) || !ag_arg_int(args, "offset", 0, 2000000000, 0, &at, why) ||
        !ag_arg_int(args, "length", 1, PIECE_MAX, PIECE_MAX, &want, why)) return bad(e);
    uint8_t *raw = ag_big_alloc(want);
    char *text = ag_big_alloc(4 * (((size_t)want + 2) / 3) + 1);
    size_t have = 0, n = 1;
    *e = raw && text ? ESP_OK : segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
    while (*e == ESP_OK && n && have < (size_t)want) {
        n = want - have;
        *e = segap_store_read(path, at + have, raw + have, &n, why);
        if (*e == ESP_OK) have += n;
    }
    cJSON *o = NULL;
    if (*e == ESP_OK) {
        // segap_store_read() doesn't tell the size. A piece that isn't full ends the file; else the directory knows.
        double end = at + (double)have, size = !n && (have || !at) ? end : size_of(path);
        if (size < end && have) size = end;
        ag_b64_encode(raw, have, text);
        o = cJSON_CreateObject();
        cJSON_AddNumberToObject(o, "size", fmax(size, 0));
        cJSON_AddStringToObject(o, "data", text);
    }
    free(raw);
    free(text);
    return o;
}

cJSON *esp32_file_delete(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)left_ms;
    const char *path;
    if (!ag_arg_text(args, "path", 150, &path, why)) return bad(e);
    return done(*e = segap_store_delete(path, why));
}

cJSON *esp32_card_eject(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)args; (void)left_ms;
    return done(*e = segap_store_eject(why));
}

cJSON *esp32_card_mount(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)args; (void)left_ms; (void)e; (void)why;
    segap_store_mount();
    return cJSON_CreateObject();
}

cJSON *esp32_card_format(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)left_ms;
    if (strcmp(ag_json_str(args, "confirm"), "format")) return wrong(e, why, "confirm must be \"format\": everything on the card is erased");
    return done(*e = segap_store_format(why));
}
