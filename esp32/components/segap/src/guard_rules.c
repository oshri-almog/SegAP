#include "guard_rules.h"
#include <string.h>
#include "text.h"

#define MAGIC 0x53474732u       // "SGG2"
#define DAY 86400u
#define SAFE_1 3                // bad starts in a row
#define SAFE_2 6
#define MANY (sizeof ((guard_rec_t *)0)->unasked / sizeof(uint32_t))

static void copy(char *to, size_t size, const char *from) {
    size_t n = strnlen(from, size - 1);
    memmove(to, from, n);
    memset(to + n, 0, size - n);
}

// ---------------------------------------------------------------- the record

void guard_seal(guard_rec_t *r) { r->crc = sg_crc32(0, r, offsetof(guard_rec_t, crc)); }
bool guard_valid(const guard_rec_t *r) { return r->magic == MAGIC && r->crc == sg_crc32(0, r, offsetof(guard_rec_t, crc)); }

// Tasks of the optional drivers: a crash in one of them counts for its driver, whatever else was starting
static const char *driver_of(const char *task) {
    static const char *const map[][2] = { { "sg_eth", "eth" }, { "w5500_tsk", "eth" }, { "w6100_tsk", "eth" }, { "ch390_tsk", "eth" },
        { "dm9051_tsk", "eth" }, { "ksz8851snl_tsk", "eth" }, { "emac_rx", "eth" }, { "sg_port", "usbport" }, { "sg_gps", "gps" }, { "sg_store", "card" } };
    for (size_t i = 0; i < sizeof map / sizeof *map; i++) if (!strcmp(map[i][0], task)) return map[i][1];
    return "";
}

static void clear(guard_rec_t *r) {     // what belongs to one firmware
    r->bad = r->mode = r->left = r->driver_bad = 0;
    r->blamed[0] = r->off[0] = 0;
    r->fresh = r->server_at = r->uplink_at = 0;
    memset(r->unasked, 0, sizeof r->unasked);
}

// The restart nobody asked for. True: too many in a day, however long each run was.
static bool note_unasked(guard_rec_t *r) {
    memmove(r->unasked, r->unasked + 1, sizeof r->unasked - sizeof r->unasked[0]);
    r->unasked[MANY - 1] = r->total_s + 1;
    if (!r->unasked[0] || r->total_s + 1 - r->unasked[0] >= DAY) return false;
    memset(r->unasked, 0, sizeof r->unasked);       // the next six count anew
    return true;
}

// True: an optional driver is to blame for the third time in a row, and only it stays off. With one left out already it is safe mode's turn:
// two drivers that take turns would go on for ever.
static bool blame(guard_rec_t *r, bool crash) {
    const char *d = crash ? driver_of(r->crash.task) : "";
    if (!*d) d = r->driver;
    if (!*d) { r->driver_bad = 0; return false; }
    if (strcmp(d, r->blamed)) { copy(r->blamed, sizeof r->blamed, d); r->driver_bad = 0; }
    if (++r->driver_bad < SAFE_1 || (r->off[0] && strcmp(r->off, d))) return false;
    copy(r->off, sizeof r->off, r->blamed);
    r->driver_bad = r->bad = 0;
    return true;
}

guard_start_t guard_start(guard_rec_t *r, const uint8_t image[8], const char *version, guard_reset_t reset) {
    if (!guard_valid(r)) {
        memset(r, 0, sizeof *r);
        r->magic = MAGIC;
        reset = GUARD_RESET_OTHER;
    }
    bool same = !memcmp(r->image, image, sizeof r->image), crash = reset == GUARD_RESET_CRASH;
    bool unasked = crash || (reset == GUARD_RESET_RESTART && r->by_supervisor), back = false;
    if (!same) {                            // what another firmware did says nothing about this one
        clear(r);
        memcpy(r->image, image, sizeof r->image);
    } else if (unasked) {
        bool early = r->uptime_s < GUARD_HEALTHY_S, many = note_unasked(r);
        if (early && r->bad < 100) r->bad++;
        if (many && r->bad < SAFE_1) r->bad = SAFE_1;
        if (!(early && blame(r, crash)) && (early || many)) {
            if (r->bad >= SAFE_2) back = r->mode < 2;
            else if (r->bad >= SAFE_1 && !r->mode) {
                back = r->fresh && r->total_s + 1 - r->fresh < DAY;
                if (!back) r->mode = 1;
            }
        }
    }
    copy(r->version, sizeof r->version, version);
    r->uptime_s = 0;
    r->by_supervisor = 0;
    r->driver[0] = r->step[0] = 0;
    guard_seal(r);
    return back ? GUARD_BACK : GUARD_GO;
}

void guard_stay(guard_rec_t *r) {
    r->mode = r->bad >= SAFE_2 ? 2 : 1;
    guard_seal(r);
}

void guard_given_up(guard_rec_t *r) {
    copy(r->given_up, sizeof r->given_up, r->version);
    guard_seal(r);
}

unsigned guard_second(guard_rec_t *r, guard_run_t *run, bool enrolled, bool connected, bool online, const char *uplink, bool main_port) {
    unsigned what = 0;
    r->total_s++;
    if (++r->uptime_s == GUARD_HEALTHY_S) what = GUARD_SAVE;
    if (r->fresh && r->total_s + 1 - r->fresh >= DAY) { r->fresh = 0; what = GUARD_SAVE; }
    run->good_s = (enrolled ? connected : online) ? run->good_s + 1 : 0;
    if (!run->healthy && run->good_s >= (enrolled ? GUARD_HEALTHY_S : 3 * GUARD_HEALTHY_S)) {
        run->healthy = true;
        r->bad = r->mode == 2 ? SAFE_2 : r->mode ? SAFE_1 : 0;      // safe mode proves nothing about the rest
        r->driver_bad = 0;
        r->server_at = 0;
        if (!r->mode) r->left = 0;
        what = GUARD_SAVE;
    }
    // the way to the server: one that has carried it for a minute
    if (!connected || !*uplink || strcmp(run->way, uplink) || run->main != main_port) {
        copy(run->way, sizeof run->way, connected ? uplink : "");
        run->main = main_port;
        run->way_s = 0;
    } else if (++run->way_s == 60 && (strcmp(r->way, uplink) || guard_way_main(r) != main_port)) {
        copy(r->way, sizeof r->way - 1, uplink);
        r->way[sizeof r->way - 1] = main_port ? 'm' : 0;
        what = GUARD_SAVE;
    }
    if (r->mode && !r->left && r->uptime_s >= 6 * 3600) what |= GUARD_LEAVE;
    guard_seal(r);
    return what;
}

void guard_mode(guard_rec_t *r, int mode) {
    r->left = !mode && r->mode && r->uptime_s >= 6 * 3600;      // by itself, or by somebody who has watched it that long
    r->mode = (uint8_t)mode;
    r->bad = mode == 2 ? SAFE_2 : mode ? SAFE_1 : 0;
    r->driver_bad = 0;
    if (!mode) r->off[0] = 0;
    memset(r->unasked, 0, sizeof r->unasked);
    guard_seal(r);
}

void guard_confirmed(guard_rec_t *r) {
    r->fresh = r->total_s + 1;
    guard_seal(r);
}

bool guard_way_main(const guard_rec_t *r) { return r->way[sizeof r->way - 1] == 'm'; }

static bool starts(const char *s, const char *with) { return !strncmp(s, with, strlen(with)); }

bool guard_allows(const guard_rec_t *r, int mode, const char *part) {
    if (r->off[0] && !strcmp(part, r->off)) return false;
    if (!mode || !strcmp(part, "wifi")) return true;
    if (!strcmp(part, "hotspot")) return mode == 1;
    if (!strcmp(part, r->way)) return true;
    if (!strcmp(part, "usbport")) return guard_way_main(r);
    if (!strcmp(part, "usb")) return starts(r->way, "usb:") || !strcmp(r->way, "usbeth");
    return starts(part, "usb:") && !strcmp(r->way, "usb");      // noted by a version that didn't tell the boards apart
}

// ---------------------------------------------------------------- tasks

int guard_watch_add(guard_watches_t *l, const char *name, uint32_t limit_s, int64_t now) {
    if (l->n == GUARD_WATCHES) return -1;
    guard_watch_t *w = &l->w[l->n];
    copy(w->name, sizeof w->name, name);
    w->limit_s = limit_s;
    w->last = now;
    w->busy = 0;
    return l->n++;
}

const guard_watch_t *guard_late(const guard_watches_t *l, int64_t now) {
    const guard_watch_t *late = NULL;
    for (int i = 0; i < l->n; i++) {
        const guard_watch_t *w = &l->w[i];
        if (now - w->last <= w->limit_s || now <= w->busy) continue;
        if (!late || w->last < late->last) late = w;
    }
    return late;
}

// ---------------------------------------------------------------- server, uplinks

static bool due(uint32_t at, uint32_t total, uint32_t every) { return !at || total + 1 - at >= every; }

guard_do_t guard_look(guard_rec_t *r, guard_look_state_t *s, const guard_look_t *in) {
    if (in->hands_off) return LOOK_FINE;
    if (in->connected) { s->silent_s = 0; s->tailscale = false; }
    if (in->online) {
        s->was_online = true;
        s->offline_s = 0;
        if (!in->enrolled || in->connected) return LOOK_FINE;
        s->silent_s++;                      // goes on after a time without internet: that one doesn't prove anything
        // The first restart at once, then one a day, and only while nobody would notice. Forgotten after 10 minutes with the server.
        if (s->silent_s >= 7200 && (!r->server_at || (!in->clients && due(r->server_at, r->total_s, DAY)))) {
            r->server_at = r->total_s + 1;
            guard_seal(r);
            return LOOK_SERVER;
        }
        if (s->silent_s >= 1800 && !s->tailscale) { s->tailscale = true; return LOOK_TAILSCALE; }
        return LOOK_FINE;
    }
    s->offline_s++;
    if (!s->was_online || !in->our_fault || s->offline_s < 1800 || !due(r->uplink_at, r->total_s, 6 * 3600)) return LOOK_FINE;
    r->uplink_at = r->total_s + 1;
    guard_seal(r);
    return LOOK_UPLINK;
}

// ---------------------------------------------------------------- the trial

uint32_t guard_trial_end_s(uint32_t hold_s) { return (hold_s > 1200 ? hold_s : 1200) + 120; }

guard_verdict_t guard_trial(const guard_trial_t *t, int64_t *since, int64_t now) {
    if (t->hold_s) return now >= t->hold_s * 1000LL ? TRIAL_BACK : TRIAL_GOES_ON;
    if (t->manual) return TRIAL_GOES_ON;
    if (!(t->enrolled ? t->connected : t->online)) *since = 0;
    else if (!*since) *since = now ? now : 1;
    if (*since && now - *since >= TRIAL_PROVEN_S * 1000) return TRIAL_KEEP;
    if (!t->enrolled && !t->was_online) return now >= TRIAL_ALONE_S * 1000 ? TRIAL_KEEP : TRIAL_GOES_ON;
    return !*since && now >= TRIAL_GIVE_UP_S * 1000 ? TRIAL_BACK : TRIAL_GOES_ON;
}
