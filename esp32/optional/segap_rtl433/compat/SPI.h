// The part of Arduino's SPIClass that the four CC1101s on one bus need, on ESP-IDF's spi_master. One task at a time holds the bus
// between beginTransaction() and endTransaction(); chip select is the caller's.
#pragma once
#include "Arduino.h"
#include "driver/spi_master.h"

#define MSBFIRST 1
#define SPI_MODE0 0

struct SPISettings {
  uint32_t hz;
  SPISettings(uint32_t clock, int, int) : hz(clock) {}
};

class SPIClass {
 public:
  explicit SPIClass(spi_host_device_t host) : host_(host) {}
  bool begin(int sck, int miso, int mosi);
  void beginTransaction(const SPISettings& settings);
  void endTransaction();
  uint8_t transfer(uint8_t out);
  void transferBytes(const uint8_t* out, uint8_t* in, size_t n);

 private:
  spi_host_device_t host_;
  spi_device_handle_t device_ = nullptr;
  SemaphoreHandle_t lock_ = nullptr;
  uint32_t hz_ = 1000000;
};
