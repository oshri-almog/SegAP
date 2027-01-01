// What follows from a bad start, a silent task, a server that stays away and a firmware on trial. Plain C without ESP-IDF calls,
// the time from the caller: tested on a PC (test/test_bootguard.c, test/test_update.c). The board's side of it: bootguard.c (the
// record, safe mode), supervisor.c (the timer that looks), update.c (the trial).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// ---------------------------------------------------------------- the record over restarts

// Lies in RTC memory, which a crash, a watchdog and a restart leave alone. A copy in NVS stands in for it after the power was off.
typedef struct {
    uint32_t magic;
    uint8_t image[8];           // the firmware that wrote it: the beginning of its ELF file's SHA-256
    char version[21];
    uint32_t total_s, uptime_s; // run since the record began, and since the last start
    uint32_t fresh;             // total_s + 1 when this firmware was confirmed; 0 = more than a day ago
    uint32_t unasked[6];        // total_s + 1 of the last restarts that nobody asked for
    uint32_t server_at, uplink_at;      // the same of the last restart because the server, all uplinks were away
    uint32_t bad_at, mode_at;   // the same of the last bad start (0 = long ago), and of the moment in which safe mode began
    uint8_t bad;                // bad starts in a row
    uint8_t mode;               // safe mode: 0, 1, 2
    uint8_t by;                 // the restart under way: guard_by_t
    uint8_t left;               // it has left safe mode by itself once
    uint8_t no_way;             // safe mode without `way` too: that part may be what crashes
    uint8_t early;              // made before the copy in NVS could be read: guard_merge() is still to come
    uint8_t driver_bad;         // bad starts in a row with the driver `blamed`
    char driver[12], blamed[12], off[12];       // the optional driver that started last; the one that stays off
    char way[24];               // the uplink that last carried the connection to the server. Its last byte, behind the name (20 at most), is
                                // 'm' when it hung on the main USB port: 0.2.1 reads the same record and doesn't look there
    char step[24];              // the part that is starting
    char why[96];               // the supervisor's reason for its last restart
    char given_up[21];          // the firmware that crashed again and again: the one before it runs
    struct {                    // the last crash; task "" = none
        char task[17], version[21], text[96];
        uint32_t pc, ra, cause, value;
    } crash;
    uint32_t crc;
} guard_rec_t;

void guard_seal(guard_rec_t *r);                // after every change
bool guard_valid(const guard_rec_t *r);

// Why it restarts. FAULT: a task hangs, a bad start if it was early. WISH: the supervisor, for a server or an uplink that is away or a
// planned restart that hangs. PLAN: somebody wanted it. Neither WISH nor PLAN says anything about the firmware.
typedef enum { GUARD_BY_NOBODY, GUARD_BY_FAULT, GUARD_BY_WISH, GUARD_BY_PLAN } guard_by_t;
typedef enum { GUARD_RESET_OTHER, GUARD_RESET_RESTART, GUARD_RESET_CRASH } guard_reset_t;      // CRASH: panic, any watchdog, lock-up
typedef enum { GUARD_GO, GUARD_BACK } guard_start_t;
// A start: judges the run before it and decides how this one runs. r: what survived (RTC memory, else NVS, else anything).
// BACK: another firmware should run; when it can't, call guard_stay().
guard_start_t guard_start(guard_rec_t *r, const uint8_t image[8], const char *version, guard_reset_t reset);
// The copy from NVS, once it can be read, and the record that stood in for it: what crashed before that counts too. Ends in `copy`.
guard_start_t guard_merge(guard_rec_t *copy, const guard_rec_t *early, const uint8_t image[8], const char *version, guard_reset_t reset);
void guard_stay(guard_rec_t *r);
void guard_given_up(guard_rec_t *r);            // the other firmware will run with the next start

#define GUARD_HEALTHY_S 600                     // connected to the server; 1800 online when it isn't enrolled
// Write the copy. The other two come every second until somebody restarts: leave safe mode, or try a port again that stays off (guard_mode(r, 0)); the way to the server back
// in, since nothing else leads there (guard_way_again())
enum { GUARD_SAVE = 1, GUARD_LEAVE = 2, GUARD_WAY = 4 };
typedef struct { uint32_t good_s, way_s; bool healthy, good, main; char way[24]; } guard_run_t;     // of this run, starts as 0
// Once a second. uplink: the one in use, "" = offline; main_port: it hangs on the main USB port.
unsigned guard_second(guard_rec_t *r, guard_run_t *run, bool enrolled, bool connected, bool online, const char *uplink, bool main_port);
bool guard_way_main(const guard_rec_t *r);
void guard_mode(guard_rec_t *r, int mode);      // asked for: on, off. Counts from the next start
void guard_way_again(guard_rec_t *r);
void guard_confirmed(guard_rec_t *r);           // the running firmware was confirmed
bool guard_allows(const guard_rec_t *r, int mode, const char *part);    // segap_safe_allows(). mode: this start's

// ---------------------------------------------------------------- tasks that must come round

#define GUARD_WATCHES 16
typedef struct { char name[16]; uint32_t limit_s; int64_t last, busy; } guard_watch_t;  // busy: until then, in s
typedef struct { guard_watch_t w[GUARD_WATCHES]; int n; } guard_watches_t;
int guard_watch_add(guard_watches_t *l, const char *name, uint32_t limit_s, int64_t now_s);     // -1 = no room
const guard_watch_t *guard_late(const guard_watches_t *l, int64_t now_s);       // the one that is silent longest, NULL = none is late

// ---------------------------------------------------------------- the server or every uplink is away

typedef struct {
    bool enrolled, connected, online;
    bool hands_off;             // an update, a trial or the radio's update is under way
    bool our_fault;             // the radio is dead or a driver is silent: a restart can help
    int clients;                // devices on the hotspot
} guard_look_t;
typedef struct { uint32_t silent_s, offline_s; bool was_online; uint8_t tailscale; } guard_look_state_t;    // tailscale: how often it was started again
typedef enum { LOOK_FINE, LOOK_TAILSCALE, LOOK_SERVER, LOOK_UPLINK } guard_do_t;        // start Tailscale again; restart for the server, for an uplink
guard_do_t guard_look(guard_rec_t *r, guard_look_state_t *s, const guard_look_t *in);   // once a second

// ---------------------------------------------------------------- a firmware on trial

typedef struct {
    bool manual;                // the project confirms
    bool enrolled;              // also: the server had it installed. Then only the server counts
    bool was_online;            // the board was online when it was installed
    bool online, connected;
    uint32_t hold_s;            // 0 = the usual rule, else only a word ends it, until then
} guard_trial_t;
typedef enum { TRIAL_GOES_ON, TRIAL_KEEP, TRIAL_BACK } guard_verdict_t;
#define TRIAL_PROVEN_S 60
#define TRIAL_GIVE_UP_S (15 * 60)
#define TRIAL_ALONE_S (5 * 60)          // a board that was offline before: running that long is all it can prove
// since_ms: 0 at the start; the function's own
guard_verdict_t guard_trial(const guard_trial_t *t, int64_t *since_ms, int64_t now_ms);
uint32_t guard_trial_end_s(uint32_t hold_s);    // after the start: then the timer restarts a board whose trial nobody ended
