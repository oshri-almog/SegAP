// Between the files of the component segap only.
#pragma once
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "guard_rules.h"
#include "segap_int.h"

// Creates a task. internal: its stack may touch flash; it lies in memory that DMA reaches too, never in the SPM.
esp_err_t core_task(TaskFunction_t fn, const char *name, uint32_t stack, void *arg, int prio, bool internal, TaskHandle_t *out);
void *core_psram(size_t n);                             // from PSRAM, else from internal memory. free() it
int64_t core_ms(void);                                  // since the start

// flash.c
esp_err_t core_flash_start(void);                       // task sg_flash, NVS
esp_err_t core_flash_try(esp_err_t (*fn)(void), uint32_t timeout_ms);      // as segap_flash_run, but doesn't wait longer. Only before a restart
bool core_reset_asked(void);                            // segap_factory_reset() before the last restart
esp_err_t core_reset_ask(void);
void core_reset_done(void);                             // removes everything SegAP keeps in NVS, this mark last

// events.c
esp_err_t core_events_start(void);                      // task sg_event
bool core_online(void);
bool core_connected(void);                              // to the management server

// config.c
esp_err_t segap_cfg_start(const char *hotspot_name);    // loads the newest good copy, undoes an open trial, or makes a new board's config
void segap_cfg_tick(void);                              // every second: writes a confirmation, ends a trial
void core_warn_config(cJSON *list);                     // for segap_warnings(): what it asks for in vain, why the last change was taken back
bool core_cfg_write_ok(void);                           // false: the last change could not be written
void core_cfg_remove(void);                             // deletes both files; before segap_cfg_start only

// log.c
esp_err_t segap_log_start(void);
void core_log_files(void);                              // once /sg is there: the log that a planned restart has saved
void core_log_save(void);                               // before a planned restart; at most 3 s
void core_log_forget(void);                             // a new board: in RTC memory and /sg
void core_console_print(const char *text);              // to the console only, never into the log
esp_err_t segap_console_start(void);

// update.c
void segap_update_start(void);
void segap_update_tick(void);                           // every second: confirms a new firmware or gives it up
bool core_update_busy(void);                            // one is being written, or runs on trial

// bootguard.c: the record over restarts, safe mode
void core_guard_start(void);                            // in the task segap, first of all. Another firmware may run afterwards
void core_guard_flash(void);                            // NVS is there
void core_guard_step(const char *part);                 // it starts now; NULL = all have started
void core_guard_doing(char part[24]);
void core_guard_second(void);                           // once a second, from the timer
void core_guard_tick(void);                             // once a second, in the task segap: writes the copy, looks after server and uplinks
void core_guard_confirmed(void);                        // the running firmware
void core_guard_note(const char *why, guard_by_t by);   // the restart that comes now; why NULL = as it stands. Waits for nobody
void core_guard_mode(int mode);                         // from the next start on: 0 normal, 1, 2
void core_guard_forget(void);                           // a new board
void core_guard_no_crash(void);                         // forgets the last one
void core_guard_get(guard_rec_t *out);
const char *core_guard_image(void);                     // the running firmware's ELF SHA-256, 16 hex digits

// supervisor.c: the timer that goes on when a task hangs
esp_err_t core_supervisor_start(void);                  // the first line of segap_start()
void core_supervisor_more(uint32_t seconds);            // the start may take that much longer
void core_supervisor_started(void);                     // everything has started: from here on tasks are watched
void core_supervisor_trial(uint32_t end_s);             // restart that long after the start, 0 = no more
void core_restart_now(const char *why, guard_by_t by) __attribute__((noreturn));   // segap_restart_now() is one by GUARD_BY_FAULT
bool core_supervisor_test(const char *task);            // "crash hang-<task>": stops it for good. False: no such task
size_t core_supervisor_text(char *out, size_t size);    // what is watched and since when it is silent

// main_port.c
void core_usb_reset(void);                              // both controllers, from any context
esp_err_t core_main_port_start(void);

// coredump.c
void core_crash_start(void);                            // after core_guard_flash(): what is stored

// console.c
void core_remote_start(bool after_reset);               // reads the switch; a device that was reset has it off
void core_usage(const char *command);
void core_cmd_net(int n, char **w);                     // console_look.c
void core_cmd_plan(int n, char **w);
void core_cmd_ts(int n, char **w);
void core_cmd_uplink(int n, char **w);
void core_cmd_ports(int n, char **w);
void core_cmd_survey(int n, char **w);
void core_cmd_usb(int n, char **w);
void core_cmd_settings(int n, char **w);
void core_cmd_pins(int n, char **w);
void core_cmd_card(int n, char **w);
void core_cmd_radio(int n, char **w);
void core_cmd_things(int n, char **w);
void core_cmd_update(int n, char **w);
bool core_other_end(const char *text, size_t n);        // writes there when the console has moved (segap_console_io). False: it hasn't
