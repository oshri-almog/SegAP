#include "signal_hub.h"

#include <Arduino.h>
#include <esp_heap_caps.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#include "nvs.h"
#include "rtl433_log.h"
#include "segap/core.h"
#include "segap/gps.h"
#include "segap/net.h"
#include "segap/store.h"

// Record format (identical in signals/*.jsonl on the card, GET /rtl433/api/signal and, minus
// the two arrays, GET /rtl433/api/signals):
//   {"id":17,"boot":3,"ts":"2026-10-05T12:34:56.789Z"|null,"epoch_ms":N,
//    "uptime_ms":N,"ch":2,"freq_mhz":433.92,"mod":"OOK","rssi_dbm":-40,
//    "gps":{"fix":true,"lat":32.0853123,"lon":34.7818456,"alt_m":35.2,"sats":9,
//           "hdop":0.95,"speed_kmh":0.4,"course_deg":123.4,"age_ms":412},
//    "noise_dbm":-87,"threshold_dbm":-78,"duration_us":327991,"pulses":129,
//    "decoded":1,"models":["..."],"data":[{decoded message},...],
//    "pulse_us":[...],"gap_us":[...]}
// Each record is formatted once, when the signal ends, and kept as text: the
// SD line, the web detail view and the web summary (the text up to
// ',"pulse_us"' plus '}') all come from that one buffer.
// "gps" is the GPS fix that was current when the signal was RECEIVED (the
// receiver task's capture uptime, not decode time); its forms - null without
// a GPS, "fix":false while searching or with the last known position - are
// made by formatPosition() below. Decoded-message lines in
// decoded/ carry the same "gps" value as their signal.

namespace {

constexpr int kChannels = 4;
constexpr uint32_t kRingCapacity = 500;
// Ring memory cap: one signal of PD_MAX_PULSES (1200) pulses is ~15 KB of
// text, so 500 of those would be 7.5 MB; keep the hub well inside PSRAM.
constexpr size_t kRingMaxBytes = 6u * 1024u * 1024u;
// Decoded messages kept per signal; more are still counted.
constexpr int kMaxMessagesPerSignal = 8;
constexpr size_t kModelLen = 48;

struct Record {
  uint32_t id;
  size_t len;         // strlen(json)
  size_t summaryLen;  // offset of ',"pulse_us"' in json
  char json[];        // full record text, NUL-terminated
};

struct ChannelEntry {
  bool registered;
  float freqMhz;
  bool ook;
  ChannelLive (*liveFn)();
};

struct Pending {
  char* messages[kMaxMessagesPerSignal];
  int count;
  int extra;  // messages beyond kMaxMessagesPerSignal or lost to OOM
};

ChannelEntry g_channels[kChannels + 1];
// Per channel, touched only by that channel's decoder task.
Pending g_pending[kChannels + 1];

// Guards the ring and the statistics below. Held only for id assignment,
// insertion and copying text out - never while formatting a record.
SemaphoreHandle_t g_lock = nullptr;
Record* g_ring[kRingCapacity];
uint32_t g_ringHead = 0;  // index of the oldest record
uint32_t g_ringCount = 0;
size_t g_ringBytes = 0;
uint32_t g_lastId = 0;
uint32_t g_boot = 0;

uint32_t g_captured = 0;
uint32_t g_decodedSignals = 0;
uint32_t g_decodedMessages = 0;
uint32_t g_droppedRecords = 0;
uint32_t g_chCaptured[kChannels + 1];
uint32_t g_chDecoded[kChannels + 1];

// Runs in SegAP's flash task: this one's stack is in PSRAM.
esp_err_t countStart(void*) {
  nvs_handle_t h;
  const esp_err_t e = nvs_open("rtl433", NVS_READWRITE, &h);
  if (e != ESP_OK) return e;
  nvs_get_u32(h, "boot", &g_boot);
  g_boot++;
  nvs_set_u32(h, "boot", g_boot);
  nvs_commit(h);
  nvs_close(h);
  return ESP_OK;
}

// "2027-01-01T12:34:56.789Z", or "" while the clock isn't set.
void formatIso(int64_t ms, char* out, size_t size) {
  out[0] = '\0';
  if (ms <= 0) return;
  const time_t s = (time_t)(ms / 1000);
  struct tm t;
  gmtime_r(&s, &t);
  const size_t n = strftime(out, size, "%Y-%m-%dT%H:%M:%S", &t);
  snprintf(out + n, size - n, ".%03dZ", (int)(ms % 1000));
}

// SegAP's position (the GPS receiver's, a HaLow board's or the set one), with its age at the moment the signal came in.
void formatPosition(uint32_t captureUptimeMs, char* out, size_t size) {
  segap_location_t p;
  if (!segap_location(&p)) {
    strlcpy(out, "null", size);
    return;
  }
  const int32_t age = (int32_t)(captureUptimeMs - (uint32_t)(millis() - p.age_ms));
  int n = snprintf(out, size, "{\"fix\":%s,\"lat\":%.7f,\"lon\":%.7f", p.live ? "true" : "false", p.lat, p.lon);
  if (p.has_alt) n += snprintf(out + n, size - n, ",\"alt_m\":%.1f", (double)p.alt_m);
  if (p.sats) n += snprintf(out + n, size - n, ",\"sats\":%d,\"hdop\":%.2f", p.sats, (double)p.hdop);
  if (!strcmp(p.source, "gps")) n += snprintf(out + n, size - n, ",\"speed_kmh\":%.1f", (double)p.speed_kmh);
  if (p.has_course) n += snprintf(out + n, size - n, ",\"course_deg\":%.1f", (double)p.course_deg);
  snprintf(out + n, size - n, ",\"age_ms\":%ld,\"source\":\"%s\"}", (long)age, p.source);
}

void* psAlloc(size_t size) {
  void* p = heap_caps_malloc(size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  return p != nullptr ? p : malloc(size);
}

void* psRealloc(void* old, size_t size) {
  void* p = heap_caps_realloc(old, size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  return p != nullptr ? p : realloc(old, size);
}

// Growable text buffer in PSRAM; `ok` turns false on the first failed
// allocation and every later append is ignored.
struct Text {
  char* p = nullptr;
  size_t len = 0;
  size_t cap = 0;
  bool ok = true;

  explicit Text(size_t initial) {
    p = static_cast<char*>(psAlloc(initial));
    if (p == nullptr) {
      ok = false;
      return;
    }
    cap = initial;
    p[0] = '\0';
  }

  bool reserve(size_t extra) {
    if (!ok) {
      return false;
    }
    if (len + extra + 1 <= cap) {
      return true;
    }
    size_t newCap = cap * 2;
    while (newCap < len + extra + 1) {
      newCap *= 2;
    }
    char* q = static_cast<char*>(psRealloc(p, newCap));
    if (q == nullptr) {
      ok = false;
      return false;
    }
    p = q;
    cap = newCap;
    return true;
  }

  void add(const char* s, size_t n) {
    if (!reserve(n)) {
      return;
    }
    memcpy(p + len, s, n);
    len += n;
    p[len] = '\0';
  }

  void add(const char* s) { add(s, strlen(s)); }

  void addf(const char* fmt, ...) {
    if (!ok) {
      return;
    }
    char small[128];
    va_list ap;
    va_start(ap, fmt);
    const int n = vsnprintf(small, sizeof(small), fmt, ap);
    va_end(ap);
    if (n < 0) {
      return;
    }
    if ((size_t)n < sizeof(small)) {
      add(small, (size_t)n);
      return;
    }
    if (!reserve((size_t)n)) {
      return;
    }
    va_start(ap, fmt);
    vsnprintf(p + len, (size_t)n + 1, fmt, ap);
    va_end(ap);
    len += (size_t)n;
  }

  // Integer without printf: a 1200-pulse signal needs 2400 of these.
  void addInt(long v) {
    char buf[24];
    char* e = buf + sizeof(buf);
    char* s = e;
    const bool neg = v < 0;
    unsigned long u = neg ? 0UL - (unsigned long)v : (unsigned long)v;
    do {
      *--s = (char)('0' + u % 10);
      u /= 10;
    } while (u != 0);
    if (neg) {
      *--s = '-';
    }
    add(s, (size_t)(e - s));
  }

  // JSON string literal with escapes.
  void addJsonString(const char* s, size_t n) {
    add("\"", 1);
    for (size_t i = 0; i < n; i++) {
      const unsigned char c = (unsigned char)s[i];
      if (c == '"' || c == '\\') {
        const char esc[2] = {'\\', (char)c};
        add(esc, 2);
      } else if (c < 0x20) {
        addf("\\u%04x", c);
      } else {
        add(&s[i], 1);
      }
    }
    add("\"", 1);
  }

  void release() {
    free(p);
    p = nullptr;
  }
};

// The value of the top-level "model" key of an rtl_433 JSON message (which
// prints `"model" : "X"`); empty if absent.
size_t extractModel(const char* json, char* out, size_t outLen) {
  out[0] = '\0';
  const char* k = strstr(json, "\"model\"");
  if (k == nullptr) {
    return 0;
  }
  const char* s = k + 7;
  while (*s == ' ' || *s == '\t') {
    s++;
  }
  if (*s != ':') {
    return 0;
  }
  s++;
  while (*s == ' ' || *s == '\t') {
    s++;
  }
  if (*s != '"') {
    return 0;
  }
  s++;
  size_t n = 0;
  while (*s != '\0' && *s != '"' && n + 1 < outLen) {
    if (*s == '\\' && s[1] != '\0') {
      s++;
    }
    out[n++] = *s++;
  }
  out[n] = '\0';
  return n;
}

// rtl_433 messages are JSON objects; one cut short by the message buffer
// would break the whole JSON line, so anything that does not look like an
// object is stored as a string instead.
void addMessage(Text& t, const char* msg) {
  const size_t n = strlen(msg);
  size_t a = 0;
  size_t b = n;
  while (a < b && (msg[a] == ' ' || msg[a] == '\n' || msg[a] == '\r')) {
    a++;
  }
  while (b > a && (msg[b - 1] == ' ' || msg[b - 1] == '\n' || msg[b - 1] == '\r')) {
    b--;
  }
  if (b > a + 1 && msg[a] == '{' && msg[b - 1] == '}') {
    t.add(msg + a, b - a);
  } else {
    t.add("{\"unparsable_message\":");
    t.addJsonString(msg, n);
    t.add("}");
  }
}

// Everything after "id":N up to and including "gps" (starts with ',').
void addCommonFields(Text& t, int64_t epochMs, uint32_t uptimeMs, int ch, float freqMhz, bool ook,
                     int rssi, const char* gpsJson) {
  char iso[32];
  formatIso(epochMs, iso, sizeof(iso));
  t.add(",\"boot\":");
  t.addInt((long)g_boot);
  t.add(",\"ts\":");
  if (iso[0] != '\0') {
    t.addJsonString(iso, strlen(iso));
  } else {
    t.add("null");
  }
  t.addf(",\"epoch_ms\":%lld,\"uptime_ms\":%lu,\"ch\":%d,\"freq_mhz\":%.2f,\"mod\":\"%s\",\"rssi_dbm\":%d",
         (long long)(epochMs > 0 ? epochMs : 0), (unsigned long)uptimeMs, ch, (double)freqMhz,
         ook ? "OOK" : "FSK", rssi);
  t.add(",\"gps\":");
  t.add(gpsJson[0] != '\0' ? gpsJson : "null");
}

void freePending(Pending& p) {
  for (int i = 0; i < p.count; i++) {
    free(p.messages[i]);
    p.messages[i] = nullptr;
  }
  p.count = 0;
  p.extra = 0;
}

// Append to the ring (g_lock held), evicting the oldest records while over
// the count or byte cap.
void ringPush(Record* r) {
  while (g_ringCount > 0 && (g_ringCount >= kRingCapacity || g_ringBytes + r->len > kRingMaxBytes)) {
    Record* old = g_ring[g_ringHead];
    g_ringBytes -= old->len;
    free(old);
    g_ring[g_ringHead] = nullptr;
    g_ringHead = (g_ringHead + 1) % kRingCapacity;
    g_ringCount--;
  }
  g_ring[(g_ringHead + g_ringCount) % kRingCapacity] = r;
  g_ringCount++;
  g_ringBytes += r->len;
}

}  // namespace

void signalHubSetChannel(int ch, float freqMhz, bool ook, ChannelLive (*liveFn)()) {
  if (ch < 1 || ch > kChannels) {
    return;
  }
  g_channels[ch].freqMhz = freqMhz;
  g_channels[ch].ook = ook;
  g_channels[ch].liveFn = liveFn;
  g_channels[ch].registered = true;
}

void signalHubBegin() {
  if (g_lock == nullptr) {
    g_lock = xSemaphoreCreateMutex();
  }
  segap_flash_run(countStart, nullptr);
}

uint32_t signalHubBootNumber() {
  return g_boot;
}

void signalHubDecodedMessage(int ch, const char* json) {
  if (ch < 1 || ch > kChannels || json == nullptr) {
    return;
  }
  // Runs inside rtl_433's demod lock (shared by all channels): copy and go.
  Pending& p = g_pending[ch];
  if (p.count >= kMaxMessagesPerSignal) {
    p.extra++;
    return;
  }
  const size_t n = strlen(json);
  char* copy = static_cast<char*>(psAlloc(n + 1));
  if (copy == nullptr) {
    p.extra++;
    return;
  }
  memcpy(copy, json, n + 1);
  p.messages[p.count++] = copy;
}

void signalHubSignalDone(int ch, const int* pulseUs, const int* gapUs, unsigned numPulses,
                         unsigned long durationUs, int rssiDbm, int events, long long captureEpochMs,
                         unsigned long captureUptimeMs, int noiseDbm, int thresholdDbm) {
  (void)events;
  if (ch < 1 || ch > kChannels || g_lock == nullptr) {
    return;
  }
  Pending& pending = g_pending[ch];
  const ChannelEntry& info = g_channels[ch];
  // Reception time, not "now": decoding can run hundreds of ms later (queue,
  // the demod lock shared by all channels, console output of raw dumps).
  const int64_t epochMs = captureEpochMs > 0 ? (int64_t)captureEpochMs : 0;
  const uint32_t uptimeMs = (uint32_t)captureUptimeMs;
  const int decodedCount = pending.count + pending.extra;
  char gps[256];
  formatPosition(uptimeMs, gps, sizeof(gps));

  // Distinct model names, in order of appearance.
  char models[kMaxMessagesPerSignal][kModelLen];
  int modelCount = 0;
  for (int i = 0; i < pending.count; i++) {
    char m[kModelLen];
    if (extractModel(pending.messages[i], m, sizeof(m)) == 0) {
      continue;
    }
    bool seen = false;
    for (int j = 0; j < modelCount && !seen; j++) {
      seen = strcmp(models[j], m) == 0;
    }
    if (!seen) {
      memcpy(models[modelCount++], m, sizeof(m));
    }
  }

  // The record minus its leading {"id":N - formatted without the lock.
  Text body(1024 + (size_t)numPulses * 14);
  addCommonFields(body, epochMs, uptimeMs, ch, info.freqMhz, info.ook, rssiDbm, gps);
  body.add(",\"noise_dbm\":");
  body.addInt(noiseDbm);
  body.add(",\"threshold_dbm\":");
  body.addInt(thresholdDbm);
  body.add(",\"duration_us\":");
  body.addInt((long)durationUs);
  body.add(",\"pulses\":");
  body.addInt((long)numPulses);
  body.add(",\"decoded\":");
  body.addInt(decodedCount);
  body.add(",\"models\":[");
  for (int j = 0; j < modelCount; j++) {
    if (j > 0) {
      body.add(",");
    }
    body.addJsonString(models[j], strlen(models[j]));
  }
  body.add("],\"data\":[");
  for (int i = 0; i < pending.count; i++) {
    if (i > 0) {
      body.add(",");
    }
    addMessage(body, pending.messages[i]);
  }
  body.add("]");
  const size_t bodySummaryLen = body.len;
  body.add(",\"pulse_us\":[");
  for (unsigned i = 0; i < numPulses; i++) {
    if (i > 0) {
      body.add(",", 1);
    }
    body.addInt(pulseUs[i]);
  }
  body.add("],\"gap_us\":[");
  for (unsigned i = 0; i < numPulses; i++) {
    if (i > 0) {
      body.add(",", 1);
    }
    body.addInt(gapUs[i]);
  }
  body.add("]}");

  xSemaphoreTake(g_lock, portMAX_DELAY);
  // Id assignment and insertion under one lock hold keep the ring sorted by
  // id, so a web client polling "since=N" never misses a record that got a
  // lower id but was inserted later.
  const uint32_t id = ++g_lastId;
  g_captured++;
  g_chCaptured[ch]++;
  if (decodedCount > 0) {
    g_decodedSignals++;
    g_chDecoded[ch]++;
    g_decodedMessages += (uint32_t)decodedCount;
  }
  Record* rec = nullptr;
  if (body.ok) {
    char head[24];
    const int headLen = snprintf(head, sizeof(head), "{\"id\":%lu", (unsigned long)id);
    rec = static_cast<Record*>(psAlloc(sizeof(Record) + (size_t)headLen + body.len + 1));
    if (rec != nullptr) {
      rec->id = id;
      rec->len = (size_t)headLen + body.len;
      rec->summaryLen = (size_t)headLen + bodySummaryLen;
      memcpy(rec->json, head, (size_t)headLen);
      memcpy(rec->json + headLen, body.p, body.len + 1);
      ringPush(rec);
    }
  }
  if (rec == nullptr) {
    g_droppedRecords++;
  }
  xSemaphoreGive(g_lock);
  if (body.ok) {  // not under the lock, and not from the ring: another channel may push this record out of it
    Text line(32 + body.len);
    line.add("{\"id\":");
    line.addInt((long)id);
    line.add(body.p, body.len);
    if (line.ok) segap_store_line("signals", line.p);
    line.release();
  }
  body.release();

  for (int i = 0; i < pending.count; i++) {
    Text d(512 + strlen(pending.messages[i]));
    d.add("{\"id\":");
    d.addInt((long)id);
    addCommonFields(d, epochMs, uptimeMs, ch, info.freqMhz, info.ook, rssiDbm, gps);
    d.add(",\"data\":");
    addMessage(d, pending.messages[i]);
    d.add("}");
    if (d.ok) {
      segap_store_line("decoded", d.p);
    }
    d.release();
  }
  freePending(pending);
}

char* signalHubSummariesJson(uint32_t sinceId, uint32_t limit, size_t* outLen) {
  if (g_lock == nullptr) {
    return nullptr;
  }
  if (limit == 0) {
    limit = 1;
  }
  xSemaphoreTake(g_lock, portMAX_DELAY);
  // Records newer than sinceId, then only the newest `limit` of them.
  uint32_t first = g_ringCount;
  for (uint32_t i = 0; i < g_ringCount; i++) {
    if (g_ring[(g_ringHead + i) % kRingCapacity]->id > sinceId) {
      first = i;
      break;
    }
  }
  uint32_t n = g_ringCount - first;
  const bool truncated = n > limit;
  if (truncated) {
    first += n - limit;
    n = limit;
  }
  size_t need = 128;
  for (uint32_t i = 0; i < n; i++) {
    need += g_ring[(g_ringHead + first + i) % kRingCapacity]->summaryLen + 2;
  }
  Text t(need);
  t.addf("{\"last_id\":%lu,\"boot\":%lu,\"truncated\":%s,\"signals\":[", (unsigned long)g_lastId,
         (unsigned long)g_boot, truncated ? "true" : "false");
  for (uint32_t i = 0; i < n; i++) {
    const Record* r = g_ring[(g_ringHead + first + i) % kRingCapacity];
    if (i > 0) {
      t.add(",", 1);
    }
    t.add(r->json, r->summaryLen);
    t.add("}", 1);
  }
  t.add("]}");
  xSemaphoreGive(g_lock);
  if (!t.ok) {
    t.release();
    return nullptr;
  }
  if (outLen != nullptr) {
    *outLen = t.len;
  }
  return t.p;
}

char* signalHubSignalJson(uint32_t id, size_t* outLen) {
  if (g_lock == nullptr) {
    return nullptr;
  }
  char* out = nullptr;
  xSemaphoreTake(g_lock, portMAX_DELAY);
  for (uint32_t i = 0; i < g_ringCount; i++) {
    const Record* r = g_ring[(g_ringHead + i) % kRingCapacity];
    if (r->id == id) {
      out = static_cast<char*>(psAlloc(r->len + 1));
      if (out != nullptr) {
        memcpy(out, r->json, r->len + 1);
        if (outLen != nullptr) {
          *outLen = r->len;
        }
      }
      break;
    }
  }
  xSemaphoreGive(g_lock);
  return out;
}

void signalHubGetStats(SignalHubStats* out) {
  if (out == nullptr) {
    return;
  }
  memset(out, 0, sizeof(*out));
  out->ringCapacity = kRingCapacity;
  if (g_lock == nullptr) {
    return;
  }
  xSemaphoreTake(g_lock, portMAX_DELAY);
  out->lastId = g_lastId;
  out->captured = g_captured;
  out->decodedSignals = g_decodedSignals;
  out->decodedMessages = g_decodedMessages;
  out->ringCount = g_ringCount;
  out->droppedRecords = g_droppedRecords;
  for (int ch = 1; ch <= kChannels; ch++) {
    out->perChannelCaptured[ch] = g_chCaptured[ch];
    out->perChannelDecoded[ch] = g_chDecoded[ch];
  }
  xSemaphoreGive(g_lock);
}

bool signalHubChannelInfo(int ch, float* freqMhz, bool* ook, ChannelLive* live) {
  if (ch < 1 || ch > kChannels || !g_channels[ch].registered) {
    return false;
  }
  if (freqMhz != nullptr) {
    *freqMhz = g_channels[ch].freqMhz;
  }
  if (ook != nullptr) {
    *ook = g_channels[ch].ook;
  }
  if (live != nullptr) {
    *live = g_channels[ch].liveFn != nullptr ? g_channels[ch].liveFn() : ChannelLive{false, 0, 0};
  }
  return true;
}
