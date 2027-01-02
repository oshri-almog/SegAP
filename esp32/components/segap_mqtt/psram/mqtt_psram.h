// Forced into every source of ESP-IDF's component mqtt (../CMakeLists.txt): esp-mqtt's task gets its stack in PSRAM, which plain
// xTaskCreate() never gives. A task created this way has to end with vTaskDeleteWithCaps(), so vTaskDelete() goes there too: esp-mqtt
// calls it only for its own task.
#pragma once
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/idf_additions.h"

BaseType_t segap_mqtt_task_create(TaskFunction_t fn, const char *name, uint32_t stack, void *arg, UBaseType_t prio, TaskHandle_t *out, BaseType_t core);
void segap_mqtt_task_delete(TaskHandle_t task);

#define xTaskCreate(fn, name, stack, arg, prio, out) segap_mqtt_task_create(fn, name, stack, arg, prio, out, tskNO_AFFINITY)
#define xTaskCreatePinnedToCore(fn, name, stack, arg, prio, out, core) segap_mqtt_task_create(fn, name, stack, arg, prio, out, core)
#define vTaskDelete(task) segap_mqtt_task_delete(task)
