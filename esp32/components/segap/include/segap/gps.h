#pragma once
#include "segap/core.h"
#ifdef __cplusplus
extern "C" {
#endif
esp_err_t segap_gps_start(void);            // [start]
typedef struct {
    double lat, lon;
    float alt_m, speed_kmh, course_deg, acc_m, hdop;
    uint8_t sats;
    bool has_alt, has_course, live;         // live: younger than 10 s; a board's, which is asked every 15 s: in use, at most 50 s
    uint32_t age_ms;
    int64_t time_ms;                        // of the fix, 0 = unknown
    char source[8];                         // "gps", "board", "fixed"
    char serial[13];                        // "board": whose
} segap_location_t;
bool segap_location(segap_location_t *out); // the one in use, exact; false: none [any]
// For telling others: switched off, coarse or not live as the configuration says; the set position is always told. [any]
bool segap_location_public(segap_location_t *out);
cJSON *segap_gps_status(void);              // state off, looking, none, no-fix, fix; pins, baud, satellites, filter [any]
char *segap_gps_raw(void);                  // the last 12 sentences; free() [any]
void segap_gps_look(void);                  // [any]
// The console's command: gps [look|raw|play [<file on the card>]|stop]. play: recorded positions instead of a receiver. [any]
void segap_gps_command(int n, char **w);
#ifdef __cplusplus
}
#endif
