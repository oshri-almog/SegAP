// Where firmware lies in flash: the first step of writing one for this device, and the place of the radio's file. Tested on a PC with ESP-IDF's
// own code for the OTA data (test/test_fw_slots.c) and with update.c (test/test_update.c).
#pragma once
#include "esp_ota_ops.h"
#include "radio_image.h"

// Makes the running firmware the one that starts and the one to go back to, then opens `to` for writing. Its task needs a
// stack in internal memory.
esp_err_t fw_slots_begin(const esp_partition_t *to, esp_ota_handle_t *handle);
// The other firmware starts next; the caller has asked esp_ota_check_rollback_is_possible() and restarts.
esp_err_t fw_slots_back(void);

// A file for the radio, by its head. chip: this device's radio, "esp32c5" ("" = can't be updated, or hasn't said yet). file: the whole file's size,
// 0 = unknown. text[0] = 0: it fits; else why not, in words for the user.
void fw_radio_problem(const radio_image_t *h, const char *chip, uint32_t file, char text[160]);
// The partition "radiofw". begin removes the old head, write fills in what comes behind it, in order (at: the place in the file, from
// RADIO_IMAGE_AT on), end writes the new head: when the power goes in between there is no file, and the radio keeps what it has.
esp_err_t fw_radio_begin(const esp_partition_t *p);
esp_err_t fw_radio_write(const esp_partition_t *p, uint32_t at, const void *data, size_t n);
esp_err_t fw_radio_end(const esp_partition_t *p, const radio_image_t *h);
