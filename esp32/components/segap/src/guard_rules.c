#include "guard_rules.h"
#include <string.h>
#include "text.h"

#define MAGIC 0x53474733u       // "SGG3": another one with every change of guard_rec_t
#define DAY 86400u
#define SAFE_1 3                // bad starts in a row
#define SAFE_2 6
#define LONG (6 * 3600u)        // of running: a bad start is forgotten, safe mode is left
#define ALONE 1800u             // safe mode without the way to the server, and nobody reached: with it again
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
    static const char *const map[][2] = { { "sg_eth", "eth" }, { "w5500_tsk", "eth" }, { "w6100_tsk", "eth" }, { "ch390_tsk", "eth" }, { "dm9051_tsk", "eth" },
        { "ksz8851snl_tsk", "eth" }, { "emac_rx", "eth" }, { "sg_port", "usbport" }, { "sg_gps", "gps" }, { "sg_store", "card" },
        { "sg_lane", "lane" }, { "sg_espnow", "espnow" },
        { "rtl433", "rtl433" }, { "rtl_433_Receive", "rtl433" }, { "rtl_433_Decoder", "rtl433" } };
    for (size_t i = 0; i < sizeof map / sizeof *map; i++) if (!strcmp(map[i][0], task)) return map[i][1];
    return "";
}

static bool starts(const char *s, const char *with) { return !strncmp(s, with, strlen(with)); }

// Tasks that have nothing to do with any optional driver, however short ago one has started. Not among them: those that call drivers
// (segap, sg_event, sg_check, sg_card, lwIP's), and sg_usb*, whose library also drives the main port.
static bool innocent(const char *task) {
    static const char *const names[] = { "sg_net", "sg_ts", "ml_", "sg_agent", "sg_ops", "sg_relay", "sg_upload", "sg_arms", "sg_enroll", "sg_web", "sg_console", "sg_dns", "sg_board", "sg_poll", "sg_updates" };
    for (size_t i = 0; i < sizeof names / sizeof *names; i++) if (starts(task, names[i])) return true;
    return false;
}

bool guard_way_main(const guard_rec_t *r) { return r->way[sizeof r->way - 1] == 'm'; }

// Whether the connection to the server needs this driver
static bool is_way(const guard_rec_t *r, const char *driver) { return !strcmp(driver, r->way) || (!strcmp(driver, "usbport") && guard_way_main(r)); }

// Whether the crashed task belongs to the way to the server
static bool way_crashed(const guard_rec_t *r) {
    bool usb = starts(r->way, "usb") && strcmp(r->way, "usbport");
    return usb ? starts(r->crash.task, "sg_usb") || !strcmp(r->crash.task, "sg_board") : r->way[0] && !strcmp(driver_of(r->crash.task), r->way);
}

static uint32_t since(const guard_rec_t *r, uint32_t at) { return r->total_s + 1 - at; }

static void clear(guard_rec_t *r) {     // what belongs to one firmware
    r->bad = r->mode = r->left = r->driver_bad = r->no_way = 0;
    r->blamed[0] = r->off[0] = 0;
    r->fresh = r->server_at = r->uplink_at = r->bad_at = r->mode_at = 0;
    memset(r->unasked, 0, sizeof r->unasked);
}

// The restart nobody asked for. True: too many in a day, however long each run was.
static bool note_unasked(guard_rec_t *r) {
    memmove(r->unasked, r->unasked + 1, sizeof r->unasked - sizeof r->unasked[0]);
    r->unasked[MANY - 1] = r->total_s + 1;
    if (!r->unasked[0] || since(r, r->unasked[0]) >= DAY) return false;
    memset(r->unasked, 0, sizeof r->unasked);       // the next six count anew
    return true;
}

// True: an optional driver is to blame for the third time in a row, and only it stays off. With one left out already it is safe mode's turn:
// two drivers that take turns would go on for ever. So it is with the one that leads to the server: nobody could switch it on again.
static bool blame(guard_rec_t *r, bool crash) {
    const char *d = crash ? driver_of(r->crash.task) : "";
    if (!*d && !(crash && innocent(r->crash.task))) d = r->driver;
    if (!*d || is_way(r, d)) { r->driver_bad = 0; return false; }
    if (strcmp(d, r->blamed)) { copy(r->blamed, sizeof r->blamed, d); r->driver_bad = 0; }
    if (++r->driver_bad < SAFE_1 || (r->off[0] && strcmp(r->off, d))) return false;
    copy(r->off, sizeof r->off, r->blamed);
    r->driver_bad = r->bad = 0;
    return true;
}

static void enter(guard_rec_t *r, int mode) {
    r->mode = (uint8_t)mode;
    r->mode_at = r->total_s + 1;
}

// What follows from the bad starts so far. True: another firmware should run.
static bool escalate(guard_rec_t *r, bool crash) {
    if (r->bad >= SAFE_2) return r->mode < 2;
    if (r->bad < SAFE_1 || r->mode) return false;
    r->no_way = crash && way_crashed(r);
    if (r->fresh && since(r, r->fresh) < DAY) return true;
    enter(r, 1);
    return false;
}

guard_start_t guard_start(guard_rec_t *r, const uint8_t image[8], const char *version, guard_reset_t reset) {
    if (!guard_valid(r)) {
        memset(r, 0, sizeof *r);
        r->magic = MAGIC;
        reset = GUARD_RESET_OTHER;
    }
    bool same = !memcmp(r->image, image, sizeof r->image), crash = reset == GUARD_RESET_CRASH && r->by < GUARD_BY_WISH;    // a restart that only a watchdog could end
    bool unasked = crash || (reset == GUARD_RESET_RESTART && r->by == GUARD_BY_FAULT), back = false;
    if (!same) {                            // what another firmware did says nothing about this one
        clear(r);
        memcpy(r->image, image, sizeof r->image);
    } else if (unasked) {
        bool early = r->uptime_s < GUARD_HEALTHY_S, many = note_unasked(r);
        int least = !many ? 0 : r->mode ? SAFE_2 : SAFE_1;      // in safe mode, too, six late ones are more than it can bear
        if (early) { r->bad += r->bad < 100; r->bad_at = r->total_s + 1; }
        if (r->bad < least) r->bad = (uint8_t)least;
        // Safe mode, and it goes on: perhaps by the part that it keeps for the way to the server. One start without it, one with it, so that
        // the board can be reached in every second one, whichever it is.
        if (r->mode && (early || many)) r->no_way = !r->no_way && r->way[0] && strcmp(r->way, "wifi");
        if (!(early && blame(r, crash)) && (early || many)) back = escalate(r, crash);
    }
    copy(r->version, sizeof r->version, version);
    r->uptime_s = 0;
    r->by = GUARD_BY_NOBODY;
    r->driver[0] = r->step[0] = 0;
    guard_seal(r);
    return back ? GUARD_BACK : GUARD_GO;
}

guard_start_t guard_merge(guard_rec_t *copy, const guard_rec_t *early, const uint8_t image[8], const char *version, guard_reset_t reset) {
    guard_start_t what = GUARD_GO;
    if (guard_valid(copy)) {
        what = guard_start(copy, image, version, reset);
        copy->total_s += early->total_s;
        if (early->crash.task[0]) copy->crash = early->crash;
        if (early->why[0]) memcpy(copy->why, early->why, sizeof copy->why);
        if (early->bad && what == GUARD_GO) {
            copy->bad = copy->bad + early->bad < 100 ? copy->bad + early->bad : 100;
            copy->bad_at = copy->total_s + 1;
            if (early->mode == 2) enter(copy, 2);       // the other firmware couldn't run
            if (escalate(copy, false)) what = GUARD_BACK;
        }
    } else memcpy(copy, early, sizeof *copy);
    copy->early = 0;
    guard_seal(copy);
    return what;
}

void guard_stay(guard_rec_t *r) {
    enter(r, r->bad >= SAFE_2 ? 2 : 1);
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
    if (r->fresh && since(r, r->fresh) >= DAY) { r->fresh = 0; what = GUARD_SAVE; }
    // Hours that count over several runs also when each of them ends with the power going off
    if ((r->bad_at || r->mode) && r->uptime_s % 3600 == 0) what = GUARD_SAVE;
    // Crashes that lie months apart are no row: a board without internet never gets to the proof below
    if (!r->mode && r->bad_at && since(r, r->bad_at) >= LONG) {
        r->bad = r->driver_bad = r->left = 0;
        r->bad_at = 0;
        what = GUARD_SAVE;
    }
    run->good_s = (enrolled ? connected : online) ? run->good_s + 1 : 0;
    run->good |= run->good_s > 0;
    if (!run->healthy && run->good_s >= (enrolled ? GUARD_HEALTHY_S : 3 * GUARD_HEALTHY_S)) {
        run->healthy = true;
        r->bad = r->mode == 2 ? SAFE_2 : r->mode ? SAFE_1 : 0;      // safe mode proves nothing about the rest
        r->driver_bad = 0;
        if (!r->mode) r->left = r->bad_at = 0;
        what = GUARD_SAVE;
    }
    // Not at once: a server that comes and goes would get a restart each time
    if (run->healthy && r->server_at && since(r, r->server_at) >= DAY) { r->server_at = 0; what = GUARD_SAVE; }
    // the way to the server: one that has carried it for a minute
    if (!connected || !*uplink || strcmp(run->way, uplink) || run->main != main_port) {
        copy(run->way, sizeof run->way, connected ? uplink : "");
        run->main = main_port;
        run->way_s = 0;
    } else if (++run->way_s == 60 && (strcmp(r->way, uplink) || guard_way_main(r) != main_port)) {
        copy(r->way, sizeof r->way - 1, uplink);
        r->way[sizeof r->way - 1] = main_port ? 'm' : 0;
        r->no_way = 0;
        what = GUARD_SAVE;
    }
    if (r->mode && !r->left && r->uptime_s >= GUARD_HEALTHY_S && since(r, r->mode_at) >= LONG) what |= GUARD_LEAVE;
    if (r->mode && r->no_way && !run->good && r->uptime_s >= ALONE) what |= GUARD_WAY;
    // A port that stays off may be the only way from here: with nobody reached, it is tried again 6 hours after its last crash
    if (!r->mode && !r->bad_at && !run->good && r->uptime_s >= ALONE && (!strcmp(r->off, "eth") || !strcmp(r->off, "usbport"))) what |= GUARD_LEAVE;
    guard_seal(r);
    return what;
}

void guard_mode(guard_rec_t *r, int mode) {
    r->left = !mode && r->mode && since(r, r->mode_at) >= LONG; // by itself, or by somebody who has watched it that long
    enter(r, mode);
    r->bad = mode == 2 ? SAFE_2 : mode ? SAFE_1 : 0;
    r->bad_at = r->left ? r->total_s + 1 : 0;
    r->driver_bad = r->no_way = 0;
    if (!mode) r->off[0] = 0;
    memset(r->unasked, 0, sizeof r->unasked);
    guard_seal(r);
}

void guard_way_again(guard_rec_t *r) {
    r->no_way = 0;
    guard_seal(r);
}

void guard_confirmed(guard_rec_t *r) {
    r->fresh = r->total_s + 1;
    memset(r->given_up, 0, sizeof r->given_up);     // what came before a firmware that works is no news any more
    guard_seal(r);
}

bool guard_allows(const guard_rec_t *r, int mode, const char *part) {
    if (r->off[0] && !strcmp(part, r->off)) return false;
    if (!mode || !strcmp(part, "wifi")) return true;
    if (!strcmp(part, "hotspot")) return mode == 1;
    if (r->no_way) return false;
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

static bool due(const guard_rec_t *r, uint32_t at, uint32_t every) { return !at || since(r, at) >= every; }

guard_do_t guard_look(guard_rec_t *r, guard_look_state_t *s, const guard_look_t *in) {
    if (in->hands_off) return LOOK_FINE;
    if (in->connected) { s->silent_s = 0; s->tailscale = 0; }
    if (in->online) {
        s->was_online = true;
        s->offline_s = 0;
        if (!in->enrolled || in->connected) return LOOK_FINE;
        s->silent_s++;                      // goes on after a time without internet: that one doesn't prove anything
        // The first restart at once, then at most one a day, and only while nobody would notice. The first again after a day and 10 minutes
        // with the server.
        if (s->silent_s >= 7200 && (!r->server_at || (!in->clients && due(r, r->server_at, DAY)))) {
            r->server_at = r->total_s + 1;
            guard_seal(r);
            return LOOK_SERVER;
        }
        // Early, because it costs seconds and a server that only restarts is back before; then once more
        if ((s->silent_s >= 240 && !s->tailscale) || (s->silent_s >= 1800 && s->tailscale == 1)) { s->tailscale++; return LOOK_TAILSCALE; }
        return LOOK_FINE;
    }
    s->offline_s++;
    // A radio that was dead from the start: only on a board that has reached its server before, for that one had a way
    if (!(s->was_online || (in->enrolled && r->way[0])) || !in->our_fault || s->offline_s < 1800 || !due(r, r->uplink_at, 6 * 3600)) return LOOK_FINE;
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
