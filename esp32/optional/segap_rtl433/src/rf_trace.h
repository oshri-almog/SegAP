#pragma once

// RF timing diagnostics (POST /api/rf-debug, see ota.cpp): a short trace of
// every GDO0 edge on the four radios and of every RSSI poll (an SPI read),
// with microsecond timestamps, and a runtime knob for how often the receiver
// tasks poll RSSI. Built to find the source of a 1 kHz comb in the OOK noise.
// Off by default: when no trace runs, the hooks cost one volatile read.

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

enum RfTraceKind {
  RF_TRACE_GDO0_LOW = 0,   // GDO0 read low in its ISR
  RF_TRACE_GDO0_HIGH = 1,  // GDO0 read high in its ISR
  RF_TRACE_POLL_START = 2, // receiver task starts the RSSI SPI read
  RF_TRACE_POLL_END = 3,   // ... and finished it
};

// 8 bytes per event, little-endian, as the endpoint returns them.
typedef struct {
  uint32_t t_us;  // micros()
  uint8_t gpio;   // the channel's GDO0 GPIO (ch1 3, ch2 29, ch3 21, ch4 26)
  uint8_t kind;   // RfTraceKind
  uint16_t pad;
} RfTraceRecord;

extern volatile bool g_rfTraceOn;
// Ticks (1 ms) between RSSI polls in each receiver task. Default 2: polling
// every 1 ms made the OOK radios hear the SPI edges as a 1 kHz comb of noise
// pulses on GDO0 (ch2 ~130-200/s); every 2 ms the comb disappears (~48/s, and
// ~17/s with the weakest SPI pad drive). /api/rf-debug can change it at run
// time for diagnostics.
#ifndef RTL433_RSSI_POLL_TICKS
#  define RTL433_RSSI_POLL_TICKS 2
#endif
extern volatile uint8_t g_rfPollTicks;
// Bit n set: the channel whose GDO0 is GPIO n skips its RSSI SPI read (keeps
// the last value) - diagnostics only, it blinds that channel's segmentation.
extern volatile uint64_t g_rfSkipRssiGpioMask;
// Print why OOK captures are ignored (at most every 2 s per channel). Off by
// default - noisy channels discard dozens of fragments a minute.
extern volatile bool g_rfLogIgnored;

// Run-time radio tuning per channel (index = channel 1..4; 0 unused), set by
// /api/rf-debug (src/ota.cpp). Writers set the wanted fields and then bump
// `generation`; the channel's receiver task notices the new generation and
// re-initializes its radio through the normal path (configureRadio()), which
// reports what it actually set in the applied* fields. 0 (-1 for agcctrl2)
// means the built-in default. Not stored: a restart returns to the defaults.
typedef struct {
  volatile uint32_t generation;
  volatile int16_t rxBwKhz;        // CC1101 RX filter; nearest of 58..812 kHz
  volatile int8_t ookBoundaryDb;   // OOK decision boundary 4, 8, 12 or 16 dB (AGCCTRL0)
  volatile int16_t agcctrl2;       // raw AGCCTRL2 value (OOK)
  volatile int16_t freqOffsetKhz;  // added to the channel's frequency
  // Filled in by the channel once it re-initialized with `appliedGeneration`.
  volatile uint32_t appliedGeneration;
  volatile int16_t appliedRxBwKhz;
  volatile int8_t appliedOokBoundaryDb;  // 0 for FSK channels
  volatile uint8_t appliedAgcctrl2;
  volatile uint8_t appliedMdmcfg4;
  volatile uint32_t appliedFreqKhz;
} RfTune;
extern RfTune g_rfTune[5];

// Called from the GDO0 ISRs and the receiver tasks while g_rfTraceOn.
void rfTraceEvent(uint8_t gpio, uint8_t kind, uint32_t tUs);

#ifdef __cplusplus
}

// Records for `ms` milliseconds into a PSRAM buffer; returns it (caller
// frees with heap_caps_free) and the record count, or nullptr.
RfTraceRecord* rfTraceRun(uint32_t ms, size_t* count);
#endif
