// test/run.sh gps: sentences, filter, clock, search, which position counts (segap_gps, without ESP-IDF)
#include "gps_filter.h"
#include "gps_find.h"
#include "gps_play.h"
#include "location_rules.h"
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define NEAR(a, b, d) (fabs((double)(a) - (double)(b)) < (d))
#define DAY 1798761600000       // 2027-01-01

static char *load(const char *name) {
    FILE *f = fopen(name, "rb");
    assert(f);
    char *s = calloc(1, 400000);
    assert(fread(s, 1, 399999, f) > 1000);
    fclose(f);
    return s;
}

static const char *sum(const char *s) {     // adds '$' and the checksum
    static char out[4][200];
    static int k;
    unsigned x = 0;
    for (const char *p = s; *p; p++) x ^= (unsigned char)*p;
    k = (k + 1) % 4;
    snprintf(out[k], sizeof out[k], "$%s*%02X\r\n", s, x);
    return out[k];
}


static bool feed(nmea_t *n, const char *s, int64_t now) {
    bool any = false;
    for (; *s; s++) if (nmea_feed(n, *s, now)) any = true;
    return any;
}

// ---------------------------------------------------------------- sentences

static void test_sentences(void) {
    nmea_t n = { 0 };
    nmea_reset(&n);
    // RMC and GGA of one second are one fix, whatever stands between them; the burst's end closes it
    assert(!feed(&n, sum("GPRMC,120000.00,A,5128.6140,N,00000.0300,W,10.0,271.5,010127,,,A"), 1000));
    feed(&n, sum("GPVTG,271.5,T,,M,10.0,N,18.5,K,A"), 1010);
    feed(&n, sum("GPGGA,120000.00,5128.6140,N,00000.0300,W,1,07,1.3,46.9,M,45.4,M,,"), 1020);
    assert(!nmea_idle(&n, 1200) && nmea_idle(&n, 1300) && !nmea_idle(&n, 1400));
    nmea_fix_t f = n.fix;
    assert(f.rmc && f.rmc_ok && f.gga && f.has_pos && NEAR(f.lat, 51.4769, 1e-7) && NEAR(f.lon, -0.0005, 1e-7) && f.at_ms == 1000);
    assert(f.quality == 1 && f.sats == 7 && NEAR(f.hdop, 1.3, 1e-6) && NEAR(f.alt_m, 46.9, 1e-5) && NEAR(f.speed_kmh, 18.52, 1e-4) && NEAR(f.course_deg, 271.5, 1e-4));
    assert(f.utc_ms == DAY + 12 * 3600000);
    // The next second's first sentence closes the one before; GGA alone, south and east; GST's error
    assert(!feed(&n, sum("GNGGA,120001.50,3352.0000,S,15112.0000,E,2,12,0.7,5.0,M,,M,,"), 2000));
    feed(&n, sum("GNGST,120001.50,20,,,,3.0,4.0,9.0"), 2000);
    assert(feed(&n, sum("GNGGA,120002.50,3352.0000,S,15112.0000,E,2,12,0.7,5.0,M,,M,,"), 2100));
    assert(NEAR(n.fix.lat, -33.866667, 1e-6) && NEAR(n.fix.lon, 151.2, 1e-6) && NEAR(n.fix.err_m, 5, 1e-5) && !n.fix.rmc && !n.fix.utc_ms && !n.fix.has_speed);
    nmea_idle(&n, 3000);
    // A sentence of a moment that is already out doesn't open it again
    feed(&n, sum("GNRMC,120002.50,A,3352.0000,S,15112.0000,E,0.0,,010127,,,A"), 3100);
    assert(!nmea_idle(&n, 3500));
    // Without GGA: RMC's mode is the quality, GSA gives HDOP and the count
    feed(&n, sum("GNGSA,A,3,02,05,07,13,,,,,,,,,1.6,0.9,1.3,1"), 4000);
    feed(&n, sum("GNGSA,A,2,65,66,,,,,,,,,,,1.6,0.9,1.3,2"), 4000);
    feed(&n, sum("GNRMC,120004.00,A,5128.6140,N,00000.0300,W,0.0,,010127,,,D"), 4000);
    assert(nmea_idle(&n, 4300) && n.fix.quality == 2 && n.fix.sats == 6 && n.fix.type == 3 && NEAR(n.fix.hdop, 0.9, 1e-6) && !n.fix.has_course);
    // Antenna words of both makers
    feed(&n, sum("GPTXT,01,01,01,ANTENNA OPEN"), 5000);
    assert(!strcmp(n.antenna, "open"));
    feed(&n, sum("GNTXT,01,01,02,ANTSTATUS=OK"), 5000);
    assert(!strcmp(n.antenna, "ok"));
    // What is broken is counted and changes nothing
    uint32_t bad = n.bad, good = n.sentences;
    feed(&n, "$GPRMC,120010.00,A,5128.6140,N*00\r\n$GPRMC\r\n$GPGGA*4\r\n$*\r\nrubbish\r\n\xff\xfe$\x80\x81\r\n", 6000);
    assert(n.bad == bad + 4 && n.sentences == good && !n.open);
    char big[400];
    memset(big, 'A', sizeof big);
    big[0] = '$';
    big[399] = 0;
    feed(&n, big, 6000);
    feed(&n, sum("GNGGA,120011.00,5128.6140,N,00000.0300,W,1,07,1.3,46.9,M,45.4,M,,"), 7000);
    assert(nmea_idle(&n, 8000));
    // Values that can't be: no position, no time, no crash
    static const char *const odd[] = { "GPRMC,250000.00,A,9128.0,N,00000.0,W,x,y,320127,,,A", "GPRMC,1200,A,5160.0,N,18100.0,E,-5,,01012,,,Z", "GPGGA,120012,5128.6,X,1,E,9,999,nan,inf,M,,M,,",
                                       "GPGSA,A,3", "GPGSV,1,1,999", "GPRMC,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,", "GPGGA,,,,,,,,,,,", "PMTK001,0,3", "GPGST,1,2,3,4,5,6,7", "GPVTG,,,,,,,,,", "GPTXT,1,1,1," };
    for (size_t i = 0; i < sizeof odd / sizeof *odd; i++) {
        feed(&n, sum(odd[i]), 10000 + i * 1000);
        if (nmea_idle(&n, 10500 + i * 1000)) assert(!n.fix.has_pos && !n.fix.utc_ms);
    }
    assert(nmea_days(1970, 1, 1) == 0 && nmea_days(2027, 1, 1) * 86400000 == DAY && nmea_days(2028, 2, 29) + 1 == nmea_days(2028, 3, 1));
    // Any bytes: only the sanitizers look
    srand(1);
    for (int i = 0; i < 300000; i++) { nmea_feed(&n, rand() % 5 ? "$GPRMCGSAV,*0123456789.\r\n"[rand() % 25] : (char)rand(), 30000 + i); if (i % 1000 == 0) nmea_idle(&n, 31000 + i); }
}

// ---------------------------------------------------------------- the recordings through the filter

typedef struct { int fixes, view; double far; gps_filter_t g; nmea_t n; int64_t clock_at; } run_t;

static void play_file(const char *name, run_t *r, double lat, double lon) {
    char *all = load(name), *at = strchr(all, '$');
    int64_t now = 1000;
    gps_clock_t c = { 0 };
    memset(r, 0, sizeof *r);
    nmea_reset(&r->n);
    while (*at) {       // a burst a second begins with the same type as the first one
        char *first = strchr(all, '$'), *next = strstr(at + 8, (char[8]){ first[0], first[1], first[2], first[3], first[4], first[5], first[6] });
        char keep = next ? *next : 0;
        if (next) *next = 0;
        feed(&r->n, at, now);
        if (nmea_idle(&r->n, now + 300)) {
            r->fixes++;
            gps_verdict_t v = gps_filter(&r->g, &r->n.fix);
            if (v <= GPS_HELD) { double d = gps_distance(lat, lon, r->g.lat, r->g.lon); if (d > r->far) r->far = d; }
            if (gps_clock(&c, &r->n.fix, DAY - 86400000) && !r->clock_at) r->clock_at = now;
        }
        r->view = nmea_view(&r->n, now);
        if (!next) break;
        *next = keep;
        at = next;
        now += 1000;
    }
    free(all);
}

static void test_recordings(void) {
    static run_t r;
    play_file("l76k_cold.nmea", &r, 51.4769, 0.0005);
    assert(r.fixes == 90 && r.n.bad == 0 && r.view == 11 && !strcmp(r.n.antenna, "ok"));
    // 15 s without a position and 3 estimated ones are refused; then parked: the mark doesn't move though the fixes wander by metres
    assert(r.g.count[GPS_REFUSED] == 18 && r.g.count[GPS_WAITING] == 2 && r.g.count[GPS_TAKEN] <= 3 && r.g.count[GPS_HELD] >= 67 && r.far < 12);
    assert(r.clock_at == 1000 + 17 * 1000);     // the third valid RMC in a row
    play_file("ublox_drive.nmea", &r, 51.4769, 0.0005);
    assert(r.fixes == 100 && r.n.bad == 0 && r.view == 8 + 3 + 3);       // the largest GPS series, not the last one
    assert(r.g.count[GPS_REFUSED] == 0 && r.g.count[GPS_WAITING] == 2 && NEAR(r.far, 500, 5) && NEAR(r.g.acc_m, 3, 1e-6));
    assert(r.g.count[GPS_HELD] > 40 && r.g.count[GPS_TAKEN] > 48);
}

static void test_play(void) {
    nmea_t n = { 0 };
    gps_filter_t g = { 0 };
    char b[1024];
    int s = 0;
    double far = 0;
    nmea_reset(&n);
    for (; gps_play(s, DAY + s * 1000, b, sizeof b); s++) {
        feed(&n, b, s * 1000);
        assert(nmea_idle(&n, s * 1000 + 300));
        gps_filter(&g, &n.fix);
        double d = gps_distance(51.4769, 0.0005, g.lat, g.lon);
        if (g.have && d > far) far = d;
    }
    assert(s == PLAY_SECONDS && n.bad == 0 && g.count[GPS_REFUSED] == 1 && far < 410 && far > 390);     // the jump of 5 km never shows
}

// ---------------------------------------------------------------- filter and clock, rule by rule

static nmea_fix_t at(double north_m, double kmh, int64_t ms) {
    return (nmea_fix_t){ .has_pos = true, .rmc = true, .gga = true, .rmc_ok = true, .has_speed = true, .lat = 10 + north_m / 111195, .lon = 20, .speed_kmh = (float)kmh, .hdop = 1, .quality = 1, .sats = 9,
                         .at_ms = ms, .utc_ms = DAY + ms };
}

static gps_verdict_t put(gps_filter_t *g, double north_m, double kmh, int64_t ms) { nmea_fix_t f = at(north_m, kmh, ms); return gps_filter(g, &f); }

static void test_filter(void) {
    gps_filter_t g = { 0 };
    char why[64];
    nmea_fix_t f = at(0, 0, 0);
#define BAD(change, text) do { f = at(0, 0, 0); change; gps_bad(&f, why, sizeof why); assert(strstr(why, text)); } while (0)
    BAD(f.rmc_ok = false, "no position"); BAD(f.quality = 0, "no position"); BAD(f.has_pos = false, "no position"); BAD(f.lat = f.lon = 0, "no position");
    BAD(f.quality = 6, "estimates"); BAD(f.quality = 8, "not measured"); BAD(f.sats = 3, "only 3"); BAD(f.hdop = 8.1f, "HDOP");
    f = at(0, 0, 0); gps_bad(&f, why, sizeof why); assert(!*why);
    // The first ones must agree
    assert(put(&g, 0, 0, 1000) == GPS_WAITING && put(&g, 500, 0, 2000) == GPS_WAITING && put(&g, 505, 0, 3000) == GPS_WAITING && !g.have && put(&g, 510, 0, 4000) == GPS_TAKEN);
    // A jump is refused; what comes back to the truth is fine; five that agree are the new truth
    assert(put(&g, 9000, 0, 5000) == GPS_REFUSED && !strcmp(g.why, "a jump") && put(&g, 510, 0, 6000) <= GPS_HELD && !*g.why);
    for (int i = 0; i < 4; i++) assert(put(&g, 90000 + i, 0, 7000 + i * 1000) == GPS_REFUSED);
    assert(put(&g, 90000, 0, 11000) == GPS_TAKEN && NEAR(gps_distance(10, 20, g.lat, g.lon), 90000, 1));
    // Jumps in all directions don't become one
    for (int i = 0; i < 20; i++) assert(put(&g, i % 2 ? 200000 : 300000, 0, 12000 + i * 100) == GPS_REFUSED);
    // Standing: stays; three in a row further away move it; one alone doesn't, nor one reading of some speed
    memset(&g, 0, sizeof g);
    for (int i = 0; i < 4; i++) put(&g, 0, 0.3, i * 1000);
    double lat = g.lat;
    assert(put(&g, 9, 0.3, 4000) == GPS_HELD && put(&g, 20, 0.3, 5000) == GPS_HELD && put(&g, 1, 2.5, 6000) == GPS_HELD && g.lat == lat);
    assert(put(&g, 20, 0.3, 7000) == GPS_HELD && put(&g, 21, 0.3, 8000) == GPS_HELD && g.lat == lat && put(&g, 20, 0.3, 9000) == GPS_TAKEN && g.lat != lat);
    // Walking pace after three, driving at once
    assert(put(&g, 21, 3, 10000) == GPS_HELD && put(&g, 22, 3, 11000) == GPS_HELD && put(&g, 23, 3, 12000) == GPS_TAKEN);
    put(&g, 23, 0, 13000);
    assert(put(&g, 30, 30, 14000) == GPS_TAKEN);
    assert(NEAR(gps_distance(0, 179.999, 0, -179.999), 222.4, 1));
}

static void test_clock(void) {
    gps_clock_t c = { 0 };
    nmea_fix_t f = at(0, 0, 1000);
    assert(!gps_clock(&c, &f, DAY));
    f = at(0, 0, 2000); assert(!gps_clock(&c, &f, DAY));
    f = at(0, 0, 3100); f.utc_ms = DAY + 3000; assert(gps_clock(&c, &f, DAY));
    f = at(0, 0, 4000); f.utc_ms = DAY + 9000; assert(!gps_clock(&c, &f, DAY));        // jumped
    f = at(0, 0, 5000); f.utc_ms = DAY + 10000; assert(!gps_clock(&c, &f, DAY));
    f = at(0, 0, 6000); f.utc_ms = DAY + 11000; assert(gps_clock(&c, &f, DAY));
    f = at(0, 0, 7000); f.utc_ms = DAY + 12000; f.rmc_ok = false; assert(!gps_clock(&c, &f, DAY));
    f = at(0, 0, 7000); f.utc_ms -= 1024LL * 7 * 86400000; assert(!gps_clock(&c, &f, DAY));      // lost count of the weeks
    assert(!gps_date_ok(DAY + 16LL * 366 * 86400000, DAY) && gps_date_ok(DAY + 1, DAY) && !gps_date_ok(0, DAY));
}

// ---------------------------------------------------------------- the search

static struct { int8_t pin, noise; uint32_t baud, pulse; int8_t kept[8]; bool open, watching, silent, no_uart; int8_t rx; uint32_t rate; int n_pins, opens; int64_t now, sent; int second; char b[2048]; size_t n, at; } hw;
static int fixes;
static void count_fix(const nmea_fix_t *f) { assert(f->has_pos); fixes++; }

int gps_hw_pins(int8_t out[FIND_PINS]) {
    static const int8_t p[] = { 32, 33, 4, 5 };
    memcpy(out, p, 4);
    return hw.n_pins;
}
void gps_hw_keep(int8_t pin) { assert(!hw.open || pin == hw.rx); }
void gps_hw_watch(const int8_t *pins, int n) { assert(!hw.watching && !hw.open && n == hw.n_pins && pins[0] == 32); hw.watching = true; }
void gps_hw_watched(gps_edges_t *out) {
    static const int8_t p[] = { 32, 33, 4, 5 };
    assert(hw.watching);
    hw.watching = false;
    for (int i = 0; i < hw.n_pins; i++)
        out[i] = p[i] == hw.pin && !hw.silent ? (gps_edges_t){ 3000, hw.pulse } : p[i] == hw.noise ? (gps_edges_t){ 9000, 3 } : (gps_edges_t){ i, UINT32_MAX };
}
bool gps_hw_open(int8_t rx, uint32_t baud) { hw.opens++; hw.open = !hw.no_uart; hw.rx = rx; hw.rate = baud; return hw.open; }
void gps_hw_close(void) { hw.open = false; }
int gps_hw_read(void *buf, int n, uint32_t ms) {
    assert(hw.open);
    hw.now += ms;
    if (hw.silent || (hw.rx != hw.pin && hw.rx != hw.noise)) return 0;
    if (hw.rx != hw.pin || hw.rate != hw.baud) { for (int i = 0; i < 20; i++) ((char *)buf)[i] = "\xf0$U\x80*"[i % 5]; return 20; }
    if (hw.now - hw.sent >= 1000) { hw.sent = hw.now; gps_play(hw.second++ % PLAY_SECONDS, DAY + hw.now, hw.b, sizeof hw.b); hw.n = strlen(hw.b); hw.at = 0; }
    int k = (int)(hw.n - hw.at) < n ? (int)(hw.n - hw.at) : n;
    memcpy(buf, hw.b + hw.at, (size_t)k);
    hw.at += (size_t)k;
    return k;
}

static gps_find_t find;
static nmea_t reader;
static int64_t run_until(gps_find_state_t want, int64_t max_ms) {
    int64_t from = hw.now;
    while (find.state != want) { assert(hw.now - from <= max_ms); hw.now += gps_find_step(&find, &reader, hw.now, count_fix); }
    return hw.now - from;
}

static void test_search(void) {
    assert(gps_rate_of(104) == 9600 && gps_rate_of(9) == 115200 && gps_rate_of(8) == 115200 && gps_rate_of(208) == 4800 && gps_rate_of(2) == 460800 && !gps_rate_of(5000) && !gps_rate_of(UINT32_MAX) && !gps_rate_of(0));
    hw.now = 1000; hw.n_pins = 4; hw.noise = -1;
    // Found at once by the pulse
    hw.pin = 33; hw.baud = 38400; hw.pulse = 26;
    gps_find_start(&find, 0, hw.now);
    assert(run_until(FIND_RUN, 5000) < 5000 && find.rx == 33 && find.baud == 38400 && hw.opens == 1);
    for (int i = 0; i < 100; i++) hw.now += gps_find_step(&find, &reader, hw.now, count_fix);
    assert(fixes >= 9 && find.state == FIND_RUN);
    // Pulled out: after 15 s it searches, doesn't find, tries again after a minute, and finds the one at another pin and rate
    hw.silent = true;
    assert(run_until(FIND_EDGES, 17000) >= 15000);
    run_until(FIND_NONE, 3000);
    assert(find.why == FIND_QUIET && find.rx == -1);
    hw.silent = false; hw.pin = 4; hw.baud = 9600; hw.pulse = 104;
    assert(run_until(FIND_EDGES, 61000) >= 59000);
    run_until(FIND_RUN, 5000);
    assert(find.rx == 4 && find.baud == 9600 && !find.tries);
    // A wrong pulse and a noisier pin before it: still found, by trying
    hw.noise = 5; hw.pulse = 3; hw.opens = 0;
    gps_find_start(&find, 0, hw.now);
    run_until(FIND_RUN, 60000);
    assert(find.rx == 4 && find.baud == 9600 && hw.opens > 8);
    // Noise only; a bit rate that is set and wrong; no pin; no UART
    hw.pin = 32; hw.silent = true;
    gps_find_start(&find, 0, hw.now); run_until(FIND_NONE, 60000); assert(find.why == FIND_NO_NMEA && find.order[0] == 5);
    hw.noise = -1; hw.silent = false; hw.opens = 0;
    gps_find_start(&find, 115200, hw.now); run_until(FIND_NONE, 60000); assert(find.why == FIND_NO_NMEA && hw.opens == 1);
    hw.no_uart = true;
    gps_find_start(&find, 0, hw.now); run_until(FIND_NONE, 60000); assert(find.why == FIND_NO_UART);
    hw.n_pins = 0;
    gps_find_start(&find, 0, hw.now); run_until(FIND_NONE, 60000); assert(find.why == FIND_NO_PIN);
    // Three times after a minute, then every ten
    for (int i = 0; i < 3; i++) { int64_t t = hw.now; while (find.since <= t) hw.now += gps_find_step(&find, &reader, hw.now, count_fix); assert(hw.now - t <= 62000); }
    int64_t t = hw.now;
    while (find.since <= t) hw.now += gps_find_step(&find, &reader, hw.now, count_fix);
    assert(hw.now - t >= 600000);
    gps_find_stop(&find);
    assert(find.state == FIND_OFF && !hw.open && !hw.watching);
}

// ---------------------------------------------------------------- which position counts

static loc_fix_t board(const char *serial, double lat, int type, double hdop, int64_t ms) {
    loc_fix_t b = { .lat = lat, .lon = 20, .f = { .has_pos = true, .gga = true, .quality = 1, .sats = 8, .lat = lat, .lon = 20, .hdop = (float)hdop, .type = (uint8_t)type, .at_ms = ms, .has_speed = true, .speed_kmh = 20 } };
    strcpy(b.serial, serial);
    return b;
}

static void test_choice(void) {
    loc_t l = { 0 };
    loc_cfg_t c = { .use_boards = true, .share = true };
    segap_location_t p;
    assert(!loc_pick(&l, &c, 1000, 0, &p));
    c.has_fixed = true; c.lat = 1; c.lon = 2;
    assert(loc_pick(&l, &c, 1000, 0, &p) && !strcmp(p.source, "fixed") && !p.live && p.lat == 1 && !p.time_ms);
    // The better board: 3D before 2D, then HDOP
    loc_fix_t a = board("00000000000A", 11, 2, 0.8, 100000), b = board("00000000000B", 12, 3, 2.0, 100000), d = board("00000000000D", 13, 3, 1.0, 100000);
    loc_board(&l, &a); loc_board(&l, &b);
    assert(loc_pick(&l, &c, 105000, DAY, &p) && !strcmp(p.source, "board") && !strcmp(p.serial, "00000000000B") && p.live && p.age_ms == 5000 && p.time_ms == DAY - 5000 && p.lat == 12);
    loc_board(&l, &d);          // better, but the one in use stays as long as it has a fix, and 30 s longer
    assert(loc_pick(&l, &c, 106000, 0, &p) && p.lat == 12);
    a.f.at_ms = d.f.at_ms = 149000;
    loc_board(&l, &a); loc_board(&l, &d);
    assert(loc_pick(&l, &c, 149000, 0, &p) && p.lat == 12 && loc_pick(&l, &c, 150001, 0, &p) && p.lat == 13);
    // The own receiver goes before; gone for 10 s, the board takes over; then the one that was set
    l.has_own = true;
    l.own = board("", 14, 3, 1, 151000);
    assert(loc_pick(&l, &c, 152000, 0, &p) && !strcmp(p.source, "gps") && !*p.serial && loc_pick(&l, &c, 161001, 0, &p) && p.lat == 13);
    assert(loc_pick(&l, &c, 260000, 0, &p) && !strcmp(p.source, "fixed"));
    c.has_fixed = false;
    assert(!loc_pick(&l, &c, 260000, 0, &p));
    // Switched off; prefer the one that was set
    d.f.at_ms = 300000;
    loc_board(&l, &d);
    c.use_boards = false;
    assert(!loc_pick(&l, &c, 300000, 0, &p));
    c.use_boards = c.has_fixed = c.prefer_fixed = true;
    assert(loc_pick(&l, &c, 300000, 0, &p) && !strcmp(p.source, "fixed"));
    // A fifth board takes the place of the oldest
    loc_t m = { 0 };
    for (int i = 0; i < 5; i++) { char s[13]; snprintf(s, sizeof s, "%012d", i); loc_fix_t x = board(s, i, 3, 1, 1000 + i); loc_board(&m, &x); }
    assert(!strcmp(m.board[0].serial, "000000000004") && !strcmp(m.board[3].serial, "000000000003"));
    // A board that stands still keeps its place
    loc_fix_t s = board("00000000000E", 10, 3, 1, 1000);
    s.f.speed_kmh = 0.5f;
    memset(&m, 0, sizeof m);
    loc_board(&m, &s);
    s.lat = 10 + 9 / 111195.0; loc_board(&m, &s); assert(m.board[0].lat == 10);
    s.lat = 10 + 40 / 111195.0; loc_board(&m, &s); assert(m.board[0].lat == s.lat);
}

static void test_board_json(void) {     // HaLowRouter 1.10.2's GET /api/status
    loc_fix_t f;
    int64_t utc;
    cJSON *o = cJSON_Parse("{\"gps\":{\"enabled\":true,\"state\":\"running\",\"fix\":true,\"fix_type\":\"3d\",\"quality\":1,\"lat\":51.4769,\"lon\":0.0005,\"alt_m\":46.2,\"speed_kmh\":0.4,"
                           "\"course_deg\":null,\"fix_age_s\":1,\"hdop\":0.95,\"sats_used\":9,\"sats_view\":14,\"utc\":1798761700}}");
    cJSON *g = cJSON_GetObjectItem(o, "gps");
    assert(loc_from_board(o, "00000000000A", 50000, &f, &utc) && utc == 1798761700000 && f.f.at_ms == 49000 && f.lat == 51.4769 && f.f.type == 3 && f.f.sats == 9 && f.f.has_alt && !f.f.has_course);
    cJSON_ReplaceItemInObject(g, "sats_used", cJSON_CreateNumber(3));
    assert(!loc_from_board(o, "00000000000A", 50000, &f, &utc));
    cJSON_ReplaceItemInObject(g, "sats_used", cJSON_CreateNumber(9));
    cJSON_ReplaceItemInObject(g, "fix", cJSON_CreateFalse());
    assert(!loc_from_board(o, "00000000000A", 50000, &f, &utc) && !utc);
    cJSON_ReplaceItemInObject(g, "fix", cJSON_CreateTrue());
    cJSON_ReplaceItemInObject(g, "lat", cJSON_CreateNull());
    assert(!loc_from_board(o, "00000000000A", 50000, &f, &utc));
    cJSON_ReplaceItemInObject(g, "lat", cJSON_CreateNumber(1e9));
    cJSON_ReplaceItemInObject(g, "utc", cJSON_CreateNumber(1e300));
    assert(!loc_from_board(o, "00000000000A", 50000, &f, &utc) && !utc);
    cJSON_Delete(o);
    o = cJSON_Parse("{\"gps\":\"x\"}");
    assert(!loc_from_board(o, "x", 0, &f, &utc) && !loc_from_board(NULL, "x", 0, &f, &utc));
    cJSON_Delete(o);
}

static void test_public(void) {
    loc_cfg_t c = { .share = true };
    const segap_location_t real = { .lat = 51.4769, .lon = 0.0005, .acc_m = 5, .alt_m = 40, .has_alt = true, .has_course = true, .live = true, .source = "board" };
    segap_location_t p = real;
    assert(loc_public(&c, &p) && !memcmp(&p, &real, sizeof p));
    static const uint16_t m[] = { 100, 1000 };
    for (int i = 0; i < 2; i++) {
        c.precision_m = m[i];
        p = real;
        assert(loc_public(&c, &p) && p.acc_m == m[i] && !p.has_alt && !p.has_course && p.alt_m == 0);
        double d = gps_distance(real.lat, real.lon, p.lat, p.lon);
        assert(d > 1 && d <= m[i] * 0.72);
        segap_location_t q = real;      // whoever moves by metres stays in the same field
        q.lat += 5e-6;
        assert(loc_public(&c, &q) && q.lat == p.lat && q.lon == p.lon);
    }
    for (double lat = -90; lat <= 90; lat += 7.5) { p = real; p.lat = lat; p.lon = 180; assert(loc_public(&c, &p) && fabs(p.lat) <= 90 && fabs(p.lon) <= 180); }
    c.share = false;
    p = real;
    assert(!loc_public(&c, &p));
    p = (segap_location_t){ .lat = 1.2345, .source = "fixed" };
    assert(loc_public(&c, &p) && p.lat == 1.2345);
}

static void test_track(void) {
    loc_track_t t = { 0 };
    segap_location_t p = { .lat = 10, .lon = 20, .live = true, .time_ms = DAY + 1500, .speed_kmh = 30, .course_deg = 355, .has_course = true, .acc_m = 4.6f, .sats = 9 };
    char line[120];
    assert(loc_track(&t, &p, 1000) && !loc_track(&t, &p, 2000));
    loc_track_line(&p, line, sizeof line);
    assert(!strcmp(line, "2027-01-01T00:00:01Z,10.000000,20.000000,,30.0,355,5,9"));
    p.lat += 5 / 111195.0; p.course_deg = 3; assert(!loc_track(&t, &p, 3000));        // 8 degrees, over north
    p.course_deg = 6; assert(loc_track(&t, &p, 4000));
    p.lat += 11 / 111195.0; assert(loc_track(&t, &p, 5000));
    assert(!loc_track(&t, &p, 304000) && loc_track(&t, &p, 305000));
    p.lat = 11; p.live = false; assert(!loc_track(&t, &p, 306000));
    p.live = true; p.time_ms = 0; assert(!loc_track(&t, &p, 307000));
}

int main(void) {
    test_sentences();
    test_recordings();
    test_play();
    test_filter();
    test_clock();
    test_search();
    test_choice();
    test_board_json();
    test_public();
    test_track();
    printf("gps: all passed\n");
    return 0;
}
