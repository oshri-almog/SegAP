// A second start of the stack without a restart of the chip. ESP-IDF 5.5.6 never ends OpenThread's two objects (esp_radio_spinel_rcp_deinit() leaves
// them as they are), which has two effects (test/test_lane_vfs.c shows both):
// - SpinelDriver::Init() finds its list of interfaces full, it has one place: SuccessOrDie(), exit().
// - RadioSpinel remembers the channel and doesn't send it again when it is the same. But the RCP was reset and has forgotten it: the radio would listen
//   on a wrong channel, and nothing would say so.
// The two functions below are the first that the next start calls for each object, and each time from another file: the linker brings these calls here
// (--wrap), and the objects begin as new.
#include "radio_spinel.hpp"
#include "spinel_driver.hpp"

using ot::Spinel::RadioSpinel;
using ot::Spinel::RadioSpinelCallbacks;
using ot::Spinel::SpinelDriver;

extern "C" {
void __real__ZN2ot6Spinel12SpinelDriver34SetCoprocessorResetFailureCallbackEPFvPvES2_(SpinelDriver *d, void (*fn)(void *), void *arg);
void __wrap__ZN2ot6Spinel12SpinelDriver34SetCoprocessorResetFailureCallbackEPFvPvES2_(SpinelDriver *d, void (*fn)(void *), void *arg);
void __real__ZN2ot6Spinel11RadioSpinel12SetCallbacksERKNS0_20RadioSpinelCallbacksE(RadioSpinel *r, const RadioSpinelCallbacks &c);
void __wrap__ZN2ot6Spinel11RadioSpinel12SetCallbacksERKNS0_20RadioSpinelCallbacksE(RadioSpinel *r, const RadioSpinelCallbacks &c);
}

void __wrap__ZN2ot6Spinel12SpinelDriver34SetCoprocessorResetFailureCallbackEPFvPvES2_(SpinelDriver *d, void (*fn)(void *), void *arg) {
    d->Deinit();        // only its constructor once more, as in RadioSpinel
    __real__ZN2ot6Spinel12SpinelDriver34SetCoprocessorResetFailureCallbackEPFvPvES2_(d, fn, arg);
}

void __wrap__ZN2ot6Spinel11RadioSpinel12SetCallbacksERKNS0_20RadioSpinelCallbacksE(RadioSpinel *r, const RadioSpinelCallbacks &c) {
    r->Deinit();
    __real__ZN2ot6Spinel11RadioSpinel12SetCallbacksERKNS0_20RadioSpinelCallbacksE(r, c);
}
