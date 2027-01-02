// The calls updates/* of API.md: where firmware comes from. POST firmware, a file from the browser, is in web_jobs.c.
#include <string.h>
#include "web_int.h"

esp_err_t web_get_updates(httpd_req_t *r) { return ok(r, segap_updates_json(true)); }

static bool source(const cJSON *j, segap_from_t *from) {
    const char *s = field(j, "source");
    if (!s || (strcmp(s, "github") && strcmp(s, "server"))) return false;
    *from = s[0] == 'g' ? SEGAP_FROM_GITHUB : SEGAP_FROM_SERVER;
    return true;
}

// 202: the rest is told by GET updates
static esp_err_t begun(httpd_req_t *r, esp_err_t e, const segap_why_t *why) { return e == ESP_OK ? reply(r, 202, cJSON_CreateObject()) : why_error(r, e, why); }

esp_err_t web_post_updates_check(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    segap_from_t from;
    bool right = source(j, &from);
    drop(j);
    if (!right) return web_error(r, 400, "invalid", "source must be github or server", NULL);
    segap_why_t why = { 0 };
    esp_err_t e = segap_updates_check(from, &why);
    return begun(r, e, &why);
}

esp_err_t web_post_updates_install(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    segap_updates_pick_t p = { 0 };
    const char *what = field(j, "what"), *version = field(j, "version");
    bool right = source(j, &p.from) && what && (!strcmp(what, "device") || !strcmp(what, "radio")) && (!version || strlen(version) < sizeof p.version);
    if (right) {
        p.what = what[0] == 'r' ? SEGAP_FW_RADIO : SEGAP_FW_DEVICE;
        strlcpy(p.version, version ? version : "", sizeof p.version);
    }
    drop(j);
    if (!right) return web_error(r, 400, "invalid", "source (github or server) and what (device or radio) are required", NULL);
    segap_why_t why = { 0 };
    esp_err_t e = segap_updates_install(&p, &why);
    return begun(r, e, &why);
}

esp_err_t web_post_updates_server(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(j, "on");
    bool right = cJSON_IsBool(v), on = cJSON_IsTrue(v);
    drop(j);
    if (!right) return web_error(r, 400, "invalid", "on must be true or false", NULL);
    esp_err_t e = segap_updates_allow_server(on);
    if (e != ESP_OK) return web_error_from(r, e, "The setting could not be saved", NULL);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_WEB, "firmware from the management server: switched %s on the setup page", on ? "on" : "off");
    return done(r);
}
