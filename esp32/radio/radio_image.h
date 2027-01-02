// A file with firmware for the radio: this head, filled up with 0xFF to RADIO_IMAGE_AT, then the image as ESP-IDF builds it. Made by
// tools/mkradio.py. The partition "radiofw" holds exactly these bytes. Shared by segap_radio, segap and the PC tests; the server reads the
// same offsets (server/shared/src/segapImage.ts).
#pragma once
#include <stddef.h>
#include <stdint.h>

#define RADIO_MAGIC         "SGRADIO1"      // 8 bytes, without a 0
#define RADIO_IMAGE_AT      4096
#define RADIO_IMAGE_MIN     65536
#define RADIO_IMAGE_MAX     (0x200000 - RADIO_IMAGE_AT)
#define RADIO_BUILD_NONE    0xFFFFFFFFu     // files from before the field: ESP-Hosted's own firmware

typedef struct __attribute__((packed)) {
    char magic[8];
    uint32_t size;              // of the image
    uint32_t chip;              // esp_chip_id_t, the same as in the image: 13 ESP32-C6, 23 ESP32-C5
    uint8_t sha256[32];         // of the image
    char version[20];           // ESP-Hosted's, "2.13.1", and nothing else: firmware 0.3.0 compares this text with what the radio says
    uint32_t build;             // ours (LANE_RADIO_BUILD), 1 to 65535
} radio_image_t;
_Static_assert(sizeof(radio_image_t) == 72 && offsetof(radio_image_t, version) == 48 && offsetof(radio_image_t, build) == 68, "the file's layout");
