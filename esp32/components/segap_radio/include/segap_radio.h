// The radio (an ESP32-C6 with ESP-Hosted on SDIO): its firmware's version, and the update from the partition "radiofw".
#pragma once
#include <stdbool.h>
#include <stdint.h>

typedef enum {
    SEGAP_RADIO_OK,             // the radio answers and has the version this firmware wants (or none is stored)
    SEGAP_RADIO_UPDATED,        // new firmware written: restart the board now
    SEGAP_RADIO_UPDATE_FAILED,  // the radio goes on with what it has
    SEGAP_RADIO_DEAD,           // no answer: the board goes on without Wi-Fi
} segap_radio_result_t;

typedef struct { char running[20], stored[20], error[80]; } segap_radio_info_t;

// Call once before esp_wifi_init(), from a task with its stack in internal memory. The link must come up within 10 s. An
// update takes about a minute; it is tried at most three times for the same image.
segap_radio_result_t segap_radio_check(segap_radio_info_t *info);

// Holds a radio that is given up in reset until the board restarts. One that hangs may keep a hotspot on the air that leads
// nowhere, or its interrupt line low: ESP-Hosted's reading task (priority 23) then never sleeps. From any task.
void segap_radio_hold(void);

// New firmware is being written to it: the board must keep its power. From any task.
bool segap_radio_updating(void);
