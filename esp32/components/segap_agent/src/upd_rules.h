// When the board installs a release by itself (esp32.update.auto "github", DESIGN.md 10), and what it never installs by itself again.
// Plain C with cJSON, tested on a PC (test/test_agent.c).
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "cJSON.h"

#define UPD_FIRST_MS (10 * 60000)       // the first look after the start
#define UPD_REFUSED  88                 // room for the versions that went back: four of 21

// When to look next: 10 minutes after the start (first), else check_h hours on; each with a spread of +-10 %. random: any number.
int64_t upd_next_ms(int64_t now_ms, bool first, unsigned check_h, uint32_t random);
// Whether an install may start at this minute of the local day (0-1439). from -1: any time. The window may go over midnight; `to` is
// the first minute outside it.
bool upd_in_window(int from_min, int to_min, int minute);
// The local day's minute: the time zone of the position, by its longitude (15 degrees an hour), else UTC. epoch_ms > 0.
int upd_local_minute(int64_t epoch_ms, bool has_place, double lon);
// The release to install by itself: the newest of `releases` (release_list's, newest first) that is newer than current, not a pre-release
// unless pre, and not among refused. NULL = none.
const cJSON *upd_pick(const cJSON *releases, const char *current, bool pre, const char *refused);
// The newest that counts for "Check GitHub": as upd_pick, but whether it is newer doesn't matter, and nothing is refused. NULL = none.
const cJSON *upd_newest(const cJSON *releases, bool pre);
// The versions that went back on this device, "0.2.0-1 0.3.0-2": v is added (the oldest goes when there are four). In place.
void upd_refuse(char list[UPD_REFUSED], const char *v);
bool upd_refused(const char *list, const char *v);
