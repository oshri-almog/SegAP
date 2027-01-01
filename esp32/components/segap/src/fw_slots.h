// The first step of writing a firmware. Tested on a PC with ESP-IDF's own code for the OTA data (test/test_fw_slots.c).
#pragma once
#include "esp_ota_ops.h"

// Makes the running firmware the one that starts and the one to go back to, then opens `to` for writing. Its task needs a
// stack in internal memory.
esp_err_t fw_slots_begin(const esp_partition_t *to, esp_ota_handle_t *handle);
// The other firmware starts next; the caller has asked esp_ota_check_rollback_is_possible() and restarts.
esp_err_t fw_slots_back(void);
