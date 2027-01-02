// RadioLib's way to the hardware, for modules on the shared bus. The clock is asked for at each transfer: the check of the wiring
// (spi_link_check.cpp) may lower it.
#pragma once
#include <RadioLib.h>
#include "SPI.h"

class SharedBusHalBase : public RadioLibHal {
 public:
  SharedBusHalBase(SPIClass& bus) : RadioLibHal(INPUT, OUTPUT, LOW, HIGH, RISING, FALLING), spi(&bus) {}
  void pinMode(uint32_t pin, uint32_t mode) override { if (pin != RADIOLIB_NC) ::pinMode(pin, mode); }
  void digitalWrite(uint32_t pin, uint32_t value) override { if (pin != RADIOLIB_NC) ::digitalWrite(pin, value); }
  uint32_t digitalRead(uint32_t pin) override { return pin == RADIOLIB_NC ? 0 : ::digitalRead(pin); }
  void attachInterrupt(uint32_t, void (*)(void), uint32_t) override {}  // the library attaches its own
  void detachInterrupt(uint32_t) override {}
  void delay(RadioLibTime_t ms) override { ::delay(ms); }
  void delayMicroseconds(RadioLibTime_t us) override { ::delayMicroseconds(us); }
  RadioLibTime_t millis() override { return ::millis(); }
  RadioLibTime_t micros() override { return ::micros(); }
  long pulseIn(uint32_t, uint32_t, RadioLibTime_t) override { return 0; }
  void spiBegin() override {}
  void spiTransfer(uint8_t* out, size_t len, uint8_t* in) override { spi->transferBytes(out, in, len); }
  void spiEndTransaction() override { spi->endTransaction(); }
  void spiEnd() override {}
  void yield() override { taskYIELD(); }

 protected:
  SPIClass* spi;
};
