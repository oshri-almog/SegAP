// The GPS receiver, and which position counts: its own, a HaLow board's or the one set by hand (package LOC; DESIGN 3.7).
#include <string.h>
#include "segap_int.h"

// stub: LOC
esp_err_t segap_gps_start(void) { return ESP_OK; }
bool segap_location(segap_location_t *out) { memset(out, 0, sizeof *out); return false; }
bool segap_location_public(segap_location_t *out) { return segap_location(out); }
char *segap_gps_raw(void) { return NULL; }
void segap_gps_look(void) { }

cJSON *segap_gps_status(void) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "state", "off");
    return o;
}
