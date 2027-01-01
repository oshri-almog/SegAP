#pragma once
#include "freertos/FreeRTOS.h"
int xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, void *out, uint32_t caps);
