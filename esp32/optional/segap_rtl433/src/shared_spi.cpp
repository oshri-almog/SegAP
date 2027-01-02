#include "shared_spi.h"

SPIClass& sharedSPI() {
  static SPIClass instance(SPI2_HOST);  // SPI3 is the SD card's (segap_store)
  return instance;
}

// Read on every RadioLib transaction from the receiver tasks (core 0) and
// loop() (core 1); written once, from setup(), before those exist.
static std::atomic<uint32_t> sharedHz{2000000};

uint32_t sharedSpiHz() {
  return sharedHz.load(std::memory_order_relaxed);
}

void setSharedSpiHz(uint32_t hz) {
  sharedHz.store(hz, std::memory_order_relaxed);
}
