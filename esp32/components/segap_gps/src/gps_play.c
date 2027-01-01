#include "gps_play.h"
#include <math.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#define RAD (3.14159265358979323846 / 180)
#define LAT 51.4769         // the Royal Observatory, Greenwich: nobody takes it for his own place
#define LON 0.0005
#define RADIUS 400.0

static void add(char *out, size_t size, const char *s) {
    uint8_t sum = 0;
    for (const char *p = s; *p; p++) sum ^= (uint8_t)*p;
    size_t n = strlen(out);
    snprintf(out + n, size - n, "$%s*%02X\r\n", s, sum);
}

static void angle(double v, int width, char plus, char minus, char *out, size_t size) {
    double a = fabs(v);
    int deg = (int)a;
    long min = lround((a - deg) * 600000);      // in 1/10000
    if (min == 600000) { deg++; min = 0; }
    snprintf(out, size, "%0*d%02ld.%04ld,%c", width, deg, min / 10000, min % 10000, v < 0 ? minus : plus);
}

bool gps_play(int s, int64_t utc_ms, char *out, size_t size) {
    *out = 0;
    if (s < 0 || s >= PLAY_SECONDS) return false;
    bool drives = s >= 30 && s < PLAY_SECONDS - 30;
    double v = drives ? 50 / 3.6 : 0, way = v * (s - 30);
    if (s >= PLAY_SECONDS - 30) way = 50 / 3.6 * (PLAY_SECONDS - 60);
    double a = way / RADIUS;                    // from the north, clockwise
    double y = RADIUS * cos(a) + (drives ? 0 : 3 * sin(s * 2.1)), x = RADIUS * sin(a) + (drives ? 0 : 3 * cos(s * 1.3));
    if (s == 100) y += 5000;
    double lat = LAT + y / 111195, lon = LON + x / (111195 * cos(LAT * RAD)), course = fmod(a / RAD + 90, 360);
    char la[20], lo[20], t[12], d[8], line[100];
    time_t sec = (time_t)(utc_ms / 1000);
    struct tm tm;
    gmtime_r(&sec, &tm);
    strftime(t, sizeof t, "%H%M%S.00", &tm);
    strftime(d, sizeof d, "%d%m%y", &tm);
    angle(lat, 2, 'N', 'S', la, sizeof la);
    angle(lon, 3, 'E', 'W', lo, sizeof lo);
    snprintf(line, sizeof line, "GNRMC,%s,A,%s,%s,%.2f,%.1f,%s,,,A", t, la, lo, v * 3.6 / 1.852 + (drives ? 0 : 0.2), course, d);
    add(out, size, line);
    add(out, size, "GNGSA,A,3,02,05,07,13,15,18,24,30,,,,,1.6,0.9,1.3");
    add(out, size, "GPGSV,3,1,09,02,50,120,38,05,40,210,35,07,25,300,31,13,60,045,41");
    add(out, size, "GPGSV,3,2,09,15,30,100,33,18,20,080,30,24,35,150,36,30,15,190,29");
    add(out, size, "GPGSV,3,3,09,20,05,010,");
    snprintf(line, sizeof line, "GNGGA,%s,%s,%s,1,08,0.9,46.0,M,45.4,M,,", t, la, lo);
    add(out, size, line);
    return true;
}
