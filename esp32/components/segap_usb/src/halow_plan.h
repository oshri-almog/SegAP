// HaLow channels and widths for the access points of this device's boards (package BRD, DESIGN 3.5). Plain C, tested on a PC
// (test/test_board_plan.c).
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "cJSON.h"

#define HALOW_CHANNELS 64       // the largest region has 48
typedef struct { uint8_t ch, bw; uint32_t khz; } halow_channel_t;
int halow_channels_read(const cJSON *answer, halow_channel_t *out, int max);    // the board's GET /api/channels: how many

typedef struct {
    const halow_channel_t *list;    // of its region
    int n;
    uint8_t channel, bw;            // as the configuration wants them, 0 = choose. Afterwards: the choice
} halow_ap_t;
typedef struct { uint32_t khz; uint8_t bw; } halow_air_t;       // used by somebody else: the access points above this device

// Chooses for all at once: the widest channels of which each has one of its own, one free in between where possible. Returns how many
// pairs have to share, 0 = none; -1: `*bad` names a channel or width that its region doesn't have.
int halow_choose(halow_ap_t *ap, int n, const halow_air_t *used, int n_used, int *bad);
