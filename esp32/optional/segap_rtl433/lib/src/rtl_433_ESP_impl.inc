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

#include <rtl_433_ESP.h>

#include "driver/gpio.h"
#include "esp_heap_caps.h"
#include "receiver.h"
#include "signalDecoder.h"

// rtl_433_millis has no per-instance state; it must be defined exactly once
// at global scope, not once per namespace. See rtl_433_millis_shared.cpp.

/*----------------------------- Transceiver SPI Connections -----------------------------*/

#if defined(RF_MODULE_SCK) && defined(RF_MODULE_MISO) && \
    defined(RF_MODULE_MOSI) && defined(RF_MODULE_CS)
#  include <SPI.h>
#  if !defined(RF_MODULE_SHARED_SPI)
// Multi-instance builds that share one physical SPI bus across channels must
// not construct a second SPIClass on the same pins here — the channel .cpp
// already brought a reference to the shared bus object into this namespace
// scope (see shared_spi.h) before including this file, and that reference
// is what the code below binds to.
#    if defined(CONFIG_IDF_TARGET_ESP32C3) || \
        defined(CONFIG_IDF_TARGET_ESP32S3) || \
        defined(CONFIG_IDF_TARGET_ESP32C5)
SPIClass newSPI(FSPI);
#    else
SPIClass newSPI(VSPI);
#    endif
#  endif
#endif

#ifdef RF_SX1276
SX1276 radio = RADIO_LIB_MODULE;
#endif

#ifdef RF_SX1278
SX1278 radio = RADIO_LIB_MODULE;
#endif

#ifdef RF_CC1101
CC1101 radio = RADIO_LIB_MODULE;
#endif

#if defined(RF_SX1276) || defined(RF_SX1278)
uint8_t rtl_433_ESP::OokFixedThreshold = OOK_FIXED_THRESHOLD;
#endif

Module* _mod = radio.getMod();

/*----------------------------- rtl_433_ESP Internals -----------------------------*/

// 4096, not upstream's 2048: on ESP32-P4 the FPU save area (132 B, the task
// uses floats via getRSSI()) is carved out of this stack, and a newlib printf
// with stdout flush needs ~1.8-2 KB, which overflowed the canary. The task no
// longer prints itself (reports are handed to loop()), but RadioLib's SPI
// path and the health check still run here, so keep a real margin.
#ifndef rtl_433_ReceiverTask_Stack
#  define rtl_433_ReceiverTask_Stack  4096
#endif
#define rtl_433_ReceiverTask_Priority 2
#define rtl_433_ReceiverTask_Core     0

/*----------------------------- Receiver supervision -----------------------------*/

// How often the receiver task re-reads IOCFG0/MARCSTATE to catch a CC1101
// that reset (breadboard VCC bounce, brown-out) or dropped out of RX. After a
// power-on reset GDO0 outputs CLK_XOSC/192 = 135 kHz, i.e. ~270k interrupts/s
// on core 1 — several channels resetting together (shared rail) can starve
// core 1 into the 300 ms interrupt watchdog, so the check has to be well
// inside that. It costs three short SPI reads.
#ifndef RTL433_HEALTH_CHECK_MS
#  define RTL433_HEALTH_CHECK_MS 100
#endif
// How often the receiver task re-runs the full verifyRadioConfig() read-back
// (frequency, modulation, packet format), which catches a supply dip that
// corrupted registers without resetting the chip.
#ifndef RTL433_FULL_VERIFY_MS
#  define RTL433_FULL_VERIFY_MS 60000
#endif
// GDO0 edge-rate supervision, evaluated by the receiver task (core 0, which a
// core-1 interrupt storm cannot starve). A healthy channel physically cannot
// exceed ~138 edges/ms (FSK, 17.24 kbps sampled 8x); the 135 kHz reset clock
// gives ~270/ms. Above RTL433_STORM_EDGES_PER_MS for RTL433_STORM_CHECK_MS the
// radio registers are checked at once; above it for RTL433_STORM_SUSPEND_MS
// the channel is suspended even if the registers look fine.
#ifndef RTL433_STORM_EDGES_PER_MS
#  define RTL433_STORM_EDGES_PER_MS 200
#endif
#ifndef RTL433_STORM_CHECK_MS
#  define RTL433_STORM_CHECK_MS 20
#endif
#ifndef RTL433_STORM_SUSPEND_MS
#  define RTL433_STORM_SUSPEND_MS 1000
#endif
// Retry period for a radio that was not found / failed configuration / was
// suspended. Lets a module that gets powered or re-seated later come up
// without a reset of the whole board.
#ifndef RTL433_REINIT_INTERVAL_MS
#  define RTL433_REINIT_INTERVAL_MS 5000
#endif
// Periodic one-line per-channel status from loop(); 0 disables it.
#ifndef RTL433_STATUS_INTERVAL_MS
#  define RTL433_STATUS_INTERVAL_MS 60000
#endif
// A capture copy only falls back to internal RAM (when PSRAM is absent or
// full) while this much internal heap would remain afterwards — FreeRTOS,
// RadioLib's per-transfer buffers and the UART driver all need it.
#ifndef RTL433_INTERNAL_HEAP_RESERVE
#  define RTL433_INTERNAL_HEAP_RESERVE (24 * 1024)
#endif
// Longest trailing gap recorded after the last pulse of a capture.
#define RTL433_MAX_TRAILING_GAP_US (PD_MAX_GAP_MS * 1000)

// Records a failed configureRadio() step: logged (when `verbose`), counted,
// and the receiver is then only armed if verifyRadioConfig() confirms the
// essentials (frequency, modulation, async mode, GDO0 mapping, RX). A
// sensitivity setting that fails is reported but must not keep a channel
// dead forever; a wrong essential is caught by the read-back.
#define RTL433_CONFIG_STEP(STATEVAR, FUNCTION)  \
  do {                                          \
    if ((STATEVAR) != RADIOLIB_ERR_NONE) {      \
      stepFailures++;                           \
      if (verbose) {                            \
        RADIOLIB_STATE(STATEVAR, FUNCTION);     \
      }                                         \
    }                                           \
  } while (0)

// Preserve a short history of demodulator edges while the RSSI task is still
// deciding that a signal is present. This avoids losing short protocol
// preambles to the receiver task's 2 ms RSSI polling interval. Set
// PRETRIGGER_ENABLED=0 to build the legacy capture path for comparison tests.
#ifndef PRETRIGGER_ENABLED
#  define PRETRIGGER_ENABLED 1
#endif
#define PRETRIGGER_WINDOW_US 4000
#define PRETRIGGER_PAIRS     32

/*----------------------------- Initialize variables -----------------------------*/

/**
 * Is the receiver currently receiving a signal
 */
static volatile bool receiveMode = false;

// Guards the capture state shared by the GDO0 ISR and the receiver task:
// receiveMode, _nrpulses, the capture buffer, _lastChange, _lastLevel,
// _trainFull and the pretrigger ring. The ISR runs on core 1 (the GPIO ISR
// service is installed from setup()'s loopTask) and the receiver task on
// core 0, so noInterrupts() in the task (which only masks core 0) could not
// exclude the ISR; a spinlock does.
static portMUX_TYPE _captureMux = portMUX_INITIALIZER_UNLOCKED;

// GDO0 level after the last edge the ISR accepted. A CHANGE interrupt that
// reads the same level again was a glitch shorter than the ISR latency (the
// CC1101 emits ~38 ns glitches in asynchronous mode) and is ignored.
static volatile bool _lastLevel = false;

// Set by the ISR when the capture buffer is full; the receiver task then ends
// the capture (like rtl_433's forced end of package) instead of wrapping and
// overwriting its beginning.
static volatile bool _trainFull = false;

// Set by startCapture() when GDO0 is HIGH and has not changed for longer than
// the pretrigger window: the CC1101's OOK output can rest HIGH for hundreds
// of milliseconds while the band is idle, so that interval's start is idle
// time, not the start of the signal's first pulse. The ISR then drops that
// interval when it ends instead of booking it (it used to show up as a
// 20-400 ms "pulse" at the head of the capture). Guarded by _captureMux.
static volatile bool _discardOpenPulse = false;

// Every GDO0 interrupt, for edge-rate supervision (written by the ISR only).
static volatile uint32_t _edgeCount = 0;

// ---- GDO0 activity detector (OOK channels) ---------------------------------
// The CC1101's OOK demodulator hears weak signals that never lift RSSI the
// 9 dB over the noise floor that the RSSI gate needs: a remote at the far end
// of the house showed 19 clean pulses on GDO0 while RSSI cleared the threshold
// in 1 of 21 polls, so the capture never started properly. With the 1 ms SPI
// noise gone an idle OOK channel's GDO0 is quiet (~25 edges/s) and a remote
// makes ~1400/s, so GDO0 activity well above the channel's own idle level is
// treated like RSSI above threshold: it starts and sustains a capture. The
// usual acceptance checks (length, pulse count) still drop noise bursts, and
// the baseline adapts (time constant ~RTL433_ACT_BASELINE_POLLS polls), so a
// channel that turns noisy raises its own bar instead of capturing forever.
#ifndef RTL433_ACT_WINDOW_POLLS
#  define RTL433_ACT_WINDOW_POLLS 10       // sliding window: 10 polls = 20 ms
#endif
#ifndef RTL433_ACT_MIN_EDGES
#  define RTL433_ACT_MIN_EDGES 8           // edges in the window, at the very least
#endif
#ifndef RTL433_ACT_BASELINE_FACTOR
#  define RTL433_ACT_BASELINE_FACTOR 4     // and this many times the idle level (+4)
#endif
#ifndef RTL433_ACT_BASELINE_POLLS
#  define RTL433_ACT_BASELINE_POLLS 2048   // baseline time constant (~4 s at 2 ms polls)
#endif
#if OOK_MODULATION
static uint32_t _actLastEdges = 0;
static uint16_t _actRing[RTL433_ACT_WINDOW_POLLS];
static uint8_t _actPos = 0;
static uint32_t _actSum = 0;
static uint32_t _actBaselineQ16 = 0;           // edges per poll x 65536
static volatile uint32_t _actTriggerTotal = 0;  // captures started by GDO0 activity alone
static volatile uint32_t _actDroppedTotal = 0;  // ... of those, neither RSSI-confirmed nor decoded: dropped
#endif

// Pretrigger pairs at the head of the current capture, and the time of the
// first above-threshold RSSI sample: acceptance must rest on live data, not
// on pretrigger history alone.
static int16_t _pretriggerPairs = 0;
static unsigned long rssiStart = 0;

// Frequency passed to initReceiver(), reused by loop()'s re-initialization.
static float _receiveFrequency = 0;
#ifndef RTL433_CHANNEL_INDEX
#  define RTL433_CHANNEL_INDEX 0 // no run-time radio tuning (g_rfTune, src/rf_trace.h)
#endif
// g_rfTune generation the last configureRadio() applied; the receiver task
// re-initializes the radio when /api/rf-debug moves it on.
static volatile uint32_t _tuneApplied = 0;
// What the FREQ registers are set to: _receiveFrequency plus the tuning offset.
static float _tunedFrequency = 0;
// loop() should (re)run configureRadio() and arm the receiver when it works.
static volatile bool _needsReinit = false;
static unsigned long _lastReinitMs = 0;
// Wait from _lastReinitMs until the next attempt: RTL433_REINIT_INTERVAL_MS
// normally; after a suspension it starts at 500 ms and doubles (up to 60 s)
// while the channel keeps getting suspended soon after being re-enabled, so
// a persistent fault cannot flood core 1 every couple of seconds.
static volatile unsigned long _reinitDelayMs = RTL433_REINIT_INTERVAL_MS;
static unsigned long _suspendBackoffMs = 500;
static volatile unsigned long _lastEnabledMs = 0;
static uint32_t _reinitCount = 0;    // total re-initialization attempts
static uint32_t _retryInEpisode = 0; // attempts since boot / the last suspension (log rate limit)
// The GDO0 interrupt has been attached (enableReceiver) and not detached
// since. Only touched from loopTask. suspendReceiver() can merely MASK the
// pin from core 0 (gpio_intr_disable); loop() must detach it properly
// before re-initializing — see the comment there.
static bool _isrAttached = false;

// Cumulative per-channel counters for the periodic status line.
static volatile uint32_t _ignoredTotal = 0;
static volatile uint32_t _droppedTotal = 0; // decoder queue full / no memory
static volatile uint32_t _weakShortTotal = 0; // FSK captures dropped as threshold noise (also in ignored)
static unsigned long _lastStatusMs = 0;
static uint32_t _lastStatusEdges = 0;

// Reports the receiver task hands to loop() for printing, so that console
// I/O never runs on (or stalls) the receiver task.
static portMUX_TYPE _reportMux = portMUX_INITIALIZER_UNLOCKED;
static bool _rssiReportPending = false;
static bool _rssiReportInitial = false;
static int _rssiReportAverage = 0;
static int _rssiReportThreshold = 0;
static int _rssiReportSamples = 0;
static int _rssiReportPeak = 0;
static int _rssiReportAbove = 0;
// Why the latest OOK capture was ignored (receiver task -> loop() prints it,
// at most every 2 s). Polls / above-threshold polls are counted per capture.
static uint32_t _capPolls = 0;
static uint32_t _capHighs = 0;
// Longest stretch of the capture that RSSI alone would have carried (above-
// threshold polls no more than the dropout apart): the capture counts as
// RSSI-confirmed only if this beats RTL433_MIN_ACCEPT_SIGNAL_US - what the
// RSSI-only logic used to accept. Shorter ones got there with GDO0 activity's
// help and are kept only if they decode (see rssiConfirmed in pulse_data.h).
static unsigned long _capRunStart = 0;
static unsigned long _capLastHigh = 0;
static unsigned long _capLongestRun = 0;
static bool _capHadHigh = false;
static bool _ignReportPending = false;
static uint32_t _ignSpanUs = 0, _ignLiveUs = 0, _ignPolls = 0, _ignHighs = 0, _ignSuppressed = 0;
static int16_t _ignPulses = 0, _ignPretrig = 0;
static bool _suspendReportPending = false;
static bool _suspendReportStorm = false; // edge storm with the registers looking fine
static bool _suspendReportVerify = false; // periodic full read-back found a changed register
static uint8_t _suspendReportIocfg0 = 0;
static uint8_t _suspendReportIocfg1 = 0;
static uint8_t _suspendReportMarc = 0;
static uint32_t _suspendReportEdgesPerMs = 0;

#if PRETRIGGER_ENABLED
static volatile unsigned int _pretriggerPulse[PRETRIGGER_PAIRS];
static volatile unsigned int _pretriggerGap[PRETRIGGER_PAIRS];
static volatile uint8_t _pretriggerHead = 0;
static volatile uint8_t _pretriggerCount = 0;
static volatile unsigned int _pretriggerPendingPulse = 0;
#endif

/**
 * Timestamp in micros for start of current signal
 */
static unsigned long signalStart = micros();

/**
 * Timestamp in micros for end of most recent message aka start of current gap
 */
static unsigned long gapStart = micros();

// Return a forward micros() interval, but clamp timestamps that are ordered
// backwards. The signed modular comparison preserves normal micros() rollover
// handling while preventing pre-trigger timestamps from underflowing when
// they extend before gapStart.
static unsigned long elapsedMicrosOrZero(unsigned long end,
                                         unsigned long start) {
  const long elapsed = static_cast<long>(end - start);
  return elapsed > 0 ? static_cast<unsigned long>(elapsed) : 0;
}

/**
 * Timestamp in micros for end of most recent signal
 *
 */
static unsigned long signalEnd = micros();

pulse_data_t* _pulseTrains;

int rtl_433_ESP::messageCount = 0;
int rtl_433_ESP::currentRssi = 0;
int rtl_433_ESP::signalRssi = 0;
int rtl_433_ESP::rssiThreshold = MINRSSI;
volatile bool rtl_433_ESP::_enabledReceiver = false;
volatile uint8_t rtl_433_ESP::_actualPulseTrain = 0; // always 0: single capture buffer
volatile unsigned long rtl_433_ESP::_lastChange = 0; // Timestamp of previous edge
int rtl_433_ESP::rtlVerbose = 0;
volatile int16_t rtl_433_ESP::_nrpulses;

// Variables for OOK Threshold auto calibrate function

int rtl_433_ESP::totalSignals = 0;
int rtl_433_ESP::ignoredSignals = 0;
int rtl_433_ESP::unparsedSignals = 0;
int signalRatio = 0;

// RSSI Threshold and average calculation

int rtl_433_ESP::averageRssi = 0;
int rtl_433_ESP::rssiThresholdDelta = RSSI_THRESHOLD;
static int _peakRssi = -256; // per-cycle peak, reset when reported
static int _aboveThreshold = 0; // samples in the cycle that cleared the gate
#ifdef AUTORSSITHRESHOLD
static bool _rssiCalibrated = false;
#endif

bool rtl_433_ESP::ookModulation = OOK_MODULATION; // Defaults to true

int _totalRssi = 0;
int _rssiCount = 0;

int _noiseCount = 0; // Count of ticks while receiver is disabled

#ifdef DEAF_WORKAROUND
unsigned long _deafWorkaround = millis();
#endif

int16_t rtl_433_ESP::_interrupt = NOT_AN_INTERRUPT;
static int8_t receiverGpio = -1;

static TaskHandle_t rtl_433_ReceiverHandle;

/*----------------------------- End of variable initialization -----------------------------*/

// A capture must have at least this much RSSI-confirmed (live) signal, not
// just pretrigger history, to be accepted. It means at least two above-
// threshold RSSI samples (polled every 2 ms, so FSK packets shorter than
// ~2-4 ms are not taken); it only matters for the FSK channels,
// whose MINIMUM_SIGNAL_LENGTH (500 us) a single sample plus the pretrigger
// history would otherwise satisfy on its own.
#ifndef RTL433_MIN_LIVE_SIGNAL_US
#  define RTL433_MIN_LIVE_SIGNAL_US 500
#endif

// CC1101 OOK segmentation (see the receiver task): a capture ends once RSSI
// has stayed below the threshold this long, from the first sample on. 40 ms
// is upstream's MINIMUM_SIGNAL_LENGTH tolerance, which it only applied after
// the first 30 ms of a capture.
#ifndef RTL433_OOK_DROPOUT_US
#  define RTL433_OOK_DROPOUT_US 40000
#endif

// Shortest RSSI-confirmed span a capture needs to be decoded: upstream's
// MINIMUM_SIGNAL_LENGTH (40 ms on OOK, 500 us on FSK). Tried 10 ms on OOK to
// keep single short frames, but with dropouts now ridden out from the start
// that let through ~10 weak (-65 dBm, 12-60 ms) noise bursts a minute on ch1
// (315 MHz), which pushed real signals out of the web UI's ring; at 40 ms
// most of them are rejected again. Override from build flags if needed.
#ifndef RTL433_MIN_ACCEPT_SIGNAL_US
#  define RTL433_MIN_ACCEPT_SIGNAL_US MINIMUM_SIGNAL_LENGTH
#endif

// CC1101 FSK noise filter. In FSK mode GDO0 toggles ~22 times per ms on
// plain noise, so every capture of 1 ms or more passes the pulse-count
// checks and acceptance rests on the RSSI threshold alone (average + 9 dB).
// When a boot's calibration lands low, short bursts right at the threshold
// get stored by the dozen (ch3: 193 in 165 s at threshold -86 dBm, all
// 1.5-6.3 ms and at most 1-3 dB over it; the boot before, at -83 dBm,
// almost none). A capture is dropped as noise when it is BOTH short (less
// than RTL433_FSK_WEAK_MIN_LIVE_US of RSSI-confirmed signal) and weak (peak
// less than RTL433_FSK_WEAK_MARGIN_DB over the threshold): long
// transmissions and short strong packets (e.g. TPMS) still pass.
#ifndef RTL433_FSK_WEAK_MIN_LIVE_US
#  define RTL433_FSK_WEAK_MIN_LIVE_US 5000
#endif
#ifndef RTL433_FSK_WEAK_MARGIN_DB
#  define RTL433_FSK_WEAK_MARGIN_DB 6
#endif

// Zeroes capture-buffer entries [0..lastIndex]. The ISR only ever writes at
// or below _nrpulses, and decides "pulse already collected" from
// pulse[_nrpulses] > 0, so a finished or abandoned capture must not leave
// stale values behind for the next one.
static void clearCapture(int16_t lastIndex) {
  if (!_pulseTrains) {
    return;
  }
  if (lastIndex < 0) {
    lastIndex = 0;
  }
  if (lastIndex > PD_MAX_PULSES - 1) {
    lastIndex = PD_MAX_PULSES - 1;
  }
  for (int16_t i = 0; i <= lastIndex; i++) {
    _pulseTrains[0].pulse[i] = 0;
    _pulseTrains[0].gap[i] = 0;
#ifdef SIGNAL_RSSI
    _pulseTrains[0].rssi[i] = 0;
#endif
  }
}

rtl_433_ESP::rtl_433_ESP() {
  // The GDO0 ISR writes into this buffer, yet PSRAM is fine here: the ISR is
  // registered without ESP_INTR_FLAG_IRAM (CONFIG_ARDUINO_ISR_IRAM unset), so
  // it never runs while flash operations have the caches off - the one time
  // PSRAM is unreachable. Four channels x ~9.7 KB of internal RAM is what
  // Wi-Fi/lwIP needs; internal RAM only if PSRAM is missing or full.
  _pulseTrains = (pulse_data_t*)heap_caps_calloc(
      RECEIVER_BUFFER_SIZE, sizeof(pulse_data_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  if (!_pulseTrains) {
    _pulseTrains = (pulse_data_t*)heap_caps_calloc(
        RECEIVER_BUFFER_SIZE, sizeof(pulse_data_t), MALLOC_CAP_INTERNAL);
  }
}

/**
 * @brief Initialize Transceiver and rtl_433 decoders
 *
 * Patched for the 4-channel build: returns whether the radio is fully
 * configured and verified (see configureRadio()). The caller arms the GDO0
 * interrupt (enableReceiver()) only then — arming a CHANGE interrupt on the
 * GDO0 of a chip that isn't responding (unpowered, bad wiring, dead chip)
 * risks a floating/oscillating pin starving core 1, which is what an
 * "Interrupt wdt timeout" panic looks like. The decoder and receiver tasks
 * are created either way, and loop() keeps retrying the radio every
 * RTL433_REINIT_INTERVAL_MS, so a module that is powered or re-seated after
 * boot comes up without restarting the board.
 *
 * @param inputPin - GPIO of receiver
 * @param receiveFrequency - receive frequency
 */
bool rtl_433_ESP::initReceiver(byte inputPin, float receiveFrequency) {
  receiverGpio = digitalPinToInterrupt(inputPin);
  _receiveFrequency = receiveFrequency;
#ifdef MEMORY_DEBUG
  logprintfLn(LOG_INFO, "Pre initReceiver: %d", ESP.getFreeHeap());
#endif
#ifdef DEMOD_DEBUG
  logprintfLn(LOG_INFO, STR_MODULE " gpio receive pin: %d", inputPin);
  logprintfLn(LOG_INFO, STR_MODULE " receive frequency: %f", receiveFrequency);
#endif

  if (!_pulseTrains) {
    logprintfLn(LOG_ERR, RTL433_CHANNEL_TAG "capture buffer allocation failed (out of internal RAM) - channel disabled");
    return false;
  }

  rtlSetup();

#ifdef MEMORY_DEBUG
  logprintfLn(LOG_INFO, "Post rtlSetup: %d", ESP.getFreeHeap());
#endif

// ESP32 defaults to VSPI, but heltec uses MOSI=27, MISO=19, SCK=5, CS=18
#if defined(RF_MODULE_SCK) && defined(RF_MODULE_MISO) && defined(RF_MODULE_MOSI) && defined(RF_MODULE_CS)
#  ifdef RF_MODULE_INIT_STATUS
  logprintfLn(LOG_INFO, STR_MODULE " SPI Config SCK: %d, MISO: %d, MOSI: %d, CS: %d", RF_MODULE_SCK, RF_MODULE_MISO, RF_MODULE_MOSI, RF_MODULE_CS);
#  endif
#  if !defined(RF_MODULE_SHARED_SPI)
  newSPI.begin(RF_MODULE_SCK, RF_MODULE_MISO, RF_MODULE_MOSI, RF_MODULE_CS);
#  else
  // Shared bus: started once, centrally, by the application before any
  // channel's initReceiver() runs — see main.cpp's startRadios().
#  endif
#endif

  resetReceiver();
#ifdef ONBOARD_LED
  pinMode(ONBOARD_LED, OUTPUT);
  digitalWrite(ONBOARD_LED, LOW);
#endif

  const bool configured = configureRadio(true);
  _lastReinitMs = millis();
  _needsReinit = !configured;

#ifdef RESOURCE_DEBUG
  logprintfLn(LOG_INFO, "rtl_433_ReceiverTask_Stack %d", rtl_433_ReceiverTask_Stack);
#endif

  if (!rtl_433_ReceiverHandle) {
    // Stack in PSRAM like the decoder task's (see signalDecoder_impl.inc);
    // the receiver task only does SPI register access and capture
    // bookkeeping, never flash access. Internal RAM only as a fallback.
    BaseType_t created = xTaskCreatePinnedToCoreWithCaps(
        rtl_433_ESP::rtl_433_ReceiverTask, "rtl_433_ReceiverTask", rtl_433_ReceiverTask_Stack,
        NULL, rtl_433_ReceiverTask_Priority, &rtl_433_ReceiverHandle, rtl_433_ReceiverTask_Core,
        MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (created != pdPASS) {
      created = xTaskCreatePinnedToCore(
          rtl_433_ESP::rtl_433_ReceiverTask, "rtl_433_ReceiverTask", rtl_433_ReceiverTask_Stack,
          NULL, rtl_433_ReceiverTask_Priority, &rtl_433_ReceiverHandle, rtl_433_ReceiverTask_Core);
    }
    if (created != pdPASS) {
      rtl_433_ReceiverHandle = NULL;
      _needsReinit = false; // no receiver task: nothing could ever use the radio
      logprintfLn(LOG_ERR, RTL433_CHANNEL_TAG "receiver task creation failed (out of internal RAM?) - channel disabled");
      return false;
    }
  }

  return configured;
}

bool rtl_433_ESP::retryPending() {
  return _needsReinit;
}

#ifdef RF_CC1101
/**
 * @brief After a failed (re)configuration: stop GDO0's power-on default
 * output, a 135 kHz clock (CLK_XOSC/192) that SRES/begin() restore. On a
 * breadboard that square wave runs right next to the shared SCK/MOSI wires
 * for as long as the channel keeps failing. Best effort, no read-back: the
 * next retry resets the chip anyway.
 */
void rtl_433_ESP::quietRadioOutputs() {
  radio.SPIwriteRegister(RADIOLIB_CC1101_REG_IOCFG0, RADIOLIB_CC1101_GDOX_HW_TO_0);
}
#endif

/**
 * @brief Full radio (re)configuration, shared by initReceiver() and loop()'s
 * retry. Upstream only logged failed steps and carried on, so a channel could
 * be armed on a half-configured radio — e.g. still on begin()'s default
 * 434 MHz, or with GDO0 left Hi-Z. Now the result is read back, and the
 * receiver may only be armed if the chip was found and the essentials
 * verify (see verifyRadioConfig()).
 *
 * @param verbose - log failures (loop() rate-limits its retries)
 */
bool rtl_433_ESP::configureRadio(bool verbose) {
  int stepFailures = 0;

#if defined(RF_SX1276) || defined(RF_SX1278) || defined(RF_CC1101)
  // Patched to include CC1101: upstream only reset SX127x modules here.
  // CC1101's RST pin is wired as RADIOLIB_NC in rtl_433_ESP.h (no hardware
  // reset line), and CC1101::reset() sends the SRES strobe over SPI instead.
  // Without this, a chip left in an odd state by a previous firmware session
  // (only the MCU resets on reflash) can fail begin()'s chip-ID readback.
  // Needs the CS pin already in OUTPUT HIGH, which main.cpp's
  // deselectAllChips() guarantees before any channel reaches this point.
  radio.reset();
#endif

#ifdef RF_CC1101
  int state = radio.begin();
#else
  int state = radio.beginFSK();
#endif
  if (state != RADIOLIB_ERR_NONE) {
    if (verbose) {
#ifdef RF_CC1101
      // MISO has a pull-down (main.cpp), so an absent or unpowered module
      // reads 0x00; any other value points at MISO wiring or a CC1101 clone
      // with an ID RadioLib does not accept.
      const unsigned version = (unsigned)(radio.SPIgetRegValue(RADIOLIB_CC1101_REG_VERSION) & 0xFF);
      const bool versionValid = version == RADIOLIB_CC1101_VERSION_CURRENT ||
                                version == RADIOLIB_CC1101_VERSION_LEGACY ||
                                version == RADIOLIB_CC1101_VERSION_CLONE;
      if (state == RADIOLIB_ERR_CHIP_NOT_FOUND && !versionValid) {
        logprintfLn(LOG_ERR, RTL433_CHANNEL_TAG STR_MODULE " not found: VERSION register reads 0x%02x (expected 0x14, 0x04 or 0x17) - check VCC (3.3 V), GND, CS, SCK, MOSI, MISO",
                    version);
      } else if (state == RADIOLIB_ERR_CHIP_NOT_FOUND) {
        logprintfLn(LOG_ERR, RTL433_CHANNEL_TAG STR_MODULE " answers only intermittently: no valid ID in 10 tries, VERSION 0x%02x now - check the SCK/MOSI/MISO/CS contacts and the 3.3 V supply",
                    version);
      } else {
        logprintfLn(LOG_ERR, RTL433_CHANNEL_TAG STR_MODULE " found (VERSION 0x%02x) but radio.begin() failed, code %d (%s) - check the SPI wiring and the 3.3 V supply",
                    version, state,
                    state == RADIOLIB_ERR_SPI_WRITE_FAILED ? "a register write did not read back"
                    : state == RADIOLIB_ERR_UNKNOWN        ? "the chip did not go IDLE"
                                                           : "see RadioLib TypeDef.h");
      }
#else
      RADIOLIB_STATE(state, "radio.begin()");
#endif
    }
#ifdef RF_CC1101
    quietRadioOutputs();
#endif
    return false;
  }

#ifdef RF_CC1101
  // RadioLib caches the promiscuous flag in the CC1101 object and begin()
  // does not clear it, so on a RE-initialization receiveDirectAsync()'s
  // setPromiscuousMode(true) would return early without rewriting the freshly
  // reset chip. Clearing it first makes every (re)init identical; on the
  // first init it is a no-op.
  state = radio.setPromiscuousMode(false);
  RTL433_CONFIG_STEP(state, "setPromiscuousMode(false)");
#endif

  // Run-time tuning (/api/rf-debug -> g_rfTune), read once per configuration.
  // The generation is read first: a change racing with this read bumps it
  // again afterwards, so the receiver task re-initializes once more.
  int tuneBwKhz = 0;
  int tuneBoundaryDb = 0;
  int tuneAgcctrl2 = -1;
  int tuneFreqOffsetKhz = 0;
#if RTL433_CHANNEL_INDEX > 0
  {
    RfTune& tune = ::g_rfTune[RTL433_CHANNEL_INDEX];
    _tuneApplied = tune.generation;
    tuneBwKhz = tune.rxBwKhz;
    tuneBoundaryDb = tune.ookBoundaryDb;
    tuneAgcctrl2 = tune.agcctrl2;
    tuneFreqOffsetKhz = tune.freqOffsetKhz;
  }
#endif
  _tunedFrequency = _receiveFrequency + (float)tuneFreqOffsetKhz / 1000.0f;

  state = radio.setFrequency(_tunedFrequency);
  RTL433_CONFIG_STEP(state, "setFrequency");

  if (ookModulation) {
    state = radio.setOOK(true);
    RTL433_CONFIG_STEP(state, "setOOK");
  } else {
    state = radio.setOOK(false);
    RTL433_CONFIG_STEP(state, "setFSK");
  }

  state = radio.setCrcFiltering(false);
  RTL433_CONFIG_STEP(state, "setCrcFiltering");

#ifdef RF_CC1101
  if (ookModulation) {
    // set mode to standby
    radio.SPIsendCommand(RADIOLIB_CC1101_CMD_IDLE);

    state = radio.SPIsetRegValue(RADIOLIB_CC1101_REG_PKTLEN, 0);
    RTL433_CONFIG_STEP(state, "set PKTLEN");

    // Settings borrowed from lsatan

    state = radio.SPIsetRegValue(RADIOLIB_CC1101_REG_AGCCTRL2, CC1101_AGCCTRL2);
    RTL433_CONFIG_STEP(state, "set AGCCTRL2");

    state = radio.SPIsetRegValue(RADIOLIB_CC1101_REG_MDMCFG3, 0x93); // Data rate
    RTL433_CONFIG_STEP(state, "set MDMCFG3");

    state = radio.SPIsetRegValue(RADIOLIB_CC1101_REG_MDMCFG4, 0x07); // Bandwidth
    RTL433_CONFIG_STEP(state, "set MDMCFG4");

    // The datasheet requires FOC_LIMIT = 0 for ASK/OOK (frequency offset
    // compensation is not supported for those formats); RadioLib's setOOK()
    // leaves FOCCFG at its reset value (FOC_LIMIT = +-BW/4).
    state = radio.SPIsetRegValue(RADIOLIB_CC1101_REG_FOCCFG, 0x00, 1, 0);
    RTL433_CONFIG_STEP(state, "set FOCCFG FOC_LIMIT=0");
  } else {
    // From https://github.com/matthias-bs/BresserWeatherSensorReceiver/issues/41#issuecomment-1458166772
    // radio.begin(868.3, 17.24, 40, 270, 10, 32);
    // carrier frequency:                   868.3 MHz
    // bit rate:                            17.24 kbps
    // frequency deviation:                 40 kHz
    // Rx bandwidth:                        270.0 kHz (CC1101) / 250 kHz (SX1276)
    // output power:                        10 dBm
    // preamble length:                     32 bits

    state = radio.setFrequencyDeviation(40); //
    RTL433_CONFIG_STEP(state, "setFrequencyDeviation");

    state = radio.setBitRate(17.24);
    RTL433_CONFIG_STEP(state, "setBitRate");

    state = radio.setRxBandwidth(270); // Sweet spot found from testing
    RTL433_CONFIG_STEP(state, "setRxBandwidth");
  }
  state = radio.disableSyncWordFiltering(false);
  RTL433_CONFIG_STEP(state, "disableSyncWordFiltering");
#endif

#if defined(RF_SX1276) || defined(RF_SX1278)
  if (ookModulation) {
    state = radio.setDataShapingOOK(2); // Default 0 ( 0, 1, 2 )
    RTL433_CONFIG_STEP(state, "setDataShapingOOK");

    state = radio.setOokThresholdType(
        RADIOLIB_SX127X_OOK_THRESH_PEAK); // Peak is default
    RTL433_CONFIG_STEP(state, "OOK Thresh PEAK");

    state = radio.setOokPeakThresholdDecrement(
        RADIOLIB_SX127X_OOK_PEAK_THRESH_DEC_1_1_CHIP); // default
    RTL433_CONFIG_STEP(state, "OOK PEAK Thresh Decrement");

    state = radio.setOokPeakThresholdStep(
        RADIOLIB_SX127X_OOK_PEAK_THRESH_STEP_0_5_DB); // default
    RTL433_CONFIG_STEP(state, "Ook Peak Threshold Step");

    state = radio.setOokFixedOrFloorThreshold(
        OokFixedThreshold); // Default 0x0C RADIOLIB_SX127X_OOK_FIXED_THRESHOLD
    RTL433_CONFIG_STEP(state, "OokFixedThreshold");

    state = radio.setBitRate(1.2);
    RTL433_CONFIG_STEP(state, "setBitRate");

    state = radio.setRxBandwidth(SX127X_RXBANDWIDTH); // Lowering to 125 lowered number of received signals
    RTL433_CONFIG_STEP(state, "setRxBandwidth");

  } else {
    state = radio.setFrequencyDeviation(40); //
    RTL433_CONFIG_STEP(state, "setFrequencyDeviation");

    state = radio.setBitRate(17.24);
    RTL433_CONFIG_STEP(state, "setBitRate");

    state = radio.setRxBandwidth(
        83); // Lowering to 125 lowered number of received signals
    RTL433_CONFIG_STEP(state, "setRxBandwidth");
  }
  state = radio.setRSSIConfig(RADIOLIB_SX127X_RSSI_SMOOTHING_SAMPLES_2, RADIOLIB_SX127X_OOK_AVERAGE_OFFSET_0_DB); // Default 8 ( 2, 4, 8, 16, 32,
  // 64, 128, 256)
  RTL433_CONFIG_STEP(state, "RSSI Smoothing");

  state = _mod->SPIsetRegValue(RADIOLIB_SX127X_REG_PREAMBLE_DETECT,
                               RADIOLIB_SX127X_PREAMBLE_DETECTOR_OFF);
  RTL433_CONFIG_STEP(state, "preamble detect off");

  state = radio.setDirectSyncWord(0, 0); // Disable
  RTL433_CONFIG_STEP(state, "setDirectSyncWord");
  if (ookModulation) {
    state = radio.disableBitSync();
    RTL433_CONFIG_STEP(state, "disableBitSync");
  }
#endif

#ifdef MEMORY_DEBUG
  logprintfLn(LOG_INFO, "Post config receivers: %d", ESP.getFreeHeap());
#endif

  // Receviers configured, start reception

#ifdef RF_CC1101
  // ---- run-time tuning (see above), on top of the settings just written ----
  if (tuneBwKhz > 0) {
    // RX filter bandwidth = 26 MHz / (8 * (4 + CHANBW_M) * 2^CHANBW_E): pick
    // the nearest of the 16 steps (812 kHz down to 58 kHz), keep DRATE_E.
    int bestE = 0;
    int bestM = 0;
    float bestErr = 1e9f;
    for (int e = 0; e < 4; e++) {
      for (int m = 0; m < 4; m++) {
        const float bw = 26000.0f / (8.0f * (float)(4 + m) * (float)(1 << e));
        const float err = bw > (float)tuneBwKhz ? bw - (float)tuneBwKhz : (float)tuneBwKhz - bw;
        if (err < bestErr) {
          bestErr = err;
          bestE = e;
          bestM = m;
        }
      }
    }
    const uint8_t drateE = (uint8_t)(radio.SPIreadRegister(RADIOLIB_CC1101_REG_MDMCFG4) & 0x0F);
    state = radio.SPIsetRegValue(RADIOLIB_CC1101_REG_MDMCFG4,
                                 (uint8_t)((bestE << 6) | (bestM << 4) | drateE));
    RTL433_CONFIG_STEP(state, "set MDMCFG4 (tuned RX filter)");
    // SmartRF Studio's analog settings for filters narrower than 325 kHz
    // (better sensitivity there), else the reset values.
    const bool narrow = 26000.0f / (8.0f * (float)(4 + bestM) * (float)(1 << bestE)) < 325.0f;
    state = radio.SPIsetRegValue(RADIOLIB_CC1101_REG_TEST2, narrow ? 0x81 : 0x88);
    RTL433_CONFIG_STEP(state, "set TEST2");
    state = radio.SPIsetRegValue(RADIOLIB_CC1101_REG_TEST1, narrow ? 0x35 : 0x31);
    RTL433_CONFIG_STEP(state, "set TEST1");
    state = radio.SPIsetRegValue(RADIOLIB_CC1101_REG_FIFOTHR, narrow ? 1 : 0, 6, 6);  // ADC_RETENTION
    RTL433_CONFIG_STEP(state, "set FIFOTHR ADC_RETENTION");
  }
  if (ookModulation && tuneBoundaryDb > 0) {
    // AGCCTRL0 FILTER_LENGTH is the OOK/ASK decision boundary: 4/8/12/16 dB
    // above the AGC's noise reference (reset value 8 dB).
    const uint8_t code = tuneBoundaryDb <= 4 ? 0 : tuneBoundaryDb <= 8 ? 1 : tuneBoundaryDb <= 12 ? 2 : 3;
    state = radio.SPIsetRegValue(RADIOLIB_CC1101_REG_AGCCTRL0, code, 1, 0);
    RTL433_CONFIG_STEP(state, "set AGCCTRL0 (OOK decision boundary)");
  }
  if (ookModulation && tuneAgcctrl2 >= 0) {
    state = radio.SPIsetRegValue(RADIOLIB_CC1101_REG_AGCCTRL2, (uint8_t)tuneAgcctrl2);
    RTL433_CONFIG_STEP(state, "set AGCCTRL2 (tuned)");
  }
  {
    const uint8_t mdmcfg4 = (uint8_t)radio.SPIreadRegister(RADIOLIB_CC1101_REG_MDMCFG4);
    const int appliedBw =
        (int)(26000.0f / (8.0f * (float)(4 + ((mdmcfg4 >> 4) & 3)) * (float)(1 << (mdmcfg4 >> 6))) + 0.5f);
    const int appliedBoundary =
        ookModulation ? 4 * ((radio.SPIreadRegister(RADIOLIB_CC1101_REG_AGCCTRL0) & 3) + 1) : 0;
    const uint8_t appliedAgc2 = (uint8_t)radio.SPIreadRegister(RADIOLIB_CC1101_REG_AGCCTRL2);
    const unsigned long freqKhz = (unsigned long)(_tunedFrequency * 1000.0f + 0.5f);
#  if RTL433_CHANNEL_INDEX > 0
    RfTune& tune = ::g_rfTune[RTL433_CHANNEL_INDEX];
    tune.appliedRxBwKhz = (int16_t)appliedBw;
    tune.appliedOokBoundaryDb = (int8_t)appliedBoundary;
    tune.appliedAgcctrl2 = appliedAgc2;
    tune.appliedMdmcfg4 = mdmcfg4;
    tune.appliedFreqKhz = (uint32_t)freqKhz;
    tune.appliedGeneration = _tuneApplied;
#  endif
    if (tuneBwKhz > 0 || tuneBoundaryDb > 0 || tuneAgcctrl2 >= 0 || tuneFreqOffsetKhz != 0) {
      logprintfLn(LOG_NOTICE, RTL433_CHANNEL_TAG "radio tuned (/api/rf-debug): RX filter %d kHz (MDMCFG4 0x%02x), "
                              "OOK boundary %d dB, AGCCTRL2 0x%02x, frequency %lu kHz",
                  appliedBw, mdmcfg4, appliedBoundary, appliedAgc2, freqKhz);
    }
  }
#endif

#if defined(RF_SX1276) || defined(RF_SX1278)
  state = radio.receiveDirect();
#else
  state = radio.receiveDirectAsync();
#endif
  RTL433_CONFIG_STEP(state, "receiveDirect");

  const bool essentialsOk = verifyRadioConfig(verbose);
#ifdef RF_CC1101
  if (!essentialsOk) {
    // Don't leave a half-configured chip in some unknown state.
    radio.standby();
    quietRadioOutputs();
  }
#endif
  if (essentialsOk && stepFailures > 0) {
    // Reported even on a quiet retry: the receiver is about to be armed.
    logprintfLn(LOG_WARNING, RTL433_CHANNEL_TAG STR_MODULE " %d configuration step(s) failed%s but frequency, modulation, async mode and RX verified - receiving with possibly reduced sensitivity",
                stepFailures, verbose ? " (see above)" : "");
  }

#ifdef RF_MODULE_INIT_STATUS
  getModuleStatus();
#endif

  return essentialsOk;
}

/**
 * @brief Read back what defines this receiver. RadioLib's CC1101::setFrequency()
 * returns the PATABLE write's status, not the FREQ2/1/0 writes', and a
 * failure inside receiveDirectAsync() can leave GDO0 Hi-Z and the chip IDLE
 * in packet mode — none of which the per-call results would reveal.
 *
 * @param verbose - log what does not match
 */
bool rtl_433_ESP::verifyRadioConfig(bool verbose) {
#ifdef RF_CC1101
  bool ok = true;

  // Same expression as RadioLib's CC1101::setFrequency(); +-1 LSB of slack
  // so float rounding can never fail a correct configuration.
  const float wantMhz = _tunedFrequency > 0 ? _tunedFrequency : _receiveFrequency;
  const uint32_t wantFreq = (uint32_t)((wantMhz * 65536.0f) / 26.0f);
  const uint32_t gotFreq =
      ((uint32_t)radio.SPIreadRegister(RADIOLIB_CC1101_REG_FREQ2) << 16) |
      ((uint32_t)radio.SPIreadRegister(RADIOLIB_CC1101_REG_FREQ1) << 8) |
      (uint32_t)radio.SPIreadRegister(RADIOLIB_CC1101_REG_FREQ0);
  if (gotFreq + 1 < wantFreq || gotFreq > wantFreq + 1) {
    if (verbose)
      logprintfLn(LOG_ERR, RTL433_CHANNEL_TAG STR_MODULE " verify: FREQ registers 0x%06lx, expected 0x%06lx",
                (unsigned long)gotFreq, (unsigned long)wantFreq);
    ok = false;
  }

  const uint8_t mdmcfg2 = radio.SPIreadRegister(RADIOLIB_CC1101_REG_MDMCFG2);
  const uint8_t wantMod = ookModulation ? RADIOLIB_CC1101_MOD_FORMAT_ASK_OOK
                                        : RADIOLIB_CC1101_MOD_FORMAT_2_FSK;
  if ((mdmcfg2 & 0x70) != wantMod) {
    if (verbose)
      logprintfLn(LOG_ERR, RTL433_CHANNEL_TAG STR_MODULE " verify: MDMCFG2 0x%02x, modulation bits expected 0x%02x",
                mdmcfg2, wantMod);
    ok = false;
  }

  const uint8_t pktctrl0 = radio.SPIreadRegister(RADIOLIB_CC1101_REG_PKTCTRL0);
  if ((pktctrl0 & 0x30) != RADIOLIB_CC1101_PKT_FORMAT_ASYNCHRONOUS ||
      (pktctrl0 & 0x03) != RADIOLIB_CC1101_LENGTH_CONFIG_INFINITE) {
    if (verbose)
      logprintfLn(LOG_ERR, RTL433_CHANNEL_TAG STR_MODULE " verify: PKTCTRL0 0x%02x, expected asynchronous serial / infinite length",
                pktctrl0);
    ok = false;
  }

  const uint8_t iocfg0 = radio.SPIreadRegister(RADIOLIB_CC1101_REG_IOCFG0);
  if ((iocfg0 & 0x3F) != RADIOLIB_CC1101_GDOX_SERIAL_DATA_ASYNC) {
    if (verbose)
      logprintfLn(LOG_ERR, RTL433_CHANNEL_TAG STR_MODULE " verify: IOCFG0 0x%02x, GDO0 is not the async data output (0x0d)",
                iocfg0);
    ok = false;
  }

  // RX is reached once the synthesizer has calibrated (well under 1 ms).
  // MARCSTATE is a status register: per the CC1101 errata, only accept two
  // identical consecutive reads.
  uint8_t marc = 0;
  bool inRx = false;
  for (int i = 0; i < 10 && !inRx; i++) {
    const uint8_t first = (uint8_t)radio.SPIgetRegValue(RADIOLIB_CC1101_REG_MARCSTATE, 4, 0);
    const uint8_t second = (uint8_t)radio.SPIgetRegValue(RADIOLIB_CC1101_REG_MARCSTATE, 4, 0);
    marc = second;
    inRx = (first == second) && (first == RADIOLIB_CC1101_MARC_STATE_RX);
    if (!inRx) {
      delay(1);
    }
  }
  if (!inRx) {
    if (verbose)
      logprintfLn(LOG_ERR, RTL433_CHANNEL_TAG STR_MODULE " verify: MARCSTATE 0x%02x, expected RX (0x0d)", marc);
    ok = false;
  }

  return ok;
#else
  return true;
#endif
}

/**
 * @brief Periodic health check from the receiver task. After a CC1101
 * power-on reset (VCC bounce on the breadboard, brown-out) IOCFG0 is back to
 * its default — GDO0 then outputs a 135 kHz clock — and the chip sits IDLE.
 * IOCFG1 must stay at its reset value (GDO1 high-Z): GDO1 shares the SO pin,
 * and with any other setting this chip drives the shared MISO line while it
 * is NOT selected, corrupting every other radio's SPI reads. Nothing writes
 * IOCFG1 on purpose, but a corrupted SPI header can.
 */
bool rtl_433_ESP::radioHealthy(uint8_t* iocfg0, uint8_t* iocfg1, uint8_t* marcState) {
#ifdef RF_CC1101
  for (int attempt = 0; attempt < 3; attempt++) {
    const uint8_t io = radio.SPIreadRegister(RADIOLIB_CC1101_REG_IOCFG0);
    const uint8_t io1 = radio.SPIreadRegister(RADIOLIB_CC1101_REG_IOCFG1);
    const uint8_t first = (uint8_t)radio.SPIgetRegValue(RADIOLIB_CC1101_REG_MARCSTATE, 4, 0);
    const uint8_t second = (uint8_t)radio.SPIgetRegValue(RADIOLIB_CC1101_REG_MARCSTATE, 4, 0);
    *iocfg0 = io;
    *iocfg1 = io1;
    *marcState = second;
    if ((io & 0x3F) == RADIOLIB_CC1101_GDOX_SERIAL_DATA_ASYNC && io1 == RADIOLIB_CC1101_GDOX_HIGH_Z &&
        first == second && first == RADIOLIB_CC1101_MARC_STATE_RX) {
      return true;
    }
    // Possibly transient: loop()'s hourly SIDLE/SRX recalibration, or a torn
    // status-register read. Look again shortly before giving up.
    vTaskDelay(pdMS_TO_TICKS(5));
  }
  return false;
#else
  *iocfg0 = 0;
  *iocfg1 = 0;
  *marcState = 0;
  return true;
#endif
}

/**
 * @brief Stop this channel from the receiver task (core 0). gpio_intr_disable()
 * is a plain register write and takes effect immediately even while core 1 is
 * flooded with this pin's interrupts. It only MASKS the pin, though: the
 * proper detachInterrupt() happens in loop() on core 1 before the radio is
 * re-initialized (never gpio_intr_enable() from here — it would route the
 * pin's interrupt to core 0, where no handler is installed).
 */
void rtl_433_ESP::suspendReceiver() {
  if (receiverGpio >= 0) {
    gpio_intr_disable((gpio_num_t)receiverGpio);
    // Also clear the trigger type (a register write under the GPIO driver's
    // spinlock, safe from this core): Arduino's pinMode() re-applies the
    // stored type through gpio_config(), which re-enables the interrupt if
    // the type is still CHANGE. loop() additionally detaches the handler.
    gpio_set_intr_type((gpio_num_t)receiverGpio, GPIO_INTR_DISABLE);
  }
  _enabledReceiver = false;

  portENTER_CRITICAL(&_captureMux);
  receiveMode = false;
  const int16_t lastIndex = _nrpulses;
  _nrpulses = 0;
  _trainFull = false;
  portEXIT_CRITICAL(&_captureMux);
  clearCapture(lastIndex);
  _pretriggerPairs = 0;

  // First re-initialization attempt ~500 ms from now (a transient like a
  // VCC bounce is over by then), later ones every RTL433_REINIT_INTERVAL_MS.
  // A channel suspended again within 10 s of coming back waits twice as
  // long each time (up to 60 s).
  const unsigned long nowMs = millis();
  if (nowMs - _lastEnabledMs < 10000UL) {
    _suspendBackoffMs = _suspendBackoffMs * 2 > 60000UL ? 60000UL : _suspendBackoffMs * 2;
  } else {
    _suspendBackoffMs = 500;
  }
  _lastReinitMs = nowMs;
  _reinitDelayMs = _suspendBackoffMs;
  _needsReinit = true;
}

/**
 * @brief Hand a finished capture to this channel's decoder task. Runs in the
 * receiver task right when the capture ends: upstream left it in a 2-slot
 * ring for loop() to collect, but loop() runs in the priority-1 loopTask on
 * the same core as the four priority-2 decoder tasks, and while it was
 * starved new captures overwrote ones it had not collected yet.
 */
void rtl_433_ESP::publishCapture(int16_t lastIndex, unsigned long duration) {
  unsigned int count = (unsigned int)lastIndex + 1;
  if (count > PD_MAX_PULSES) {
    count = PD_MAX_PULSES;
  }

  // PSRAM first: only the decoder task touches the copy, and with four
  // channels internal RAM is the scarce resource. Fall back to internal RAM
  // (no PSRAM, or PSRAM full) only while a reserve remains.
  pulse_data_t* copy = (pulse_data_t*)heap_caps_calloc(
      1, sizeof(pulse_data_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  if (!copy && heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) >=
                   sizeof(pulse_data_t) + RTL433_INTERNAL_HEAP_RESERVE) {
    copy = (pulse_data_t*)heap_caps_calloc(
        1, sizeof(pulse_data_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  }
  if (!copy) {
    _droppedTotal = _droppedTotal + 1;
    return;
  }

  for (unsigned int i = 0; i < count; i++) {
    copy->pulse[i] = _pulseTrains[0].pulse[i];
    copy->gap[i] = _pulseTrains[0].gap[i];
#ifdef SIGNAL_RSSI
    copy->rssi[i] = _pulseTrains[0].rssi[i];
#endif
  }
  copy->num_pulses = count;
  copy->signalDuration = duration;
  copy->signalRssi = signalRssi;
  {
    struct timeval tv;
    gettimeofday(&tv, nullptr);
    // Before SNTP the clock counts from 1970: report "unknown" (0) then.
    copy->captureEpochMs = tv.tv_sec > 1704067200 ? (long long)tv.tv_sec * 1000LL + tv.tv_usec / 1000 : 0;
  }
  copy->captureUptimeMs = millis();
  copy->captureNoiseDbm = averageRssi;
  copy->captureThresholdDbm = rssiThreshold;
#if OOK_MODULATION
  copy->rssiConfirmed = _capLongestRun > (unsigned long)RTL433_MIN_ACCEPT_SIGNAL_US ? 1 : 0;
#else
  copy->rssiConfirmed = 1;
#endif

  messageCount++;
  if (!processSignal(copy)) {
    _droppedTotal = _droppedTotal + 1;
  }
}

/**
 * @brief Main pulse receiver logic
 *
 * Runs on core 1 (the GPIO ISR service is installed from setup()'s
 * loopTask); all capture state it shares with the receiver task on core 0 is
 * accessed under _captureMux.
 */
void ICACHE_RAM_ATTR rtl_433_ESP::interruptHandler() {
  _edgeCount = _edgeCount + 1;
  if (!_enabledReceiver) {
    _noiseCount++;
    return;
  }

  const unsigned long now = micros();
  const bool level = gpio_get_level((gpio_num_t)receiverGpio) != 0;
  if (::g_rfTraceOn) {  // RF timing trace (src/rf_trace.h), off by default
    ::rfTraceEvent((uint8_t)receiverGpio, level ? RF_TRACE_GDO0_HIGH : RF_TRACE_GDO0_LOW, (uint32_t)now);
  }

  portENTER_CRITICAL_ISR(&_captureMux);

  if (level == _lastLevel) {
    // Same level as after the last accepted edge: both edges of a glitch
    // shorter than the interrupt latency already passed. Ignore it and keep
    // _lastChange, so its time accrues to the next real edge instead of being
    // booked as a pulse/gap of its own with the wrong direction.
    portEXIT_CRITICAL_ISR(&_captureMux);
    return;
  }
  _lastLevel = level;

  const unsigned int duration = now - _lastChange;

  if (!receiveMode) {
#if PRETRIGGER_ENABLED
    // A long interval separates unrelated activity; do not carry stale noise
    // into the next signal's pre-trigger history.
    if (_lastChange == 0 || duration > PRETRIGGER_WINDOW_US) {
      _pretriggerCount = 0;
      _pretriggerPendingPulse = 0;
    }

    if (!level) {
      // Falling edge: the preceding high interval is a pulse.
      _pretriggerPendingPulse =
          duration > MINIMUM_PULSE_LENGTH && duration <= PRETRIGGER_WINDOW_US
              ? duration
              : 0;
    } else if (_pretriggerPendingPulse > 0 &&
               duration > MINIMUM_PULSE_LENGTH &&
               duration <= PRETRIGGER_WINDOW_US) {
      // Rising edge: complete and retain the pulse/gap pair.
      _pretriggerPulse[_pretriggerHead] = _pretriggerPendingPulse;
      _pretriggerGap[_pretriggerHead] = duration;
      _pretriggerHead = (_pretriggerHead + 1) % PRETRIGGER_PAIRS;
      if (_pretriggerCount < PRETRIGGER_PAIRS) {
        _pretriggerCount = _pretriggerCount + 1;
      }
      _pretriggerPendingPulse = 0;
    }

    _lastChange = now;
#endif
    _noiseCount++;
    portEXIT_CRITICAL_ISR(&_captureMux);
    return;
  }

  if (_trainFull) {
    // Buffer full; the receiver task ends this capture at its next tick.
    // Keep the time base current so the pretrigger history that follows does
    // not start with one bogus pair spanning the dropped edges.
    _lastChange = now;
    portEXIT_CRITICAL_ISR(&_captureMux);
    return;
  }

  volatile pulse_data_t& pulseTrain = _pulseTrains[0];
  volatile int* pulse = pulseTrain.pulse;
  volatile int* gap = pulseTrain.gap;
#ifdef SIGNAL_RSSI
  volatile int* rssi = pulseTrain.rssi;
#endif

  /* We first do some filtering (same as pilight BPF) */

  // Per-edge RSSI gate: FSK only. currentRssi is polled once per millisecond
  // by the receiver task, and on OOK it drops in every gap between pulses,
  // so gating OOK edges on it discarded real edges whenever a poll landed in
  // a gap — and a discarded edge flips _lastLevel without advancing
  // _lastChange, so the next accepted edge booked both intervals as one. The
  // receiver task's RSSI segmentation still decides where an OOK capture
  // starts and ends; within it every edge counts, as in rtl_433's own pulse
  // detector. FSK (continuous carrier, ~20k noise edges/s on GDO0 when idle)
  // keeps the gate.
#if defined(RF_CC1101) && !OOK_MODULATION
  if (duration > MINIMUM_PULSE_LENGTH && currentRssi > rssiThreshold)
#else
  if (duration > MINIMUM_PULSE_LENGTH) // SX127X RSSI Value drops for a 0 value,
  // and the OOK floor compensates for this
#endif
  {
#ifdef SIGNAL_RSSI
    rssi[_nrpulses] = currentRssi;
#endif
    bool advance = false;
    if (!level) {
      // Falling edge: a high interval ended.
      if (_discardOpenPulse) {
        // It began in idle time before the signal (see _discardOpenPulse):
        // not a pulse of this signal. Record nothing; the next rising edge
        // then is a leading gap, which is not recorded either.
        _discardOpenPulse = false;
      } else if (pulse[_nrpulses] > 0) {
        // The rising edge since the last falling one was dropped as a glitch
        // (a dropout shorter than MINIMUM_PULSE_LENGTH inside this pulse):
        // still the same pulse. Upstream overwrote it with only its tail.
        pulse[_nrpulses] = pulse[_nrpulses] + duration;
      } else {
        pulse[_nrpulses] = duration;
      }
    } else {
      // Rising edge: a low interval ended.
      if (pulse[_nrpulses] > 0) // Did we collect a + pulse ?
      {
        gap[_nrpulses] = duration;
        advance = true;
      } else if (_nrpulses > 0) {
        // No pulse since the last gap: a spike shorter than
        // MINIMUM_PULSE_LENGTH was dropped. It belongs to the previous gap.
        gap[_nrpulses - 1] = gap[_nrpulses - 1] + duration;
      }
      // else: a gap before the first pulse of the capture. Upstream booked it
      // as a zero-width pulse plus that gap ("+0-11179" at the head of most
      // captures); rtl_433's pulse format starts with a pulse, so it is not
      // recorded.
    }
    if (advance) {
      // Saturate instead of wrapping (upstream wrapped modulo PD_MAX_PULSES
      // and silently overwrote the start of the capture).
      if (_nrpulses < PD_MAX_PULSES - 1) {
        _nrpulses = _nrpulses + 1;
        pulse[_nrpulses] = 0;
        gap[_nrpulses] = 0;
      } else {
        _trainFull = true;
      }
    }
    _lastChange = now;
  }

  portEXIT_CRITICAL_ISR(&_captureMux);
}

/**
 * @brief Reset received signal storage. Only called while the receiver is
 * disabled (init / re-init), so the ISR is not writing the buffer.
 *
 */
void rtl_433_ESP::resetReceiver() {
  portENTER_CRITICAL(&_captureMux);
  receiveMode = false;
  _nrpulses = 0;
  _trainFull = false;
#if PRETRIGGER_ENABLED
  _pretriggerHead = 0;
  _pretriggerCount = 0;
  _pretriggerPendingPulse = 0;
#endif
  portEXIT_CRITICAL(&_captureMux);

  if (_pulseTrains) {
    memset(_pulseTrains, 0, RECEIVER_BUFFER_SIZE * sizeof(pulse_data_t));
  }
  _actualPulseTrain = 0;
  _pretriggerPairs = 0;

#ifdef AUTORSSITHRESHOLD
  _rssiCalibrated = false;
#endif
  _totalRssi = 0;
  _rssiCount = 0;
  _peakRssi = -256;
  _aboveThreshold = 0;

  signalStart = micros();
}

/**
 * @brief Enable signal receiver logic
 *
 * @param inputPin
 */
void rtl_433_ESP::enableReceiver() {
  if (receiverGpio >= 0) {
    // Pull-down: a GDO0 that goes Hi-Z (chip lost its configuration) or a
    // loose GDO0 wire stays quietly LOW instead of floating under a CHANGE
    // interrupt. The CC1101's push-pull GDO0 easily overrides it.
    pinMode(receiverGpio, INPUT_PULLDOWN);
    const bool level = gpio_get_level((gpio_num_t)receiverGpio) != 0;
    const unsigned long now = micros();
    portENTER_CRITICAL(&_captureMux);
    _lastLevel = level;
    _lastChange = now;
    portEXIT_CRITICAL(&_captureMux);
    attachInterrupt((uint8_t)receiverGpio, interruptHandler, CHANGE);
    _isrAttached = true;
    _lastEnabledMs = millis();
    _enabledReceiver = true;
  }
}

/**
 * @brief Disable receiver logic, and pulse receiver
 *
 */
void rtl_433_ESP::disableReceiver() {
  _enabledReceiver = false;
  if (receiverGpio >= 0 && _isrAttached) {
    detachInterrupt((uint8_t)receiverGpio);
    _isrAttached = false;
  }
}

/**
 * @brief Housekeeping from the Arduino loopTask: prints what the receiver
 * task reported, (re)initializes the radio when needed, runs the hourly
 * deaf-CC1101 workaround, and prints the periodic status line. Captures no
 * longer pass through here (see publishCapture()).
 */
void rtl_433_ESP::loop() {
  // ---- why OOK captures were ignored (opt-in: /api/rf-debug?log_ignored=1) ----
  {
    static unsigned long lastIgnPrintMs = 0;
    if (::g_rfLogIgnored && millis() - lastIgnPrintMs >= 2000) {
      bool have = false;
      uint32_t span = 0, live = 0, polls = 0, highs = 0, suppressed = 0;
      int16_t pulses = 0, pretrig = 0;
      portENTER_CRITICAL(&_reportMux);
      if (_ignReportPending) {
        have = true;
        span = _ignSpanUs;
        live = _ignLiveUs;
        polls = _ignPolls;
        highs = _ignHighs;
        pulses = _ignPulses;
        pretrig = _ignPretrig;
        suppressed = _ignSuppressed;
        _ignReportPending = false;
        _ignSuppressed = 0;
      }
      portEXIT_CRITICAL(&_reportMux);
      if (have) {
        lastIgnPrintMs = millis();
        const bool shortSpan = span <= (uint32_t)RTL433_MIN_ACCEPT_SIGNAL_US;
        const bool shortLive = live <= (uint32_t)RTL433_MIN_LIVE_SIGNAL_US;
        const bool fewPulses = !(pulses > PD_MIN_PULSES && (pulses - pretrig) > PD_MIN_PULSES / 2);
        logprintfLn(LOG_NOTICE,
                    RTL433_CHANNEL_TAG "ignored capture: span %lu us, RSSI-confirmed %lu us, %d pulses (%d pretrigger), "
                                       "RSSI above threshold in %lu of %lu polls -%s%s%s (+%lu more since the last line)",
                    (unsigned long)span, (unsigned long)live, (int)pulses, (int)pretrig, (unsigned long)highs,
                    (unsigned long)polls, shortSpan ? " too short" : "", shortLive ? " too little RSSI" : "",
                    fewPulses ? " too few pulses" : "", (unsigned long)suppressed);
      }
    }
  }

  // ---- reports handed over by the receiver task ----
  bool rssiReport = false;
  bool rssiInitial = false;
  int rssiAverage = 0, rssiThresholdNow = 0, rssiSamples = 0, rssiPeak = 0, rssiAbove = 0;
  bool suspendReport = false;
  bool suspendStorm = false;
  bool suspendVerify = false;
  uint8_t suspendIocfg0 = 0, suspendIocfg1 = 0x2E, suspendMarc = 0;
  uint32_t suspendEdgesPerMs = 0;
  portENTER_CRITICAL(&_reportMux);
  if (_rssiReportPending) {
    rssiReport = true;
    rssiInitial = _rssiReportInitial;
    rssiAverage = _rssiReportAverage;
    rssiThresholdNow = _rssiReportThreshold;
    rssiSamples = _rssiReportSamples;
    rssiPeak = _rssiReportPeak;
    rssiAbove = _rssiReportAbove;
    _rssiReportPending = false;
  }
  if (_suspendReportPending) {
    suspendReport = true;
    suspendStorm = _suspendReportStorm;
    suspendVerify = _suspendReportVerify;
    suspendIocfg0 = _suspendReportIocfg0;
    suspendIocfg1 = _suspendReportIocfg1;
    suspendMarc = _suspendReportMarc;
    suspendEdgesPerMs = _suspendReportEdgesPerMs;
    _suspendReportPending = false;
  }
  portEXIT_CRITICAL(&_reportMux);

  if (rssiReport) {
    if (rssiInitial) {
      logprintfLn(LOG_NOTICE,
                  RTL433_CHANNEL_TAG "Initial RSSI calibration complete: average %d dbm, "
                                     "threshold %d dbm, samples %d, peak %d dbm, "
                                     "above-threshold %d; reception enabled",
                  rssiAverage, rssiThresholdNow, rssiSamples, rssiPeak, rssiAbove);
    } else {
      logprintfLn(LOG_DEBUG,
                  RTL433_CHANNEL_TAG "Average RSSI Signal %d dbm, adjusted RSSI Threshold %d, "
                                     "samples %d, peak %d dbm, above-threshold %d",
                  rssiAverage, rssiThresholdNow, rssiSamples, rssiPeak, rssiAbove);
    }
  }
  if (suspendReport) {
    _retryInEpisode = 0;
    if (suspendStorm) {
      logprintfLn(LOG_ERR, RTL433_CHANNEL_TAG STR_MODULE " GDO0 interrupt storm (%lu edges/ms for %d ms) although its registers look fine - check the GDO0 wire; receiver suspended, re-initializing the radio",
                  (unsigned long)suspendEdgesPerMs, RTL433_STORM_SUSPEND_MS);
    } else if (suspendVerify) {
      logprintfLn(LOG_ERR, RTL433_CHANNEL_TAG STR_MODULE " configuration changed (frequency/modulation/packet-format registers no longer match - supply glitch?); receiver suspended, re-initializing the radio");
    } else if ((suspendIocfg0 & 0x3F) == 0x0D && suspendIocfg1 != 0x2E) {
      logprintfLn(LOG_ERR, RTL433_CHANNEL_TAG STR_MODULE " GDO1 output got enabled (IOCFG1 0x%02x, expected 0x2e - a corrupted SPI write?): this chip would drive the shared MISO line while deselected and garble the other radios' reads; receiver suspended, re-initializing the radio",
                  suspendIocfg1);
    } else if ((suspendIocfg0 & 0x3F) != 0x0D) {
      logprintfLn(LOG_ERR, RTL433_CHANNEL_TAG STR_MODULE " lost its configuration (IOCFG0 0x%02x, MARCSTATE 0x%02x) - the chip reset or lost power (check its VCC/GND wiring); receiver suspended, re-initializing the radio",
                  suspendIocfg0, suspendMarc);
    } else {
      logprintfLn(LOG_WARNING, RTL433_CHANNEL_TAG STR_MODULE " dropped out of RX (MARCSTATE 0x%02x, configuration intact) - receiver suspended, re-initializing the radio",
                  suspendMarc);
    }
  }

  // ---- (re)initialization of a radio that is not (or no longer) ready ----
  if (_needsReinit && !_enabledReceiver &&
      (millis() - _lastReinitMs) >= _reinitDelayMs) {
    // suspendReceiver() runs on core 0 and can only mask the GDO0 interrupt
    // and clear its trigger type there. RadioLib's begin() calls
    // pinMode(GDO0, INPUT), and Arduino's pinMode() re-applies the stored
    // type via gpio_config(), which would RE-ENABLE a CHANGE interrupt (and
    // drop the pull-down) while the chip may still output its 135 kHz reset
    // clock. Detach the handler properly first, from this core (the ISR
    // service's core).
    if (_isrAttached && receiverGpio >= 0) {
      detachInterrupt((uint8_t)receiverGpio);
      _isrAttached = false;
    }
    _reinitCount++;
    _retryInEpisode++;
    // A missing module is retried every RTL433_REINIT_INTERVAL_MS; report the
    // first attempt of an episode, then about once a minute.
    const uint32_t reportEvery = 60000UL / RTL433_REINIT_INTERVAL_MS;
    const bool report = reportEvery <= 1 || (_retryInEpisode % reportEvery) == 1;
    const bool configured = configureRadio(report);
    _lastReinitMs = millis();
    _reinitDelayMs = RTL433_REINIT_INTERVAL_MS;
    if (configured) {
      resetReceiver();
      _needsReinit = false;
      enableReceiver();
      logprintfLn(LOG_NOTICE, RTL433_CHANNEL_TAG STR_MODULE " found and configured - receiver enabled (retry %lu)",
                  (unsigned long)_reinitCount);
    }
  }

  if (_enabledReceiver) {
#if defined(RF_CC1101) && defined(DEAF_WORKAROUND)
    // workaround for a deaf CC1101, see issue #16
    if (millis() - _deafWorkaround > 3600000) // restart receiver every hour
    {
      _deafWorkaround = millis();
      // radio.SetRx(); // set Receive on
      radio.SPIsendCommand(RADIOLIB_CC1101_CMD_IDLE); // set Receive on
      radio.SPIsendCommand(RADIOLIB_CC1101_CMD_RX); // set Receive on

    } // workaround for a deaf CC1101
#endif

    // Adjust RegOokFix threshold

    if ((totalSignals % 100) == 0 && totalSignals != 0) {
#ifdef AUTOOOKFIX
#  if defined(RF_SX1276) || defined(RF_SX1278)
      OokFixedThreshold = _mod->SPIreadRegister(RADIOLIB_SX127X_REG_OOK_FIX);
#    ifdef REGOOKFIX_DEBUG
      logprintfLn(LOG_DEBUG,
                  "RegOokFix Threshold Adjust ignoredSignals %d, "
                  "unparsedSignals %d, totalSignals %d, RegOokFix 0x%.2x",
                  ignoredSignals, unparsedSignals, totalSignals,
                  OokFixedThreshold);
#    endif
      if (ignoredSignals >
          unparsedSignals) // too many ignored decrement threshold
      {
        int state = radio.setOokFixedOrFloorThreshold(--OokFixedThreshold);
        RADIOLIB_STATE(state, "OokFixedThreshold");
#    ifdef REGOOKFIX_DEBUG
        logprintfLn(LOG_DEBUG, "RegOokFix Threshold Decremented to 0x%.2x",
                    _mod->SPIreadRegister(RADIOLIB_SX127X_REG_OOK_FIX));
#    endif
      }
#  endif
#endif
      signalRatio = totalSignals
                        ? (100 * (totalSignals - (ignoredSignals + unparsedSignals))) / totalSignals
                        : 0;

      totalSignals = 0;
      ignoredSignals = 0;
      unparsedSignals = 0;
    }
  }

#if RTL433_STATUS_INTERVAL_MS > 0
  if (millis() - _lastStatusMs >= RTL433_STATUS_INTERVAL_MS) {
    const unsigned long nowMs = millis();
    const uint32_t edges = _edgeCount;
    const unsigned long elapsedMs = nowMs - _lastStatusMs;
    const unsigned long edgesPerSecond =
        elapsedMs ? (unsigned long)(((uint64_t)(edges - _lastStatusEdges) * 1000ULL) / elapsedMs) : 0;
    _lastStatusMs = nowMs;
    _lastStatusEdges = edges;
    logprintfLn(LOG_NOTICE,
                RTL433_CHANNEL_TAG "status: %s, RSSI avg %d / threshold %d dbm, captures %d, "
                                   "ignored %lu (weak+short %lu), started by GDO0 activity %lu (undecoded, not kept %lu), "
                                   "dropped %lu, GDO0 edges/s %lu, "
                                   "stack free: receiver %u B, decoder %u B",
                _enabledReceiver ? "receiving" : (_needsReinit ? "radio not ready, retrying" : "disabled"),
                averageRssi, rssiThreshold, messageCount,
                (unsigned long)_ignoredTotal, (unsigned long)_weakShortTotal,
#if OOK_MODULATION
                (unsigned long)_actTriggerTotal, (unsigned long)_actDroppedTotal,
#else
                0ul, 0ul,
#endif
                (unsigned long)_droppedTotal, edgesPerSecond,
                rtl_433_ReceiverHandle ? (unsigned)uxTaskGetStackHighWaterMark(rtl_433_ReceiverHandle) : 0U,
                rtl_433_DecoderHandle ? (unsigned)uxTaskGetStackHighWaterMark(rtl_433_DecoderHandle) : 0U);
  }
#endif

  vTaskDelay(1);
}

/**
 * @brief Background task (core 0) to monitor RSSI signal level and start /
 * end signal receiving. Also supervises the radio (edge rate on GDO0 and a
 * periodic register health check) and hands finished captures to the
 * decoder. It does not print in normal builds (only the opt-in DEMOD_DEBUG /
 * MEMORY_DEBUG paths do): reports go to loop() through _reportMux.
 *
 * @param pvParameters
 */
void rtl_433_ESP::rtl_433_ReceiverTask(void* pvParameters) {
  uint32_t lastEdges = _edgeCount;
  unsigned long lastEdgeSampleUs = micros();
  unsigned long lastHealthMs = millis();
  unsigned long lastFullVerifyMs = millis();
  unsigned long stormSinceMs = 0;
  bool storming = false;
  bool stormChecked = false;

  // Arm a capture: the ISR appends to it as soon as receiveMode is set.
  auto startCapture = [&]() {
    const unsigned long armUs = micros();
    unsigned long pretriggerDuration = 0;
    int16_t selected = 0;
    signalRssi = currentRssi;

    portENTER_CRITICAL(&_captureMux);
    receiveMode = true;
    _trainFull = false;
    _discardOpenPulse = false;
#if PRETRIGGER_ENABLED
    // The idle edge history only belongs to this signal if GDO0 changed
    // within the pretrigger window. The ISR clears the ring only when the
    // NEXT edge arrives after a long quiet spell, so after one (GDO0 resting
    // HIGH or LOW for hundreds of ms, common on OOK) the ring and _lastChange
    // are stale here: upstream then prepended old noise pairs and booked the
    // whole quiet spell as the first pulse.
    const bool historyFresh =
        _lastChange != 0 &&
        static_cast<long>(armUs - _lastChange) <= static_cast<long>(PRETRIGGER_WINDOW_US);
    if (!historyFresh) {
      _pretriggerCount = 0;
      _pretriggerPendingPulse = 0;
      // GDO0 HIGH since long before the signal: when that interval ends it is
      // idle time merged with the first pulse, so drop it (see the ISR).
      _discardOpenPulse = _lastLevel;
    }
    // Snapshot the recent idle edge history under the lock, then prepend the
    // newest portion that fits in the bounded pre-trigger window. The ISR
    // resumes into the same active capture once the lock is released.
    for (uint8_t i = 0; i < _pretriggerCount; ++i) {
      const uint8_t index =
          (_pretriggerHead + PRETRIGGER_PAIRS - 1 - i) % PRETRIGGER_PAIRS;
      const unsigned int pairDuration =
          _pretriggerPulse[index] + _pretriggerGap[index];
      if (pretriggerDuration + pairDuration > PRETRIGGER_WINDOW_US) {
        break;
      }
      pretriggerDuration += pairDuration;
      selected++;
    }

    const uint8_t first =
        (_pretriggerHead + PRETRIGGER_PAIRS - selected) % PRETRIGGER_PAIRS;
    for (int16_t i = 0; i < selected; ++i) {
      const uint8_t index = (first + i) % PRETRIGGER_PAIRS;
      _pulseTrains[0].pulse[i] = _pretriggerPulse[index];
      _pulseTrains[0].gap[i] = _pretriggerGap[index];
#  ifdef SIGNAL_RSSI
      _pulseTrains[0].rssi[i] = currentRssi;
#  endif
    }
    _nrpulses = selected;

    // If capture starts during a low interval, retain the high pulse which
    // ended on the preceding falling edge. Its gap will be completed by the
    // next ISR invocation.
    if (!_lastLevel && _pretriggerPendingPulse > 0 &&
        _nrpulses < PD_MAX_PULSES) {
      _pulseTrains[0].pulse[_nrpulses] = _pretriggerPendingPulse;
      pretriggerDuration += _pretriggerPendingPulse;
    }

    _pretriggerCount = 0;
    _pretriggerPendingPulse = 0;
#else
    _nrpulses = 0;
    _lastChange = armUs;
#endif
    portEXIT_CRITICAL(&_captureMux);

    _pretriggerPairs = selected;
    _capPolls = 0;
    _capHighs = 0;
    _capHadHigh = false;
    _capLongestRun = 0;
    rssiStart = armUs;
    signalStart = armUs - pretriggerDuration;
#ifdef ONBOARD_LED
    digitalWrite(ONBOARD_LED, HIGH);
#endif

    if (_noiseCount > 100) {
#ifdef AUTOOOKFIX
#  if defined(RF_SX1276) || defined(RF_SX1278)
      OokFixedThreshold =
          _mod->SPIreadRegister(RADIOLIB_SX127X_REG_OOK_FIX);
#    ifdef REGOOKFIX_DEBUG
      logprintfLn(
          LOG_DEBUG,
          "RegOokFix Threshold Adjust noise count %d, RegOokFix 0x%.2x",
          _noiseCount, OokFixedThreshold);
#    endif
      int state = radio.setOokFixedOrFloorThreshold(++OokFixedThreshold);
      RADIOLIB_STATE(state, "OokFixedThreshold");
#  endif
#endif
      _noiseCount = 0;
    }
  };

  // End the capture, accept or ignore it, and leave the buffer clean.
  auto finishCapture = [&]() {
    portENTER_CRITICAL(&_captureMux);
    receiveMode = false;
    const int16_t lastIndex = _nrpulses;
    const unsigned long lastEdgeUs = _lastChange;
    const unsigned long endUs = micros();
    portEXIT_CRITICAL(&_captureMux);
    // From here on the ISR only touches the pretrigger ring, so the capture
    // buffer belongs to this task.

#ifdef ONBOARD_LED
    digitalWrite(ONBOARD_LED, LOW);
#endif
    totalSignals++;

    // Trailing gap (ported from upstream rtl_433_ESP f0a81569): the ISR
    // writes a gap only when the next rising edge arrives, so a capture that
    // ends in a low interval would end with gap = 0 and the PCM slicer would
    // drop the trailing zero bits.
    if (_pulseTrains[0].pulse[lastIndex] > 0 && _pulseTrains[0].gap[lastIndex] == 0) {
      unsigned long trailing = elapsedMicrosOrZero(endUs, lastEdgeUs);
      if (trailing > RTL433_MAX_TRAILING_GAP_US) {
        trailing = RTL433_MAX_TRAILING_GAP_US;
      }
      _pulseTrains[0].gap[lastIndex] = (int)trailing;
    }
    // A capture that ended right after a rising edge has an empty final pair
    // (no pulse completed, no gap): publish only the complete pairs, else
    // pulse_slicer_pcm's RZ checks see a zero-width pulse and drop the frame.
    int16_t publishLast = lastIndex;
    if (publishLast > 0 && _pulseTrains[0].pulse[publishLast] == 0 &&
        _pulseTrains[0].gap[publishLast] == 0) {
      publishLast--;
    }

    const bool longEnough =
        (signalEnd - signalStart) > RTL433_MIN_ACCEPT_SIGNAL_US &&
        (signalEnd - rssiStart) > RTL433_MIN_LIVE_SIGNAL_US;
    const bool enoughPulses =
        lastIndex > PD_MIN_PULSES &&
        (lastIndex - _pretriggerPairs) > PD_MIN_PULSES / 2;
#if defined(RF_CC1101) && !OOK_MODULATION
    // Short AND weak: threshold noise, see RTL433_FSK_WEAK_MIN_LIVE_US.
    // signalRssi is the capture's peak RSSI (the receiver task raises it).
    const bool weakShort =
        (signalEnd - rssiStart) < RTL433_FSK_WEAK_MIN_LIVE_US &&
        signalRssi < rssiThreshold + RTL433_FSK_WEAK_MARGIN_DB;
#else
    const bool weakShort = false;
#endif
    if (weakShort) {
      _weakShortTotal = _weakShortTotal + 1;
    }

    if (longEnough && enoughPulses && !weakShort) {
#ifdef DEMOD_DEBUG
      logprintf(LOG_INFO, "Signal length: %lu", signalEnd - signalStart);
      alogprintf(LOG_INFO, ", Gap length: %lu",
                 elapsedMicrosOrZero(signalStart, gapStart));
      alogprintf(LOG_INFO, ", Signal RSSI: %d", signalRssi);
      alogprintf(LOG_INFO, ", messageCount: %d", messageCount);
      alogprintfLn(LOG_INFO, ", pulses: %d", lastIndex);
#endif
      publishCapture(publishLast, signalEnd - signalStart);
      gapStart = micros();
    } else {
      ignoredSignals++;
      _ignoredTotal = _ignoredTotal + 1;
#if OOK_MODULATION
      portENTER_CRITICAL(&_reportMux);
      if (_ignReportPending) {
        _ignSuppressed = _ignSuppressed + 1;
      }
      _ignReportPending = true;
      _ignSpanUs = (uint32_t)(signalEnd - signalStart);
      _ignLiveUs = (uint32_t)elapsedMicrosOrZero(signalEnd, rssiStart);
      _ignPulses = lastIndex;
      _ignPretrig = _pretriggerPairs;
      _ignPolls = _capPolls;
      _ignHighs = _capHighs;
      portEXIT_CRITICAL(&_reportMux);
#endif
#ifdef DEMOD_DEBUG
      if (micros() - signalStart > 1000) {
        logprintf(LOG_INFO, "Ignored Signal length: %lu",
                  signalEnd - signalStart);

        alogprintf(LOG_INFO, ", Time since last bit length: %lu",
                   micros() - signalEnd);
        alogprintf(LOG_INFO, ", Gap length: %lu",
                   elapsedMicrosOrZero(signalStart, gapStart));
        alogprintf(LOG_INFO, ", Signal RSSI: %d", signalRssi);
        alogprintf(LOG_INFO, ", Current RSSI: %d", currentRssi);
        alogprintf(LOG_INFO, ", pulses: %d", lastIndex);
        alogprintfLn(LOG_INFO, ", noise count: %d", _noiseCount);
        gapStart = micros();
      }
#endif
    }

    clearCapture(lastIndex);
    portENTER_CRITICAL(&_captureMux);
    _nrpulses = 0;
    _trainFull = false;
    portEXIT_CRITICAL(&_captureMux);
    _pretriggerPairs = 0;

#ifdef MEMORY_DEBUG
    logprintfLn(LOG_INFO,
                "rtl_433_ReceiverTask uxTaskGetStackHighWaterMark: %d", uxTaskGetStackHighWaterMark(NULL));
#endif
  };

  bool wasEnabled = false;
  for (;;) {
    if (_enabledReceiver) {
      if (!wasEnabled) {
        // (Re)armed by setup()/loop(): restart the supervision baselines, so
        // the first edge rate isn't averaged over the disabled period and the
        // first full verify doesn't land right after configureRadio()'s own.
        wasEnabled = true;
        lastEdges = _edgeCount;
        lastEdgeSampleUs = micros();
        lastHealthMs = millis();
        lastFullVerifyMs = millis();
        storming = false;
        stormChecked = false;
      }
#if RTL433_CHANNEL_INDEX > 0
      // ---- run-time tuning changed (/api/rf-debug): re-initialize ----
      // Through the normal suspend path: loop() runs configureRadio(), which
      // applies g_rfTune, and the RSSI threshold recalibrates on the new
      // noise floor. Not a fault, so the suspend backoff stays as it was.
      if (::g_rfTune[RTL433_CHANNEL_INDEX].generation != _tuneApplied) {
        const unsigned long backoffMs = _suspendBackoffMs;
        suspendReceiver();
        _suspendBackoffMs = backoffMs;
        _reinitDelayMs = 50;
        vTaskDelay(1);
        continue;
      }
#endif
      // ---- GDO0 edge-rate supervision ----
      const uint32_t edges = _edgeCount;
      const unsigned long nowUs = micros();
      const unsigned long elapsedUs = nowUs - lastEdgeSampleUs;
      const uint32_t newEdges = edges - lastEdges;
      lastEdges = edges;
      lastEdgeSampleUs = nowUs;
      const uint32_t edgesPerMs =
          elapsedUs ? (uint32_t)(((uint64_t)newEdges * 1000ULL) / elapsedUs) : 0;
      const unsigned long nowMs = millis();
      if (edgesPerMs <= RTL433_STORM_EDGES_PER_MS) {
        storming = false;
        stormChecked = false;
      } else if (!storming) {
        storming = true;
        stormSinceMs = nowMs;
      }
      const unsigned long stormMs = storming ? nowMs - stormSinceMs : 0;

      bool suspend = false;
      uint8_t iocfg0 = 0;
      uint8_t iocfg1 = 0;
      uint8_t marcState = 0;
      if (stormMs >= RTL433_STORM_SUSPEND_MS) {
        suspend = true;
      } else if ((storming && !stormChecked && stormMs >= RTL433_STORM_CHECK_MS) ||
                 nowMs - lastHealthMs >= RTL433_HEALTH_CHECK_MS) {
        lastHealthMs = nowMs;
        if (storming) {
          stormChecked = true;
        }
        suspend = !radioHealthy(&iocfg0, &iocfg1, &marcState);
      }
      bool verifyFailed = false;
      if (!suspend && nowMs - lastFullVerifyMs >= RTL433_FULL_VERIFY_MS) {
        lastFullVerifyMs = nowMs;
        if (!verifyRadioConfig(false)) {
          // Only a repeated mismatch counts: a single torn read on breadboard
          // SPI must not force a needless re-initialization.
          vTaskDelay(pdMS_TO_TICKS(5));
          verifyFailed = !verifyRadioConfig(false);
        }
        suspend = verifyFailed;
      }
      if (suspend) {
        portENTER_CRITICAL(&_reportMux);
        _suspendReportPending = true;
        _suspendReportStorm = stormMs >= RTL433_STORM_SUSPEND_MS;
        _suspendReportVerify = verifyFailed;
        _suspendReportIocfg0 = iocfg0;
        _suspendReportIocfg1 = iocfg1;
        _suspendReportMarc = marcState;
        _suspendReportEdgesPerMs = edgesPerMs;
        portEXIT_CRITICAL(&_reportMux);
        suspendReceiver();
        storming = false;
        stormChecked = false;
        vTaskDelay(1);
        continue;
      }

      // ---- RSSI averaging / automatic threshold ----
      if (::g_rfTraceOn) {
        ::rfTraceEvent((uint8_t)receiverGpio, RF_TRACE_POLL_START, (uint32_t)micros());
      }
      if (((::g_rfSkipRssiGpioMask >> receiverGpio) & 1u) == 0) {  // diagnostics can skip it
        currentRssi = _getRSSI();
      }
      if (::g_rfTraceOn) {
        ::rfTraceEvent((uint8_t)receiverGpio, RF_TRACE_POLL_END, (uint32_t)micros());
      }
      _rssiCount++;
      _totalRssi += currentRssi;
      if (currentRssi > _peakRssi)
        _peakRssi = currentRssi;
      if (currentRssi > rssiThreshold)
        _aboveThreshold++;

#ifdef AUTORSSITHRESHOLD
      int rssiSamples = _rssiCalibrated ? RSSI_SAMPLES : RSSI_INITIAL_SAMPLES;
#else
      int rssiSamples = RSSI_SAMPLES;
#endif

      if (_rssiCount >= rssiSamples) // Adjust RSSI Signal Threshold
      {
        averageRssi = _totalRssi / _rssiCount;

#ifdef AUTORSSITHRESHOLD
        rssiThreshold = averageRssi + rssiThresholdDelta;
        portENTER_CRITICAL(&_reportMux);
        // Keep an unprinted initial report flagged as initial.
        _rssiReportInitial = !_rssiCalibrated || (_rssiReportPending && _rssiReportInitial);
        _rssiReportPending = true;
        _rssiReportAverage = averageRssi;
        _rssiReportThreshold = rssiThreshold;
        _rssiReportSamples = rssiSamples;
        _rssiReportPeak = _peakRssi;
        _rssiReportAbove = _aboveThreshold;
        portEXIT_CRITICAL(&_reportMux);
        _rssiCalibrated = true;
#endif

        _peakRssi = -256;
        _aboveThreshold = 0;
        _totalRssi = 0;
        _rssiCount = 0;
      }

#ifdef AUTORSSITHRESHOLD
      if (!_rssiCalibrated) {
        vTaskDelay(1);
        continue;
      }
#endif

      // ---- GDO0 activity (see RTL433_ACT_WINDOW_POLLS) ----
#if OOK_MODULATION
      bool gdoActive = false;
      {
        const uint32_t edgesNow = _edgeCount;
        uint32_t newEdges = edgesNow - _actLastEdges;
        _actLastEdges = edgesNow;
        if (newEdges > 4095) {  // keeps newEdges << 16 inside int32 below
          newEdges = 4095;
        }
        _actSum = _actSum - _actRing[_actPos] + newEdges;
        _actRing[_actPos] = (uint16_t)newEdges;
        _actPos = (uint8_t)((_actPos + 1) % RTL433_ACT_WINDOW_POLLS);
        // Always adapting, also during a capture: a source that keeps
        // toggling GDO0 closes the gate within ~1 s instead of being captured
        // without end; a weak remote press stays above it for ~1 s.
        // Q16: one edge per poll moves it by 65536/2048 = 32, so even a quiet
        // channel's occasional edge registers (Q8 rounded such steps to 0).
        const int32_t target = (int32_t)(newEdges << 16);
        _actBaselineQ16 = (uint32_t)((int32_t)_actBaselineQ16 +
                                     (target - (int32_t)_actBaselineQ16) / (int32_t)RTL433_ACT_BASELINE_POLLS);
        const uint32_t baselineWindow =
            (uint32_t)(((uint64_t)_actBaselineQ16 * RTL433_ACT_WINDOW_POLLS) >> 16);
        uint32_t threshold = baselineWindow * RTL433_ACT_BASELINE_FACTOR + 4;
        if (threshold < RTL433_ACT_MIN_EDGES) {
          threshold = RTL433_ACT_MIN_EDGES;
        }
        gdoActive = _actSum >= threshold;
      }
#else
      const bool gdoActive = false;
#endif
      const bool rssiHigh = currentRssi > rssiThreshold;

      // ---- signal segmentation ----
      if (receiveMode && _trainFull) {
        // Capture buffer full (PD_MAX_PULSES): end it here, like rtl_433's
        // forced end of package. A signal that is still present simply
        // starts the next capture on the next tick.
        signalEnd = micros();
        finishCapture();
      } else if (rssiHigh || gdoActive) // A signal is present (RSSI, or GDO0 activity on OOK)
      {
        if (!receiveMode) {
          startCapture();
#if OOK_MODULATION
          if (!rssiHigh) {
            _actTriggerTotal = _actTriggerTotal + 1;
          }
#endif
        }
        signalEnd = micros();
        // Track the capture's peak: startCapture() set signalRssi to the
        // first sample, which is often still on the rising edge. It is
        // published as the signal's RSSI and used by the FSK noise filter.
        if (currentRssi > signalRssi) {
          signalRssi = currentRssi;
        }
      }
#if defined(RF_SX1276) || defined(RF_SX1278)
      // If we received a signal but had a minor drop in strength keep the
      // receiver running for an additional 150,000
      else if (micros() - signalEnd < MINIMUM_SIGNAL_LENGTH)
#elif OOK_MODULATION
      // CC1101 OOK: the carrier is off in every gap, so RSSI polls keep
      // landing below the threshold mid-signal. Ride out dropouts shorter
      // than RTL433_OOK_DROPOUT_US from the very start. Upstream only did so
      // once the capture was 30 ms old, so a single poll in an early gap (or
      // in a sync gap, e.g. EV1527's 31T) ended the capture and it was
      // discarded as too short - ch2 logged "ignored 278" against 15 kept.
      else if (micros() - signalEnd < RTL433_OOK_DROPOUT_US)
#else
      // If we received a signal but had a minor drop in strength keep the
      // receiver running for an additional 40,000
      else if (micros() - signalEnd < MINIMUM_SIGNAL_LENGTH && micros() - signalStart > 30000)
      // else if (micros() - signalEnd < PD_MAX_GAP_MS)
#endif
      {
        // skip over signal drop outs
      } else if (receiveMode) // Complete reception of a signal
      {
        finishCapture();
      }
      if (receiveMode) {
        _capPolls++;
        if (currentRssi > rssiThreshold) {
          _capHighs++;
          const unsigned long nowUs = micros();
#if OOK_MODULATION
          if (!_capHadHigh || nowUs - _capLastHigh >= (unsigned long)RTL433_OOK_DROPOUT_US) {
            _capRunStart = nowUs;
          }
#else
          if (!_capHadHigh) {
            _capRunStart = nowUs;
          }
#endif
          _capHadHigh = true;
          _capLastHigh = nowUs;
          if (nowUs - _capRunStart > _capLongestRun) {
            _capLongestRun = nowUs - _capRunStart;
          }
        }
      }
    } else {
      wasEnabled = false;
    }
    // One RSSI poll every RTL433_RSSI_POLL_TICKS (2 ms): polling every tick
    // put the SPI edges into the OOK radios as a 1 kHz noise comb - see
    // src/rf_trace.h. /api/rf-debug can change it at run time.
    vTaskDelay(::g_rfPollTicks ? ::g_rfPollTicks : 1);
  }
}

/**
 * @brief Client callback to receive decoded signals
 * 
 * @param callback 
 * @param messageBuffer 
 * @param bufferSize 
 */
rtl_433_ESPCallBack _callback; // TODO: Use global object
char* _messageBuffer;
int _bufferSize;

void rtl_433_ESP::setCallback(rtl_433_ESPCallBack callback, char* messageBuffer,
                              int bufferSize) {
  // logprintfLn(LOG_DEBUG, "rtl_433_ESP::setCallback location: %p", callback);
  _callback = callback;
  _messageBuffer = messageBuffer;
  _bufferSize = bufferSize;
  _setCallback(callback, messageBuffer, bufferSize);
}

void rtl_433_ESP::setRawPulsesCallback(rtl_433_raw_pulse_cb callback) {
  _setRawPulsesCallback(callback);
}

void rtl_433_ESP::setSignalDoneCallback(rtl_433_signal_done_cb callback) {
  _setSignalDoneCallback(callback);
}

bool rtl_433_ESP::receiving() {
  return _enabledReceiver;
}

/**
 * @brief Set delta applied to average RSSI level for determining start and end of signal
 * 
 * @param newRssi 
 */
void rtl_433_ESP::setRSSIThreshold(int newRssi) {
  rssiThresholdDelta = newRssi;
#ifndef AUTORSSITHRESHOLD
  logprintfLn(LOG_INFO, "RSSI Threshold not available: %d", rssiThresholdDelta);
#else
  logprintfLn(LOG_INFO, "Setting RSSI Threshold Delta to: %d",
              rssiThresholdDelta);
#endif
}

/**
 * @brief set OOK Threshold
 * 
 */
#if defined(RF_SX1276) || defined(RF_SX1278)
void rtl_433_ESP::setOOKThreshold(int newOokThreshold) {
  OokFixedThreshold = newOokThreshold;
#  ifdef REGOOKFIX_DEBUG
  logprintfLn(LOG_INFO, "Setting setOokFixedOrFloorThreshold to: %d",
              OokFixedThreshold);
#  endif

  int state = radio.setOokFixedOrFloorThreshold(OokFixedThreshold);
  RADIOLIB_STATE(state, "setOokFixedThreshold");
}
#endif

/**
 * @brief This does not work
 * 
 * @param debug 
 */
void rtl_433_ESP::setDebug(int debug) {
  rtlVerbose = debug;
  logprintfLn(LOG_INFO, "Setting rtl_433 debug to: %d", rtlVerbose);
}

/**
 * @brief Send RTL_433_ESP status to serial port and client. Also send to serial port transceiver status.
 * 
 * @param status 
 */
void rtl_433_ESP::getStatus() {
  alogprintfLn(LOG_INFO, " ");
  logprintf(LOG_INFO, "Status Message: Gap length: %lu",
            elapsedMicrosOrZero(signalStart, gapStart));
  alogprintf(LOG_INFO, ", Modulation: %s", ookModulation ? "OOK" : "FSK");
  alogprintf(LOG_INFO, ", Signal RSSI: %d", signalRssi);
  alogprintf(LOG_INFO, ", train: %d", _actualPulseTrain);
  alogprintf(LOG_INFO, ", messageCount: %d", messageCount);
  alogprintf(LOG_INFO, ", totalSignals: %d", totalSignals);
  alogprintf(LOG_INFO, ", signalRatio: %d", signalRatio);
  alogprintf(LOG_INFO, ", ignoredSignals: %d", ignoredSignals);
  alogprintf(LOG_INFO, ", unparsedSignals: %d", unparsedSignals);
  alogprintf(LOG_INFO, ", _enabledReceiver: %d", _enabledReceiver);
  alogprintf(LOG_INFO, ", receiveMode: %d", receiveMode);
  alogprintf(LOG_INFO, ", currentRssi: %d", currentRssi);
  alogprintf(LOG_INFO, ", rssiThreshold: %d", rssiThreshold);
  alogprintf(LOG_INFO, ", StackHWM: %d", uxTaskGetStackHighWaterMark(NULL));
  alogprintf(LOG_INFO, ", RTL_HWM: %d", uxTaskGetStackHighWaterMark(rtl_433_ReceiverHandle));
  alogprintf(LOG_INFO, ", DCD_HWM: %d", uxTaskGetStackHighWaterMark(rtl_433_DecoderHandle));
  alogprintfLn(LOG_INFO, ", pulses: %d", _nrpulses);

  data_t* data;

  /* clang-format off */
  data = data_make(
                "model",          "", DATA_STRING,  "status",
                "protocol",       "", DATA_STRING,  "rtl_433_ESP status message",
                "modulation",     "", DATA_STRING,  ookModulation ? "OOK" : "FSK",
                "RTLRssi",        "", DATA_INT,     currentRssi,
                "RTLAVGRssi",     "", DATA_INT,     averageRssi,
                "RTLRssiThresh",  "", DATA_INT,     rssiThreshold,
                "signalRssi",     "", DATA_INT,     signalRssi,

#ifdef ZradioSX127x
               "RTLOOKThresh",    "", DATA_INT,     OokFixedThreshold,
#endif

                "train",          "", DATA_INT, _actualPulseTrain,
                "RTLCnt",         "", DATA_INT, messageCount,
                "totalSignals",   "", DATA_INT, totalSignals,
                "signalRatio",    "", DATA_INT, signalRatio,
                "ignoredSignals", "", DATA_INT, ignoredSignals,
                "unparsedSignals", "", DATA_INT, unparsedSignals,
                "StackHWM",       "", DATA_INT, uxTaskGetStackHighWaterMark(NULL),
                "RTL_HWM",        "", DATA_INT, uxTaskGetStackHighWaterMark(rtl_433_ReceiverHandle),
                "DCD_HWM",        "", DATA_INT, uxTaskGetStackHighWaterMark(rtl_433_DecoderHandle),
                "freeMem",        "", DATA_INT, ESP.getFreeHeap(),
                "_enabledReceiver", "", DATA_INT, _enabledReceiver,
                "receiveMode",    "", DATA_INT, receiveMode,
                NULL);
#ifdef RF_MODULE_INIT_STATUS
  getModuleStatus();
#endif

  data_print_jsons(data, _messageBuffer, _bufferSize);
  (_callback)(_messageBuffer);
  data_free(data);
}

/****************************************************************
 *FUNCTION NAME:RSSI Level - Replacement RSSI function for the one in RadioLib
 *that doesn't work in OOK async mode for a FUNCTION     :Calculating the RSSI
 *Level INPUT        :none OUTPUT       :none
 ****************************************************************/
int rtl_433_ESP::_getRSSI(void) {
  int rssi;
#ifdef RF_CC1101
  rssi = radio.getRSSI();
#elif RADIOLIB_VERSION_MAJOR >= 6
  rssi = radio.getRSSI(true, true);
#else
  rssi = radio.getRSSI(true);
#endif
  return rssi;
}

/**
 * Send to serial output current transceiver status
 *
 */
void rtl_433_ESP::getModuleStatus() {
#ifdef RF_CC1101
  alogprintfLn(LOG_INFO, "----- CC1101 Status -----");
  alogprintfLn(LOG_INFO, "CC1101_MDMCFG1: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_MDMCFG1));
  alogprintfLn(LOG_INFO, "CC1101_MDMCFG2: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_MDMCFG2));
  alogprintfLn(LOG_INFO, "CC1101_MDMCFG3: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_MDMCFG3));
  alogprintfLn(LOG_INFO, "CC1101_MDMCFG4: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_MDMCFG4));
  alogprintfLn(LOG_INFO, "-------------------------");
  alogprintfLn(LOG_INFO, "CC1101_DEVIATN: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_DEVIATN));
  alogprintfLn(LOG_INFO, "CC1101_AGCCTRL0: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_AGCCTRL0));
  alogprintfLn(LOG_INFO, "CC1101_AGCCTRL1: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_AGCCTRL1));
  alogprintfLn(LOG_INFO, "CC1101_AGCCTRL2: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_AGCCTRL2));
  alogprintfLn(LOG_INFO, "-------------------------");
  alogprintfLn(LOG_INFO, "CC1101_IOCFG0: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_IOCFG0));
  alogprintfLn(LOG_INFO, "CC1101_IOCFG1: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_IOCFG1));
  alogprintfLn(LOG_INFO, "CC1101_IOCFG2: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_IOCFG2));
  alogprintfLn(LOG_INFO, "-------------------------");
  alogprintfLn(LOG_INFO, "CC1101_FIFOTHR: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_FIFOTHR));
  alogprintfLn(LOG_INFO, "CC1101_SYNC0: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_SYNC0));
  alogprintfLn(LOG_INFO, "CC1101_SYNC1: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_SYNC1));
  alogprintfLn(LOG_INFO, "-------------------------");
  alogprintfLn(LOG_INFO, "CC1101_PKTLEN: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_PKTLEN));
  alogprintfLn(LOG_INFO, "CC1101_PKTCTRL0: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_PKTCTRL0));
  alogprintfLn(LOG_INFO, "CC1101_PKTCTRL1: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_PKTCTRL1));
  alogprintfLn(LOG_INFO, "-------------------------");
  alogprintfLn(LOG_INFO, "CC1101_ADDR: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_ADDR));
  alogprintfLn(LOG_INFO, "CC1101_CHANNR: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_CHANNR));
  alogprintfLn(LOG_INFO, "CC1101_FSCTRL0: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_FSCTRL0));
  alogprintfLn(LOG_INFO, "CC1101_FSCTRL1: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_FSCTRL1));
  alogprintfLn(LOG_INFO, "-------------------------");
  alogprintfLn(LOG_INFO, "CC1101_FREQ0: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_FREQ0));
  alogprintfLn(LOG_INFO, "CC1101_FREQ1: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_FREQ1));
  alogprintfLn(LOG_INFO, "CC1101_FREQ2: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_FREQ2));
  alogprintfLn(LOG_INFO, "-------------------------");
  alogprintfLn(LOG_INFO, "CC1101_MCSM0: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_MCSM0));
  alogprintfLn(LOG_INFO, "CC1101_MCSM1: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_MCSM1));
  alogprintfLn(LOG_INFO, "CC1101_MCSM2: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_MCSM2));
  alogprintfLn(LOG_INFO, "-------------------------");
  alogprintfLn(LOG_INFO, "CC1101_FOCCFG: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_FOCCFG));

  alogprintfLn(LOG_INFO, "CC1101_BSCFG: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_BSCFG));
  alogprintfLn(LOG_INFO, "CC1101_WOREVT0: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_WOREVT0));
  alogprintfLn(LOG_INFO, "CC1101_WOREVT1: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_WOREVT1));
  alogprintfLn(LOG_INFO, "CC1101_WORCTRL: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_WORCTRL));
  alogprintfLn(LOG_INFO, "CC1101_FREND0: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_FREND0));
  alogprintfLn(LOG_INFO, "CC1101_FREND1: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_FREND1));
  alogprintfLn(LOG_INFO, "-------------------------");
  alogprintfLn(LOG_INFO, "CC1101_FSCAL0: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_FSCAL0));
  alogprintfLn(LOG_INFO, "CC1101_FSCAL1: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_FSCAL1));
  alogprintfLn(LOG_INFO, "CC1101_FSCAL2: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_FSCAL2));
  alogprintfLn(LOG_INFO, "CC1101_FSCAL3: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_FSCAL3));
  alogprintfLn(LOG_INFO, "-------------------------");
  alogprintfLn(LOG_INFO, "CC1101_RCCTRL0: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_RCCTRL0));
  alogprintfLn(LOG_INFO, "CC1101_RCCTRL1: 0x%.2x",
               radio.SPIreadRegister(RADIOLIB_CC1101_REG_RCCTRL1));
  alogprintfLn(LOG_INFO, "-------------------------");
  alogprintfLn(LOG_INFO, "CC1101_PARTNUM: 0x%.2x",
               radio.SPIgetRegValue(RADIOLIB_CC1101_REG_PARTNUM));
  alogprintfLn(LOG_INFO, "CC1101_VERSION: 0x%.2x",
               radio.SPIgetRegValue(RADIOLIB_CC1101_REG_VERSION));
  alogprintfLn(LOG_INFO, "CC1101_MARCSTATE: 0x%.2x",
               radio.SPIgetRegValue(RADIOLIB_CC1101_REG_MARCSTATE));
  alogprintfLn(LOG_INFO, "CC1101_PKTSTATUS: 0x%.2x",
               radio.SPIgetRegValue(RADIOLIB_CC1101_REG_PKTSTATUS));
  alogprintfLn(LOG_INFO, "CC1101_RXBYTES: 0x%.2x",
               radio.SPIgetRegValue(RADIOLIB_CC1101_REG_RXBYTES));

  alogprintfLn(LOG_INFO, "----- CC1101 Status -----");
#endif
#if defined(RF_SX1276) || defined(RF_SX1278)

  alogprintfLn(LOG_INFO, "----- SX127x Status -----");

  OokFixedThreshold = _mod->SPIreadRegister(RADIOLIB_SX127X_REG_OOK_FIX);

  alogprintfLn(LOG_INFO, "RegOpMode: 0x%.2x",
               _mod->SPIreadRegister(RADIOLIB_SX127X_REG_OP_MODE));
  alogprintfLn(LOG_INFO, "RegPacketConfig1: 0x%.2x",
               _mod->SPIreadRegister(RADIOLIB_SX127X_REG_PACKET_CONFIG_1));
  alogprintfLn(LOG_INFO, "RegPacketConfig2: 0x%.2x",
               _mod->SPIreadRegister(RADIOLIB_SX127X_REG_PACKET_CONFIG_2));
  alogprintfLn(LOG_INFO, "RegBitrateMsb: 0x%.2x",
               _mod->SPIreadRegister(RADIOLIB_SX127X_REG_BITRATE_MSB));
  alogprintfLn(LOG_INFO, "RegBitrateLsb: 0x%.2x",
               _mod->SPIreadRegister(RADIOLIB_SX127X_REG_BITRATE_LSB));
  alogprintfLn(LOG_INFO, "RegRxBw: 0x%.2x",
               _mod->SPIreadRegister(RADIOLIB_SX127X_REG_RX_BW));
  alogprintfLn(LOG_INFO, "RegAfcBw: 0x%.2x",
               _mod->SPIreadRegister(RADIOLIB_SX127X_REG_AFC_BW));
                if (ookModulation) {
  alogprintfLn(LOG_INFO, "-------------------------");
  alogprintfLn(LOG_INFO, "RegOokPeak: 0x%.2x",
               _mod->SPIreadRegister(RADIOLIB_SX127X_REG_OOK_PEAK));
  alogprintfLn(LOG_INFO, "RegOokFix: 0x%.2x", OokFixedThreshold);
  alogprintfLn(LOG_INFO, "RegOokAvg: 0x%.2x",
               _mod->SPIreadRegister(RADIOLIB_SX127X_REG_OOK_AVG));
                }
  alogprintfLn(LOG_INFO, "-------------------------");
  alogprintfLn(LOG_INFO, "RegLna: 0x%.2x",
               _mod->SPIreadRegister(RADIOLIB_SX127X_REG_LNA));
  alogprintfLn(LOG_INFO, "RegRxConfig: 0x%.2x",
               _mod->SPIreadRegister(RADIOLIB_SX127X_REG_RX_CONFIG));
  alogprintfLn(LOG_INFO, "RegRssiConfig: 0x%.2x",
               _mod->SPIreadRegister(RADIOLIB_SX127X_REG_RSSI_CONFIG));

  alogprintfLn(LOG_INFO, "-------------------------");
  alogprintfLn(LOG_INFO, "RegDioMapping1: 0x%.2x",
               _mod->SPIreadRegister(RADIOLIB_SX127X_REG_DIO_MAPPING_1));

 if (!ookModulation) {
  alogprintfLn(LOG_INFO, "----------- FSK --------------");
  alogprintfLn(LOG_INFO, "FDEV_MSB: 0x%.2x",
               _mod->SPIreadRegister(RADIOLIB_SX127X_REG_FDEV_MSB));
  alogprintfLn(LOG_INFO, "FDEV_LSB: 0x%.2x",
               _mod->SPIreadRegister(RADIOLIB_SX127X_REG_FDEV_LSB));
 }
  alogprintfLn(LOG_INFO, "----- SX127x Status -----");

#endif
}

/**
 * Functions used only during testing
 *
 */
#if defined(setBitrate) || defined(setFreqDev) || defined(setRxBW)
int16_t rtl_433_ESP::setFrequencyDeviation(float value) {
  return radio.setFrequencyDeviation(value);
}

int16_t rtl_433_ESP::receiveDirect() {
#if defined(RF_SX1276) || defined(RF_SX1278)
  return radio.receiveDirect();
#else
  return radio.receiveDirectAsync();
#endif
}

int16_t rtl_433_ESP::setBitRate(float value) {
  return radio.setBitRate(value);
}

int16_t rtl_433_ESP::setRxBandwidth(float value) {
  return radio.setRxBandwidth(value);
}
#endif
