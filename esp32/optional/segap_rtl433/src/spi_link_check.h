#pragma once

#include <stdint.h>

// Which radios are used (bit 0 = channel 1 ... bit 3 = channel 4); call before
// spiLinkSurvey(). The survey puts the others into power-down (< 1 uA) and
// leaves them alone: selecting one would wake it up.
void spiLinkSetEnabled(uint8_t mask);

// Boot-time SPI link survey of the four CC1101s on the shared bus.
//
// Breadboard wiring (long jumpers, one bus fanned out to four modules) can
// corrupt a fraction of SPI transfers; RadioLib then fails begin() with
// RADIOLIB_ERR_SPI_WRITE_FAILED (-16) or the health checks read garbage.
// The survey resets every module and, for each SPI clock x pad drive
// strength, does ID reads and write/read-back pairs on harmless scratch
// registers, first with the modules' GDO0 power-on clocks running, then with
// GDO0 held static. It prints the error table, then applies the setting with
// the fewest errors (sharedSpiHz() + drive strength of SCK/MOSI/CS) for the
// radios. Takes a few seconds.
//
// Call after sharedSPI().begin() and deselectAllChips(), before any channel's
// setup (nothing else may use the bus meanwhile).
void spiLinkSurvey();

// Re-apply the chosen pad drive strength to SCK/MOSI/CS (cheap; call after
// anything that may have reconfigured those pads).
void spiLinkApplyDrive();
