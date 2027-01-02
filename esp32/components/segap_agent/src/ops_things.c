// The server's requests things.* (sensors and switches around this device) and updates.* (firmware): thin calls of segap/things.h,
// segap/update.h and updater.h, which check the arguments and who may do what. Tested on a PC (test/test_agent.c).
#include <string.h>
#include "ops_esp32.h"
#include "text.h"
#include "updater.h"

static cJSON *done(esp_err_t e) { return e == ESP_OK ? cJSON_CreateObject() : NULL; }

// ---------------------------------------------------------------- sensors and switches

cJSON *esp32_things_list(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)args; (void)left_ms;
    cJSON *o = tel_things(SEGAP_THINGS, true);
    if (!o) *e = segap_fail(why, ESP_ERR_NO_MEM, "The list of devices can't be read");
    return o;
}

#define THINGS_OP(name) cJSON *esp32_things_##name(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) { \
    (void)left_ms; return done(*e = segap_things_do(#name, args, true, why)); }
THINGS_OP(pair) THINGS_OP(add) THINGS_OP(set) THINGS_OP(send) THINGS_OP(forget)

// ---------------------------------------------------------------- firmware

cJSON *esp32_updates_offer(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) { (void)left_ms; return updater_offer(args, e, why); }
cJSON *esp32_updates_image(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) { (void)left_ms; return updater_image(args, e, why); }

cJSON *esp32_updates_get(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)args; (void)left_ms;
    cJSON *o = segap_updates_json(true);
    if (!o) *e = segap_fail(why, ESP_ERR_NO_MEM, "The state of the updates can't be read");
    return o;
}

static bool source_arg(const cJSON *args, segap_from_t *from, segap_why_t *why) {
    const char *s = ag_json_str(args, "source");
    *from = !strcmp(s, "github") ? SEGAP_FROM_GITHUB : SEGAP_FROM_SERVER;
    return *from == SEGAP_FROM_GITHUB || !strcmp(s, "server") || segap_fail(why, ESP_ERR_INVALID_ARG, "source must be github or server") == ESP_OK;
}

cJSON *esp32_updates_check(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)left_ms;
    segap_from_t from;
    return done(*e = source_arg(args, &from, why) ? segap_updates_check(from, why) : ESP_ERR_INVALID_ARG);
}

cJSON *esp32_updates_install(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why) {
    (void)left_ms;
    segap_updates_pick_t p = { .by_server = true };
    const char *what = ag_json_str(args, "what");
    const cJSON *version = cJSON_GetObjectItemCaseSensitive(args, "version");
    *e = ESP_ERR_INVALID_ARG;
    if (!source_arg(args, &p.from, why)) return NULL;
    if (strcmp(what, "device") && strcmp(what, "radio")) {
        segap_fail(why, *e, "what must be device or radio");
        return NULL;
    }
    p.what = *what == 'r' ? SEGAP_FW_RADIO : SEGAP_FW_DEVICE;
    if (version && !cJSON_IsNull(version)) {        // anything odd must not become "the newest"
        if (p.what == SEGAP_FW_RADIO || !cJSON_IsString(version) || strlen(version->valuestring) >= sizeof p.version) {
            segap_fail(why, *e, p.what == SEGAP_FW_RADIO ? "version is only for the device's own firmware" : "version must look like 0.4.1-1");
            return NULL;
        }
        strcpy(p.version, version->valuestring);
    }
    return done(*e = segap_updates_install(&p, why));
}
