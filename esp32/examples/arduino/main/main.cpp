// An Arduino sketch with SegAP: SegAP makes the connections, the sketch uses them.
#include <Arduino.h>
#include <HTTPClient.h>
#include "esp_app_desc.h"
#include "freertos/idf_additions.h"
#include "segap.h"
#include "segap/web.h"

static volatile float temperature = 20;

static void telemetry(cJSON *values, void *) { cJSON_AddNumberToObject(values, "temperature", temperature); }

static esp_err_t page(httpd_req_t *r) {
    String html = "<!DOCTYPE html><title>Sensor</title><h1>" + String(temperature, 1) + " &deg;C</h1>";
    httpd_resp_set_type(r, "text/html; charset=utf-8");
    return httpd_resp_send(r, html.c_str(), html.length());
}

void setup() {
    pinMode(LED_BUILTIN, OUTPUT);
}

void loop() {
    temperature = 20 + random(50) / 10.0f;                      // a pretended sensor; for analogRead() see README.md
    digitalWrite(LED_BUILTIN, !digitalRead(LED_BUILTIN));
    if (segap_wait_online(0)) {                                 // instead of WiFi.status()
        HTTPClient http;
        http.begin("http://example.com/");
        printf("example.com answered %d\n", http.GET());
        http.end();
    }
    delay(30000);
}

// Not Arduino's own start: SegAP comes first, because it looks after NVS and new firmware, and the sketch's stack must lie in
// memory from which flash may be written.
static void sketch(void *) {
    for (int i = 0; i < 200 && !segap_httpd(); i++) vTaskDelay(pdMS_TO_TICKS(50));      // SegAP has started everything
    initArduino();
    setup();
    for (;;) loop();
}

extern "C" void app_main() {
    segap_config_t c = SEGAP_CONFIG_DEFAULT();
    c.product = "arduino-sensor";
    c.version = esp_app_get_description()->version;             // PROJECT_VER in ../CMakeLists.txt
    c.flags = SEGAP_FLAG_NO_LED;                                // the sketch uses it
    segap_set_telemetry(telemetry, nullptr);
    httpd_uri_t u = {};
    u.uri = "/sensor";
    u.method = HTTP_GET;
    u.handler = page;
    ESP_ERROR_CHECK(segap_web_register(&u, true));
    ESP_ERROR_CHECK(segap_start(&c));
    xTaskCreatePinnedToCoreWithCaps(sketch, "sketch", 8192, nullptr, 1, nullptr, 1, MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT);
}
