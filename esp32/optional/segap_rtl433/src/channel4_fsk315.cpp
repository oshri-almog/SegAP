// Channel 4: CC1101 #4 — FSK, 315.00 MHz
// Pins: see pins.h (CH4_CS / CH4_GDO0 / CH4_GDO2; shared SCK/MISO/MOSI)
// See channel1_ook315.cpp for the design explanation.

#include <cstring>

#include "channels.h"
#include "rtl433_log.h"
#include "pins.h"
#include "shared_spi.h"
#include "signal_hub.h"

#define RF_CC1101
#define RF_MODULE_SHARED_SPI
#define RF_MODULE_SCK   SHARED_SPI_SCK
#define RF_MODULE_MISO  SHARED_SPI_MISO
#define RF_MODULE_MOSI  SHARED_SPI_MOSI
#define RF_MODULE_CS    CH4_CS
#define RF_MODULE_GDO0  CH4_GDO0
#define RF_MODULE_GDO2  CH4_GDO2
#define OOK_MODULATION  false // false = FSK, true = OOK
#define RTL433_CHANNEL_TAG "[ch4 FSK 315.00] " // tags RADIOLIB_STATE failure logs
#define RTL433_CHANNEL_INDEX 4 // g_rfTune[] slot (src/rf_trace.h)

namespace Ch4 {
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
    signalHubSignalDone(4, pulse_us, gap_us, num_pulses, duration_us, rssi, events,
                        capture_epoch_ms, capture_uptime_ms, capture_noise_dbm,
                        capture_threshold_dbm);
  }
}

void ch4_register() {
  signalHubSetChannel(4, 315.00f, OOK_MODULATION, Ch4::live);
}

void ch4_setup(void (*callback)(char* message), char* messageBuffer, int bufferSize) {
  Ch4::receiver.setCallback(callback, messageBuffer, bufferSize);
  Ch4::receiver.setSignalDoneCallback(Ch4::onSignalDone);
  if (Ch4::receiver.initReceiver(RF_MODULE_GDO0, 315.00)) {
    Ch4::receiver.enableReceiver();
  } else {
    // Radio not found or not fully configured: the GDO0 interrupt is NOT
    // armed (see initReceiver() in rtl_433_ESP_impl.inc). ch4_loop() keeps
    // retrying in the background and arms it once the radio comes up.
    if (Ch4::receiver.retryPending()) {
      rtl433_log(4, "[ch4 FSK 315.00] CC1101 not ready - retrying every few seconds in the background");
    } else {
      rtl433_log(4, "[ch4 FSK 315.00] channel disabled - see the resource error above");
    }
  }
}

void ch4_loop() {
  Ch4::receiver.loop();
}
