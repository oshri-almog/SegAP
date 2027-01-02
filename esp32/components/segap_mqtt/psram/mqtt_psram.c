// Compiled as a part of ESP-IDF's component mqtt (../CMakeLists.txt), see mqtt_psram.h.
#include "mqtt_psram.h"
#include "esp_heap_caps.h"
#undef xTaskCreate
#undef xTaskCreatePinnedToCore
#undef vTaskDelete

BaseType_t segap_mqtt_task_create(TaskFunction_t fn, const char *name, uint32_t stack, void *arg, UBaseType_t prio, TaskHandle_t *out, BaseType_t core) {
    return xTaskCreatePinnedToCoreWithCaps(fn, name, stack, arg, prio, out, core, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
}

void segap_mqtt_task_delete(TaskHandle_t task) { vTaskDeleteWithCaps(task); }
