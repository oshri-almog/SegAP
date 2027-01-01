// See nmea.h. The parts taken from HaLowRouter are under this licence:
//   MIT License. Copyright (c) 2026 oshri-almog
//   Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the
//   "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish,
//   distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to
//   the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions
//   of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
//   WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS
//   BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
//   CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
#include "nmea.h"
#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define FIELDS 26
#define QUIET_MS 250

static int hex(char c) { return isdigit((unsigned char)c) ? c - '0' : c >= 'A' && c <= 'F' ? c - 'A' + 10 : c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1; }

static bool digits(const char *s, int n) {
    for (int i = 0; i < n; i++) if (!isdigit((unsigned char)s[i])) return false;
    return true;
}
static int two(const char *s) { return (s[0] - '0') * 10 + s[1] - '0'; }

static bool number(const char *s, float *out) {
    char *end;
    float v = strtof(s, &end);
    if (end == s || *end || !isfinite(v)) return false;
    *out = v;
    return true;
}
static uint8_t count(const char *s) { int v = atoi(s); return v < 0 || v > 255 ? 0 : (uint8_t)v; }

static bool coordinate(const char *v, const char *side, char plus, char minus, int limit, double *out) {    // ddmm.mmmm, dddmm.mmmm
    char *end;
    double x = strtod(v, &end);
    if (end == v || *end || !(x >= 0) || x > limit * 100 || (*side != plus && *side != minus)) return false;
    int deg = (int)(x / 100);
    double min = x - deg * 100.0;
    if (min >= 60) return false;
    x = deg + min / 60;
    *out = *side == minus ? -x : x;
    return x <= limit;
}

static int32_t time_of_day(const char *s) {     // hhmmss.sss
    if (!digits(s, 6) || two(s) > 23 || two(s + 2) > 59 || two(s + 4) > 60) return -1;
    float part = 0;
    if (s[6] == '.' && s[7] && !number(s + 6, &part)) return -1;
    return (two(s) * 3600 + two(s + 2) * 60 + two(s + 4)) * 1000 + (int32_t)lrintf(part * 1000);
}

int64_t nmea_days(int y, int m, int d) {        // H. Hinnant's algorithm
    y -= m <= 2;
    int era = y / 400, yoe = y - era * 400, doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
    return era * 146097LL + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468;
}

static int system_of(const char *talker) {      // as in GSA's last field: 1 GPS, 2 GLONASS, 3 Galileo, 4 BeiDou, 5 QZSS, 6 NavIC; 0 = mixed
    static const char *const of[] = { "GP1", "GL2", "GA3", "GB4", "BD4", "GQ5", "QZ5", "GI6" };
    for (size_t i = 0; i < sizeof of / sizeof *of; i++) if (talker[0] == of[i][0] && talker[1] == of[i][1]) return of[i][2] - '0';
    return 0;
}

// ---------------------------------------------------------------- one moment

static bool finish(nmea_t *n, int64_t now) {
    nmea_fix_t *f = &n->cur;
    if (!n->open) return false;
    n->open = false;
    n->moments++;
    n->last = n->moment;
    n->last_ms = now;
    float hdop = 0;
    int used = 0;
    for (int i = 0; i < 7; i++) {
        if (!n->gsa[i].ms || now - n->gsa[i].ms > 3000) continue;
        if (n->gsa[i].type > f->type) f->type = n->gsa[i].type;
        if (n->gsa[i].hdop > 0) hdop = n->gsa[i].hdop;
        used += n->gsa[i].used;
    }
    if (f->type < 2) f->type = 0;
    if (!f->gga) f->sats = (uint8_t)used;
    if (!(f->hdop > 0)) f->hdop = hdop;
    if (!f->has_speed && n->vtg.is) {
        f->has_speed = true;
        f->speed_kmh = n->vtg.kmh;
        f->has_course = n->vtg.has_deg;
        f->course_deg = n->vtg.deg;
    }
    n->vtg.is = false;
    n->fix = *f;
    return true;
}

// RMC, GGA and GST carry the time they belong to: another time is another moment.
static bool belongs(nmea_t *n, const char *utc, int64_t now) {
    int32_t t = time_of_day(utc);
    if (n->open && n->moment != t) n->ended = finish(n, now);
    if (n->open) return true;
    if (t >= 0 && t == n->last && now - n->last_ms < 900) return false;     // late, its moment is already out
    memset(&n->cur, 0, sizeof n->cur);
    n->cur.at_ms = now;
    n->moment = t;
    return n->open = true;
}

static void position(nmea_fix_t *c, char **f) {
    double lat, lon;
    if (!coordinate(f[0], f[1], 'N', 'S', 90, &lat) || !coordinate(f[2], f[3], 'E', 'W', 180, &lon)) return;
    c->lat = lat;
    c->lon = lon;
    c->has_pos = true;
}

static void rmc(nmea_t *n, char **f, int count_f) {     // time, status, lat, N/S, lon, E/W, knots, course, date, variation, E/W, mode
    nmea_fix_t *c = &n->cur;
    c->rmc = true;
    c->rmc_ok = f[2][0] == 'A';
    if (!c->rmc_ok) return;
    if (!c->gga) {
        static const char modes[] = "NADPRFEMS";        // none, autonomous, differential, precise, RTK, float RTK, estimated, typed in, simulated
        static const uint8_t quality[] = { 0, 1, 2, 2, 4, 5, 6, 7, 8 };
        const char *m = count_f > 12 && f[12][0] ? strchr(modes, f[12][0]) : NULL;
        c->quality = m ? quality[m - modes] : 1;
        position(c, f + 3);
    }
    float v;
    if (number(f[7], &v) && v >= 0) { c->speed_kmh = v * 1.852f; c->has_speed = true; }
    if (number(f[8], &v)) { c->course_deg = v; c->has_course = true; }
    if (n->moment >= 0 && strlen(f[9]) == 6 && digits(f[9], 6)) {
        int d = two(f[9]), m = two(f[9] + 2), y = 2000 + two(f[9] + 4);
        if (d >= 1 && d <= 31 && m >= 1 && m <= 12) c->utc_ms = nmea_days(y, m, d) * 86400000 + n->moment;
    }
}

static void gga(nmea_t *n, char **f) {      // time, lat, N/S, lon, E/W, quality, satellites, HDOP, altitude
    nmea_fix_t *c = &n->cur;
    c->gga = true;
    c->quality = count(f[6]);
    c->sats = count(f[7]);
    if (!number(f[8], &c->hdop) || c->hdop < 0) c->hdop = 0;
    if (c->quality) position(c, f + 2);     // more digits than RMC's in some receivers
    c->has_alt = c->quality && number(f[9], &c->alt_m);
}

static void gsa(nmea_t *n, int sys, char **f, int count_f, int64_t now) {      // mode, type, 12 satellites, PDOP, HDOP, VDOP, system (NMEA 4.1)
    if (count_f > 18 && f[18][0] >= '1' && f[18][0] <= '6' && !f[18][1]) sys = f[18][0] - '0';
    n->gsa[sys].type = count(f[2]);
    n->gsa[sys].used = 0;
    for (int i = 3; i < 15; i++) n->gsa[sys].used += f[i][0] != 0;
    if (!number(f[16], &n->gsa[sys].hdop)) n->gsa[sys].hdop = 0;
    n->gsa[sys].ms = now;
}

static void gsv(nmea_t *n, int sys, char **f, int64_t now) {    // a series for each signal in newer receivers: the largest one counts
    uint8_t v = count(f[3]);
    if (n->gsv[sys].moment != n->moments || v > n->gsv[sys].view) n->gsv[sys].view = v;
    n->gsv[sys].moment = n->moments;
    n->gsv[sys].ms = now;
}

static void text(nmea_t *n, const char *t) {    // "ANTENNA OPEN" (Quectel), "ANTSTATUS=OPEN" (u-blox)
    const char *s = !strncmp(t, "ANTENNA ", 8) ? t + 8 : !strncmp(t, "ANTSTATUS=", 10) ? t + 10 : NULL;
    const char *word = !s ? NULL : !strncmp(s, "OK", 2) ? "ok" : !strncmp(s, "OPEN", 4) ? "open" : !strncmp(s, "SHORT", 5) ? "short" : "";
    if (word) strcpy(n->antenna, word);
}

static void sentence(nmea_t *n, char *s, int64_t now) {     // "GPRMC,..." without '$' and "*hh"
    char *f[FIELDS];
    static char none[] = "";
    int c = 1;
    f[0] = s;
    for (char *p = s; *p && c < FIELDS; p++) if (*p == ',') { *p = 0; f[c++] = p + 1; }
    for (int i = c; i < FIELDS; i++) f[i] = none;
    if (strlen(f[0]) != 5) return;          // "P...": a maker's own
    const char *type = f[0] + 2;
    int sys = system_of(f[0]);
    if (!strcmp(type, "RMC") && c >= 10) { if (belongs(n, f[1], now)) rmc(n, f, c); }
    else if (!strcmp(type, "GGA") && c >= 10) { if (belongs(n, f[1], now)) gga(n, f); }
    else if (!strcmp(type, "GST") && c >= 8) {
        float a, b;
        if (belongs(n, f[1], now) && number(f[6], &a) && number(f[7], &b)) n->cur.err_m = hypotf(a, b);
    } else if (!strcmp(type, "GSA") && c >= 18) gsa(n, sys, f, c, now);
    else if (!strcmp(type, "GSV") && c >= 4) gsv(n, sys, f, now);
    else if (!strcmp(type, "VTG") && c >= 8 && number(f[7], &n->vtg.kmh)) {
        n->vtg.has_deg = number(f[1], &n->vtg.deg);
        n->vtg.is = true;
    } else if (!strcmp(type, "TXT") && c >= 5) text(n, f[4]);
}

// ---------------------------------------------------------------- bytes

static bool line_done(nmea_t *n, int64_t now) {
    n->line[n->len] = 0;
    char *star = strrchr(n->line, '*');
    uint8_t sum = 0;
    int h = star ? hex(star[1]) : -1, l = h >= 0 ? hex(star[2]) : -1;
    for (char *p = n->line; l >= 0 && p < star; p++) sum ^= (uint8_t)*p;
    if (l < 0 || sum != h * 16 + l) { n->bad++; return false; }
    snprintf(n->raw[n->raw_at], sizeof n->raw[0], "$%.*s", (int)sizeof n->raw[0] - 2, n->line);
    n->raw_at = (n->raw_at + 1) % NMEA_RAW;
    *star = 0;
    n->sentences++;
    n->good_ms = now;
    sentence(n, n->line, now);
    return true;
}

bool nmea_feed(nmea_t *n, char c, int64_t now) {
    n->ended = false;
    n->byte_ms = now;
    if (c == '$') { n->len = 0; return false; }
    if (n->len < 0) return false;
    if (c == '\r' || c == '\n') {
        if (n->len > 0) line_done(n, now);
        n->len = -1;
    } else if (n->len < (int)sizeof n->line - 1 && c >= 0x20 && c < 0x7f) n->line[n->len++] = c;
    else n->len = -1;                       // too long, or binary: no NMEA at this bit rate
    return n->ended;
}

bool nmea_idle(nmea_t *n, int64_t now) { return n->open && now - n->byte_ms >= QUIET_MS && finish(n, now); }

void nmea_reset(nmea_t *n) {
    n->len = n->last = -1;
    n->open = false;
    n->good_ms = 0;
    n->antenna[0] = 0;
    memset(n->gsa, 0, sizeof n->gsa);
    memset(n->gsv, 0, sizeof n->gsv);
    memset(&n->vtg, 0, sizeof n->vtg);
}

int nmea_view(const nmea_t *n, int64_t now) {
    int sum = 0;
    for (int i = 0; i < 7; i++) if (n->gsv[i].ms && now - n->gsv[i].ms < 10000) sum += n->gsv[i].view;
    return sum;
}
