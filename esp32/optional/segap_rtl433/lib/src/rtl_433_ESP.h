/*
  rtl_433_ESP - 433.92 MHz protocols library for ESP32

  This library is free software; you can redistribute it and/or
  modify it under the terms of the GNU Lesser General Public
  License as published by the Free Software Foundation; either
  version 3 of the License, or (at your option) any later version.
  This library is distributed in the hope that it will be useful,
  but WITHOUT ANY WARRANTY; without even the implied warranty of
  MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
  Lesser General Public License for more details.

  You should have received a copy of the GNU General Public License
  along with library. If not, see <http://www.gnu.org/licenses/>


  Project Structure

  rtl_433_ESP - Main Class
  decoder.cpp - Wrapper and interface for the rtl_433 classes
  receiver.cpp - Wrapper and interface for RadioLib
  rtl_433 - subset of rtl_433 package

*/

#ifndef rtl_433_ESP_H
#define rtl_433_ESP_H

#include <Arduino.h>

#include <functional>

#include "log.h"
#include "tools/aprintf.h"

// ESP32 doesn't define ICACHE_RAM_ATTR
#ifndef ICACHE_RAM_ATTR
#  define ICACHE_RAM_ATTR IRAM_ATTR
#endif

// RadioLib Library setup

#define RADIOLIB_LOW_LEVEL 1

#include <RadioLib.h>

/*----------------------------- Optional Compiler Definitions -----------------------------*/

#ifndef ONBOARD_LED
// #define ONBOARD_LED -1
#endif

#ifndef MINRSSI
#  define MINRSSI -82 // DB above noise level
#endif

// Workaround for CC1101 transceivers going deaf occasionally
#ifndef NO_DEAF_WORKAROUND
#  define DEAF_WORKAROUND
#endif

// Number of rssi results to collect for average calculation
#ifndef RSSI_SAMPLES
#  define RSSI_SAMPLES 50000
#endif

// Number of RSSI samples collected before enabling reception at startup
#ifndef RSSI_INITIAL_SAMPLES
#  define RSSI_INITIAL_SAMPLES 1000
#endif

//  Amount to add to average RSSI to determine if a signal is present
#ifndef RSSI_THRESHOLD
#  define RSSI_THRESHOLD 9
#endif

// CC1101 AGCCTRL2 value. Weak OOK transmitters may benefit from 0x03.
#ifndef CC1101_AGCCTRL2
#  define CC1101_AGCCTRL2 0xC7
#endif

// Enable setting of RSSI Signal threshold based on backgroup signal level
#ifndef DISABLERSSITHRESHOLD
#  define AUTORSSITHRESHOLD true
#endif

// #define AUTOOOKFIX true      // Has shown to be problematic

// Pulse train capture buffer count. One is enough: the receiver task copies a
// finished capture out and queues it for the decoder itself (see
// publishCapture() in rtl_433_ESP_impl.inc) before it can arm the next one, so
// the buffer is never shared between a pending and an active capture.
#define RECEIVER_BUFFER_SIZE 1

// #define MAXPULSESTREAMLENGTH 750 // Pulse train buffer size

// Set to false to enable FSK demodulators ( Experimental )
#ifndef OOK_MODULATION
#  define OOK_MODULATION true
#endif

// signals shorter than this are ignored in interrupt handler

// Overridable from build flags. Defaults are unchanged; only the guards are new.
//
// Without a guard the header's #define wins over any -D on the command line, so
// a protocol whose symbol period or frame duration falls below the defaults
// cannot be received without editing the library.
#if OOK_MODULATION
#  ifndef MINIMUM_PULSE_LENGTH
#    define MINIMUM_PULSE_LENGTH 50
#  endif
#  ifndef MINIMUM_SIGNAL_LENGTH
#    define MINIMUM_SIGNAL_LENGTH 40000
#  endif
#else
#  ifndef MINIMUM_PULSE_LENGTH
#    define MINIMUM_PULSE_LENGTH 30
#  endif
#  ifndef MINIMUM_SIGNAL_LENGTH
#    define MINIMUM_SIGNAL_LENGTH 500
#  endif
#endif

// SX127X OOK Reception Floor
#ifndef OOK_FIXED_THRESHOLD
#  define OOK_FIXED_THRESHOLD 15 // Default value after a bit of experimentation
#endif

#ifndef SX127X_RXBANDWIDTH
#  define SX127X_RXBANDWIDTH 250
#endif

/*----------------------------- Predefined board wiring -----------------------------*/

// Uses platformio board definition from
// ~/.platformio/packages/framework-arduinoespressif32/variants/.../pins_arduino.h

#if defined(WIFI_LoRa_32_V2) || defined(WIFI_LoRa_32) // Heltec ESP32 Lora Board or heltec_wifi_lora_32
#  ifndef RF_SX1278
#    define RF_SX1276 "SX1276"
#  endif
#  ifndef RF_MODULE_DIO0
#    define RF_MODULE_DIO0 DIO0
#  endif
#  ifndef RF_MODULE_DIO1
#    define RF_MODULE_DIO1 DIO1
#  endif
#  ifndef RF_MODULE_DIO2
#    define RF_MODULE_DIO2 DIO2
#  endif
#  ifndef RF_MODULE_RST
#    define RF_MODULE_RST RST_LoRa
#  endif
#  ifndef RF_MODULE_CS
#    define RF_MODULE_CS SS
#  endif
#endif

#if defined(ARDUINO_TTGO_LoRa32_v21new) // LILYGO® Disaster-Radio LoRa V2.1_1.6.1
#  ifndef RF_SX1278
#    define RF_SX1276 "SX1276"
#  endif
#  ifndef RF_MODULE_DIO0
#    define RF_MODULE_DIO0 LORA_IRQ
#  endif
#  ifndef RF_MODULE_DIO1
#    define RF_MODULE_DIO1 LORA_D1
#  endif
#  ifndef RF_MODULE_DIO2
#    define RF_MODULE_DIO2 LORA_D2
#  endif
#  ifndef RF_MODULE_RST
#    define RF_MODULE_RST LORA_RST
#  endif
#  ifndef RF_MODULE_CS
#    define RF_MODULE_CS LORA_CS
#  endif
#endif

#ifdef RF_SX1276
#  define RF_MODULE_RECEIVER_GPIO RF_MODULE_DIO2
#  define STR_MODULE              "SX1276"
#  if defined(RF_MODULE_SCK) && defined(RF_MODULE_MISO) && \
      defined(RF_MODULE_MOSI) && defined(RF_MODULE_CS)
#    define RADIO_LIB_MODULE                                                  \
      new Module(RF_MODULE_CS, RF_MODULE_DIO0, RF_MODULE_RST, RF_MODULE_DIO1, \
                 newSPI)
#  else
#    define RADIO_LIB_MODULE \
      new Module(RF_MODULE_CS, RF_MODULE_DIO0, RF_MODULE_RST, RF_MODULE_DIO1)
#  endif
#endif

#ifdef RF_SX1278
#  define STR_MODULE "SX1278"
#  ifndef RF_MODULE_RECEIVER_GPIO
#    define RF_MODULE_RECEIVER_GPIO RF_MODULE_DIO2
#  endif
#  if defined(RF_MODULE_SCK) && defined(RF_MODULE_MISO) && \
      defined(RF_MODULE_MOSI) && defined(RF_MODULE_CS)
#    define RADIO_LIB_MODULE                                                  \
      new Module(RF_MODULE_CS, RF_MODULE_DIO0, RF_MODULE_RST, RF_MODULE_DIO1, \
                 newSPI)
#  else
#    define RADIO_LIB_MODULE                                  \
      new Module(RF_MODULE_CS, RF_MODULE_DIO0, RF_MODULE_RST, \
                 RF_MODULE_DIO1) // defaults from heltec_wifi_lora_32_V2
#  endif
#endif

#ifdef RF_CC1101
#  define RF_MODULE_RECEIVER_GPIO RF_MODULE_GDO0
#  define STR_MODULE              "CC1101"
#  if defined(RF_MODULE_SHARED_SPI)
// Shared bus (src/shared_spi.h): the HAL takes its SPI clock from
// sharedSpiHz(), which the boot-time SPI link survey may lower.
#    define RADIO_LIB_MODULE                                      \
      new Module(new SharedBusHal(newSPI), RF_MODULE_CS, RF_MODULE_GDO0, \
                 RADIOLIB_NC, RF_MODULE_GDO2)
#  elif defined(RF_MODULE_SCK) && defined(RF_MODULE_MISO) && \
      defined(RF_MODULE_MOSI) && defined(RF_MODULE_CS)
#    define RADIO_LIB_MODULE \
      new Module(RF_MODULE_CS, RF_MODULE_GDO0, RADIOLIB_NC, RF_MODULE_GDO2, newSPI)
#  else
#    define RADIO_LIB_MODULE \
      new Module(SS, RF_MODULE_GDO0, RADIOLIB_NC, RF_MODULE_GDO2)
#  endif
#endif

/*-----------------------------  Logging Macros -----------------------------*/

// Patched for the 4-channel shared-bus build (see channel1_ook315.cpp):
// upstream hangs forever (while(true);) on any RadioLib call failure. With 4
// channels initialized one after another from setup(), that hang would stop
// every later channel from even starting, so this only logs. Logging alone
// does NOT make a failed step safe to ignore: configureRadio() in
// rtl_433_ESP_impl.inc also tracks every step's result (RTL433_CONFIG_STEP),
// verifies the final register state, and only a fully configured radio gets
// its GDO0 interrupt armed. A channel that fails is retried periodically
// from loop() instead.
//
// RTL433_CHANNEL_TAG lets each channel*.cpp #define its own tag (e.g.
// "[ch1] ") before splicing this file in, so a failure log actually says
// which of the 4 channels it came from — without it, "radio.begin() failed"
// is ambiguous between all 4, since they share this exact log format.
#ifndef RTL433_CHANNEL_TAG
#  define RTL433_CHANNEL_TAG ""
#endif
#ifdef REGOOKFIX_DEBUG
#  define RADIOLIB_STATE(STATEVAR, FUNCTION)                                            \
    {                                                                                   \
      if ((STATEVAR) == RADIOLIB_ERR_NONE) {                                            \
        logprintfLn(LOG_INFO, RTL433_CHANNEL_TAG STR_MODULE " " FUNCTION " - success!"); \
      } else {                                                                          \
        logprintfLn(LOG_ERR, RTL433_CHANNEL_TAG STR_MODULE " " FUNCTION " failed, code: %d", \
                    STATEVAR);                                                          \
      }                                                                                 \
    }
#else
#  define RADIOLIB_STATE(STATEVAR, FUNCTION)                                            \
    {                                                                                   \
      if ((STATEVAR) != RADIOLIB_ERR_NONE) {                                            \
        logprintfLn(LOG_ERR, RTL433_CHANNEL_TAG STR_MODULE " " FUNCTION " failed, code: %d", \
                    STATEVAR);                                                          \
      }                                                                                 \
    }
#endif

/**
 * message - JSON formatted message from device
 */
typedef void (*rtl_433_ESPCallBack)(char* message);
typedef void (*rtl_433_raw_pulse_cb)(const int* pulse_us, const int* gap_us,
                                     unsigned int num_pulses,
                                     unsigned long duration_us, int rssi);
// Called once per captured signal, after all of its decoded messages (and the
// "undecoded signal" note, if any) went to the message callback. `events` is
// the number of decoder events for this signal (0 = undecoded). The capture_*
// values were taken when the receiver task handed the capture over, i.e. at
// reception (capture_epoch_ms is 0 while the wall clock is unset).
typedef void (*rtl_433_signal_done_cb)(const int* pulse_us, const int* gap_us,
                                       unsigned int num_pulses,
                                       unsigned long duration_us, int rssi,
                                       int events, long long capture_epoch_ms,
                                       unsigned long capture_uptime_ms,
                                       int capture_noise_dbm,
                                       int capture_threshold_dbm);

typedef std::function<void(const uint16_t* pulses, size_t length)>
    PulseTrainCallBack;

class rtl_433_ESP {
public:
  /**
   * Constructor.
   */
  rtl_433_ESP();

  /**
   * Monitor receiver for signals and enable / disable signal decoder
   */
  void loop();

  /**
   * Set message received callback function
   *
   * callback      - message received function callback
   * messageBuffer - message received buffer
   * bufferSize    - size of message received buffer
   *
   * callback function signature
   *
   * (char *message)
   * message - JSON formatted message from device
   */
  void setCallback(rtl_433_ESPCallBack callback, char* messageBuffer,
                   int bufferSize);

  /**
   * Set callback to receive raw pulse train data for each captured signal.
   * Pointers are valid only during callback execution.
   */
  void setRawPulsesCallback(rtl_433_raw_pulse_cb callback);

  /**
   * Set callback marking the end of each signal's processing (see
   * rtl_433_signal_done_cb). Runs in the decoder task; pointers are valid only
   * during the call.
   */
  void setSignalDoneCallback(rtl_433_signal_done_cb callback);

  /**
   * True while the receiver is armed (radio configured and in RX).
   */
  static bool receiving();

  /**
   * Set minimum RSSI value for receiver
   */
  void setRSSIThreshold(int);

#if defined(RF_SX1276) || defined(RF_SX1278)
  /**
   * Set setOOKThreshold
   *
   */

  void setOOKThreshold(int);
#endif

  /**
   * Initialise receiver
   *
   * inputPin         - Receiver gpio Receiver pin
   * receiveFrequency - Receiver Receive frequency
   *
   * Returns whether the radio was found and its essential configuration
   * (frequency, modulation, async mode, GDO0 mapping, RX) verified. false
   * means the receiver must NOT be armed (caller should not call
   * enableReceiver()); if retryPending() then says so, loop() keeps retrying
   * and arms the receiver itself once it succeeds — see configureRadio() in
   * rtl_433_ESP_impl.inc.
   */
  static bool initReceiver(byte inputPin, float receiveFrequency);

  /**
   * True while loop() is still trying to bring this channel's radio up.
   */
  static bool retryPending();

  /**
   * Enable pulse receiver interrupt and logic
   */
  static void enableReceiver();

  /**
   * Disable decoding. You can re-enable decoding by calling enableReceiver();
   */
  static void disableReceiver();

  /**
   * For SX127x transceiver module, Optimizing the OOK Floor Threshold
   */
  static void calibrateOokFixedThreshold();

  /**
   * set rtl_433 device debug level
   * Non functional
   */
  static void setDebug(int);

  /**
   * trigger a debug/internal message from the device
   */
  static void getStatus();

  static void getModuleStatus();

  /**
   * Number of messages received since most recent device startup
   */
  static int messageCount;

  /**
   * Current rssi from cc1101, updated at start of every loop
   */
  static int currentRssi;

  /**
   * rssi from start of current signal
   */
  static int signalRssi;

  /**
   * Minimum rssi value to start signal receive process
   */
  static int rssiThreshold;

  static int rssiThresholdDelta;

  static int averageRssi;

  /**
   * Functions used during testing
   */
#if defined(setBitrate) || defined(setFreqDev) || defined(setRxBW)
  int16_t setFrequencyDeviation(float);
  int16_t setBitRate(float);
  int16_t setRxBandwidth(float);
  int16_t receiveDirect();
#endif

  /**
   * rtlDebug
   * 0=normal
   * 1=verbose
   * 2=verbose decoders
   * 3=debug decoders
   * 4=trace decoding
   */
  static int rtlVerbose;

  // Variables for auto calibrate function

  static int totalSignals;
  static int ignoredSignals;
  static int unparsedSignals;

  static uint8_t OokFixedThreshold;

  /*----------------------------- Future features -----------------------------*/
  /**
 * @brief OOK/FSK Modulation
 * true = OOK
 * false = FSK
 * 
 */
  static bool ookModulation;

  /**
   * @brief change receiver to OOK Modulation
   * Experimental feature, currently not functional
   */
  static bool setOOKModulation();

  /**
   * @brief change receiver to FSK Modulation
   * Experimental feature, currently not functional
   *
   */
  static bool setFSKModulation();

private:
  int8_t _outputPin;

  /**
   * interruptHandler is called on every change in the input
   * signal. If RcPilight::initReceiver is called with interrupt <0,
   * you have to call interruptHandler() yourself. (Or use
   * InterruptChain)
   */
  static void interruptHandler();

  /**
   * interruptHandler used to calibrate OOK floor threshold
   */
  static void calibrateOokFixedThresholdHandler();

  /**
   * Quasi-reset. Called when the current edge is too long or short.
   * reset "promotes" the current edge as being the first edge of a new
   * sequence.
   */
  static void resetReceiver();

  static int _getRSSI();

  /**
   * Full radio (re)configuration: reset, begin, modulation-specific setup,
   * asynchronous direct RX, then read-back verification. Returns true only
   * if the chip was found and the essentials verified. Shared by
   * initReceiver() and loop()'s retry; verbose=false keeps it quiet (loop()
   * rate-limits the logs of a radio that keeps failing).
   */
  static bool configureRadio(bool verbose);

#ifdef RF_CC1101
  /**
   * Silence GDO0 (static low) on a radio that failed to configure, so its
   * 135 kHz power-on clock does not run next to the shared SPI wires.
   */
  static void quietRadioOutputs();
#endif

  /**
   * Reads back the registers that define this receiver (frequency,
   * modulation, async packet format, GDO0 = async data, MARCSTATE = RX).
   */
  static bool verifyRadioConfig(bool verbose);

  /**
   * Cheap periodic check from the receiver task: GDO0 still mapped to async
   * data and MARCSTATE still RX. Reports what it read through the pointers.
   */
  static bool radioHealthy(uint8_t* iocfg0, uint8_t* iocfg1, uint8_t* marcState);

  /**
   * Stops this channel from the receiver task (core 0): masks the GDO0
   * interrupt, drops any capture in progress and schedules loop() to
   * re-initialize the radio.
   */
  static void suspendReceiver();

  /**
   * Copies a finished capture out of the capture buffer and queues it for
   * this channel's decoder task.
   */
  static void publishCapture(int16_t lastIndex, unsigned long duration);

  /**
   * _enabledReceiver: If true, monitoring and decoding is enabled.
   * If false, interruptHandler will return immediately.
   * Written from loopTask (core 1) and the receiver task (core 0), read by
   * the ISR, hence volatile.
   */
  static volatile bool _enabledReceiver;
  // static volatile pulse_data_t _pulseTrains[];
  static volatile uint8_t _actualPulseTrain;
  static volatile unsigned long _lastChange;
  static volatile int16_t _nrpulses;
  static int16_t _interrupt;

  static void rtl_433_ReceiverTask(void* pvParameters);

  // static r_cfg_t g_cfg;
};

#endif
