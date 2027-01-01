#include "bootguard.h"
#include "core_int.h"

// stub: R21
segap_safe_t segap_safe_mode(void) { return SEGAP_SAFE_NO; }
bool segap_safe_allows(const char *part) { return true; }
void segap_starting(const char *driver) { }
