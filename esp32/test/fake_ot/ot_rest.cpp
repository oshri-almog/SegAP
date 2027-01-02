// What is left of OpenThread's platform: the clock, and a log for LOUD=1
#include <openthread/logging.h>
#include <openthread/platform/time.h>
#include "lib/platform/exit_code.h"
#include "mac/mac_frame.hpp"

uint64_t otPlatTimeGet(void) { return esp_timer_get_time(); }
const char *otExitCodeToString(uint8_t e) { return "see exit_code.h"; }
const char *otThreadErrorToString(otError e) { return e ? "an error" : "OK"; }
// Only for frames that are sent, which the test doesn't do
namespace ot { namespace Mac { void Frame::SetKeyIndex(uint8_t) { abort(); } void Frame::SetFrameCounter(uint32_t) { abort(); } } }
#define OUT(name, c) void name(const char *f, ...) { char t[300]; va_list a; va_start(a, f); vsnprintf(t, sizeof t, f, a); va_end(a); fake_log(c, "%s", t); }
extern "C" {
OUT(otLogCritPlat, 'C') OUT(otLogWarnPlat, 'W') OUT(otLogNotePlat, 'N') OUT(otLogInfoPlat, 'I') OUT(otLogDebgPlat, 'D')
void otLogPlatArgs(otLogLevel level, const char *module, const char *f, va_list a) { char t[300]; vsnprintf(t, sizeof t, f, a); if (level <= OT_LOG_LEVEL_NOTE) fake_log('0' + level, "%s", t); }
otLogLevel otLoggingGetLevel(void) { return OT_LOG_LEVEL_NOTE; }
}
