// The configuration as a whole, its trial, quick changes, uplinks and channels. API.md. Every change of the page that can cut it off goes on
// trial (SEGAP_BY_PAGE_TRIAL; the store decides by what it touches).
#include <stdio.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "mbedtls/platform_util.h"
#include "web_int.h"

// ---------------------------------------------------------------- answers

void web_cfg_why(esp_err_t e, char *out, size_t size) {
    unsigned left = (unsigned)segap_cfg_trial_left();
    if (e == ESP_ERR_INVALID_VERSION) snprintf(out, size, "The settings were changed meanwhile. Load them again and repeat your change.");
    else if (e == ESP_ERR_INVALID_STATE && left && segap_cfg_trial_by() == SEGAP_BY_SERVER) {
        snprintf(out, size, "The management server is changing the settings: try again in %u s", left);
    } else if (e == ESP_ERR_INVALID_STATE) snprintf(out, size, "The settings are being changed right now. Try again in a moment.");
    else if (e == ESP_ERR_NO_MEM) snprintf(out, size, "Not enough memory");
    else snprintf(out, size, "The settings could not be saved");
}

esp_err_t web_cfg_answer(httpd_req_t *r, esp_err_t e, segap_cfg_result_t *res) {
    if (e == ESP_OK) {
        cJSON_Delete(res->problems);
        cJSON *j = cJSON_CreateObject();
        cJSON_AddStringToObject(j, "rev", res->rev);
        cJSON_AddBoolToObject(j, "changed", res->changed);
        cJSON_AddNumberToObject(j, "trialS", segap_cfg_trial_left());
        return ok(r, j);
    }
    char text[200];
    const char *first = cJSON_GetStringValue(cJSON_GetArrayItem(res->problems, 0));
    if (first) strlcpy(text, first, sizeof text); else web_cfg_why(e, text, sizeof text);
    return web_error_from(r, e, text, res->problems);
}

// ---------------------------------------------------------------- the whole document

#define CONFIG_MAX (65536 + 256)        // the store's limit, and what stands around it
#define CONFIG_DEPTH 17                 // the store's 16, one around it

esp_err_t web_get_config(httpd_req_t *r) {
    char rev[SEGAP_REV_SIZE];
    cJSON *doc = segap_cfg_stored(rev), *j = doc ? cJSON_CreateObject() : NULL;
    if (!j) { drop(doc); return web_json(r, NULL); }
    segap_cfg_mask(doc);
    cJSON_AddStringToObject(j, "rev", rev);
    cJSON_AddItemToObject(j, "config", doc);
    return ok(r, j);
}

esp_err_t web_put_config(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = web_body(r, CONFIG_MAX, CONFIG_DEPTH, &sent);
    if (!j) return sent;
    const cJSON *doc = cJSON_GetObjectItemCaseSensitive(j, "config");
    const char *base = field(j, "baseRev");
    if (!cJSON_IsObject(doc) || !base || !base[0]) sent = web_error(r, 400, "invalid", "config and baseRev (the revision it was made from) are required", NULL);
    else {
        segap_cfg_result_t res = { 0 };
        esp_err_t e = segap_cfg_put(doc, base, SEGAP_BY_PAGE_TRIAL, &res);
        sent = web_cfg_answer(r, e, &res);
    }
    drop(j);
    return sent;
}

esp_err_t web_post_keep(httpd_req_t *r) {
    esp_err_t e = segap_cfg_keep();
    if (e == ESP_ERR_INVALID_STATE) return web_error(r, 409, "busy", "Not everything has followed the change yet. Wait until the list above is done.", NULL);
    return e == ESP_OK ? done(r) : web_error_from(r, e, "The settings could not be kept", NULL);
}

esp_err_t web_post_revert(httpd_req_t *r) {
    segap_cfg_undo("taken back on the setup page");
    return done(r);
}

// ---------------------------------------------------------------- quick changes

esp_err_t web_post_profile(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    const char *id = field(j, "id");
    if (!id || !id[0]) sent = web_error(r, 400, "invalid", "Choose a hotspot profile", NULL);
    else {
        segap_cfg_result_t res = { 0 };
        esp_err_t e = segap_cfg_select_profile(id, SEGAP_BY_PAGE_TRIAL, &res);
        sent = web_cfg_answer(r, e, &res);
    }
    drop(j);
    return sent;
}

esp_err_t web_post_network(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    const char *id = field(j, "id");
    const cJSON *on = cJSON_GetObjectItemCaseSensitive(j, "on");
    if (!id || !id[0] || !cJSON_IsBool(on)) sent = web_error(r, 400, "invalid", "id and on (true or false) are required", NULL);
    else {
        segap_cfg_result_t res = { 0 };
        esp_err_t e = segap_cfg_enable_network(id, cJSON_IsTrue(on), SEGAP_BY_PAGE_TRIAL, &res);
        sent = web_cfg_answer(r, e, &res);
    }
    drop(j);
    return sent;
}

// The page is plain HTTP: on an uplink's network somebody in between could read it.
esp_err_t web_post_network_password(httpd_req_t *r) {
    esp_err_t sent;
    if (!web_client_inside(r)) return web_error(r, 403, "forbidden", "Only from this device's own networks or over Tailscale", NULL);
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    const char *id = field(j, "id");
    if (!id) sent = web_error(r, 400, "invalid", "Choose a network", NULL);
    else if (web_check_pass(r, field(j, "pagePassword"), &sent) == ESP_OK) {
        cJSON *doc = segap_cfg_stored(NULL), *a = NULL;
        const cJSON *g;
        cJSON_ArrayForEach(g, cJSON_GetObjectItemCaseSensitive(doc, "groups")) {
            const char *own = field(g, "id"), *password = field(g, "password");
            if (a || !own || strcmp(own, id)) continue;
            a = cJSON_CreateObject();
            cJSON_AddStringToObject(a, "password", password ? password : "");
        }
        bool found = a;
        char *text = a ? cJSON_PrintUnformatted(a) : NULL;
        drop(a);
        if (!doc || (found && !text)) sent = web_error(r, 503, "unavailable", "Not enough memory", NULL);
        else if (!found) sent = web_error(r, 404, "unavailable", "This network no longer exists", NULL);
        else {
            web_head(r, 200);
            httpd_resp_set_type(r, HTTPD_TYPE_JSON);
            sent = httpd_resp_sendstr(r, text);
            mbedtls_platform_zeroize(text, strlen(text));
        }
        cJSON_free(text);
        drop(doc);
    }
    drop(j);
    return sent;
}

static esp_err_t set_hotspot(httpd_req_t *r, const cJSON *args) {
    static const char *const words[] = { "STOPPED", "STARTING", "RUNNING", "FAILED" };     // as in the status
    bool on = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(args, "on"));
    segap_why_t why = { 0 };
    esp_err_t e = segap_net_hotspot_set(on, 15000, &why);
    segap_log(e == ESP_OK ? ESP_LOG_INFO : ESP_LOG_WARN, SEGAP_LOG_WEB, "%s the hotspots from the setup page: %s", on ? "starting" : "stopping",
              e == ESP_OK ? "done" : why.text[0] ? why.text : "failed");
    if (e != ESP_OK) return why_error(r, e, &why);
    segap_hotspot_t h = { 0 };
    segap_net_hotspot(&h);
    cJSON *j = cJSON_CreateObject();
    cJSON_AddStringToObject(j, "state", (size_t)h.state < 4 ? words[h.state] : "");
    return ok(r, j);
}

esp_err_t web_post_hotspot_state(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    if (cJSON_IsBool(cJSON_GetObjectItemCaseSensitive(j, "on"))) return web_later(r, set_hotspot, j);
    drop(j);
    return web_error(r, 400, "invalid", "on must be true or false", NULL);
}

// ---------------------------------------------------------------- uplinks

// The same list as in the status: made in one place
esp_err_t web_get_uplinks(httpd_req_t *r) {
    cJSON *s = segap_status_json(), *list = cJSON_DetachItemFromObjectCaseSensitive(s, "uplinks"), *j = list ? cJSON_CreateObject() : NULL;
    const cJSON *u;
    const char *pinned = NULL;
    cJSON_Delete(s);
    if (!j) { cJSON_Delete(list); return web_json(r, NULL); }
    cJSON_ArrayForEach(u, list) if (cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(u, "pinned"))) pinned = field(u, "name");
    if (pinned) cJSON_AddStringToObject(j, "pinned", pinned); else cJSON_AddNullToObject(j, "pinned");
    cJSON_AddItemToObject(j, "uplinks", list);
    return ok(r, j);
}

esp_err_t web_post_uplink_use(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    segap_why_t why = { 0 };
    const char *name = field(j, "name");
    esp_err_t e = !name || (strcmp(name, "auto") && !web_uplink_ok(name)) ? segap_fail(&why, ESP_ERR_INVALID_ARG, "Choose an uplink, or auto")
                                                                         : segap_net_uplink_use(name, &why);
    if (e == ESP_OK) segap_log(ESP_LOG_INFO, SEGAP_LOG_WEB, "use now: %s", name);
    drop(j);
    return e == ESP_OK ? done(r) : why_error(r, e, &why);
}

// ---------------------------------------------------------------- channels

#define CHANNELS 40
static struct { job_state_t state; segap_why_t why; size_t n; segap_channel_t *list; } survey[2];      // 2.4 and 5 GHz

static void do_survey(int band5) {
    segap_why_t why = { 0 };
    size_t n = CHANNELS;
    segap_channel_t *list = heap_caps_calloc(CHANNELS, sizeof *list, MALLOC_CAP_SPIRAM), *old = list;
    esp_err_t e = list ? segap_net_survey(band5, list, &n, &why) : ESP_ERR_NO_MEM;
    web_take();
    survey[band5].why = why;
    survey[band5].state = e == ESP_OK ? JOB_DONE : JOB_FAILED;
    if (e == ESP_OK) {
        old = survey[band5].list;
        survey[band5].list = list;
        survey[band5].n = n < CHANNELS ? n : CHANNELS;
    }
    web_give();
    free(old);
}

static void add_survey(cJSON *j, bool band5) {
    cJSON *s = cJSON_AddObjectToObject(j, "survey");
    web_take();
    cJSON_AddStringToObject(s, "state", web_job_words[survey[band5].state]);
    if (survey[band5].state == JOB_FAILED) cJSON_AddStringToObject(s, "error", survey[band5].why.text[0] ? survey[band5].why.text : "The channels could not be measured");
    cJSON *list = cJSON_AddArrayToObject(s, "channels");
    for (size_t i = 0; i < survey[band5].n; i++) {
        const segap_channel_t *c = &survey[band5].list[i];
        cJSON *x = cJSON_CreateObject();
        cJSON_AddNumberToObject(x, "channel", c->channel);
        cJSON_AddNumberToObject(x, "networks", c->networks);
        if (c->networks) cJSON_AddNumberToObject(x, "strongest", c->strongest); else cJSON_AddNullToObject(x, "strongest");
        cJSON_AddBoolToObject(x, "best", c->best);
        cJSON_AddItemToArray(list, x);
    }
    web_give();
}

// 0 = 2.4 GHz, 1 = 5 GHz, -1 = neither
static int band_of(const char *word) { return !word ? -1 : !strcmp(word, "2g") ? 0 : !strcmp(word, "5g") ? 1 : -1; }

esp_err_t web_get_channels(httpd_req_t *r) {
    char word[4];
    uint8_t list[CHANNELS];
    int band = web_query(r, "band", word, sizeof word) ? band_of(word[0] ? word : "2g") : -1;
    if (band < 0) return web_error(r, 400, "invalid", "band must be 2g or 5g", NULL);
    size_t n = segap_net_channels(band, list, CHANNELS);
    cJSON *j = cJSON_CreateObject(), *a = cJSON_AddArrayToObject(j, "channels");
    for (size_t i = 0; i < n && i < CHANNELS; i++) cJSON_AddItemToArray(a, cJSON_CreateNumber(list[i]));
    add_survey(j, band);
    return ok(r, j);
}

esp_err_t web_post_survey(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    int band = band_of(field(j, "band"));
    drop(j);
    if (band < 0) return web_error(r, 400, "invalid", "band must be 2g or 5g", NULL);
    web_take();
    bool start = survey[band].state != JOB_RUNNING;
    survey[band].state = JOB_RUNNING;
    web_give();
    if (start && web_soon(do_survey, band) != ESP_OK) return web_error(r, 500, "failed", "The channels could not be measured", NULL);
    j = cJSON_CreateObject();
    cJSON_AddStringToObject(j, "state", "running");
    return reply(r, 202, j);
}
