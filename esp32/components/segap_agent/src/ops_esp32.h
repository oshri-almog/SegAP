// The server's requests that only SegAP on an ESP32 knows (server/shared/src/protocol.ts, ESP32_OPS): uplinks, ports, radio, GPS, SD
// card, settings and logins of HaLow boards (ops_esp32.c); sensors and switches, firmware updates (ops_things.c).
// Each returns the answer's data, or NULL with *e and why. left_ms: until the server stops waiting. Only the contract's functions: tested on a PC (test/test_agent.c).
#pragma once
#include "proto.h"

typedef cJSON *esp32_op_t(const cJSON *args, uint32_t left_ms, esp_err_t *e, segap_why_t *why);
esp32_op_t esp32_uplink_use, esp32_uplink_fault, esp32_port_look, esp32_survey, esp32_gps_look, esp32_usb_apply, esp32_login_none,
    esp32_files, esp32_file_read, esp32_file_delete, esp32_card_eject, esp32_card_mount, esp32_card_format,
    esp32_things_list, esp32_things_pair, esp32_things_add, esp32_things_set, esp32_things_send, esp32_things_forget,
    esp32_updates_offer, esp32_updates_image, esp32_updates_get, esp32_updates_check, esp32_updates_install;
