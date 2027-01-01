// Test of the component segap on a board: starts everything, then prints "CORE <what>: pass" or "FAIL" on the console.
// It changes the configuration and one secret of its own, and puts both back.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "freertos/idf_additions.h"
#include "freertos/task.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "segap_int.h"

static volatile int config_events;
static volatile uint32_t config_flags;

static void on_event(const segap_event_info_t *e, void *arg) {
    printf("CORE event %d \"%s\" flags %lu%s\n", e->id, e->id == SEGAP_EVENT_CONFIG ? "revision" : e->text, (unsigned long)e->flags, e->local ? ", local" : "");
    if (e->id == SEGAP_EVENT_CONFIG) { config_flags = e->flags; config_events++; }
}

static void check(const char *what, bool ok) { printf("CORE %s: %s\n", what, ok ? "pass" : "FAIL"); }

static void test_secrets(void) {
    char b[32];
    check("secret set", segap_secret_set("dev.test", "value-1") == ESP_OK);
    check("secret get", segap_secret_get("dev.test", b, sizeof b) == ESP_OK && !strcmp(b, "value-1"));
    check("secret small buffer", segap_secret_get("dev.test", b, 3) == ESP_ERR_INVALID_SIZE && !b[0]);
    check("secret removed", segap_secret_set("dev.test", NULL) == ESP_OK && segap_secret_get("dev.test", b, sizeof b) == ESP_ERR_NOT_FOUND);
}

static esp_err_t set_channel(cJSON *doc, void *arg, segap_why_t *why) {
    cJSON *v = cJSON_CreateNumber(*(int *)arg);
    return cJSON_ReplaceItemInObjectCaseSensitive(doc, "channel", v) ? ESP_OK : segap_fail(why, ESP_FAIL, "no channel");
}

static void test_config(void) {
    segap_cfg_result_t r;
    char rev[SEGAP_REV_SIZE];
    cJSON *doc = segap_cfg_get(rev), *v = cJSON_GetObjectItem(doc, "channel");
    check("config there", doc && v && strlen(rev) == 64);
    if (!doc || !v) return;
    int old = v->valueint, other = old == 1 ? 6 : 1, bad = 99;
    check("same content", segap_cfg_put(doc, rev, SEGAP_BY_SERVER, &r) == ESP_OK && !r.changed && !strcmp(r.rev, rev));
    check("wrong base", segap_cfg_put(doc, "0", SEGAP_BY_SERVER, &r) == ESP_ERR_INVALID_VERSION);
    check("refused", segap_cfg_edit(set_channel, &bad, SEGAP_BY_PAGE, &r) == ESP_ERR_INVALID_ARG && cJSON_GetArraySize(r.problems) == 1 && !strcmp(r.rev, rev));
    cJSON_Delete(r.problems);
    int before = config_events;
    int64_t t = esp_timer_get_time();
    esp_err_t e = segap_cfg_edit(set_channel, &other, SEGAP_BY_SERVER, &r);
    printf("CORE a change took %lld ms\n", (esp_timer_get_time() - t) / 1000);
    check("server change on trial", e == ESP_OK && r.changed && segap_cfg_trial_left() > 100);
    vTaskDelay(pdMS_TO_TICKS(500));
    check("event", config_events == before + 1 && config_flags == SEGAP_CFG_HOTSPOT);
    segap_cfg_confirm();
    vTaskDelay(pdMS_TO_TICKS(1500));
    check("confirmed", segap_cfg_trial_left() == 0);
    e = segap_cfg_edit(set_channel, &old, SEGAP_BY_PAGE, &r);
    check("back", e == ESP_OK && !strcmp(r.rev, rev) && segap_cfg_trial_left() == 0);
    e = segap_cfg_edit(set_channel, &other, SEGAP_BY_SERVER, &r);
    check("second trial, undone after 120 s", e == ESP_OK);
    vTaskDelay(pdMS_TO_TICKS(SEGAP_CFG_TRIAL_S * 1000 + 2500));
    segap_cfg_rev(r.rev);
    check("undone", !strcmp(r.rev, rev));
    cJSON_Delete(doc);
}

static void test_log(void) {
    segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "key tskey-auth-%s and Bearer %s", "secret", "secret");
    ESP_LOGW("library", "a line of a library with tskey-%s", "secret");
    char *t = segap_log_read("app", 2000);
    check("log keeps lines", t && strstr(t, "library: a line of a library") && strstr(t, "usb: key"));
    check("log hides keys", t && !strstr(t, "secret"));
    free(t);
}

static void test_status(void) {
    static const char *const keys[] = { "product", "version", "model", "name", "uptimeS", "timeMs", "online", "uplink", "uplinks", "hotspot", "boards",
        "tailscale", "server", "config", "update", "memory", "warnings" };
    cJSON *s = segap_status_json();
    bool all = s != NULL;
    for (size_t i = 0; i < sizeof keys / sizeof *keys; i++) all = all && cJSON_HasObjectItem(s, keys[i]);
    check("status", all);
    char *t = cJSON_PrintUnformatted(s);
    if (t) printf("CORE status %s\n", t);
    cJSON_free(t);
    cJSON_Delete(s);
}

// In a task with its stack in PSRAM: every call here must work from one.
static void tests(void *arg) {
    vTaskDelay(pdMS_TO_TICKS(20000));
    test_secrets();
    test_log();
    test_status();
    test_config();
    printf("CORE done, stack left %u\n", (unsigned)uxTaskGetStackHighWaterMark(NULL));
    vTaskSuspend(NULL);
}

void app_main(void) {
    segap_config_t c = SEGAP_CONFIG_DEFAULT();
    c.product = "dev-core";
    segap_on_event(on_event, NULL);
    ESP_ERROR_CHECK(segap_start(&c));
    if (xTaskCreateWithCaps(tests, "tests", 8192, NULL, 4, NULL, MALLOC_CAP_SPIRAM) != pdPASS) printf("CORE no memory\n");
}
