#include "proto.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "text.h"

// A capability is announced only when its requests work. "mqtt": the firmware has the MQTT client (esp32.mqtt). "openwrt": the server treats the board as a router. "addressing": the
// configuration keeps the server's block, and a put with the content it has changes nothing (the server repeats it at every hello).
static const char *const caps[] = { "openwrt", "esp32", "config", "hotspot", "watch", "logs", "diag.ping", "uplinks", "usb-boards",
    "rc32", "node.http", "node.sign", "radio.auto24", "node.tunnel", "node.confirm", "usb.pair", "addressing", "diag.coredump", "segapd.trial",
    "net.carriers", "uplink.use", "rc32.login.ask", "usb.apply", "gps", "mqtt" };

static int number_in(const cJSON *o, const char *key, int min, int max, int fallback) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    return cJSON_IsNumber(v) && v->valuedouble >= min && v->valuedouble <= max ? (int)v->valuedouble : fallback;
}

bool proto_welcome(const cJSON *m, welcome_t *w) {
    memset(w, 0, sizeof *w);
    if (strcmp(ag_json_str(m, "t"), "welcome")) return false;
    ag_clip(w->name, ag_json_str(m, "name"), sizeof w->name - 1);
    const cJSON *time = cJSON_GetObjectItemCaseSensitive(m, "time"), *t = cJSON_GetObjectItemCaseSensitive(m, "telemetry");
    if (cJSON_IsNumber(time) && time->valuedouble > 1.6e12 && time->valuedouble < 4e12) w->time_ms = (int64_t)time->valuedouble;
    w->interval_s = number_in(t, "intervalS", 5, 3600, 60);
    w->watch_interval_s = number_in(t, "watchIntervalS", 1, 60, 5);
    w->live_places = !cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(t, "location"));
    const cJSON *f;             // absent: a server from before 0.3
    cJSON_ArrayForEach(f, cJSON_GetObjectItemCaseSensitive(cJSON_GetObjectItemCaseSensitive(m, "server"), "features"))
        if (cJSON_IsString(f) && !strcmp(f->valuestring, "login.ask")) w->answers_logins = true;
    return true;
}

request_t *proto_request(cJSON *m, int64_t now_ms) {
    static const cJSON none = { .type = cJSON_Object };
    const cJSON *id = cJSON_GetObjectItemCaseSensitive(m, "id"), *args = cJSON_GetObjectItemCaseSensitive(m, "args");
    request_t *r = calloc(1, sizeof *r);
    if (r && cJSON_IsString(id) && strlen(id->valuestring) < sizeof r->id) strcpy(r->id, id->valuestring);
    if (!r || !r->id[0]) {
        free(r);
        cJSON_Delete(m);
        return NULL;
    }
    ag_clip(r->op, ag_json_str(m, "op"), sizeof r->op - 1);
    r->msg = m;
    r->args = cJSON_IsObject(args) ? args : &none;
    r->timeout_ms = number_in(m, "timeoutMs", 1, 600000, 15000);
    r->came_ms = now_ms;
    return r;
}

void request_free(request_t *r) {
    if (!r) return;
    cJSON_Delete(r->msg);
    free(r);
}

char *proto_print(cJSON *o) {
    char *s = o ? cJSON_PrintUnformatted(o) : NULL;
    cJSON_Delete(o);
    if (s) ag_utf8_clean(s);
    return s;
}

char *proto_hello(const segap_ident_t *id, const char *model, const char *rev, int64_t time_ms, unsigned can) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "t", "hello");
    cJSON_AddNumberToObject(o, "proto", PROTO_VERSION);
    if (time_ms > 0) cJSON_AddNumberToObject(o, "time", (double)time_ms);
    cJSON *app = cJSON_AddObjectToObject(o, "app");
    char version[21];
    ag_clip(version, id->version, 20);
    cJSON_AddStringToObject(app, "version", version);
    cJSON_AddNumberToObject(app, "code", 0);
    // in here nothing may be null: the server would drop the whole hello
    cJSON *d = cJSON_AddObjectToObject(o, "device");
    cJSON_AddStringToObject(d, "platform", "openwrt");
    ag_add_text_opt(d, "name", id->hostname, 80);
    ag_add_text_opt(d, "model", model, 80);
    ag_add_text_opt(d, "os", id->os, 120);
    cJSON_AddStringToObject(d, "arch", "esp32p4");
    ag_add_text_opt(d, "mac", id->mac_text, 17);
    cJSON *list = cJSON_AddArrayToObject(o, "caps");
    for (size_t i = 0; i < sizeof caps / sizeof *caps; i++) cJSON_AddItemToArray(list, cJSON_CreateString(caps[i]));
    static const struct { unsigned can; const char *cap; } some[] = { { PROTO_CAN_HOLD_IMAGES, "node.blob" }, { PROTO_CAN_UPGRADE, "segapd.upgrade" },
        { PROTO_CAN_REMOTE, "diag.console" }, { PROTO_CAN_REMOTE | PROTO_CAN_HOLD_IMAGES, "segapd.install" }, { PROTO_CAN_5G, "radio.5g" },
        { PROTO_CAN_NETS, "radio.multinet" }, { PROTO_CAN_ROUTES, "ts.routes" }, { PROTO_CAN_CARD, "storage" } };
    for (size_t i = 0; i < sizeof some / sizeof *some; i++) if ((can & some[i].can) == some[i].can) cJSON_AddItemToArray(list, cJSON_CreateString(some[i].cap));
    for (int i = 0; segap_project_cap(i); i++) cJSON_AddItemToArray(list, cJSON_CreateString(segap_project_cap(i)));     // "rtl433"
    ag_add_text(o, "configRev", rev, 128);
    return proto_print(o);
}

static cJSON *answer(const char *id, bool ok) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "t", "res");
    cJSON_AddStringToObject(o, "id", id);
    cJSON_AddBoolToObject(o, "ok", ok);
    return o;
}

char *proto_result(const char *id, cJSON *data) {
    cJSON *o = answer(id, true);
    if (!data) data = cJSON_CreateObject();
    if (!cJSON_AddItemToObject(o, "data", data)) cJSON_Delete(data);
    return proto_print(o);
}

char *proto_error(const char *id, const char *code, const char *message, cJSON *details) {
    cJSON *o = answer(id, false), *e = cJSON_AddObjectToObject(o, "error");
    char text[401];
    cJSON_AddStringToObject(e, "code", code);
    ag_clip(text, message && *message ? message : "The request failed", sizeof text - 1);
    cJSON_AddStringToObject(e, "message", text);
    if (details && !cJSON_AddItemToObject(e, "details", details)) cJSON_Delete(details);
    return proto_print(o);
}

char *proto_event(const char *kind, int64_t time_ms, cJSON *data) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "t", "evt");
    if (time_ms > 0) cJSON_AddNumberToObject(o, "time", (double)time_ms);
    cJSON_AddStringToObject(o, "kind", kind);
    if (!cJSON_AddItemToObject(o, "data", data)) cJSON_Delete(data);
    return proto_print(o);
}

uint32_t proto_backoff_ms(int failures, uint32_t random) {
    uint32_t base = failures < 0 ? 2000 : failures > 7 ? 300000 : 2000u << failures;
    if (base > 300000) base = 300000;
    uint32_t ms = base / 10 * 8 + random % (base / 10 * 4 + 1);
    return ms > 300000 ? 300000 : ms;
}

bool ag_arg_int(const cJSON *args, const char *key, int min, int max, int fallback, int *out, segap_why_t *why) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(args, key);
    if (!v || cJSON_IsNull(v)) {
        *out = fallback;
        if (fallback < min) segap_fail(why, ESP_ERR_INVALID_ARG, "%s is missing", key);
        return fallback >= min;
    }
    if (!cJSON_IsNumber(v) || v->valuedouble != floor(v->valuedouble) || v->valuedouble < min || v->valuedouble > max) {
        segap_fail(why, ESP_ERR_INVALID_ARG, "%s must be a whole number from %d to %d", key, min, max);
        return false;
    }
    *out = (int)v->valuedouble;
    return true;
}

bool ag_arg_text(const cJSON *args, const char *key, size_t max, const char **out, segap_why_t *why) {
    const char *s = ag_json_str(args, key);
    *out = s;
    if (!*s) segap_fail(why, ESP_ERR_INVALID_ARG, "%s is missing", key);
    else if (strlen(s) > max) segap_fail(why, ESP_ERR_INVALID_ARG, "%s is too long", key);
    else return true;
    return false;
}
