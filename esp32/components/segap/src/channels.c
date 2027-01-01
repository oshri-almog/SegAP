#include "channels.h"

// stub: CFG. 2.4 GHz everywhere
size_t segap_channel_list(bool band5, const char *country, uint8_t *out, size_t max) {
    size_t n = 0;
    while (!band5 && n < 11 && n < max) { out[n] = (uint8_t)(n + 1); n++; }
    return n;
}
