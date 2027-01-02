#include "rf_trace.h"

#include <atomic>

#include "esp_heap_caps.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

volatile bool g_rfTraceOn = false;
volatile uint8_t g_rfPollTicks = RTL433_RSSI_POLL_TICKS;
volatile uint64_t g_rfSkipRssiGpioMask = 0;
volatile bool g_rfLogIgnored = false;
RfTune g_rfTune[5] = {{0, 0, 0, -1, 0}, {0, 0, 0, -1, 0}, {0, 0, 0, -1, 0}, {0, 0, 0, -1, 0}, {0, 0, 0, -1, 0}};

namespace {
constexpr size_t kCapacity = 400000;  // 3.2 MB of PSRAM, ~5 s of a busy board
RfTraceRecord* s_buf = nullptr;
std::atomic<uint32_t> s_next{0};
}  // namespace

void rfTraceEvent(uint8_t gpio, uint8_t kind, uint32_t tUs) {
  // Lock-free: the ISRs (core 1) and receiver tasks (core 0) only claim slots.
  const uint32_t i = s_next.fetch_add(1, std::memory_order_relaxed);
  RfTraceRecord* buf = s_buf;
  if (buf != nullptr && i < kCapacity) {
    buf[i].t_us = tUs;
    buf[i].gpio = gpio;
    buf[i].kind = kind;
    buf[i].pad = 0;
  }
}

RfTraceRecord* rfTraceRun(uint32_t ms, size_t* count) {
  *count = 0;
  if (g_rfTraceOn) {
    return nullptr;
  }
  RfTraceRecord* buf = static_cast<RfTraceRecord*>(
      heap_caps_malloc(kCapacity * sizeof(RfTraceRecord), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (buf == nullptr) {
    return nullptr;
  }
  s_next.store(0, std::memory_order_relaxed);
  s_buf = buf;
  g_rfTraceOn = true;
  vTaskDelay(pdMS_TO_TICKS(ms));
  g_rfTraceOn = false;
  vTaskDelay(pdMS_TO_TICKS(5));  // let in-flight hooks finish their write
  s_buf = nullptr;
  const uint32_t n = s_next.load(std::memory_order_relaxed);
  *count = n < kCapacity ? n : kCapacity;
  return buf;
}
