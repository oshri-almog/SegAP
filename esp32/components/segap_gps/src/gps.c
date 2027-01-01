// The GPS receiver, and which position counts: its own, a HaLow board's or the one set by hand (DESIGN.md 15). The rules stand in the
// plain C files (gps_int.h). The task sg_gps reads the receiver and every 5 s the boards' positions; it also runs without a receiver.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "gps_int.h"
#include "gps_play.h"
#include "location_rules.h"

#define BOARDS_MS 5000
#define HINT_MS   600000
#define PLAUSIBLE 1767225600000     // 2026-01-01, as clock.c
#define PLAY_DAY  1798761600000     // 2027-01-01: the player's date while the device has no time

typedef struct { nmea_t nmea; gps_find_t find; char problem[200]; } reader_t;
typedef struct { bool on; char path[72]; size_t at, n, pos; int second; int64_t next; char buf[1024]; } play_t;

static SemaphoreHandle_t lock;      // for everything up to the next line; held for copying only
static reader_t *seen;              // a copy of the task's own, for others
static gps_filter_t filter;
static loc_t loc;
static loc_cfg_t cfg;
static bool set_clock, clock_given, wants_track, playing, look_wanted, play_wanted;
static gps_want_t want;
static char play_path[72];          // "stop", "" = the built-in drive, else a file on the card
static TaskHandle_t task;

static reader_t *mine;              // from here on: only the task
static play_t *play;
static gps_clock_t clock_check;
static int64_t hinted;

static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }
static void take(void) { xSemaphoreTake(lock, portMAX_DELAY); }
static void give(void) { xSemaphoreGive(lock); }

// ---------------------------------------------------------------- settings

static bool read_plan(void) {
    segap_plan_t *p = segap_plan_get();
    if (!p) return false;
    gps_want_t w = { .on = p->gps.mode != SEGAP_GPS_OFF, .rx = -1, .tx = -1, .baud = p->gps.baud, .avoid = { -1, -1, -1, -1, -1, -1 } };
    if (p->gps.mode == SEGAP_GPS_UART) { w.rx = p->gps.rx; w.tx = p->gps.tx; }
    else memcpy(w.avoid, (int8_t[6]){ p->eth.sclk, p->eth.mosi, p->eth.miso, p->eth.cs, p->eth.irq, p->eth.rst }, 6);
    take();
    want = w;
    set_clock = p->gps.set_clock;
    wants_track = p->storage.enabled && p->storage.track;
    cfg = (loc_cfg_t){ .use_boards = p->gps.use_boards, .share = p->gps.share, .prefer_fixed = p->gps.prefer_fixed, .precision_m = p->gps.precision_m,
                       .has_fixed = p->has_location, .lat = p->lat, .lon = p->lon };
    give();
    segap_plan_free(p);
    return true;
}

static bool same(const gps_want_t *a, const gps_want_t *b) {
    return a->on == b->on && a->rx == b->rx && a->tx == b->tx && a->baud == b->baud && !memcmp(a->avoid, b->avoid, sizeof a->avoid);
}

static void on_event(const segap_event_info_t *e, void *arg) { if (e->id == SEGAP_EVENT_CONFIG) xTaskNotifyGive(task); }

// ---------------------------------------------------------------- the receiver

static int64_t built(void) {        // no clock is older than the firmware
    static int64_t ms;
    static const char months[] = "JanFebMarAprMayJunJulAugSepOctNovDec";
    char m[4] = "";
    int d = 0, y = 0;
    if (ms) return ms;
    const char *at = sscanf(__DATE__, "%3s %d %d", m, &d, &y) == 3 ? strstr(months, m) : NULL;
    ms = at ? (nmea_days(y, (int)(at - months) / 3 + 1, d) - 1) * 86400000 : 0;
    return ms = ms > PLAUSIBLE ? ms : PLAUSIBLE;
}

static void hint(int64_t utc, int64_t at) {
    segap_time_hint(utc + now_ms() - at);
    hinted = now_ms();
    take();
    bool first = !clock_given;
    clock_given = true;
    give();
    if (first) segap_log(ESP_LOG_INFO, SEGAP_LOG_GPS, "the satellites' time is known");
}

static void on_fix(const nmea_fix_t *f) {
    take();
    bool first = !filter.have, clock = set_clock && !playing;
    gps_verdict_t v = gps_filter(&filter, f);
    if (v == GPS_TAKEN || v == GPS_HELD) {
        loc.own = (loc_fix_t){ .lat = filter.lat, .lon = filter.lon, .f = *f };
        loc.has_own = true;
    }
    first = first && filter.have;
    give();
    if (first) segap_log(ESP_LOG_INFO, SEGAP_LOG_GPS, "the first position is there, with %d satellites", f->sats);
    if (clock && gps_clock(&clock_check, f, built()) && (!hinted || now_ms() - hinted > HINT_MS)) hint(f->utc_ms, f->at_ms);
}

static void forget(void) {
    take();
    memset(&filter, 0, sizeof filter);
    loc.has_own = false;
    give();
}

static void find_again(void) {
    static gps_want_t w;
    take();
    w = want;
    give();
    gps_find_stop(&mine->find);
    gps_hw_set(&w);
    if (w.on) gps_find_start(&mine->find, w.baud, now_ms());
}

static void note_find(gps_find_state_t was) {
    const gps_find_t *f = &mine->find;
    if (f->state == was) return;
    if (f->state == FIND_RUN) segap_log(ESP_LOG_INFO, SEGAP_LOG_GPS, "receiver on GPIO%d, %lu bit/s", f->rx, (unsigned long)f->baud);
    else if (was == FIND_RUN) segap_log(ESP_LOG_WARN, SEGAP_LOG_GPS, "the receiver has been silent for 15 s: looking for it again");
    else if (f->state == FIND_NONE && !f->tries) segap_log(ESP_LOG_WARN, SEGAP_LOG_GPS, "no receiver found");
}

// ---------------------------------------------------------------- the player

static void play_set(const char *path) {
    bool on = strcmp(path, "stop") != 0;
    if (on && !play && !(play = heap_caps_calloc(1, sizeof *play, MALLOC_CAP_SPIRAM))) return;
    if (!on && !(play && play->on)) return;
    gps_find_stop(&mine->find);
    memset(play, 0, sizeof *play);
    play->on = on;
    strlcpy(play->path, path, sizeof play->path);
    nmea_reset(&mine->nmea);
    forget();
    take();
    playing = on;
    give();
    segap_log(ESP_LOG_WARN, SEGAP_LOG_GPS, on ? "plays recorded positions: what the device reports now isn't real" : "the recorded positions have ended");
    if (!on) find_again();
}

static bool play_more(void) {       // the next bytes: of the file, or of this second of the built-in drive
    play->pos = play->n = 0;
    if (!*play->path) {
        int64_t t = segap_time_ms();
        if (!gps_play(play->second, t ? t : PLAY_DAY + play->second * 1000, play->buf, sizeof play->buf)) return false;
        play->second++;
        play->n = strlen(play->buf);
        return true;
    }
    segap_why_t why = { "" };
    size_t n = sizeof play->buf;
    esp_err_t e = segap_store_read(play->path, play->at, play->buf, &n, &why);
    if (e != ESP_OK) segap_log(ESP_LOG_WARN, SEGAP_LOG_GPS, "%s: %s", play->path, *why.text ? why.text : "the card's file can't be read");
    if (e != ESP_OK || !n) return false;
    play->at += n;
    play->n = n;
    return true;
}

static uint32_t play_step(void) {   // one moment a second
    int64_t now = now_ms();
    if (now < play->next) return play->next - now < 100 ? (uint32_t)(play->next - now) : 100;
    play->next = now + 1000;
    for (int i = 0; i < 8192; i++) {
        if (play->pos == play->n) {
            if (i && !*play->path) break;
            if (!play_more()) { play_set("stop"); return 0; }
        }
        if (nmea_feed(&mine->nmea, play->buf[play->pos++], now)) { on_fix(&mine->nmea.fix); return 100; }
    }
    if (!*play->path && nmea_idle(&mine->nmea, now + 1000)) on_fix(&mine->nmea.fix);
    return 100;
}

// ---------------------------------------------------------------- the boards, and who wants to know

static void read_boards(void) {
    take();
    bool use = cfg.use_boards, clock = set_clock;
    give();
    segap_usb_board_t *b = use ? heap_caps_malloc(SEGAP_USB_BOARDS * sizeof *b, MALLOC_CAP_SPIRAM) : NULL;
    size_t n = b ? segap_usb_boards(b, SEGAP_USB_BOARDS) : 0;
    for (size_t i = 0; i < n; i++) {
        uint32_t age = 0;
        cJSON *s = segap_usb_board_json(b[i].serial, SEGAP_BOARD_STATUS, &age);
        int64_t at = now_ms() - age, utc;
        loc_fix_t f;
        if (s && loc_from_board(s, b[i].serial, at, &f, &utc)) {
            take();
            loc_board(&loc, &f);
            give();
            // Its clock only as long as there is no other
            if (clock && !segap_time_ms() && gps_date_ok(utc, built())) hint(utc, at);
        }
        cJSON_Delete(s);
    }
    free(b);
}

static void tell(void) {
    static bool was;
    static loc_track_t track;
    char line[120];
    segap_location_t l;
    bool live = segap_location(&l) && l.live;
    if (live != was) segap_emit(SEGAP_EVENT_LOCATION, live ? l.source : NULL, 0, true);
    was = live;
    take();
    bool write = wants_track && !playing;
    give();
    if (!live || !write || !loc_track(&track, &l, now_ms())) return;
    loc_track_line(&l, line, sizeof line);
    segap_store_line("track", line);
}

static void gps_task(void *arg) {
    int64_t boards_at = 0, told = 0;
    static gps_want_t had;              // what the receiver runs with
    static bool planned;
    bool again = false;
    for (;;) {
        gps_find_state_t was = mine->find.state;
        uint32_t wait = play && play->on ? play_step() : gps_find_step(&mine->find, &mine->nmea, now_ms(), on_fix);
        note_find(was);
        int64_t now = now_ms();
        if (now - told >= 1000) {
            told = now;
            if (now - boards_at >= BOARDS_MS) { boards_at = now; read_boards(); again = !planned; }
            tell();
        }
        take();
        memcpy(&seen->nmea, &mine->nmea, sizeof seen->nmea);
        seen->find = mine->find;
        strlcpy(seen->problem, gps_hw_problem(), sizeof seen->problem);
        bool look = look_wanted, set = play_wanted;
        char path[72];
        strlcpy(path, play_path, sizeof path);
        look_wanted = play_wanted = false;
        give();
        if (ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(wait)) || again) {
            again = false;
            planned = read_plan() || planned;
            take();
            bool changed = !same(&had, &want);
            had = want;
            give();
            if (changed && !(play && play->on)) find_again();
        }
        if (set) play_set(path);
        if (look && !(play && play->on)) find_again();
    }
}

// ---------------------------------------------------------------- segap/gps.h

bool segap_location(segap_location_t *out) {
    memset(out, 0, sizeof *out);
    if (!lock) return false;
    if (!task) read_plan();             // safe mode: then only the position set by hand
    int64_t clock = segap_time_ms();
    take();
    bool any = loc_pick(&loc, &cfg, now_ms(), clock, out);
    give();
    return any;
}

bool segap_location_public(segap_location_t *out) {
    if (!segap_location(out)) return false;
    take();
    bool may = loc_public(&cfg, out);
    give();
    if (!may) memset(out, 0, sizeof *out);
    return may;
}

static void find_error(const reader_t *r, char *out, size_t size) {
    const segap_board_t *b = segap_board();
    char pins[40] = "";
    const gps_find_t *f = &r->find;
    for (int i = 0; i < f->n_pins; i++) snprintf(pins + strlen(pins), sizeof pins - strlen(pins), "%s%d", i ? ", " : "GPIO", f->pins[i]);
    switch (f->why) {
    case FIND_FINE: break;
    case FIND_NO_PIN:
    case FIND_NO_UART: snprintf(out, size, "%s", r->problem); break;
    case FIND_QUIET:
        snprintf(out, size, "No receiver found: nothing comes in on %s. Connect the receiver's TX to GPIO%d, and its supply to 3V3 and GND; then press Look again",
                 pins, f->n_pins == 1 || b->gps.rx < 0 ? f->pins[0] : b->gps.rx);
        break;
    case FIND_NO_NMEA:
        snprintf(out, size, "Something sends on GPIO%d, but no position sentences (NMEA) at %s. %s", f->order[0], f->want_baud ? "the bit rate that is set" : "4800 to 460800 bit/s",
                 f->want_baud ? "Set the bit rate to 0: then the device finds it" : "Set the receiver to NMEA, and check that GND is connected");
        break;
    }
}

cJSON *segap_gps_status(void) {
    cJSON *o = cJSON_CreateObject(), *c;
    char error[240] = "";
    if (!task) {
        cJSON_AddStringToObject(o, "state", "off");
        if (lock) cJSON_AddStringToObject(o, "error", "Switched off for this start: the device is in safe mode, or it crashed in this part. The log says more");
        return o;
    }
    reader_t *r = heap_caps_malloc(sizeof *r, MALLOC_CAP_SPIRAM);
    gps_filter_t g;
    if (!r) return o;
    take();
    *r = *seen;
    g = filter;
    bool plays = playing, clock = clock_given;
    give();
    int64_t now = now_ms();
    const nmea_fix_t *f = &r->nmea.fix;
    bool runs = plays || r->find.state == FIND_RUN, live = g.have && now - g.last.at_ms < GPS_LIVE_MS, heard = runs && r->nmea.moments && now - f->at_ms < GPS_LIVE_MS;
    const char *state = !runs ? r->find.state == FIND_OFF ? "off" : r->find.state == FIND_NONE ? "none" : "looking" : live ? "fix" : "no-fix";
    cJSON_AddStringToObject(o, "state", state);
    if (plays) cJSON_AddBoolToObject(o, "playing", true);
    if (!plays && runs) { cJSON_AddNumberToObject(o, "rx", r->find.rx); cJSON_AddNumberToObject(o, "baud", r->find.baud); }
    if (heard) {
        cJSON_AddNumberToObject(o, "sats", f->sats);
        cJSON_AddNumberToObject(o, "view", nmea_view(&r->nmea, now));
        if (f->hdop > 0) cJSON_AddNumberToObject(o, "hdop", (int)(f->hdop * 10 + 0.5f) / 10.0);
        if (live && f->type) cJSON_AddStringToObject(o, "type", f->type == 3 ? "3d" : "2d");
    }
    if (g.have) cJSON_AddNumberToObject(o, "fixAgeS", (double)((now - g.last.at_ms) / 1000));
    if (*r->nmea.antenna) cJSON_AddStringToObject(o, "antenna", r->nmea.antenna);
    if (runs) {
        cJSON_AddBoolToObject(o, "clock", clock);
        cJSON_AddNumberToObject(o, "sentences", r->nmea.sentences);
        cJSON_AddNumberToObject(o, "badSentences", r->nmea.bad);
        c = cJSON_AddObjectToObject(o, "filter");
        cJSON_AddNumberToObject(c, "taken", g.count[GPS_TAKEN]);
        cJSON_AddNumberToObject(c, "held", g.count[GPS_HELD]);
        cJSON_AddNumberToObject(c, "refused", g.count[GPS_REFUSED]);
        if (*g.why) cJSON_AddStringToObject(c, "why", g.why);
    }
    if (!runs && r->find.state != FIND_OFF) find_error(r, error, sizeof error);
    else if (runs && !live && !strcmp(r->nmea.antenna, "open")) strcpy(error, "The receiver finds no antenna: plug it in");
    else if (runs && !live && !strcmp(r->nmea.antenna, "short")) strcpy(error, "The receiver's antenna has a short circuit: check its plug and cable");
    else if (runs && !live) {           // nothing is broken: no error, and so no warning
        char hint[200];
        snprintf(hint, sizeof hint, "No position yet: %s. Give the antenna a free view of the sky; the first time can take some minutes", *g.why ? g.why : "nothing measured");
        cJSON_AddStringToObject(o, "hint", hint);
    }
    if (*error) cJSON_AddStringToObject(o, "error", error);
    free(r);
    return o;
}

char *segap_gps_raw(void) {
    if (!task) return NULL;
    char *out = heap_caps_malloc(NMEA_RAW * sizeof seen->nmea.raw[0] + 1, MALLOC_CAP_SPIRAM);
    size_t n = 0;
    if (!out) return NULL;
    take();
    for (int i = 0; i < NMEA_RAW; i++) {
        const char *l = seen->nmea.raw[(seen->nmea.raw_at + i) % NMEA_RAW];
        if (*l) n += sprintf(out + n, "%s%s", n ? "\n" : "", l);
    }
    give();
    out[n] = 0;
    return out;
}

static void ask(bool look, const char *path) {
    take();
    if (look) look_wanted = true;
    if (path) { play_wanted = true; strlcpy(play_path, path, sizeof play_path); }
    give();
    xTaskNotifyGive(task);
}

void segap_gps_look(void) { if (task) ask(true, NULL); }

// ---------------------------------------------------------------- the console

static const char *text_of(const cJSON *o, const char *key) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    return cJSON_IsString(v) ? v->valuestring : "";
}
static double number_of(const cJSON *o, const char *key) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    return cJSON_IsNumber(v) ? v->valuedouble : 0;
}

static void show(void) {
    segap_location_t l;
    cJSON *o = segap_gps_status();
    const char *error = *text_of(o, "error") ? text_of(o, "error") : text_of(o, "hint");
    printf("Receiver:   %s%s", text_of(o, "state"), cJSON_GetObjectItemCaseSensitive(o, "playing") ? ", playing recorded positions" : "");
    if (cJSON_GetObjectItemCaseSensitive(o, "rx")) printf(", GPIO%.0f, %.0f bit/s", number_of(o, "rx"), number_of(o, "baud"));
    if (cJSON_GetObjectItemCaseSensitive(o, "sats")) printf(", %.0f of %.0f satellites, HDOP %.1f", number_of(o, "sats"), number_of(o, "view"), number_of(o, "hdop"));
    printf("\n");
    if (*error) printf("            %s\n", error);
    if (segap_location_public(&l)) {
        printf("Position:   %.6f, %.6f", l.lat, l.lon);
        if (l.live) printf(", within %.0f m, %lu s old, from %s %s", l.acc_m, (unsigned long)(l.age_ms / 1000), !strcmp(l.source, "gps") ? "the receiver" : "the HaLow board", l.serial);
        else printf(", set by hand");
        printf("\n");
    } else printf("Position:   %s\n", segap_location(&l) ? "known, but the settings keep it on this device" : "none");
    cJSON_Delete(o);
}

// Also over the remote console: what is printed without "raw" is what the server may know.
void segap_gps_command(int n, char **w) {
    if (n == 1) { show(); return; }
    if (!task) { printf("GPS is switched off for this start.\n"); return; }
    if (n == 2 && !strcmp(w[1], "look")) {
        segap_gps_look();
        printf(want.on ? "Looking for the receiver. Type \"gps\" in a few seconds.\n" : "The receiver is switched off: set esp32.gps.mode to \"auto\" first.\n");
    }
    else if (n == 2 && !strcmp(w[1], "raw")) { char *t = segap_gps_raw(); printf("%s\n", t && *t ? t : "No sentences yet."); free(t); }
    else if (n == 2 && !strcmp(w[1], "stop")) { ask(false, "stop"); printf("Back to the receiver.\n"); }
    else if ((n == 2 || n == 3) && !strcmp(w[1], "play")) {
        ask(false, n == 3 ? w[2] : "");
        printf("Playing %s. What the device reports now isn't real. End it with \"gps stop\".\n", n == 3 ? w[2] : "a drive of four minutes");
    } else printf("Usage: gps [look|raw|play [<file on the card>]|stop]\n");
}

// ---------------------------------------------------------------- start

esp_err_t segap_gps_start(void) {
    lock = xSemaphoreCreateMutex();
    if (!lock) return ESP_ERR_NO_MEM;
    if (!segap_safe_allows("gps")) { segap_log(ESP_LOG_WARN, SEGAP_LOG_GPS, "stays off for this start"); return ESP_OK; }
    mine = heap_caps_calloc(1, sizeof *mine, MALLOC_CAP_SPIRAM);
    seen = heap_caps_calloc(1, sizeof *seen, MALLOC_CAP_SPIRAM);
    if (!mine || !seen) return ESP_ERR_NO_MEM;
    nmea_reset(&mine->nmea);
    mine->find.rx = -1;
    read_plan();
    if (want.on) segap_starting("gps");
    TaskHandle_t t;
    if (xTaskCreateWithCaps(gps_task, "sg_gps", 6144, NULL, 4, &t, MALLOC_CAP_SPIRAM) != pdPASS) return ESP_ERR_NO_MEM;
    task = t;
    esp_err_t e = segap_listen(on_event, NULL);
    xTaskNotifyGive(task);
    if (want.on) segap_starting(NULL);
    return e;
}
