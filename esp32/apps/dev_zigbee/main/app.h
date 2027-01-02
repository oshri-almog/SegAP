// dev_zigbee: who does what. main.c: start and console; wifi.c; zb.c: the Zigbee stack and its devices; zb_radio.c: the radio under it.
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"
#include "segap_int.h"

void wifi_command(int n, char **w);
void wifi_print(void);

void zb_command(int n, char **w);
bool zb_key_pressed(void);          // somebody types: ends a long command

// Before the stack starts: the device at the UART's place, the RCP, the handlers for its failures. From any task with an internal stack
esp_err_t zb_radio_start(segap_why_t *why);
void zb_radio_task(void *stack_task);               // the task that runs the stack; NULL = none
extern volatile bool zb_radio_waits;                // the stack stands still until the radio is back
extern const char *volatile zb_radio_broken;        // why the stack can't go on, NULL = it can. Only a restart of the board helps then
