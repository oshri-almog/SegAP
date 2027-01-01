#include "gps_filter.h"
#include <math.h>
#include <stdio.h>
#include <string.h>

#define RAD (3.14159265358979323846 / 180)
#define STILL_KMH 1.5f

double gps_distance(double lat1, double lon1, double lat2, double lon2) {       // flat: good to 0.5 % over what is compared here
    double x = lon2 - lon1;
    if (x > 180) x -= 360;
    if (x < -180) x += 360;
    return 111195 * hypot(lat2 - lat1, x * cos((lat1 + lat2) / 2 * RAD));
}

static double apart(const nmea_fix_t *a, const nmea_fix_t *b) { return gps_distance(a->lat, a->lon, b->lat, b->lon); }

float gps_accuracy(const nmea_fix_t *f) {
    float a = f->err_m > 0 ? f->err_m : f->hdop > 0 ? f->hdop * 5 : 25;
    return a < 3 ? 3 : a;
}

void gps_bad(const nmea_fix_t *f, char *why, size_t size) {
    bool knows_sats = f->gga || f->sats;
    *why = 0;
    if ((f->rmc && !f->rmc_ok) || !f->quality || !f->has_pos) snprintf(why, size, "no position yet");
    else if (f->quality == 3 || f->quality > 5) snprintf(why, size, f->quality == 6 ? "the receiver only estimates" : "not measured by the receiver");
    else if (f->lat == 0 && f->lon == 0) snprintf(why, size, "no position yet");
    else if (knows_sats && f->sats < 4) snprintf(why, size, "only %d satellites", f->sats);
    else if (f->hdop > 8) snprintf(why, size, "satellites stand badly (HDOP %.0f)", f->hdop > 99 ? 99.0 : f->hdop);
}

static gps_verdict_t take(gps_filter_t *g, const nmea_fix_t *f, gps_verdict_t v) {
    g->last = *f;
    g->acc_m = gps_accuracy(f);
    if (v == GPS_TAKEN) { g->lat = f->lat; g->lon = f->lon; }
    g->have = true;
    g->jumps = g->first = 0;
    return v;
}

static gps_verdict_t judge(gps_filter_t *g, const nmea_fix_t *f) {
    gps_bad(f, g->why, sizeof g->why);
    if (*g->why) { g->first = 0; return GPS_REFUSED; }
    if (!g->have) {
        g->first = g->first && apart(&g->other, f) <= 50 ? g->first + 1 : 1;
        g->other = *f;
        if (g->first >= 3) return take(g, f, GPS_TAKEN);
        snprintf(g->why, sizeof g->why, "compares the first positions");
        return GPS_WAITING;
    }
    double s = (f->at_ms - g->last.at_ms) / 1000.0;
    if (s < 0.1) s = 0.1;
    if (apart(&g->last, f) - gps_accuracy(f) - g->acc_m > 100 * s) {
        bool agree = g->jumps && apart(&g->other, f) <= 50 + 100 * (f->at_ms - g->other.at_ms) / 1000.0;
        g->jumps = agree ? g->jumps + 1 : 1;
        g->other = *f;
        if (g->jumps < 5) { snprintf(g->why, sizeof g->why, "a jump"); return GPS_REFUSED; }
        g->still = false;       // five that agree: the old one was wrong
        return take(g, f, GPS_TAKEN);
    }
    // A parked receiver wanders by metres and shows some km/h now and then: without this the map draws a star
    float v = f->has_speed ? f->speed_kmh : 0;
    g->fast = v >= STILL_KMH ? (g->fast < 3 ? g->fast + 1 : 3) : 0;
    if (v < STILL_KMH ? !g->still : !g->still || v >= 5 || g->fast >= 3) {
        g->still = v < STILL_KMH;
        g->away = 0;
        return take(g, f, GPS_TAKEN);
    }
    float limit = 2 * gps_accuracy(f);
    g->away = gps_distance(g->lat, g->lon, f->lat, f->lon) > (limit < 15 ? 15 : limit) ? g->away + 1 : 0;
    if (g->away < 3) return take(g, f, GPS_HELD);
    g->away = 0;
    return take(g, f, GPS_TAKEN);
}

gps_verdict_t gps_filter(gps_filter_t *g, const nmea_fix_t *f) {
    gps_verdict_t v = judge(g, f);
    if (v == GPS_TAKEN || v == GPS_HELD) g->why[0] = 0;
    g->count[v]++;
    return v;
}

// Old receivers that lost count of GPS weeks are years off: 1024 weeks are 19.6 years
bool gps_date_ok(int64_t utc_ms, int64_t not_before_ms) { return utc_ms >= not_before_ms && utc_ms < not_before_ms + 15 * 31557600000LL; }

bool gps_clock(gps_clock_t *c, const nmea_fix_t *f, int64_t not_before_ms) {
    if (!f->rmc_ok || !gps_date_ok(f->utc_ms, not_before_ms)) { c->n = 0; return false; }
    int64_t off = (f->utc_ms - c->utc) - (f->at_ms - c->at);
    c->n = c->n && f->utc_ms > c->utc && off > -700 && off < 700 ? (c->n < 3 ? c->n + 1 : 3) : 1;
    c->utc = f->utc_ms;
    c->at = f->at_ms;
    return c->n >= 3;
}
