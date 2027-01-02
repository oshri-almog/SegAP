#include "fw_slots.h"
#include <stdio.h>
#include <string.h>
#include "esp_flash_partitions.h"

// Removes the entry that starts the firmware in `slot`.
static esp_err_t forget(int slot) {
    const esp_partition_t *p = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_OTA, NULL);
    if (!p) return ESP_ERR_NOT_FOUND;
    for (int i = 0; i < 2; i++) {           // each entry has a sector of its own
        esp_ota_select_entry_t s;
        esp_err_t e = esp_partition_read(p, i * p->erase_size, &s, sizeof s);
        if (e == ESP_OK && s.ota_seq != UINT32_MAX && (int)((s.ota_seq - 1) % esp_ota_get_app_partition_count()) == slot)
            e = esp_partition_erase_range(p, i * p->erase_size, p->erase_size);
        if (e != ESP_OK) return e;
    }
    return ESP_OK;
}

// An image that was written before, but never started, is overwritten now: the next start must not look for it. Not with
// esp_ota_set_boot_partition(running): that replaces the running firmware's proven entry by a new one on trial. If the update
// then failed its own trial, the boot loader would find nothing proven and could stay with the bad firmware for good.
static esp_err_t keep_running(void) {
    const esp_partition_t *run = esp_ota_get_running_partition(), *boot = esp_ota_get_boot_partition();
    esp_ota_img_states_t s;
    if (!boot || boot->address == run->address) return ESP_OK;
    if (esp_ota_get_state_partition(run, &s) == ESP_OK && s == ESP_OTA_IMG_VALID) return forget(boot->subtype - ESP_PARTITION_SUBTYPE_APP_OTA_MIN);
    esp_err_t e = esp_ota_set_boot_partition(run);
    return e == ESP_OK ? esp_ota_mark_app_valid_cancel_rollback() : e;
}

esp_err_t fw_slots_begin(const esp_partition_t *to, esp_ota_handle_t *handle) {
    esp_err_t e = keep_running();
    return e == ESP_OK ? esp_ota_begin(to, OTA_WITH_SEQUENTIAL_WRITES, handle) : e;
}

// Somebody wants the other firmware. A proven one that is left this way stays proven: one can come back to it. One on trial counts as failed.
esp_err_t fw_slots_back(void) {
    const esp_partition_t *run = esp_ota_get_running_partition();
    esp_ota_img_states_t s;
    if (esp_ota_get_state_partition(run, &s) != ESP_OK || s != ESP_OTA_IMG_VALID) return esp_ota_mark_app_invalid_rollback();
    esp_err_t e = esp_ota_set_boot_partition(esp_ota_get_next_update_partition(NULL));      // with two slots: the other one
    return e == ESP_OK ? esp_ota_mark_app_valid_cancel_rollback() : e;      // it was proven before. This marks the entry that starts next
}

// ---------------------------------------------------------------- the radio's file

static const char *chip_name(uint32_t id) { return id == 13 ? "ESP32-C6" : id == 23 ? "ESP32-C5" : id == 20 ? "ESP32-C61" : id == 0 ? "ESP32" : "unknown"; }

void fw_radio_problem(const radio_image_t *h, const char *chip, uint32_t file, char text[160]) {
    uint32_t mine = !strcmp(chip, "esp32c5") ? 23 : !strcmp(chip, "esp32c6") ? 13 : UINT32_MAX;
    size_t n = strnlen(h->version, sizeof h->version);
    text[0] = 0;
    if (mine == UINT32_MAX) strcpy(text, "This device's radio can't be updated");
    else if (memcmp(h->magic, RADIO_MAGIC, sizeof h->magic) || h->size < RADIO_IMAGE_MIN || h->size > RADIO_IMAGE_MAX || (file && file != RADIO_IMAGE_AT + h->size)
             || !n || n == sizeof h->version || strspn(h->version, "0123456789abcdefghijklmnopqrstuvwxyz.-") != n
             || !h->build || (h->build > 65535 && h->build != RADIO_BUILD_NONE)) strcpy(text, "The file for the radio is damaged");
    else if (h->chip != mine) snprintf(text, 160, "This file is for another radio chip (%s, this device has an %s)", chip_name(h->chip), chip_name(mine));
}

esp_err_t fw_radio_begin(const esp_partition_t *p) { return esp_partition_erase_range(p, 0, p->erase_size); }

esp_err_t fw_radio_write(const esp_partition_t *p, uint32_t at, const void *data, size_t n) {
    uint32_t sector = p->erase_size, first = (at + sector - 1) / sector, end = (at + n - 1) / sector + 1;     // those that begin in this piece
    if (!n) return ESP_OK;
    if (at < RADIO_IMAGE_AT || n > p->size || at > p->size - n) return ESP_ERR_INVALID_ARG;
    esp_err_t e = first < end ? esp_partition_erase_range(p, first * sector, (end - first) * sector) : ESP_OK;
    return e == ESP_OK ? esp_partition_write(p, at, data, n) : e;
}

esp_err_t fw_radio_end(const esp_partition_t *p, const radio_image_t *h) { return esp_partition_write(p, 0, h, sizeof *h); }
