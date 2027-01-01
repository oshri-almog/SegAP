#include "location_rules.h"
#include <math.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

static bool num(const cJSON *o, const char *key, double *out) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    if (!cJSON_IsNumber(v) || !isfinite(v->valuedouble)) return false;
    *out = v->valuedouble;
    return true;
}
static float numf(const cJSON *o, const char *key, bool *has) {
    double v = 0;
    bool ok = num(o, key, &v);
    if (has) *has = ok;
    return (float)v;
}

bool loc_from_board(const cJSON *status, const char *serial, int64_t at, loc_fix_t *out, int64_t *utc_ms) {
    const cJSON *g = cJSON_GetObjectItemCaseSensitive(status, "gps");
    const cJSON *type = cJSON_GetObjectItemCaseSensitive(g, "fix_type");
    nmea_fix_t *f = &out->f;
    double v, age = 0;
    char why[64];
    memset(out, 0, sizeof *out);
    *utc_ms = 0;
    if (!cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(g, "fix"))) return false;
    if (num(g, "utc", &v) && v > 0 && v < 1e11) *utc_ms = (int64_t)v * 1000;
    f->has_pos = num(g, "lat", &f->lat) && num(g, "lon", &f->lon) && fabs(f->lat) <= 90 && fabs(f->lon) <= 180;
    f->gga = true;
    f->quality = num(g, "quality", &v) && v >= 0 && v < 10 ? (uint8_t)v : 1;
    f->sats = num(g, "sats_used", &v) && v >= 0 && v < 256 ? (uint8_t)v : 0;
    f->hdop = numf(g, "hdop", NULL);
    f->type = cJSON_IsString(type) && !strcmp(type->valuestring, "3d") ? 3 : 2;
    f->alt_m = numf(g, "alt_m", &f->has_alt);
    f->speed_kmh = numf(g, "speed_kmh", &f->has_speed);
    f->course_deg = numf(g, "course_deg", &f->has_course);
    num(g, "fix_age_s", &age);
    f->at_ms = at - (age > 0 && age < 1e6 ? (int64_t)(age * 1000) : 0);
    out->lat = f->lat;
    out->lon = f->lon;
    snprintf(out->serial, sizeof out->serial, "%s", serial);
    gps_bad(f, why, sizeof why);
    return !*why;
}

void loc_board(loc_t *l, const loc_fix_t *fix) {
    loc_fix_t *to = &l->board[0];
    for (int i = 0; i < LOC_BOARDS; i++) {
        loc_fix_t *b = &l->board[i];
        if (!strcmp(b->serial, fix->serial)) { to = b; break; }
        if (*to->serial && (!*b->serial || b->f.at_ms < to->f.at_ms)) to = b;      // a free place, else the oldest
    }
    bool same = !strcmp(to->serial, fix->serial);
    float limit = 2 * gps_accuracy(&fix->f);
    bool still = same && fix->f.has_speed && fix->f.speed_kmh < 1.5f && gps_distance(to->lat, to->lon, fix->lat, fix->lon) <= (limit < 15 ? 15 : limit);
    double lat = to->lat, lon = to->lon;
    *to = *fix;
    if (still) { to->lat = lat; to->lon = lon; }
}

static bool better(const loc_fix_t *a, const loc_fix_t *b) {
    if (a->f.type != b->f.type) return a->f.type > b->f.type;
    return (a->f.hdop > 0 ? a->f.hdop : 99) < (b->f.hdop > 0 ? b->f.hdop : 99);
}

static const loc_fix_t *pick_board(loc_t *l, int64_t now) {
    const loc_fix_t *best = NULL;
    for (int i = 0; i < LOC_BOARDS; i++) {
        const loc_fix_t *b = &l->board[i];
        if (!*b->serial) continue;
        if (!strcmp(b->serial, l->chosen) && now - b->f.at_ms < LOC_BOARD_OLD_MS) return b;     // stays: two boards side by side would take turns
        if (now - b->f.at_ms < LOC_BOARD_NEW_MS && (!best || better(b, best))) best = b;
    }
    strcpy(l->chosen, best ? best->serial : "");
    return best;
}

static bool fixed(const loc_cfg_t *c, segap_location_t *out) {
    if (!c->has_fixed) return false;
    out->lat = c->lat;
    out->lon = c->lon;
    strcpy(out->source, "fixed");
    return true;
}

bool loc_pick(loc_t *l, const loc_cfg_t *c, int64_t now, int64_t clock_ms, segap_location_t *out) {
    memset(out, 0, sizeof *out);
    if (c->prefer_fixed && fixed(c, out)) return true;
    const loc_fix_t *b = NULL;
    if (l->has_own && now - l->own.f.at_ms < GPS_LIVE_MS) b = &l->own;
    else if (c->use_boards) b = pick_board(l, now);
    if (!b) return fixed(c, out);
    const nmea_fix_t *f = &b->f;
    int64_t age = now > f->at_ms ? now - f->at_ms : 0;
    out->lat = b->lat;
    out->lon = b->lon;
    out->alt_m = f->alt_m;
    out->has_alt = f->has_alt;
    out->speed_kmh = f->speed_kmh;
    out->has_course = f->has_course && f->speed_kmh > 5;        // slower, it is noise
    if (out->has_course) out->course_deg = f->course_deg;
    out->hdop = f->hdop;
    out->acc_m = gps_accuracy(f);
    out->sats = f->sats;
    out->live = true;
    out->age_ms = (uint32_t)age;
    // By the device's clock where there is one: the server drops a position whose time is far from that of the report
    out->time_ms = clock_ms ? clock_ms - age : f->utc_ms;
    strcpy(out->source, b == &l->own ? "gps" : "board");
    strcpy(out->serial, b->serial);
    return true;
}

bool loc_public(const loc_cfg_t *c, segap_location_t *p) {
    if (!strcmp(p->source, "fixed")) return true;
    if (!c->share || !p->live) return false;
    if (!c->precision_m) return true;
    double step = c->precision_m / 111195.0;
    p->lat = round(p->lat / step) * step;
    if (p->lat > 90) p->lat = 90;
    if (p->lat < -90) p->lat = -90;
    double across = cos(p->lat * 3.14159265358979323846 / 180);
    step /= across < 0.01 ? 0.01 : across;
    p->lon = round(p->lon / step) * step;
    if (p->lon > 180) p->lon -= 360;
    if (p->lon < -180) p->lon += 360;
    if (p->acc_m < c->precision_m) p->acc_m = c->precision_m;
    p->has_alt = p->has_course = false;         // these would say more about the place than the grid
    p->alt_m = p->course_deg = 0;
    return true;
}

bool loc_track(loc_track_t *t, const segap_location_t *p, int64_t now) {
    if (!p->live || !p->time_ms) return false;
    bool add = !t->any || now - t->at >= 300000;
    if (!add) {
        double d = gps_distance(t->last.lat, t->last.lon, p->lat, p->lon);
        double turn = p->has_course && t->last.has_course ? fabs(remainder(p->course_deg - t->last.course_deg, 360)) : 0;
        add = d >= 10 || (d >= 3 && turn >= 10);
    }
    if (add) { t->any = true; t->last = *p; t->at = now; }
    return add;
}

void loc_track_line(const segap_location_t *p, char *out, size_t size) {
    char when[24], alt[12] = "", course[8] = "";
    time_t s = (time_t)(p->time_ms / 1000);
    struct tm tm;
    gmtime_r(&s, &tm);
    strftime(when, sizeof when, "%Y-%m-%dT%H:%M:%SZ", &tm);
    if (p->has_alt) snprintf(alt, sizeof alt, "%.1f", p->alt_m);
    if (p->has_course) snprintf(course, sizeof course, "%.0f", p->course_deg);
    snprintf(out, size, "%s,%.6f,%.6f,%s,%.1f,%s,%.0f,%d", when, p->lat, p->lon, alt, p->speed_kmh, course, p->acc_m, p->sats);
}
