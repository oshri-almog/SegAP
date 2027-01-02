// The few Arduino functions the rtl_433_ESP library and its CC1101 code use, on ESP-IDF. Not Arduino: nothing else is here.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "driver/gpio.h"
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

typedef uint8_t byte;
#define HIGH 1
#define LOW 0
#define INPUT 0x01
#define OUTPUT 0x03
#define INPUT_PULLUP 0x05
#define INPUT_PULLDOWN 0x09
#define RISING 1
#define FALLING 2
#define CHANGE 3
#define NOT_AN_INTERRUPT (-1)
#define digitalPinToInterrupt(pin) (pin)

// Both are 32 bits wide and wrap, as the library expects: a difference of two of them is right across the wrap.
static inline unsigned long IRAM_ATTR micros(void) { return (unsigned long)esp_timer_get_time(); }
static inline unsigned long millis(void) { return (unsigned long)(esp_timer_get_time() / 1000); }
static inline void delay(uint32_t ms) { vTaskDelay(pdMS_TO_TICKS(ms)); }
static inline void delayMicroseconds(uint32_t us) { esp_rom_delay_us(us); }
static inline void digitalWrite(uint8_t pin, uint8_t level) { gpio_set_level((gpio_num_t)pin, level); }
static inline int digitalRead(uint8_t pin) { return gpio_get_level((gpio_num_t)pin); }

#ifdef __cplusplus
// Switches the pin's interrupt off: the library attaches it again after each pinMode().
void pinMode(uint8_t pin, uint8_t mode);
void attachInterrupt(uint8_t pin, void (*fn)(void), int mode);
void detachInterrupt(uint8_t pin);

struct EspShim {
  uint32_t getFreeHeap() { return heap_caps_get_free_size(MALLOC_CAP_INTERNAL); }
};
extern EspShim ESP;
#endif
