// The crash dump in flash (package R21, then CORE).
#include <string.h>
#include "core_int.h"

// stub: R21
bool segap_crash(segap_crash_t *out) { memset(out, 0, sizeof *out); return false; }
esp_err_t segap_crash_read(uint32_t at, void *buf, size_t *n) { *n = 0; return ESP_ERR_NOT_FOUND; }
esp_err_t segap_crash_erase(void) { return ESP_OK; }
