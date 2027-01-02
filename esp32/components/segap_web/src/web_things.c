// The calls things/* and radio/* of API.md: sensors and switches around this device, and the link to the radio's own firmware.
#include <stdio.h>
#include <string.h>
#include "web_int.h"

esp_err_t web_get_things(httpd_req_t *r) { return ok(r, segap_things_json(128, true)); }

static esp_err_t things_do(httpd_req_t *r, const char *what, const cJSON *args) {
    segap_why_t why = { 0 };
    esp_err_t e = segap_things_do(what, args, false, &why);
    return e == ESP_OK ? done(r) : why_error(r, e, &why);
}

static esp_err_t send_later(httpd_req_t *r, const cJSON *args) { return things_do(r, "send", args); }

// things/<what>: segap_things checks what is in it. A key comes in and never goes out again: drop() wipes it.
esp_err_t web_post_things(httpd_req_t *r) {
    const char *path = r->uri + strlen(WEB_API "things/");
    char what[8];
    snprintf(what, sizeof what, "%.*s", (int)web_path_len(path), path);
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    if (!strcmp(what, "send")) return web_later(r, send_later, j);      // waits until it has arrived
    sent = things_do(r, what, j);
    drop(j);
    return sent;
}

// ---------------------------------------------------------------- the radio

static void number(cJSON *o, const char *key, bool known, double n) {
    if (known) cJSON_AddNumberToObject(o, key, n); else cJSON_AddNullToObject(o, key);
}

// What the status says about the radio, and what its own firmware tells over the lane
esp_err_t web_get_radio(httpd_req_t *r) {
    static const char *const words[] = { "OFF", "NO_RADIO", "WAITING", "OLD", "UP", "SILENT" };
    segap_lane_status_t l;
    segap_lane_status(&l);
    cJSON *status = segap_status_json(), *j = cJSON_DetachItemFromObjectCaseSensitive(status, "radio");
    cJSON_Delete(status);
    cJSON *x = cJSON_AddObjectToObject(j, "lane");
    cJSON_AddStringToObject(x, "state", (size_t)l.state < sizeof words / sizeof *words ? words[l.state] : "OFF");
    cJSON_AddNumberToObject(x, "version", l.version);
    cJSON_AddNumberToObject(x, "starts", l.starts);
    cJSON_AddNumberToObject(x, "sent", l.sent);
    cJSON_AddNumberToObject(x, "received", l.received);
    cJSON_AddNumberToObject(x, "lostOut", l.lost_out);
    cJSON_AddNumberToObject(x, "lostIn", l.lost_in);
    cJSON_AddNumberToObject(x, "echoUs", l.echo_us);
    if (l.known) {
        x = cJSON_AddObjectToObject(j, "memory");
        cJSON_AddNumberToObject(x, "free", l.heap_free);
        cJSON_AddNumberToObject(x, "lowest", l.heap_lowest);
        cJSON_AddNumberToObject(x, "block", l.heap_block);
    } else cJSON_AddNullToObject(j, "memory");
    number(j, "channel", l.known, l.wifi_channel);
    number(j, "uptimeS", l.known, l.uptime_s);
    return ok(r, j);
}

static esp_err_t echo_later(httpd_req_t *r, const cJSON *args) {
    const cJSON *bytes = cJSON_GetObjectItemCaseSensitive(args, "bytes"), *count = cJSON_GetObjectItemCaseSensitive(args, "count");
    segap_lane_echo_t t = { 0 };
    segap_why_t why = { 0 };
    esp_err_t e = segap_lane_echo(bytes ? (uint32_t)bytes->valueint : 50, count ? (uint32_t)count->valueint : 100, &t, &why);
    if (e != ESP_OK) return why_error(r, e, &why);
    cJSON *j = cJSON_CreateObject();
    cJSON_AddNumberToObject(j, "sent", t.sent);
    cJSON_AddNumberToObject(j, "received", t.received);
    cJSON_AddNumberToObject(j, "damaged", t.damaged);
    cJSON_AddNumberToObject(j, "minUs", t.min_us);
    cJSON_AddNumberToObject(j, "avgUs", t.avg_us);
    cJSON_AddNumberToObject(j, "maxUs", t.max_us);
    return ok(r, j);
}

static bool in_range(const cJSON *v, int max) { return !v || (cJSON_IsNumber(v) && v->valuedouble >= 1 && v->valuedouble <= max); }

esp_err_t web_post_radio_echo(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    if (in_range(cJSON_GetObjectItemCaseSensitive(j, "bytes"), 1500) && in_range(cJSON_GetObjectItemCaseSensitive(j, "count"), 200)) return web_later(r, echo_later, j);
    drop(j);
    return web_error(r, 400, "invalid", "bytes must be 1-1500 and count 1-200", NULL);
}
