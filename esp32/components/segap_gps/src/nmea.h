// Reads NMEA 0183 from a GNSS receiver, byte by byte, and joins the sentences of one moment to one fix. Plain C, tested on a PC
// (test/test_gps.c). The sentence reader, the coordinates and the date come from HaLowRouter's gps.cpp (MIT License, Copyright (c)
// 2026 oshri-almog; its text stands in nmea.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
    bool has_pos, rmc, gga;         // which of them came for this moment
    bool rmc_ok;                    // RMC says A
    bool has_alt, has_speed, has_course;
    double lat, lon;
    float alt_m, speed_kmh, course_deg;
    float hdop;                     // 0 = not sent
    float err_m;                    // the receiver's own estimate (GST), 0 = not sent
    uint8_t quality;                // as GGA's: 1 GPS, 2 DGPS, 4 and 5 RTK, 6 estimated, 7 typed in, 8 simulated, 0 none; without GGA from RMC's mode
    uint8_t sats;                   // used
    uint8_t type;                   // 2 = 2D, 3 = 3D, 0 = not sent
    int64_t utc_ms;                 // from a valid RMC with a date, else 0
    int64_t at_ms;                  // the device's uptime when its first sentence was complete
} nmea_fix_t;

#define NMEA_RAW 12
typedef struct {
    char line[120];
    int len;                        // -1: waits for '$'
    int64_t byte_ms;
    bool open, ended;
    int32_t moment, last;           // UTC time of day in ms, -1 = the receiver has no time yet
    int64_t last_ms;
    nmea_fix_t cur, fix;            // being joined; the last complete one
    struct { uint8_t type, used; float hdop; int64_t ms; } gsa[7];      // by system
    struct { uint8_t view; uint32_t moment; int64_t ms; } gsv[7];
    struct { float kmh, deg; bool has_deg, is; } vtg;
    uint32_t moments, sentences, bad;
    int64_t good_ms;                // of the last sentence with a good checksum
    char antenna[8];                // "ok", "open", "short", "" = the receiver doesn't say
    char raw[NMEA_RAW][100];
    uint8_t raw_at;
} nmea_t;

void nmea_reset(nmea_t *n);         // another receiver or bit rate; the counters stay
// True: the moment before this sentence is complete and stands in n->fix.
bool nmea_feed(nmea_t *n, char c, int64_t now_ms);
// Call when nothing more is there to read. True as above: the receiver has been quiet for 250 ms, its burst is over.
bool nmea_idle(nmea_t *n, int64_t now_ms);
int nmea_view(const nmea_t *n, int64_t now_ms);     // satellites it receives
int64_t nmea_days(int y, int m, int d);             // since 1970-01-01
