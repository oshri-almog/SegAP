// A sensor with SegAP: a value in the server's telemetry, a request from the server, a page on the board's web server.
#include <stdatomic.h>
#include <stdio.h>
#include "esp_app_desc.h"
#include "esp_log.h"
#include "esp_random.h"
#include "segap.h"
#include "segap/web.h"

static atomic_int tenths = 200;             // the measured value: 20.0 degrees

static void measure(void *arg) {            // a pretended sensor: read yours here
    for (;; vTaskDelay(pdMS_TO_TICKS(1000))) {
        int v = tenths + (int)(esp_random() % 5) - 2;
        tenths = v < 150 ? 150 : v > 300 ? 300 : v;
    }
}

// "project": { "temperature": 20.1 } in every telemetry message
static void telemetry(cJSON *values, void *arg) { cJSON_AddNumberToObject(values, "temperature", tenths / 10.0); }

// The server sends { "op": "app.hello", "args": { "name": "Ada" } } and gets { "text": "Hello Ada" }
static esp_err_t hello(const cJSON *args, cJSON *answer, segap_why_t *why, void *arg) {
    const char *name = cJSON_GetStringValue(cJSON_GetObjectItem(args, "name"));
    if (!name || strlen(name) > 40) {
        strcpy(why->text, "name must be a text of at most 40 characters");
        return ESP_ERR_INVALID_ARG;
    }
    char text[64];
    snprintf(text, sizeof text, "Hello %s", name);
    cJSON_AddStringToObject(answer, "text", text);
    return ESP_OK;
}

static esp_err_t page(httpd_req_t *r) {     // http://<board>/sensor, only after the login on the setup page
    char html[200];
    snprintf(html, sizeof html, "<!DOCTYPE html><title>Sensor</title><h1>%.1f &deg;C</h1><p><a href=\"/\">Setup</a></p>", tenths / 10.0);
    httpd_resp_set_type(r, "text/html; charset=utf-8");
    return httpd_resp_sendstr(r, html);
}

static void on_event(const segap_event_info_t *e, void *arg) {
    if (e->id == SEGAP_EVENT_ONLINE) ESP_LOGI("sensor", "online through %s", e->text);
    if (e->id == SEGAP_EVENT_SERVER_CONNECTED) ESP_LOGI("sensor", "connected to %s", e->text);
}

void app_main(void) {
    segap_config_t c = SEGAP_CONFIG_DEFAULT();
    c.product = "sensor";
    c.version = esp_app_get_description()->version;         // PROJECT_VER in ../CMakeLists.txt
    segap_on_event(on_event, NULL);
    segap_set_telemetry(telemetry, NULL);
    ESP_ERROR_CHECK(segap_register_op("app.hello", hello, NULL));
    ESP_ERROR_CHECK(segap_web_register(&(httpd_uri_t){ .uri = "/sensor", .method = HTTP_GET, .handler = page }, true));
    ESP_ERROR_CHECK(segap_start(&c));                       // returns at once, everything else goes on by itself
    xTaskCreate(measure, "measure", 3072, NULL, 3, NULL);
}
