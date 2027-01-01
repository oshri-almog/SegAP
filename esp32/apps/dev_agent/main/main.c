// SegAP as a finished firmware: a board that does nothing but connect.
#include "esp_log.h"
#include "segap.h"

static void on_event(const segap_event_info_t *e, void *arg) {
    if (e->id == SEGAP_EVENT_ONLINE) ESP_LOGI("app", "online through %s", e->text);
    if (e->id == SEGAP_EVENT_OFFLINE) ESP_LOGI("app", "offline");
}

void app_main(void) {
    segap_config_t c = SEGAP_CONFIG_DEFAULT();
    c.product = "segap-p4";
    c.version = "0.1.0-1";
    segap_on_event(on_event, NULL);
    ESP_ERROR_CHECK(segap_start(&c));
}
