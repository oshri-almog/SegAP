#include "line.h"
#include <string.h>
#include "text.h"

void sg_line_reset(line_t *l) {
    sg_wipe(l->text, sizeof l->text);
    l->len = 0;
    l->escape = 0;
}

static bool escape_code(line_t *l, uint8_t c) {     // true: the byte belongs to a key's code
    if (c == 27) l->escape = 1;
    else if (l->escape == 1) l->escape = c == '[' || c == 'O' ? 2 : 0;
    else if (l->escape == 2) { if (c >= 0x40 && c < 0x7F) l->escape = 0; }
    else return false;
    return true;
}

line_event_t sg_line_feed(line_t *l, uint8_t c, char echo[8]) {
    echo[0] = 0;
    bool second = c == '\n' && l->after_cr;
    l->after_cr = c == '\r';
    if (second) return LINE_MORE;
    if (c == '\r' || c == '\n') {
        l->text[l->len] = 0;
        l->escape = 0;
        strcpy(echo, "\n");
        return LINE_DONE;
    }
    if (c == 3) {                                   // Ctrl-C
        sg_line_reset(l);
        strcpy(echo, "^C\n");
        return LINE_CANCELLED;
    }
    if (escape_code(l, c)) return LINE_MORE;
    if (c == 8 || c == 127) {
        if (!l->len) return LINE_MORE;
        while (--l->len && (l->text[l->len] & 0xC0) == 0x80) { }    // the whole character
        l->text[l->len] = 0;
        strcpy(echo, "\b \b");
        return LINE_MORE;
    }
    if (c == '\t') c = ' ';
    if (c < 32) return LINE_MORE;
    if (l->len + 1 >= sizeof l->text) { strcpy(echo, "\a"); return LINE_MORE; }
    l->text[l->len++] = c;
    l->text[l->len] = 0;
    echo[0] = c;
    echo[1] = 0;
    return LINE_MORE;
}

button_event_t sg_button_step(button_t *b, bool down, int64_t now_ms) {
    if (!down) {
        if (b->up < 2 && ++b->up < 2) return b->since ? BUTTON_DOWN : BUTTON_UP;     // one look alone may be a bounce
        bool long_enough = b->armed && b->since && now_ms - b->since >= BUTTON_RESET_MS;
        b->armed = true;
        b->since = 0;
        return long_enough ? BUTTON_RESET : BUTTON_UP;
    }
    b->up = 0;
    if (!b->armed) return BUTTON_UP;
    if (!b->since) b->since = now_ms ? now_ms : 1;
    return now_ms - b->since >= BUTTON_RESET_MS ? BUTTON_READY : BUTTON_DOWN;
}

bool sg_led_on(led_t what, int64_t ms) {
    switch (what) {
    case LED_OFFLINE: return ms % 1000 < 500;
    case LED_SETUP:   return ms % 2000 < 100 || (ms % 2000 >= 300 && ms % 2000 < 400);
    case LED_WAITING: return ms % 2000 >= 200;
    case LED_FINE:    return true;
    case LED_BUSY:    return ms % 200 < 100;
    default:          return ms % 100 < 50;
    }
}
