#pragma once

// Signal hub: turns every signal a channel captures into one record.
//
// Per signal, a channel's decoder task (src/channel*.cpp, via main.cpp's
// message callback and the library's signal-done callback) reports first
// each decoded message (signalHubDecodedMessage), then the end of the signal
// with its raw pulse train (signalHubSignalDone). The hub then
//   - stores the record in an in-memory ring buffer (PSRAM) for the live web
//     page (signalHubSummariesJson / signalHubSignalJson), and
//   - queues one JSON line per signal for the card's folder signals and one JSON line
//     per decoded message for decoded (segap_store_line).
// Record format: see docs in signal_hub.cpp (kept identical for the SD files
// and the web API).

#include <stddef.h>
#include <stdint.h>

// Live state of one channel's receiver, read on demand by the web UI.
struct ChannelLive {
  bool receiving;  // receiver armed (radio configured and in RX)
  int noiseDbm;    // running average RSSI (noise floor), dBm
  int thresholdDbm;  // current signal-detection threshold, dBm
};

// Called once per channel from chN_setup(), before its radio starts.
// `liveFn` returns that channel's ChannelLive; it is called from the web
// server task.
void signalHubSetChannel(int ch, float freqMhz, bool ook, ChannelLive (*liveFn)());

// Call once from setup() before the radios start (allocates the ring buffer
// in PSRAM, reads/increments the boot counter in NVS).
void signalHubBegin();
uint32_t signalHubBootNumber();

// ---- producer side: channel decoder tasks (one task per channel) ----------

// One decoded rtl_433 message (JSON object text) of the signal currently
// being decoded on channel `ch`. Not called for "undecoded signal" notes.
void signalHubDecodedMessage(int ch, const char* json);

// End of one signal on channel `ch`: raw pulse train (microseconds), signal
// RSSI, the number of decoder events, and - as taken by the receiver task
// when it handed the capture over (i.e. at reception, not decode time) - the
// wall clock (0 = not set yet), uptime, noise floor and detection threshold.
void signalHubSignalDone(int ch, const int* pulseUs, const int* gapUs, unsigned numPulses,
                         unsigned long durationUs, int rssiDbm, int events, long long captureEpochMs,
                         unsigned long captureUptimeMs, int noiseDbm, int thresholdDbm);

// ---- consumer side: web server task ---------------------------------------

// JSON {"last_id":N,"boot":B,"truncated":bool,"signals":[summary,...]} with
// the ring-buffer records whose id > sinceId, oldest first; at most `limit`
// (the newest ones if more exist; "truncated" then true). Summaries carry
// everything except the pulse/gap arrays. Returns a malloc'd (PSRAM) buffer
// the caller must free(); nullptr if out of memory.
char* signalHubSummariesJson(uint32_t sinceId, uint32_t limit, size_t* outLen);

// Full record (summary fields + "pulse_us" and "gap_us" arrays) for one id,
// as JSON; nullptr if that id is no longer (or not yet) in the ring buffer.
// Caller must free().
char* signalHubSignalJson(uint32_t id, size_t* outLen);

struct SignalHubStats {
  uint32_t lastId;            // id of the newest record (0 = none yet)
  uint32_t captured;          // signals since boot
  uint32_t decodedSignals;    // signals with >= 1 decoded message
  uint32_t decodedMessages;   // decoded messages since boot
  uint32_t ringCount;         // records currently held for the web UI
  uint32_t ringCapacity;
  uint32_t droppedRecords;    // records lost to out-of-memory
  uint32_t perChannelCaptured[5];  // index 1..4
  uint32_t perChannelDecoded[5];   // signals with >= 1 decode, index 1..4
};
void signalHubGetStats(SignalHubStats* out);

// Static description and live state of channel `ch` (1..4); false if the
// channel never registered.
bool signalHubChannelInfo(int ch, float* freqMhz, bool* ook, ChannelLive* live);
