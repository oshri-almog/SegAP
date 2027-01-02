// Channel 3: CC1101 #3 — FSK, 433.92 MHz
// Pins: see pins.h (CH3_CS / CH3_GDO0 / CH3_GDO2; shared SCK/MISO/MOSI)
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
#define RF_MODULE_CS    CH3_CS
#define RF_MODULE_GDO0  CH3_GDO0
#define RF_MODULE_GDO2  CH3_GDO2
#define OOK_MODULATION  false // false = FSK, true = OOK
#define RTL433_CHANNEL_TAG "[ch3 FSK 433.92] " // tags RADIOLIB_STATE failure logs
#define RTL433_CHANNEL_INDEX 3 // g_rfTune[] slot (src/rf_trace.h)

namespace Ch3 {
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
    signalHubSignalDone(3, pulse_us, gap_us, num_pulses, duration_us, rssi, events,
                        capture_epoch_ms, capture_uptime_ms, capture_noise_dbm,
                        capture_threshold_dbm);
  }
}

void ch3_register() {
  signalHubSetChannel(3, 433.92f, OOK_MODULATION, Ch3::live);
}

void ch3_setup(void (*callback)(char* message), char* messageBuffer, int bufferSize) {
  Ch3::receiver.setCallback(callback, messageBuffer, bufferSize);
  Ch3::receiver.setSignalDoneCallback(Ch3::onSignalDone);
  if (Ch3::receiver.initReceiver(RF_MODULE_GDO0, 433.92)) {
    Ch3::receiver.enableReceiver();
  } else {
    // Radio not found or not fully configured: the GDO0 interrupt is NOT
    // armed (see initReceiver() in rtl_433_ESP_impl.inc). ch3_loop() keeps
    // retrying in the background and arms it once the radio comes up.
    if (Ch3::receiver.retryPending()) {
      rtl433_log(4, "[ch3 FSK 433.92] CC1101 not ready - retrying every few seconds in the background");
    } else {
      rtl433_log(4, "[ch3 FSK 433.92] channel disabled - see the resource error above");
    }
  }
}

void ch3_loop() {
  Ch3::receiver.loop();
}
