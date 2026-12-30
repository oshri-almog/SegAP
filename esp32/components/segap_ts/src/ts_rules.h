// What to do next with the Tailscale library, without ESP-IDF calls: tested on a PC (test/test_agent.c).
#pragma once
#include <stdbool.h>
#include <stdint.h>

typedef enum { TS_LIB_OFF, TS_LIB_BUSY, TS_LIB_UP, TS_LIB_REFUSED } ts_lib_t;

typedef enum {
    TS_DO_NOTHING,
    TS_DO_START,
    TS_DO_STOP,         // no login any more
    TS_DO_RESTART,      // another address: the library doesn't put it on its interface
    TS_DO_REBIND,       // another uplink: new sockets
    TS_DO_REFUSED,      // the control server doesn't take the login: stop, say so
    TS_DO_MOVE_RELAY,   // restart with the management server's relay as our own
} ts_do_t;

typedef struct {
    bool login;                 // a name and a login (the key, or a node made earlier)
    bool online, clock;
    ts_lib_t lib;
    uint32_t ip;                // the library's address now, 0 = none
    uint32_t used_ip;           // the first one since it was started
    int64_t now_ms;
    int64_t not_before_ms;      // the next start, after a refusal or a failure
    int64_t moved_ms;           // the uplink's last change not told to the library yet, 0 = none
    int64_t wanted_ms;          // since when a session with the management server is wanted and missing, 0 = isn't
    int64_t relay_ms;           // the last move to another relay, 0 = never
    uint16_t relay, server_relay;   // home regions, 0 = unknown
} ts_facts_t;

#define TS_SETTLE_MS     1500       // an uplink change comes in several events
#define TS_NO_SESSION_MS 45000
#define TS_RELAY_GAP_MS  600000

ts_do_t ts_next(const ts_facts_t *f);
// A login key as Tailscale makes them, a DNS label.
bool ts_key_ok(const char *key);
bool ts_label_ok(const char *name);
