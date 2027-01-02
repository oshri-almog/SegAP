// When the automatic update looks, and what it takes: plain C without ESP-IDF, tested on a PC (test/test_updater.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// The zone that "hour" means, as minutes ahead of UTC. server: what the management server said, RULES_NO_OFFSET = nothing. Without it the
// position's whole hours (15 degrees each), else UTC. *name: "server", "position", "utc".
#define RULES_NO_OFFSET INT32_MIN
bool rules_offset_ok(int32_t min);              // -12:00 to +14:00
int32_t rules_zone(int32_t server, bool has_position, double lon, const char **name);

// Once a day of that zone, at `hour` and 0 to 30 minutes, another one each day: `seed` is drawn once at the start of the device. What was in the
// way for longer than the hour (no internet, a change on trial) is not made up. Times in ms since 1970, 0 = the clock isn't set.
int32_t rules_day(int64_t now, int32_t offset);
bool rules_due(int64_t now, int32_t offset, int hour, uint32_t seed, int32_t looked);      // looked: the day it looked last
int64_t rules_next(int64_t now, int32_t offset, int hour, uint32_t seed, int32_t looked);  // 0 = unknown

// What stands in the way of the automatic update now, NULL = nothing. In words for the user, what lasts longest first.
typedef struct {
    bool server;                    // updates come from the management server, else from GitHub
    bool allowed;                   // "Firmware from the management server", or remote access for tests
    bool enrolled, connected, cant; // cant: this server has no firmware to hand out
    bool safe, trial, loading, change, clock, internet;    // change: of the settings, on trial or with open steps
} rules_state_t;
const char *rules_blocked(const rules_state_t *s);

// The versions that came back after an update: "0.4.1-1 0.4.2-1", the last four.
#define RULES_NEVER 88
bool rules_never_has(const char *never, const char *version);
void rules_never_add(char never[RULES_NEVER], const char *version);
void rules_never_remove(char never[RULES_NEVER], const char *version);

// Whether the automatic update may take this version: newer than the running one, no test version unless wanted, not given up.
bool rules_takes(const char *version, bool is_test, const char *running, bool test, const char *never);
// The newest that it may take and that is older than `below` (NULL = any): index, -1 = none.
typedef struct { const char *version; bool test; } rules_version_t;
int rules_pick(const rules_version_t *v, int n, const char *running, bool test, const char *never, const char *below);

// Why a file with this build isn't for the radio now, NULL = it is. refused: the radio didn't take what is stored.
const char *rules_radio(uint32_t build, uint32_t running, uint32_t wanted, uint32_t stored, bool refused);
