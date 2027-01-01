#include "channels.h"
#include <string.h>
#include "channels_table.h"

size_t segap_channel_list(bool band5, const char *country, uint8_t *out, size_t max) {
    static const uint8_t five[9] = { 36, 40, 44, 48, 149, 153, 157, 161, 165 };
    uint16_t ok = 0x00F;                    // no country, or one the radio doesn't know: what is allowed everywhere
    for (size_t i = 0; country && i < sizeof table / sizeof *table; i++) if (!strcmp(country, table[i].country)) ok = table[i].channels;
    if (country && (!strcmp(country, "US") || !strcmp(country, "CA"))) ok &= ~0x200;    // 12 and 13 only at low power there
    size_t n = 0;
    if (band5) { for (int i = 0; i < 9 && n < max; i++) if (ok >> i & 1) out[n++] = five[i]; }
    else for (uint8_t c = 1; c <= (ok & 0x200 ? 13 : 11) && n < max; c++) out[n++] = c;
    return n;
}
