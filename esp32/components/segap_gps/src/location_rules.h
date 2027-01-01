// Which position counts, what others are told of it, and the points of the track. Plain C (test/test_gps.c).
#pragma once
#include "gps_filter.h"
#include "segap/gps.h"

#define LOC_BOARDS 4
#define LOC_BOARD_NEW_MS 20000      // a board is asked every 15 s and may need 4 s to answer: older than this, it has no fix any more
#define LOC_BOARD_OLD_MS 50000      // and after another 30 s it isn't the one in use any more

typedef struct {
    double lat, lon;
    nmea_fix_t f;                   // f.at_ms: when the position was measured, in this device's uptime
    char serial[13];                // "" = this place is free
} loc_fix_t;

typedef struct {
    bool use_boards, share, prefer_fixed, has_fixed;
    uint16_t precision_m;
    double lat, lon;                // the one that was set
} loc_cfg_t;

typedef struct {
    bool has_own;
    loc_fix_t own, board[LOC_BOARDS];
    char chosen[13];                // the board in use
} loc_t;

// A board's status (GET /api/status) as its fix. False: it has none. *utc_ms: its clock now, 0 = it has none from its receiver.
bool loc_from_board(const cJSON *status, const char *serial, int64_t status_at_ms, loc_fix_t *out, int64_t *utc_ms);
void loc_board(loc_t *l, const loc_fix_t *fix);
// The one in use. clock_ms: the time now, 0 = unknown.
bool loc_pick(loc_t *l, const loc_cfg_t *c, int64_t now, int64_t clock_ms, segap_location_t *out);
// What may leave the device. False: nothing.
bool loc_public(const loc_cfg_t *c, segap_location_t *p);

typedef struct { bool any; segap_location_t last; int64_t at; } loc_track_t;
// True: this one is a new point: 10 m further, another direction by 10 degrees, or 5 minutes later.
bool loc_track(loc_track_t *t, const segap_location_t *p, int64_t now);
void loc_track_line(const segap_location_t *p, char *out, size_t size);     // time, lat, lon, altitude, km/h, course, accuracy, satellites
