// Channel 1: CC1101 #1 — OOK, 315.00 MHz
//
// Pins: see pins.h (CH1_CS / CH1_GDO0 / CH1_GDO2; shared SCK/MISO/MOSI)
//
// The whole library body (rtl_433_ESP_impl.inc + signalDecoder_impl.inc) is
// pulled in unmodified inside namespace Ch1. Every "singleton" the upstream
// library relies on — the CC1101 `radio` object, the SPI bus variable, the
// pulse-capture buffers, the interrupt handler, the RSSI task, the decoder
// config/queue/task, the message callback globals — becomes namespace-scoped
// storage here, so Ch1's copy is completely independent of Ch2/Ch3/Ch4's.
// This works because each channel lives in its own .cpp (translation unit):
// rtl_433_ESP.h's include guard only has to survive one pass through this
// file, so there's no cross-channel guard collision to work around.

#include <cstring>

#include "channels.h"
#include "rtl433_log.h"
#include "pins.h"
#include "shared_spi.h"
#include "signal_hub.h"

#define RF_CC1101
#define RF_MODULE_SHARED_SPI // tell rtl_433_ESP_impl.inc to skip building its own SPIClass
#define RF_MODULE_SCK   SHARED_SPI_SCK
#define RF_MODULE_MISO  SHARED_SPI_MISO
#define RF_MODULE_MOSI  SHARED_SPI_MOSI
#define RF_MODULE_CS    CH1_CS
#define RF_MODULE_GDO0  CH1_GDO0
#define RF_MODULE_GDO2  CH1_GDO2
#define OOK_MODULATION  true // false = FSK, true = OOK
#define RTL433_CHANNEL_TAG "[ch1 OOK 315.00] " // tags RADIOLIB_STATE failure logs
#define RTL433_CHANNEL_INDEX 1 // g_rfTune[] slot (src/rf_trace.h)

namespace Ch1 {
  // Bind this namespace's `newSPI` to the shared bus singleton before the
  // library body is spliced in below, so the SPI guard patch in
  // rtl_433_ESP_impl.inc finds a `newSPI` already in scope instead of
  // constructing a second SPIClass on the same physical pins.
  SPIClass& newSPI = sharedSPI();

  #include "rtl_433_ESP_impl.inc"
  #include "signalDecoder_impl.inc"

  rtl_433_ESP receiver;

  // Live receiver state for the web UI (read from the web server task;
  // plain int/bool reads of values the receiver task updates).
  static ChannelLive live() {
    return ChannelLive{rtl_433_ESP::receiving(), rtl_433_ESP::averageRssi,
                       rtl_433_ESP::rssiThreshold};
  }

  // End of one signal (after its decoded messages): hand the whole
  // record to the signal hub (SD log + web UI).
  static void onSignalDone(const int* pulse_us, const int* gap_us,
                           unsigned int num_pulses, unsigned long duration_us,
                           int rssi, int events, long long capture_epoch_ms,
                           unsigned long capture_uptime_ms, int capture_noise_dbm,
                           int capture_threshold_dbm) {
    signalHubSignalDone(1, pulse_us, gap_us, num_pulses, duration_us, rssi, events,
                        capture_epoch_ms, capture_uptime_ms, capture_noise_dbm,
                        capture_threshold_dbm);
  }
}

// Plain-function boundary exposed to main.cpp. main.cpp never needs to know
// that Ch1::rtl_433_ESP is a distinct type from Ch2/Ch3/Ch4's — it only ever
// calls these two functions, so nothing namespaced has to cross a
// translation-unit boundary. `void (*)(char*)` is the same underlying type
// as the library's rtl_433_ESPCallBack typedef, so no cast is needed.
void ch1_register() {
  signalHubSetChannel(1, 315.00f, OOK_MODULATION, Ch1::live);
}

void ch1_setup(void (*callback)(char* message), char* messageBuffer, int bufferSize) {
  Ch1::receiver.setCallback(callback, messageBuffer, bufferSize);
  Ch1::receiver.setSignalDoneCallback(Ch1::onSignalDone);
  if (Ch1::receiver.initReceiver(RF_MODULE_GDO0, 315.00)) {
    Ch1::receiver.enableReceiver();
  } else {
    // Radio not found or not fully configured: the GDO0 interrupt is NOT
    // armed (see initReceiver() in rtl_433_ESP_impl.inc). ch1_loop() keeps
    // retrying in the background and arms it once the radio comes up.
    if (Ch1::receiver.retryPending()) {
      rtl433_log(4, "[ch1 OOK 315.00] CC1101 not ready - retrying every few seconds in the background");
    } else {
      rtl433_log(4, "[ch1 OOK 315.00] channel disabled - see the resource error above");
    }
  }
}

void ch1_loop() {
  Ch1::receiver.loop();
}
