// Looks whether the tasks still come round and the server can be reached, and restarts the device when that helps (package R21, then
// CORE; DESIGN 7.2).
#include "core_int.h"
#include "esp_system.h"

// stub: R21
int segap_watch_add(const char *task, uint32_t limit_s) { return -1; }
void segap_alive(int n) { }
void segap_busy(int n, uint32_t seconds) { }

// stub: R21. Without handlers
void segap_restart_now(const char *why) { esp_restart(); }
