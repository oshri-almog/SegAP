#pragma once

// The one place the RF wiring is defined: main.cpp and every channel*.cpp take
// their pins from here, so a re-wire is a single edit.
//
// Before trusting these numbers on a new board, check each GPIO against THAT
// board's pinout. On Espressif's ESP32-P4 Function EV board and the boards
// that copy its reference design (an on-board Ethernet PHY), GPIO 28, 29, 30,
// 49 and 50 are the RMII Ethernet pins — 50 even carries the PHY's 50 MHz
// reference clock — and GPIO 26/27 are the second USB PHY's D-/D+. Using them
// here is only safe on a board where they reach a header with nothing else
// attached. main.cpp's pin preflight refuses to drive a CS/SCK/MOSI line that
// something else is already driving (see checkRfPins()).

// Shared SPI bus, wired in parallel to all 4 CC1101 modules.
#define SHARED_SPI_SCK  4
#define SHARED_SPI_MISO 5
#define SHARED_SPI_MOSI 49

// Per channel: chip select, GDO0 (asynchronous demodulated data -> ISR) and
// GDO2 (passed to RadioLib's Module, which never configures or reads it in
// receive mode; main.cpp keeps it a plain input — the wire is optional).
#define CH1_CS   50 // OOK 315.00
#define CH1_GDO0 3
#define CH1_GDO2 2

#define CH2_CS   28 // OOK 433.92
#define CH2_GDO0 29
#define CH2_GDO2 30

#define CH3_CS   20 // FSK 433.92
#define CH3_GDO0 21
#define CH3_GDO2 22

#define CH4_CS   23 // FSK 315.00
#define CH4_GDO0 26
#define CH4_GDO2 27

// GPS: Seeed L76K GNSS module for XIAO on J7/J8 of the carrier PCB (rev 3,
// hardware/carrier_pcb/README.md "GPS"). NMEA over UART, 9600 baud by default.
#define GPS_UART_RX 51  // P4 RX <- GPS TXD (P4 header pin 2)
#define GPS_UART_TX 52  // P4 TX -> GPS RXD (P4 header pin 1)
// Active-low RESET, behind a Schottky diode and a pull-up on the module: the
// P4 can only pull it low. Left as an input except for a reset pulse.
#define GPS_RESET   31  // P4 header pin 4
