#include "ops.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "arms.h"
#include "blob.h"
#include "boards.h"
#include "ops_esp32.h"
#include "relay.h"
#include "release.h"
#include "text.h"

#define MAX_LOG (256 * 1024)

typedef struct {
    const request_t *r;
    int64_t now_ms;
    uint32_t left_ms;               // until the server stops waiting
    bool watched;
    segap_why_t why;
    cJSON *details;
    bool unknown;
    op_result_t *out;
} call_t;
// Returns the data, or NULL with *e, c->why, c->details.
typedef cJSON *(*op_fn)(call_t *c, esp_err_t *e);

static bool accepted(call_t *c, esp_err_t *e, bool ok) {
    (void)c;
    if (!ok) *e = ESP_ERR_INVALID_ARG;
    return ok;
}

// ---------------------------------------------------------------- the configuration

static cJSON *config_and_rev(char rev[SEGAP_REV_SIZE]) {
    cJSON *cfg = segap_cfg_stored(rev), *o;
    if (!cfg) return NULL;
    o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "rev", rev);
    if (!cJSON_AddItemToObject(o, "config", cfg)) cJSON_Delete(cfg);
    return o;
}

static cJSON *config_get(call_t *c, esp_err_t *e) {
    cJSON *o = config_and_rev(c->out->rev);
    if (!o) *e = segap_fail(&c->why, ESP_ERR_NO_MEM, "The configuration can't be read");
    c->out->changed = o != NULL;    // the server has it now
    return o;
}

// The answer to a change; the network runs with it (or can't) before the server hears of it.
static cJSON *changed(call_t *c, esp_err_t *e, segap_cfg_result_t *res, bool tell_applied) {
    if (*e == ESP_OK) {
        uint32_t wait = !res->changed ? 1000 : c->left_ms > 65000 ? 60000 : c->left_ms > 6000 ? c->left_ms - 5000 : 1000;
        bool applied = !res->later && segap_net_wait_applied(res->rev, wait);
        cJSON *o = config_and_rev(c->out->rev);
        if (!o) *e = segap_fail(&c->why, ESP_ERR_NO_MEM, "The configuration can't be read");
        else if (tell_applied) cJSON_AddBoolToObject(o, "applied", applied);
        c->out->changed = o != NULL;
        return o;
    }
    if (*e == ESP_ERR_INVALID_VERSION) {
        char rev[SEGAP_REV_SIZE];
        c->details = config_and_rev(rev);
        segap_fail(&c->why, *e, "The configuration on the board has changed meanwhile");
    } else if (*e == ESP_ERR_INVALID_ARG) {
        const cJSON *first = cJSON_GetArrayItem(res->problems, 0);
        segap_fail(&c->why, *e, "%.190s", cJSON_IsString(first) ? first->valuestring : "The board refused the configuration");
        c->details = res->problems;
        res->problems = NULL;
    } else if (*e == ESP_ERR_INVALID_STATE) {      // the server sends it again after the trial: agent.c tells it of the end
        const cJSON *first = cJSON_GetArrayItem(res->problems, 0);
        unsigned left = segap_cfg_trial_by() == SEGAP_BY_PAGE_TRIAL ? (unsigned)segap_cfg_trial_left() : 0;
        if (cJSON_IsString(first)) segap_fail(&c->why, *e, "%.190s", first->valuestring);
        else if (left) segap_fail(&c->why, *e, "New settings are being tried out on the device's own page: try again in %u s", left);
        else segap_fail(&c->why, *e, "The device's settings are being changed right now: try again in a moment");
    } else segap_fail(&c->why, *e, "The configuration could not be stored");
    cJSON_Delete(res->problems);
    return NULL;
}

static cJSON *config_put(call_t *c, esp_err_t *e) {
    const cJSON *cfg = cJSON_GetObjectItemCaseSensitive(c->r->args, "config"), *base = cJSON_GetObjectItemCaseSensitive(c->r->args, "baseRev");
    segap_cfg_result_t res = { 0 };
    if (!accepted(c, e, cJSON_IsObject(cfg) && cJSON_IsString(base))) {
        segap_fail(&c->why, *e, cJSON_IsObject(cfg) ? "baseRev is missing" : "config is missing");
        return NULL;
    }
    *e = segap_cfg_put(cfg, base->valuestring, SEGAP_BY_SERVER, &res);
    return changed(c, e, &res, true);
}

static cJSON *profile_select(call_t *c, esp_err_t *e) {
    const char *id;
    segap_cfg_result_t res = { 0 };
    if (!accepted(c, e, ag_arg_text(c->r->args, "id", 64, &id, &c->why))) return NULL;
    *e = segap_cfg_select_profile(id, SEGAP_BY_SERVER, &res);
    return changed(c, e, &res, false);
}

static cJSON *network_enable(call_t *c, esp_err_t *e) {
    const char *id;
    const cJSON *on = cJSON_GetObjectItemCaseSensitive(c->r->args, "on");
    segap_cfg_result_t res = { 0 };
    if (!accepted(c, e, ag_arg_text(c->r->args, "groupId", 64, &id, &c->why))) return NULL;
    if (!accepted(c, e, cJSON_IsBool(on))) {
        segap_fail(&c->why, *e, "on must be true or false");
        return NULL;
    }
    *e = segap_cfg_enable_network(id, cJSON_IsTrue(on), SEGAP_BY_SERVER, &res);
    return changed(c, e, &res, false);
}

// ---------------------------------------------------------------- the others

static cJSON *hotspot(call_t *c, esp_err_t *e) {
    bool on = !strcmp(c->r->op, "hotspot.start");
    segap_hotspot_t h;
    *e = segap_net_hotspot_set(on, c->left_ms > 65000 ? 60000 : c->left_ms > 3000 ? c->left_ms - 2000 : 1000, &c->why);
    if (*e != ESP_OK) return NULL;
    segap_net_hotspot(&h);
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "state", ag_hotspot_word(h.state));
    return o;
}

static cJSON *status_get(call_t *c, esp_err_t *e) { (void)e; return tel_body(c->watched); }

static cJSON *watch_set(call_t *c, esp_err_t *e) {
    int s;
    if (!accepted(c, e, ag_arg_int(c->r->args, "seconds", 0, 300, -1, &s, &c->why))) return NULL;
    c->out->watch_s = s;
    segap_usb_watch(s);
    cJSON *o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "until", (double)(segap_time_ms() + 1000LL * s));
    return o;
}

static cJSON *logs_get(call_t *c, esp_err_t *e) {
    const char *kind;
    int lines;
    if (!accepted(c, e, ag_arg_text(c->r->args, "kind", 16, &kind, &c->why) && ag_arg_int(c->r->args, "lines", 1, 2000, 500, &lines, &c->why))) return NULL;
    if (!accepted(c, e, !strcmp(kind, "app") || !strcmp(kind, "radio") || !strcmp(kind, "usb"))) {
        segap_fail(&c->why, *e, "kind must be app, radio or usb");
        return NULL;
    }
    char *text = segap_log_read(kind, lines), *from = text;
    if (!text) {
        *e = segap_fail(&c->why, ESP_ERR_NO_MEM, "The log can't be read");
        return NULL;
    }
    size_t n = strlen(text);
    if (n > MAX_LOG) {              // the newest part, from the start of a line
        from = text + n - MAX_LOG;
        char *line = strchr(from, '\n');
        if (line) from = line + 1;
    }
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "text", from);
    free(text);
    return o;
}

static bool target_ok(const char *t) {
    uint8_t ip[4];
    if (ag_ipv4_parse(t, ip)) return true;
    size_t n = strlen(t);
    if (n > 253 || !n || strspn(t, "0123456789.") == n) return false;
    while (*t) {
        size_t k = strcspn(t, ".");
        if (k < 1 || k > 63 || t[0] == '-' || t[k - 1] == '-' ||
            strspn(t, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-") < k) return false;
        t += k;
        if (*t) t++;
    }
    return true;
}

static double ms3(float v) { return floor(v * 1000.0 + 0.5) / 1000.0; }

static cJSON *diag_ping(call_t *c, esp_err_t *e) {
    const char *t;
    int count, secs;
    char host[254], text[400];
    if (!accepted(c, e, ag_arg_text(c->r->args, "target", 253, &t, &c->why) && ag_arg_int(c->r->args, "count", 1, 10, 4, &count, &c->why) &&
                        ag_arg_int(c->r->args, "timeoutS", 1, 10, 2, &secs, &c->why))) return NULL;
    if (!accepted(c, e, target_ok(t))) {
        segap_fail(&c->why, *e, "target must be an IPv4 address or a host name");
        return NULL;
    }
    snprintf(host, sizeof host, "%s", t);
    segap_ping_t p = { 0 };
    *e = segap_net_ping(host, NULL, count, secs * 1000, &p, &c->why);
    if (*e != ESP_OK) return NULL;
    double loss = p.sent > 0 ? floor((p.sent - p.received) * 1000.0 / p.sent + 0.5) / 10 : 100;
    bool any = p.received > 0;
    cJSON *o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "sent", p.sent);
    cJSON_AddNumberToObject(o, "received", p.received);
    cJSON_AddNumberToObject(o, "lossPct", loss);
    ag_add_int(o, "rttMinMs", ms3(p.min_ms), any);
    ag_add_int(o, "rttAvgMs", ms3(p.avg_ms), any);
    ag_add_int(o, "rttMaxMs", ms3(p.max_ms), any);
    int n = snprintf(text, sizeof text, "PING %.253s: %d sent, %d received, %.1f%% loss\n", host, p.sent, p.received, loss);
    if (any) snprintf(text + n, sizeof text - n, "min/avg/max = %.3f/%.3f/%.3f ms\n", p.min_ms, p.avg_ms, p.max_ms);
    cJSON_AddStringToObject(o, "output", text);
    return o;
}

static cJSON *node_http(call_t *c, esp_err_t *e) {
    return relay_run(c->r->args, c->left_ms > 1500 ? c->left_ms - 500 : 1000, e, &c->why, &c->details);
}

static cJSON *confirm_arm(call_t *c, esp_err_t *e) { return arms_arm(c->r->args, c->now_ms, e, &c->why); }
static cJSON *confirm_cancel(call_t *c, esp_err_t *e) { return arms_cancel(c->r->args, c->now_ms, e, &c->why); }
static cJSON *image_put(call_t *c, esp_err_t *e) { return blob_put(c->r->args, c->now_ms, e, &c->why, &c->details); }
static cJSON *image_drop(call_t *c, esp_err_t *e) { return blob_drop(c->r->args, e, &c->why); }
static cJSON *usb_pair(call_t *c, esp_err_t *e) { return boards_pair(c->r->args, c->r->timeout_ms, c->left_ms, e, &c->why); }

static uint32_t net_time(const call_t *c) { return c->left_ms > 4000 ? c->left_ms - 2000 : 2000; }
static cJSON *releases(call_t *c, esp_err_t *e) { return release_list(net_time(c), e, &c->why); }
static cJSON *upgrade(call_t *c, esp_err_t *e) { return release_upgrade(ag_json_str(c->r->args, "version"), net_time(c), e, &c->why); }
static cJSON *upgrade_status(call_t *c, esp_err_t *e) { (void)c; (void)e; return release_status(); }

static cJSON *install(call_t *c, esp_err_t *e) {
    if (segap_remote_allowed()) return release_install(c->r->args, e, &c->why);
    *e = segap_fail(&c->why, ESP_ERR_NOT_ALLOWED, "Remote access for tests is switched off on the device's own setup page");
    return NULL;
}
static cJSON *trial_keep(call_t *c, esp_err_t *e) {
    *e = segap_confirm_update();
    if (*e == ESP_OK) return cJSON_CreateObject();
    segap_fail(&c->why, *e, "The firmware could not be confirmed");
    return NULL;
}
static cJSON *trial_back(call_t *c, esp_err_t *e) {
    *e = release_back(&c->why);
    return *e == ESP_OK ? cJSON_CreateObject() : NULL;
}

// ---------------------------------------------------------------- remote access for tests

#define MAX_OUTPUT (64 * 1024)
#define MAX_DUMP 196608

static cJSON *console(call_t *c, esp_err_t *e) {
    const char *line;
    char *out = NULL;
    int ms;
    if (!accepted(c, e, ag_arg_text(c->r->args, "line", 600, &line, &c->why) && ag_arg_int(c->r->args, "timeoutMs", 1000, 30000, 10000, &ms, &c->why))) return NULL;
    bool dangerous = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(c->r->args, "dangerous"));
    if (c->left_ms < (uint32_t)ms) ms = (int)c->left_ms;    // it has waited for its turn: the server won't wait longer for that
    if (ms < 1000) {
        *e = segap_fail(&c->why, ESP_ERR_TIMEOUT, "The board was busy with other requests");
        return NULL;
    }
    if (segap_remote_allowed()) *e = segap_console_run(line, dangerous, (uint32_t)ms, &out, &c->why);
    else *e = segap_fail(&c->why, ESP_ERR_NOT_ALLOWED, "Remote access for tests is switched off on the device's own setup page");
    if (*e != ESP_OK) return NULL;
    size_t n = strlen(out);
    const char *from = out;
    if (n > MAX_OUTPUT && (from = strchr(out + n - MAX_OUTPUT, '\n'))) from++;     // the end of it: of a log that is the newest part
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "output", from ? from : "");
    cJSON_AddBoolToObject(o, "truncated", n > MAX_OUTPUT);
    free(out);
    return o;
}

// The short form, without offset and length, says what crashed: it needs no switch. The dump itself holds the tasks' stacks.
static cJSON *coredump(call_t *c, esp_err_t *e) {
    const cJSON *a = c->r->args;
    segap_crash_t k;
    int at, want;
    if (cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(a, "erase"))) {
        *e = segap_crash_erase();
        if (*e == ESP_OK) return cJSON_CreateObject();
        segap_fail(&c->why, *e, "The stored crash can't be removed");
        return NULL;
    }
    bool data = cJSON_GetObjectItemCaseSensitive(a, "offset") || cJSON_GetObjectItemCaseSensitive(a, "length");
    if (!accepted(c, e, ag_arg_int(a, "offset", 0, 1 << 24, 0, &at, &c->why) && ag_arg_int(a, "length", 1, MAX_DUMP, MAX_DUMP, &want, &c->why))) return NULL;
    if (data && !segap_remote_allowed()) {
        *e = segap_fail(&c->why, ESP_ERR_NOT_ALLOWED, "Remote access for tests is switched off on the device's own setup page");
        return NULL;
    }
    bool any = segap_crash(&k);
    char pc[12] = "";
    if (any) snprintf(pc, sizeof pc, "0x%08lx", (unsigned long)k.pc);
    cJSON *o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "size", any ? k.size : 0);
    ag_add_text(o, "version", any ? k.version : NULL, 40);
    ag_add_text(o, "elfSha", any ? k.sha : NULL, 64);
    ag_add_text(o, "task", any ? k.task : NULL, 40);
    ag_add_text(o, "pc", any ? pc : NULL, 20);
    ag_add_text(o, "reason", any ? k.reason : NULL, 400);
    if (!data || !any || !k.size) return o;
    size_t n = (size_t)want;
    uint8_t *raw = ag_big_alloc(n);
    char *text = ag_big_alloc(4 * ((n + 2) / 3) + 1);
    *e = raw && text ? segap_crash_read((uint32_t)at, raw, &n) : ESP_ERR_NO_MEM;
    if (*e == ESP_OK) {
        ag_b64_encode(raw, n, text);
        cJSON_AddStringToObject(o, "data", text);
    } else {
        segap_fail(&c->why, *e, "The crash dump can't be read");
        cJSON_Delete(o);
        o = NULL;
    }
    if (raw) ag_wipe(raw, (size_t)want);
    free(raw);
    free(text);
    return o;
}

static bool login_text(const char *s, size_t max) {
    for (const char *p = s; *p; p++) if ((unsigned char)*p < 32 || *p == 127) return false;
    return strlen(s) <= max;
}

static cJSON *login_set(call_t *c, esp_err_t *e) {
    const char *serial, *user = ag_json_str(c->r->args, "user");
    const cJSON *pass = cJSON_GetObjectItemCaseSensitive(c->r->args, "pass");
    if (!accepted(c, e, ag_arg_text(c->r->args, "serial", 32, &serial, &c->why))) return NULL;
    if (!accepted(c, e, cJSON_IsString(pass) && login_text(user, 64) && !strchr(user, ':') && login_text(pass->valuestring, 128))) {
        segap_fail(&c->why, *e, cJSON_IsString(pass) ? "user or pass is not valid" : "pass is missing");
        return NULL;
    }
    *e = segap_usb_login_set(serial, *user ? user : "admin", pass->valuestring, &c->why);
    return *e == ESP_OK ? cJSON_CreateObject() : NULL;
}

#define ESP32_OP(name) static cJSON *name(call_t *c, esp_err_t *e) { return esp32_##name(c->r->args, c->left_ms, e, &c->why); }
ESP32_OP(uplink_use) ESP32_OP(uplink_fault) ESP32_OP(port_look) ESP32_OP(survey) ESP32_OP(gps_look) ESP32_OP(usb_apply) ESP32_OP(login_none)
ESP32_OP(files) ESP32_OP(file_read) ESP32_OP(file_delete) ESP32_OP(card_eject) ESP32_OP(card_mount) ESP32_OP(card_format)
ESP32_OP(things_list) ESP32_OP(things_pair) ESP32_OP(things_add) ESP32_OP(things_set) ESP32_OP(things_send) ESP32_OP(things_forget)
ESP32_OP(updates_offer) ESP32_OP(updates_image) ESP32_OP(updates_get) ESP32_OP(updates_check) ESP32_OP(updates_install)

static cJSON *project_op(call_t *c, esp_err_t *e) {
    cJSON *o = cJSON_CreateObject();
    *e = segap_project_op(c->r->op, c->r->args, o, &c->why);
    if (*e == ESP_OK) return o;
    c->unknown = *e == ESP_ERR_NOT_FOUND && !c->why.text[0];
    cJSON_Delete(o);
    return NULL;
}

// ---------------------------------------------------------------- the table

static const struct { const char *op; op_lane_t lane; op_fn fn; } table[] = {
    { "config.get", OP_NOW, config_get }, { "status.get", OP_NOW, status_get }, { "watch.set", OP_NOW, watch_set }, { "logs.get", OP_NOW, logs_get },
    { "config.put", OP_CHANGE, config_put }, { "profile.select", OP_CHANGE, profile_select }, { "network.enable", OP_CHANGE, network_enable },
    { "hotspot.start", OP_CHANGE, hotspot }, { "hotspot.stop", OP_CHANGE, hotspot }, { "rc32.login.set", OP_CHANGE, login_set },
    { "diag.ping", OP_RELAY, diag_ping }, { "node.http", OP_RELAY, node_http },
    { "node.confirm.arm", OP_NOW, confirm_arm }, { "node.confirm.cancel", OP_NOW, confirm_cancel },
    { "node.blob.put", OP_NOW, image_put }, { "node.blob.drop", OP_NOW, image_drop }, { "usb.pair", OP_RELAY, usb_pair },
    { "segapd.releases", OP_RELAY, releases }, { "segapd.upgrade", OP_RELAY, upgrade }, { "segapd.upgrade.status", OP_NOW, upgrade_status },
    { "segapd.install", OP_UPLOAD, install }, { "segapd.confirm", OP_CHANGE, trial_keep }, { "segapd.back", OP_CHANGE, trial_back },
    { "diag.console", OP_RELAY, console }, { "diag.coredump", OP_RELAY, coredump },
    { "uplink.use", OP_NOW, uplink_use }, { "uplink.fault", OP_NOW, uplink_fault }, { "port.look", OP_RELAY, port_look },
    { "radio.survey", OP_RELAY, survey }, { "gps.look", OP_NOW, gps_look }, { "usb.apply", OP_NOW, usb_apply }, { "rc32.login.none", OP_NOW, login_none },
    { "storage.list", OP_RELAY, files }, { "storage.read", OP_RELAY, file_read }, { "storage.delete", OP_RELAY, file_delete },
    { "storage.eject", OP_RELAY, card_eject }, { "storage.mount", OP_RELAY, card_mount }, { "storage.format", OP_RELAY, card_format },
    { "things.list", OP_NOW, things_list }, { "things.pair", OP_NOW, things_pair }, { "things.add", OP_CHANGE, things_add },
    { "things.set", OP_CHANGE, things_set }, { "things.send", OP_CHANGE, things_send }, { "things.forget", OP_CHANGE, things_forget },
    { "updates.offer", OP_NOW, updates_offer }, { "updates.image", OP_UPLOAD, updates_image }, { "updates.get", OP_NOW, updates_get },
    { "updates.check", OP_NOW, updates_check }, { "updates.install", OP_NOW, updates_install },
};

static int find(const char *op) {
    for (size_t i = 0; i < sizeof table / sizeof *table; i++) if (!strcmp(table[i].op, op)) return i;
    return -1;
}

static bool is_project(const char *op) { return !strncmp(op, "app.", 4); }

op_lane_t ops_lane(const request_t *r) {
    int i = find(r->op);
    if (i >= 0 && table[i].fn == node_http && cJSON_IsObject(cJSON_GetObjectItemCaseSensitive(r->args, "bodyBlob"))) return OP_UPLOAD;
    return i >= 0 ? table[i].lane : is_project(r->op) ? OP_CHANGE : OP_NOW;
}

char *ops_refuse(const request_t *r, esp_err_t e, const char *message) { return proto_error(r->id, segap_err_code(e), message, NULL); }

void ops_run(const request_t *r, int64_t now_ms, bool watched, op_result_t *out) {
    int i = find(r->op);
    int64_t left = r->came_ms + r->timeout_ms - now_ms;
    memset(out, 0, sizeof *out);
    out->watch_s = -1;
    call_t c = { .r = r, .now_ms = now_ms, .left_ms = left > 0 ? left : 0, .watched = watched, .out = out };
    esp_err_t e = ESP_OK;
    if (left <= 0) {                // it waited too long for its turn: the server has given up on it
        out->text = ops_refuse(r, ESP_ERR_TIMEOUT, "The board was busy with other requests");
        return;
    }
    op_fn fn = i >= 0 ? table[i].fn : is_project(r->op) ? project_op : NULL;
    cJSON *data = fn ? fn(&c, &e) : NULL;
    if (!fn || c.unknown) {
        char text[120];
        snprintf(text, sizeof text, "This board doesn't know the request '%s'", r->op);
        out->text = proto_error(r->id, "unknown_op", text, NULL);
    } else if (data) out->text = proto_result(r->id, data);
    else out->text = proto_error(r->id, segap_err_code(e == ESP_OK ? ESP_FAIL : e), c.why.text, c.details);
}
