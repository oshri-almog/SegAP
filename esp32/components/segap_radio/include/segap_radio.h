// The radio (an ESP32-C6, C5 or C61 with ESP-Hosted on SDIO): its firmware's version, and the update from the partition "radiofw".
#pragma once
#include <stdbool.h>
#include <stdint.h>

typedef enum {
    SEGAP_RADIO_OK,             // the radio answers and has the version this firmware wants (or none is stored)
    SEGAP_RADIO_UPDATED,        // new firmware written: restart the board now
    SEGAP_RADIO_UPDATE_FAILED,  // the radio goes on with what it has
    SEGAP_RADIO_DEAD,           // no answer: the board goes on without Wi-Fi
} segap_radio_result_t;

typedef struct {
    char running[20], stored[20], error[80];
    uint32_t chip;              // esp_chip_id_t the radio named, also on a wrong one. 0 is the ESP32's too
    char chip_name[16];         // "ESP32-C6", "" = it named none
    bool band5;
    uint8_t nets;               // networks it can carry: 1, or 8 with our firmware (0.3.1)
    uint32_t build, stored_build;       // our firmware's number (radio/lane_wire.h); 0 = other firmware, or a file without one
} segap_radio_info_t;

// Call once before esp_wifi_init(), from a task with its stack in internal memory. The link must come up within 20 s. An
// update takes about a minute; it is tried at most three times for the same image. What is stored is loaded when its version or its
// build isn't the running one's.
segap_radio_result_t segap_radio_check(segap_radio_info_t *info);

// Holds a radio that is given up in reset until the board restarts. One that hangs may keep a hotspot on the air that leads
// nowhere, or its interrupt line low: ESP-Hosted's reading task (priority 23) then never sleeps. It counts as dead. From any task.
void segap_radio_hold(void);

// New firmware is being written to it: the board must keep its power. From any task.
bool segap_radio_updating(void);

// For segap_lane. All from any task, and without flash.
typedef enum { SEGAP_RADIO_LIFE_WAITING, SEGAP_RADIO_LIFE_ANSWERS, SEGAP_RADIO_LIFE_DEAD } segap_radio_life_t;
typedef struct {
    segap_radio_life_t life;
    bool partition;             // there is a place for its firmware. False until segap_radio_check() has looked
    segap_radio_info_t info;    // as segap_radio_check() left it
} segap_radio_known_t;
void segap_radio_known(segap_radio_known_t *out);

// What our firmware in the radio announced at its last start. false: it hasn't (yet), it is other firmware, or it is held in reset.
typedef struct { uint8_t version, abilities; uint16_t build, idf; uint32_t starts; } segap_radio_lane_t;     // starts: announcements so far
bool segap_radio_lane(segap_radio_lane_t *out);         // out may be NULL
// fn is called after each announcement, in ESP-Hosted's receiving task: it must not wait.
void segap_radio_on_lane(void (*fn)(void));
