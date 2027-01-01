// What makes a fix good: whether it is one, jumps, a parked device that wanders. Plain C. The numbers are proposals, tuned with the
// recordings in test/nmea.
#pragma once
#include "nmea.h"

#define GPS_LIVE_MS 10000

typedef enum { GPS_TAKEN, GPS_HELD, GPS_WAITING, GPS_REFUSED } gps_verdict_t;   // HELD: stands still, the position stays as it was
typedef struct {
    bool have;                  // a position, perhaps an old one
    nmea_fix_t last;            // the last fix that was taken or held
    double lat, lon;            // what counts
    float acc_m;
    bool still;
    uint8_t first, jumps, away, fast;
    nmea_fix_t other;           // the last one that didn't fit: a first one, or after a jump
    uint32_t count[4];          // by verdict
    char why[64];               // of the last one that was refused or waits, "" = fine
} gps_filter_t;

gps_verdict_t gps_filter(gps_filter_t *g, const nmea_fix_t *f);
// Why this is no fix to believe, "" = it is one. Also for the fix of a HaLow board.
void gps_bad(const nmea_fix_t *f, char *why, size_t size);
float gps_accuracy(const nmea_fix_t *f);
double gps_distance(double lat1, double lon1, double lat2, double lon2);        // m

// The clock. True: *utc_ms may be believed: three sentences in a row that advance with the device's own timer, and a date that can be.
typedef struct { uint8_t n; int64_t utc, at; } gps_clock_t;
bool gps_clock(gps_clock_t *c, const nmea_fix_t *f, int64_t not_before_ms);
bool gps_date_ok(int64_t utc_ms, int64_t not_before_ms);
