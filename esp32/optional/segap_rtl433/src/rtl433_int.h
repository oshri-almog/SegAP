#pragma once
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

enum RadiosState { RADIOS_WAITING, RADIOS_RUNNING, RADIOS_FAILED, RADIOS_OFF };
uint8_t radiosMask();  // bit 0 = channel 1: the radios that are switched on, since the start
RadiosState radiosState(char* problem, size_t size);
uint8_t radiosStoredMask();  // the one for the next start
esp_err_t radiosSetMask(uint8_t mask);  // counts from the next start on
esp_err_t rtl433WebRegister();
