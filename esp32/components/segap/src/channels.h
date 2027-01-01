// Wi-Fi channels by country, without those for radar (package CFG). The table is made by tools/mkchannels.py from ESP-IDF's. Plain C.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

size_t segap_channel_list(bool band5, const char *country, uint8_t *out, size_t max);      // as in segap/plan.h
