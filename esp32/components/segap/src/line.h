// The console's input line, the button and the LED as plain logic: tested on a PC (test/test_core.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
    char text[601];
    size_t len;
    uint8_t escape;             // inside a key's code (arrows): 1 after ESC, 2 after ESC [
    bool after_cr;              // a line feed belongs to the carriage return before it
} line_t;

typedef enum { LINE_MORE, LINE_DONE, LINE_CANCELLED } line_event_t;
// One byte from the terminal. echo: what to send back (at least 8 bytes, ended by 0). LINE_DONE: text is the line; call
// sg_line_reset() before the next byte.
line_event_t sg_line_feed(line_t *l, uint8_t byte, char echo[8]);
void sg_line_reset(line_t *l);     // forgets the text (it may hold a password)

// The button: ask every 20 to 200 ms. It counts only after it was seen released once: a pin that is low all the time must not
// reset the board again and again.
typedef struct { bool armed; uint8_t up; int64_t since; } button_t;
typedef enum { BUTTON_UP, BUTTON_DOWN, BUTTON_READY, BUTTON_RESET } button_event_t;
#define BUTTON_RESET_MS 10000
// BUTTON_READY: held long enough, waits to be let go. BUTTON_RESET: let go after that. (GPIO35 is also the chip's boot pin: a
// restart with the button down would end in the ROM's download mode.)
button_event_t sg_button_step(button_t *b, bool down, int64_t now_ms);

typedef enum { LED_OFFLINE, LED_SETUP, LED_WAITING, LED_FINE, LED_BUSY, LED_LET_GO } led_t;
// offline: slow blinking; setup (online, not enrolled): two flashes; waiting (for the server): on with short gaps; fine: on;
// busy (an update, the button is down): fast; let go (of the button): very fast
bool sg_led_on(led_t what, int64_t now_ms);
