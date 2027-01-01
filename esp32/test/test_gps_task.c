// test/run.sh gps_task: gps.c itself, with the other components as fakes: plan, receiver, boards, card, events, console
#include <assert.h>
#include <math.h>
#include <setjmp.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include "gps.c"

static int64_t clock_us = 1000000, limit_us;
static jmp_buf out;
static bool locked, safe = true, has_plan, receiver;
static uint32_t notified;
static void (*body)(void *);
static segap_event_fn listener;
static segap_plan_t plan;
static char events[400], track[20][120], log_text[4000];
static int n_track, n_boards;
static int64_t wall, hinted_ms;         // the device's clock at uptime 0; 0 = not set
static double board_lat = 40;
static uint32_t board_age = 3000;

int64_t esp_timer_get_time(void) { return clock_us; }
SemaphoreHandle_t xSemaphoreCreateMutex(void) { return (SemaphoreHandle_t)&locked; }
int xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms) { (void)s; (void)ms; assert(!locked); locked = true; return 1; }
void xSemaphoreGive(SemaphoreHandle_t s) { (void)s; assert(locked); locked = false; }
void xTaskNotifyGive(TaskHandle_t t) { assert(t); notified++; }
uint32_t ulTaskNotifyTake(int clear, uint32_t ms) {
    (void)clear;
    uint32_t n = notified;
    assert(!locked);
    notified = 0;
    if (!n) clock_us += ms * 1000LL;
    if (clock_us >= limit_us) { notified = n; longjmp(out, 1); }
    return n;
}
int xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *t, int caps) {
    (void)stack; (void)arg; (void)prio; (void)caps;
    assert(!strcmp(name, "sg_gps"));
    body = fn;
    *t = (TaskHandle_t)&body;
    return 1;
}
static void run(int s) { limit_us = clock_us + s * 1000000LL; if (!setjmp(out)) body(NULL); }

bool segap_safe_allows(const char *part) { assert(!locked && !strcmp(part, "gps")); return safe; }
void segap_starting(const char *d) { (void)d; }
esp_err_t segap_listen(segap_event_fn fn, void *arg) { (void)arg; listener = fn; return ESP_OK; }
void segap_emit(segap_event_t id, const char *text, uint32_t flags, bool local) {
    (void)flags; (void)local;
    assert(!locked && id == SEGAP_EVENT_LOCATION);
    snprintf(events + strlen(events), sizeof events - strlen(events), "%s ", text ? text : "none");
}
void segap_log(esp_log_level_t level, const char *tag, const char *format, ...) {
    va_list a;
    (void)level;
    assert(!locked && !strcmp(tag, "gps"));
    va_start(a, format);
    size_t n = strlen(log_text);
    vsnprintf(log_text + n, sizeof log_text - n, format, a);
    va_end(a);
}
segap_plan_t *segap_plan_get(void) { assert(!locked); if (!has_plan) return NULL; segap_plan_t *p = malloc(sizeof *p); *p = plan; return p; }
void segap_plan_free(segap_plan_t *p) { free(p); }
int64_t segap_time_ms(void) { return wall ? wall + clock_us / 1000 : 0; }
void segap_time_hint(int64_t ms) { assert(!locked); hinted_ms = ms; if (!wall) wall = ms - clock_us / 1000; }
const segap_board_t *segap_board(void) { static const segap_board_t b = { .gps = { 32, 33, NULL } }; return &b; }
size_t segap_usb_boards(segap_usb_board_t *b, size_t max) { assert(!locked && max == 4); memset(b, 0, sizeof *b); strcpy(b->serial, "00000000000A"); return (size_t)n_boards; }
cJSON *segap_usb_board_json(const char *serial, segap_board_json_t what, uint32_t *age) {
    assert(!locked && !strcmp(serial, "00000000000A") && what == SEGAP_BOARD_STATUS);
    cJSON *o = cJSON_CreateObject(), *g = cJSON_AddObjectToObject(o, "gps");
    cJSON_AddBoolToObject(g, "fix", true);
    cJSON_AddNumberToObject(g, "lat", board_lat);
    cJSON_AddNumberToObject(g, "lon", 20);
    cJSON_AddNumberToObject(g, "sats_used", 8);
    cJSON_AddNumberToObject(g, "utc", 1830000000);
    *age = board_age;
    return o;
}
esp_err_t segap_store_line(const char *kind, const char *line) { assert(!locked && !strcmp(kind, "track") && n_track < 20); strcpy(track[n_track++], line); return ESP_OK; }
esp_err_t segap_store_read(const char *path, size_t at, void *buf, size_t *n, segap_why_t *why) {
    FILE *f = fopen(path, "rb");
    (void)why;
    if (!f) return ESP_ERR_NOT_FOUND;
    fseek(f, (long)at, SEEK_SET);
    *n = fread(buf, 1, *n, f);
    fclose(f);
    return ESP_OK;
}

static int second;
int gps_hw_pins(int8_t o[FIND_PINS]) { o[0] = 32; return 1; }
void gps_hw_keep(int8_t pin) { (void)pin; }
void gps_hw_watch(const int8_t *pins, int n) { (void)pins; (void)n; }
void gps_hw_watched(gps_edges_t *e) { e[0] = (gps_edges_t){ receiver ? 1000 : 0, 104 }; }
bool gps_hw_open(int8_t rx, uint32_t baud) { (void)rx; (void)baud; return true; }
void gps_hw_close(void) { }
int gps_hw_read(void *buf, int n, uint32_t ms) {
    static char b[1024];
    static size_t at, len;
    static int64_t sent;
    clock_us += ms * 1000LL;
    if (!receiver) return 0;
    if (clock_us - sent >= 1000000) { sent = clock_us; gps_play(second++ % PLAY_SECONDS, 1830000000000 + clock_us / 1000, b, sizeof b); at = 0; len = strlen(b); }
    int k = (int)(len - at) < n ? (int)(len - at) : n;
    memcpy(buf, b + at, (size_t)k);
    at += (size_t)k;
    return k;
}
void gps_hw_set(const gps_want_t *w) { (void)w; }
const char *gps_hw_problem(void) { return ""; }

static bool status(const char *state, const char *error) {
    cJSON *o = segap_gps_status();
    char *t = cJSON_PrintUnformatted(o);
    bool ok = !strcmp(text_of(o, "state"), state) && (error ? strstr(text_of(o, "error"), error) != NULL : !*text_of(o, "error"));
    if (!ok) printf("%s\n", t);
    assert(!strstr(t, "51.4") && !strstr(t, "lat"));        // the status goes to the server whatever "share" says
    free(t);
    cJSON_Delete(o);
    return ok;
}
static void changed(void) { segap_event_info_t e = { .id = SEGAP_EVENT_CONFIG }; listener(&e, NULL); }
static void command(const char *a, const char *b) { char *w[] = { "gps", (char *)a, (char *)b }; segap_gps_command(b ? 3 : a ? 2 : 1, w); }

int main(void) {
    segap_location_t l;
    assert(!segap_location(&l) && !segap_location_public(&l) && !segap_gps_raw() && status("off", NULL));     // before the start
    segap_gps_look();
    // Safe mode: only what was set by hand
    safe = false; has_plan = true;
    plan.has_location = true; plan.lat = 1.5; plan.lon = 2.5;
    plan.gps.use_boards = plan.gps.share = plan.gps.set_clock = true;
    assert(segap_gps_start() == ESP_OK && !body && segap_location_public(&l) && l.lat == 1.5 && !strcmp(l.source, "fixed") && status("off", "safe mode"));
    command("play", NULL);
    // The plan comes late; then without a receiver
    safe = true; has_plan = false;
    cfg.has_fixed = false;
    assert(segap_gps_start() == ESP_OK && body);
    run(3);
    assert(!segap_location(&l) && status("off", NULL));
    has_plan = true;
    plan.gps.mode = SEGAP_GPS_AUTO; plan.gps.rx = plan.gps.tx = -1;
    run(20);
    assert(segap_location(&l) && !l.live && status("none", "nothing comes in on GPIO32. Connect the receiver's TX to GPIO32") && !*events);
    // A receiver: position, clock, event, sharing
    receiver = true;
    command("look", NULL);
    run(15);
    assert(segap_location_public(&l) && l.live && !strcmp(l.source, "gps") && fabs(l.lat - 51.48) < 0.01 && !strcmp(events, "gps ") && status("fix", NULL));
    assert(hinted_ms > 1830000000000 && llabs(l.time_ms - segap_time_ms()) < 3000 && strstr(log_text, "receiver on GPIO32, 9600"));
    plan.gps.share = false; changed(); run(2);
    assert(segap_location(&l) && l.live && !segap_location_public(&l) && !l.lat && status("fix", NULL));       // the receiver goes on
    command(NULL, NULL);
    plan.gps.share = true; plan.gps.precision_m = 1000; changed(); run(2);
    assert(segap_location_public(&l) && l.acc_m == 1000);
    char *raw = segap_gps_raw();
    int lines = 1;
    for (char *p = raw; *p; p++) lines += *p == '\n';
    assert(lines == 12 && !strncmp(raw, "$G", 2));
    free(raw);
    // Pulled out, a board takes over and writes the track; its position goes when nobody has one any more
    plan.storage.enabled = plan.storage.track = true; plan.gps.precision_m = 0; plan.has_location = false; changed();
    receiver = false; n_boards = 1; n_track = 0;
    run(40);
    assert(segap_location(&l) && !strcmp(l.source, "board") && !strcmp(l.serial, "00000000000A") && l.age_ms < 10000 && !strcmp(events, "gps ") && n_track >= 1 && strstr(track[n_track - 1], "Z,40.000000,20.000000,,0.0,,25,8"));
    int had = n_track;
    board_lat += 0.001; run(10);
    assert(n_track == had + 1);
    n_boards = 0; run(60);
    assert(!segap_location(&l) && !strcmp(events, "gps none "));
    n_boards = 1; run(10); plan.gps.use_boards = false; changed(); run(6);
    assert(!segap_location(&l) && !strcmp(events, "gps none board none "));
    // The player, with the receiver switched off: the built-in drive to its end, a file, a file that isn't there
    plan.gps.mode = SEGAP_GPS_OFF; changed(); run(2);
    *events = 0; had = n_track; hinted_ms = 0;
    command("play", NULL);
    run(60);
    command(NULL, NULL);
    assert(segap_location_public(&l) && l.live && l.speed_kmh > 45 && status("fix", NULL) && !hinted_ms && n_track == had);
    run(200);
    assert(!segap_location(&l) && !strcmp(events, "gps none ") && status("off", NULL));
    command("play", "ublox_drive.nmea");
    run(50);
    assert(segap_location(&l) && l.speed_kmh > 30 && l.sats == 12);
    command("stop", NULL);
    run(3);
    assert(!segap_location(&l) && status("off", NULL));
    command("play", "nothing.nmea");
    run(3);
    assert(strstr(log_text, "nothing.nmea: the card") && status("off", NULL));
    command("raw", NULL); command("look", NULL); command("rubbish", NULL);
    assert(!strstr(log_text, "51.4"));      // no position in the log
    free(play); free(mine); free(seen);
    printf("gps_task: all passed\n");
    return 0;
}
