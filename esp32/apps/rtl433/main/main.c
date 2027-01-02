// SegAP with four CC1101: receives 315 and 433.92 MHz and decodes it with rtl_433.
#include "esp_app_desc.h"
#include "segap.h"
#include "segap_rtl433.h"

void app_main(void) {
    segap_config_t c = SEGAP_CONFIG_DEFAULT();
    c.product = "rtl433-p4";
    c.version = esp_app_get_description()->version;     // PROJECT_VER in ../CMakeLists.txt
    segap_set_telemetry(segap_rtl433_telemetry, NULL);
    ESP_ERROR_CHECK(segap_rtl433_start());              // before segap_start(): its page and the radios' interrupts come first
    ESP_ERROR_CHECK(segap_start(&c));
}
