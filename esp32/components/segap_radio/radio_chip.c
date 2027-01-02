#include "radio_chip.h"
#include <stdio.h>
#include <string.h>

// From soc_caps.h of each chip (SOC_WIFI_SUPPORTED, SOC_WIFI_SUPPORT_5G, SOC_SDIO_SLAVE_SUPPORTED). The C6 and the C5 have been tried.
static const radio_chip_t chips[] = {
    { 0x00, "ESP32",     true,  false },
    { 0x02, "ESP32-S2",  false, false },
    { 0x05, "ESP32-C3",  false, false },
    { 0x09, "ESP32-S3",  false, false },
    { 0x0C, "ESP32-C2",  false, false },
    { 0x0D, "ESP32-C6",  true,  false },
    { 0x10, "ESP32-H2",  false, false },
    { 0x14, "ESP32-C61", true,  false },
    { 0x17, "ESP32-C5",  true,  true },
    { 0x1C, "ESP32-H4",  false, false },
};

const radio_chip_t *radio_chip(uint32_t id) {
    for (size_t i = 0; i < sizeof chips / sizeof *chips; i++) if (chips[i].id == id) return &chips[i];
    return NULL;
}

void radio_chip_name(uint32_t id, char out[16]) {
    const radio_chip_t *c = radio_chip(id);
    if (c) strcpy(out, c->name);
    else snprintf(out, 16, "unknown 0x%02X", (unsigned)(id & 0xFFFF));
}

#define TAG_CHIP 0x12           // ESP_PRIV_FIRMWARE_CHIP_ID
#define INIT_MAX 64             // ESP-Hosted asserts on more

// Walks the entries (tag, length, value) as ESP-Hosted's process_init_event() does: what is skipped there is skipped here
bool radio_chip_message(uint8_t *msg, size_t len, uint8_t built_for, int *chip, lane_announce_t *lane) {
    if (!len || msg[0] != RADIO_EVENT_INIT) return true;
    if (len < 2) return false;
    size_t left = msg[1];
    if (left > INIT_MAX || left + 2 > len) return false;
    bool ok = true;
    for (uint8_t *p = msg + 2; left >= 3 && left >= p[1] + 2u;) {
        if (p[0] == TAG_CHIP && p[1] == 1) {
            *chip = p[2];
            const radio_chip_t *c = radio_chip(p[2]);
            if (c && c->usable) p[2] = built_for;
            else if (p[2] != built_for) ok = false;
        }
        lane_announce_t a;
        if (p[0] == LANE_TAG && p[1] >= sizeof a) {     // a later version may have more behind it
            memcpy(&a, p + 2, sizeof a);
            if (a.mark[0] == 'S' && a.mark[1] == 'G' && a.version) *lane = a;
        }
        size_t n = p[1] + 2u;
        left -= n;
        p += n;
    }
    return ok;
}
