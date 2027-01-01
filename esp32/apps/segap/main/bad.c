// Firmware that fails on purpose, to try the way back on a real board (esp32/README.md, "Images for tests"). Only in a build with
// -DSEGAP_BAD=A, B or C; its version ends in -901, -902 or -903.
//   A  crashes 5 s after the start
//   B  a start function never returns
//   C  has internet, but never talks to the management server
#include <stdlib.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "segap_int.h"

esp_err_t __real_segap_web_start(void);
esp_err_t __real_segap_agent_start(void);

static void crash(void *arg) {
    vTaskDelay(pdMS_TO_TICKS(5000));
    abort();
}

esp_err_t __wrap_segap_web_start(void) {
    segap_log(ESP_LOG_ERROR, SEGAP_LOG_CORE, "this firmware is bad on purpose: kind %c", SEGAP_BAD);
    if (SEGAP_BAD == 'A') xTaskCreate(crash, "bad", 4096, NULL, 3, NULL);
    while (SEGAP_BAD == 'B') vTaskDelay(pdMS_TO_TICKS(1000));
    return __real_segap_web_start();
}

esp_err_t __wrap_segap_agent_start(void) { return SEGAP_BAD == 'C' ? ESP_OK : __real_segap_agent_start(); }
