/** @file
    EV1527 / RT1527 / FP1527 learning-code remotes of any clock speed.

    Copyright (C) 2026 rtl433_p4_4ch project

    This program is free software; you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation; either version 2 of the License, or
    (at your option) any later version.
*/
/**
EV1527 / RT1527 / FP1527 learning-code remotes of any clock speed.

The encoder's clock comes from an external resistor, so the unit time T varies
between products, typically 250-500 us. rtl_433's "Generic Remote SC226x
EV1527" decoder only accepts T = 464 us +-200 us on the long pulse, so faster
remotes (seen here: T = 355 us, pulses 340/1040 us) are not decoded by any
built-in rtl_433 decoder; upstream rtl_433 only reads them through flex
configs such as conf/EV1527-4Button-Universal-Remote.conf.

Frame (OOK, pulse width coded), sent repeatedly while a button is held:

- 20-bit ID + 4 data bits, MSB first; bit 1 = 3T high + T low,
  bit 0 = T high + 3T low (a period of 4T per bit)
- then a sync: T high + 31T low

The PWM slicer runs in "fuzzy" mode (tolerance 0): a pulse shorter than the
short/long midpoint (720 us) is short, anything longer is long. That splits
correctly for any T between 240 and 720 us. A gap longer than 4 ms (more than
3T, far less than 31T) ends a frame, so every frame is one 25-bit row: the 24
code bits and the sync's short pulse. All frames of a capture stay in one
bitbuffer (reset_limit 25 ms > 31T), and a code is only reported when at
least two rows agree: two complete frames, or one complete frame plus a
partial one (>= 20 bits) that matches its start or its end. A short press
gives only 2-4 frames, and the first one loses its leading pulse when GDO0
was resting HIGH before the signal.

Priority 10: runs only when no priority-0 decoder produced an event, so a
T = 464 us remote that "Generic Remote" already decodes is not reported twice.

Output fields match the usual EV1527 split: id = the 20-bit chip ID,
button = the 4 data bits (D3..D0), data = all 24 bits in hex. For example,
rtl_433's EV1527-4Button-Universal-Remote.conf shows the same remote as
"code" 273048 button C; here it is id 273048 button 4, data 42a984.
*/

#include "decoder.h"

#include <string.h>

#define EV1527_FRAME_BITS   25 // 24 code bits + the sync's short pulse
#define EV1527_PARTIAL_BITS 20 // shortest partial frame that may confirm a code

static int row_bit(bitbuffer_t const *bb, int row, int bit)
{
    return (bb->bb[row][bit >> 3] >> (7 - (bit & 7))) & 1;
}

// How many rows confirm complete frame `ref`: identical 25-bit rows, plus
// partial rows (>= 20 bits) equal to its start (the transmission stopped
// mid-frame) or to its end (the frame's first pulse was lost, e.g. merged
// with an idle-HIGH GDO0 before the signal). A short press yields only
// 2-4 frames, the first and last of which are often partial.
static int ev1527_confirmations(bitbuffer_t const *bb, int ref)
{
    int count = 0;
    for (int r = 0; r < bb->num_rows; ++r) {
        int len = bb->bits_per_row[r];
        if (len == EV1527_FRAME_BITS) {
            if (r == ref || (!memcmp(bb->bb[r], bb->bb[ref], 3)
                    && row_bit(bb, r, 24) == row_bit(bb, ref, 24)))
                count++;
        } else if (len >= EV1527_PARTIAL_BITS && len < EV1527_FRAME_BITS) {
            int prefix = 1, suffix = 1;
            for (int i = 0; i < len && (prefix || suffix); ++i) {
                int v = row_bit(bb, r, i);
                if (v != row_bit(bb, ref, i))
                    prefix = 0;
                if (v != row_bit(bb, ref, EV1527_FRAME_BITS - len + i))
                    suffix = 0;
            }
            if (prefix || suffix)
                count++;
        }
    }
    return count;
}

static int ev1527_remote_decode(r_device *decoder, bitbuffer_t *bitbuffer)
{
    // Pick the complete frame (valid sync bit) with the most confirmations.
    int row = -1, repeats = 0;
    for (int r = 0; r < bitbuffer->num_rows; ++r) {
        if (bitbuffer->bits_per_row[r] != EV1527_FRAME_BITS)
            continue;
        // The 25th bit is the sync's short pulse: 1 in the slicer's
        // short-pulse = 1 convention.
        if (row_bit(bitbuffer, r, 24) == 0)
            continue;
        int c = ev1527_confirmations(bitbuffer, r);
        if (c > repeats) {
            repeats = c;
            row     = r;
        }
    }
    if (row < 0)
        return DECODE_ABORT_LENGTH;
    if (repeats < 2)
        return DECODE_ABORT_EARLY;

    uint8_t const *b = bitbuffer->bb[row];

    // The slicer emits 1 for a short pulse; EV1527 encodes 1 as a long pulse.
    uint32_t raw  = ((uint32_t)b[0] << 16) | ((uint32_t)b[1] << 8) | b[2];
    uint32_t code = ~raw & 0xffffff;
    uint32_t id   = code >> 4;
    int button    = code & 0x0f;

    // All-zero / all-one IDs are what noise and stuck carriers produce.
    if (id == 0 || id == 0xfffff)
        return DECODE_FAIL_SANITY;

    char data_hex[8];
    snprintf(data_hex, sizeof(data_hex), "%06x", (unsigned)code);

    /* clang-format off */
    data_t *data = data_make(
            "model",    "",         DATA_STRING, "EV1527-Remote",
            "id",       "ID",       DATA_INT,    (int)id,
            "button",   "Button",   DATA_INT,    button,
            "data",     "Data",     DATA_STRING, data_hex,
            "repeats",  "Repeats",  DATA_INT,    repeats,
            NULL);
    /* clang-format on */

    decoder_output_data(decoder, data);
    return 1;
}

static char const *const output_fields[] = {
        "model",
        "id",
        "button",
        "data",
        "repeats",
        NULL,
};

r_device const ev1527_remote = {
        .name        = "EV1527 learning-code remote, any clock (T 240-720 us)",
        .modulation  = OOK_PULSE_PWM,
        .short_width = 360,
        .long_width  = 1080,
        .gap_limit   = 4000,
        .reset_limit = 25000,
        .tolerance   = 0, // fuzzy: midpoint split, see above
        .priority    = 10,
        .decode_fn   = &ev1527_remote_decode,
        .fields      = output_fields,
};
