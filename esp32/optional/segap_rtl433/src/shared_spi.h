#pragma once

// Every channel*.cpp splices the whole rtl_433_ESP library body — including
// rtl_433_ESP.h's own `#include <Arduino.h>` / `#include <RadioLib.h>`, and
// signalDecoder_impl.inc's `#include <atomic>` — into its own namespace (see
// channel1_ook315.cpp). Whichever standard-library header is expanded for
// the FIRST time while lexically nested inside `namespace ChN { ... }` gets
// its `namespace std { ... }` block turned into a genuine nested namespace
// (ChN::std) rather than the real ::std, shadowing it for every later
// unqualified std:: lookup in that translation unit (e.g. "'mutex' is not a
// member of 'Ch2::std'", or a cascade of "'input_iterator' has not been
// declared" out of <algorithm>'s C++20 ranges machinery). Pre-including
// <Arduino.h>/<RadioLib.h> here was enough to fix the <algorithm> class of
// failures, but NOT <atomic> — Arduino.h/RadioLib.h don't transitively pull
// it in, so it still got its first expansion from inside the namespace via
// signalDecoder_impl.inc. Hence the explicit #include <atomic> below too:
// there's no single umbrella header that covers everything the spliced-in
// body touches, so this list only grows if a future rtl_433_ESP/RadioLib
// update reaches some other std header for the first time from inside the
// namespace — watch for "is not a member of ChN::std" in a future build.
//
// RADIOLIB_LOW_LEVEL must be defined identically here as rtl_433_ESP.h
// defines it right before its own (later, in-namespace, guarded-out)
// #include <RadioLib.h> — it's what makes CC1101's low-level register
// methods `public` instead of `protected`, which the library relies on.
// Since only the first expansion of RadioLib.h "counts" (its own include
// guard blocks the second one), getting this macro wrong here would silently
// leave those methods inaccessible with no warning that this file is why.
#define RADIOLIB_LOW_LEVEL 1
#include <Arduino.h>
#include <RadioLib.h>
#include <functional>
#include <SPI.h>
#include "spi_hal.h"
#include <atomic>
#include <sys/time.h>  // gettimeofday() in rtl_433_ESP_impl.inc's publishCapture()

// Two of the four CC1101 channels (see channel*.cpp) share one physical SPI
// bus (SCK/MISO/MOSI wired in parallel, CS separate per chip). A single
// SPIClass object must arbitrate all transactions on that bus, because each
// SPIClass instance owns its own internal transaction mutex — two separate
// SPIClass objects configured on the same physical pins would NOT serialize
// against each other and could corrupt a transfer if two channel tasks hit
// the bus at the same moment.
//
// Meyer's-singleton form (function-local static) instead of a plain global
// object, so we are not relying on unspecified cross-translation-unit static
// initialization order between this and each channel*.cpp.
SPIClass& sharedSPI();

// SPI clock of the shared bus. RadioLib's default (2 MHz) until main.cpp's
// startRadios() runs spiLinkSurvey() (spi_link_check.cpp), which measures the
// error rate of every module at several clocks/pad drive strengths and sets
// the best one here before any channel touches its radio.
uint32_t sharedSpiHz();
void setSharedSpiHz(uint32_t hz);

// RadioLib HAL for the four channels' Module objects: identical to
// SharedBusHalBase(sharedSPI()) except that every transaction uses the current
// sharedSpiHz() instead of a clock frozen at static-construction time.
class SharedBusHal : public SharedBusHalBase {
 public:
  explicit SharedBusHal(SPIClass& spi) : SharedBusHalBase(spi) {}
  void spiBeginTransaction() override {
    spi->beginTransaction(SPISettings(sharedSpiHz(), MSBFIRST, SPI_MODE0));
  }
};
