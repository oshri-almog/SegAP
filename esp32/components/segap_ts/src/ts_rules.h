// What to do next with the Tailscale library, and what is offered to the tailnet, without ESP-IDF calls: tested on a PC
// (test/test_agent.c, test/test_ts.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef enum { TS_LIB_OFF, TS_LIB_BUSY, TS_LIB_UP, TS_LIB_REFUSED } ts_lib_t;

typedef enum {
    TS_DO_NOTHING,
    TS_DO_START,
    TS_DO_STOP,         // no login any more
    TS_DO_RESTART,      // another address: the library doesn't put it on its interface
    TS_DO_ROUTES,       // other networks to offer: the library takes them only when it starts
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
    int64_t relay_ms;           // the last move to another relay, 0 = never
    uint16_t relay, server_relay;   // home regions, 0 = unknown
    bool routes_new;            // the library runs with other routes than it should
    int64_t routes_ms;          // the last restart for that, 0 = never
} ts_facts_t;

#define TS_SETTLE_MS     1500       // an uplink change comes in several events
#define TS_RELAY_GAP_MS  600000
#define TS_ROUTES_GAP_MS 60000      // each restart cuts the server's connection

ts_do_t ts_next(const ts_facts_t *f);
// A login key as Tailscale makes them, a DNS label.
bool ts_key_ok(const char *key);
bool ts_label_ok(const char *name);
// A machine of a person ("ada@example.com", "ada@github"; those with a tag belong to "tagged-devices") with a name in the same tailnet as
// our own full name: one shared from another tailnet has that one's ("laptop.other.ts.net").
bool ts_is_person(const char *user, const char *host, const char *own);

// ---- what is offered to the tailnet. Addresses in host byte order
#define TS_ROUTES 8             // as many as the library takes
typedef struct { uint32_t ip, mask; } ts_net_t;
typedef struct { uint8_t n; ts_net_t net[TS_ROUTES]; } ts_routes_t;

// From what is shared: networks, and HaLow boards (/32), in any order. With a block (mask 0 = none) in which all of these networks
// lie, the whole block; else one by one, networks first. Returns how many found no room; the first of them in *left.
int ts_routes_make(const ts_net_t *shared, int n, ts_net_t block, ts_routes_t *out, ts_net_t *left);
// Everything of b lies in a.
bool ts_routes_cover(const ts_routes_t *a, const ts_routes_t *b);
bool ts_routes_same(const ts_routes_t *a, const ts_routes_t *b);
// "10.192.8.0/21, 10.48.1.2/32", "nothing"; cut when it doesn't fit.
void ts_routes_text(const ts_routes_t *r, char *out, size_t size);
void ts_net_text(ts_net_t net, char out[19]);
