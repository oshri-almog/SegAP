// The radio's chip: its name and what it can do. Plain C, tested on a PC (test/test_radio.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "lane_wire.h"

typedef struct {
    uint8_t id;                 // esp_chip_id_t
    char name[10];              // "ESP32-C61"
    bool usable;                // has Wi-Fi and an SDIO slave: ESP-Hosted's host code is the same for all of these
    bool band5;
} radio_chip_t;

const radio_chip_t *radio_chip(uint32_t id);            // NULL = not known here
void radio_chip_name(uint32_t id, char out[16]);        // "ESP32-C6"; "unknown 0x1F"

#define RADIO_EVENT_INIT 0x22   // ESP_PRIV_EVENT_INIT: the message of its start

// A message the radio sends about itself (ESP-Hosted's esp_priv_event). When it starts it names its chip, and ESP-Hosted stops the
// whole board with an assert if that isn't the chip it was built for. Another usable one is entered as that, so it never sees a
// difference. chip: set to the one the radio named, unchanged when it named none.
// lane: set to our firmware's announcement (radio/lane_wire.h), unchanged when there is none: other firmware.
// false = don't show it to ESP-Hosted: it would assert. The radio then counts as dead.
bool radio_chip_message(uint8_t *msg, size_t len, uint8_t built_for, int *chip, lane_announce_t *lane);
