// Between the files of the component segap only.
#pragma once
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "segap_int.h"

// Creates a task. internal: its stack may touch flash; it lies in memory that DMA reaches too, never in the SPM.
esp_err_t core_task(TaskFunction_t fn, const char *name, uint32_t stack, void *arg, int prio, bool internal, TaskHandle_t *out);
void *core_psram(size_t n);                             // from PSRAM, else from internal memory. free() it
int64_t core_ms(void);                                  // since the start

esp_err_t core_flash_start(void);                       // task sg_flash, NVS
bool core_reset_asked(void);                            // segap_factory_reset() before the last restart
esp_err_t core_reset_ask(void);
void core_reset_done(void);                             // removes everything SegAP keeps in NVS, this mark last
esp_err_t core_events_start(void);                      // task sg_event
bool core_online(void);
bool core_connected(void);                              // to the management server

esp_err_t segap_cfg_start(const char *hotspot_name);    // loads the newest good copy, undoes an open trial, or makes a new board's config
void segap_cfg_tick(void);                              // every second: writes a confirmation, ends a trial
bool core_cfg_write_ok(void);                           // false: the last change could not be written
void core_cfg_remove(void);                             // deletes both files; before segap_cfg_start only

esp_err_t segap_log_start(void);
void core_console_print(const char *text);              // to the console only, never into the log
esp_err_t segap_console_start(void);

void segap_update_start(void);
void segap_update_tick(void);                           // every second: confirms a new firmware or gives it up
