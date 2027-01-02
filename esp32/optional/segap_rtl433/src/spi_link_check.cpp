#include "spi_link_check.h"

#include <Arduino.h>
#include <SPI.h>
#include <driver/gpio.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>

#include "pins.h"
#include "rtl433_log.h"
#include "shared_spi.h"

namespace {

constexpr int kModules = 4;
const uint8_t kCs[kModules] = {CH1_CS, CH2_CS, CH3_CS, CH4_CS};
const uint8_t kDrivenPins[] = {SHARED_SPI_SCK, SHARED_SPI_MOSI, CH1_CS, CH2_CS, CH3_CS, CH4_CS};

// CC1101 SPI header byte: bit 7 = read, bit 6 = burst. Addresses 0x30-0x3D
// read with the burst bit set are the read-only status registers; without it
// they are command strobes - with the read bit too (0xB0-0xBD), so one
// flipped bit 6 turns an ID read into a strobe (0xF1 -> 0xB1 = SFSTXON).
// That is why every test starts from a verified IDLE chip (prepareModule())
// and is checked afterwards (moduleIdle()).
constexpr uint8_t kReadSingle = 0x80;
constexpr uint8_t kReadStatusReg = 0xC0;
constexpr uint8_t kRegIocfg2 = 0x00;
constexpr uint8_t kRegIocfg1 = 0x01;
constexpr uint8_t kRegIocfg0 = 0x02;
constexpr uint8_t kRegPartnum = 0x30;
constexpr uint8_t kRegVersion = 0x31;
constexpr uint8_t kRegMarcstate = 0x35;
constexpr uint8_t kStrobeSres = 0x30;
constexpr uint8_t kStrobeSidle = 0x36;
constexpr uint8_t kStrobeSpwd = 0x39;
constexpr uint8_t kStrobeSfrx = 0x3A;
constexpr uint8_t kStrobeSftx = 0x3B;
constexpr uint8_t kStrobeSnop = 0x3D;
constexpr uint8_t kMarcIdle = 0x01;
// Plain 8-bit configuration registers without side effects in IDLE (SYNC1,
// SYNC0, PKTLEN, ADDR); every channel's begin() resets the chip afterwards.
const uint8_t kScratchRegs[] = {0x04, 0x05, 0x06, 0x09};
constexpr uint8_t kGdoClock = 0x3F;      // CLK_XOSC/192: GDO0's power-on default, a 135 kHz clock
constexpr uint8_t kGdoLow = 0x2F;        // static low
constexpr uint8_t kGdoHigh = 0x6F;       // static high (static low, inverted)
constexpr uint8_t kGdoHighZ = 0x2E;
constexpr uint8_t kIocfg1Default = 0x2E; // GDO1 = SO high-Z while deselected (anything else fights the shared MISO)
constexpr uint8_t kIocfg2Default = 0x29; // GDO2 = CHIP_RDYn

constexpr int kIdReads = 64;  // per module and setting
constexpr int kWrites = 64;   // write + read-back pairs per module and setting
constexpr int kTransfers = kIdReads + 2 * kWrites;
constexpr int kConfirmRuns = 8;     // per GDO0 state, for the best candidates
constexpr int kConfirmCandidates = 4;  // see tieBreak(): reaches drive 1 at 1 MHz

const uint32_t kHz[] = {4000000, 2000000, 1000000, 500000, 250000, 100000};
constexpr int kNumHz = sizeof(kHz) / sizeof(kHz[0]);
constexpr int kNumDrive = 4;  // GPIO_DRIVE_CAP_0 (weakest) .. _3; the ESP-IDF default is 2
constexpr int kPhases = 2;    // 0: GDO0 clocks running, 1: GDO0 static
const uint8_t kPhaseGdo[kPhases] = {kGdoClock, kGdoLow};

// Resets, reference reads, state checks and IOCFG0 writes run at a slow,
// moderate setting: the one most likely to work on a marginal bus.
constexpr uint32_t kSafeHz = 250000;
constexpr int kSafeDrive = 1;

struct Errors {
  uint16_t id;         // VERSION/PARTNUM read wrong
  uint16_t status;     // chip status byte (clocked out during the header) wrong
  uint16_t write;      // register still wrong on a second read: the write was corrupted
  uint16_t readBack;   // first read-back wrong, second one right: the read was corrupted
  uint16_t disturbed;  // chip left IDLE / IOCFG0 changed during the test: a corrupted header hit a strobe or register
  uint32_t total() const { return (uint32_t)id + status + write + readBack + disturbed; }
  void add(const Errors& o) {
    id += o.id;
    status += o.status;
    write += o.write;
    readBack += o.readBack;
    disturbed += o.disturbed;
  }
};

struct Reference {
  bool ok;
  uint8_t version;
  uint8_t partnum;
  uint8_t readStatus;
  uint8_t writeStatus;
};

uint32_t g_hz = kSafeHz;
uint8_t g_enabled = 0x0F;
bool moduleOn(int m) { return (g_enabled >> m) & 1; }
int g_chosenDrive = GPIO_DRIVE_CAP_DEFAULT;
Reference g_ref[kModules];
Errors g_err[kPhases][kNumDrive][kNumHz][kModules];
uint16_t g_resets[kModules];  // recoveries from a disturbed chip state

uint8_t transfer2(uint8_t cs, uint8_t header, uint8_t data, uint8_t* status) {
  SPIClass& spi = sharedSPI();
  spi.beginTransaction(SPISettings(g_hz, MSBFIRST, SPI_MODE0));
  digitalWrite(cs, LOW);
  const uint8_t st = spi.transfer(header);
  const uint8_t value = spi.transfer(data);
  digitalWrite(cs, HIGH);
  spi.endTransaction();
  if (status != nullptr) {
    *status = st;
  }
  return value;
}

// Single-byte command strobe; returns the status byte.
uint8_t strobe(uint8_t cs, uint8_t command) {
  SPIClass& spi = sharedSPI();
  spi.beginTransaction(SPISettings(g_hz, MSBFIRST, SPI_MODE0));
  digitalWrite(cs, LOW);
  const uint8_t st = spi.transfer(command);
  digitalWrite(cs, HIGH);
  spi.endTransaction();
  return st;
}

// SRES that also works on a chip that a corrupted strobe put to sleep: after
// CS goes low, wait for SO (MISO) low = crystal running before clocking.
void resetChip(int m) {
  const uint8_t cs = kCs[m];
  SPIClass& spi = sharedSPI();
  spi.beginTransaction(SPISettings(g_hz, MSBFIRST, SPI_MODE0));
  digitalWrite(cs, LOW);
  const unsigned long t0 = micros();
  while (digitalRead(SHARED_SPI_MISO) && micros() - t0 < 2000) {
  }
  spi.transfer(kStrobeSres);
  digitalWrite(cs, HIGH);
  spi.endTransaction();
}

void setDrive(int drive) {
  for (uint8_t pin : kDrivenPins) {
    gpio_set_drive_capability((gpio_num_t)pin, (gpio_drive_cap_t)drive);
  }
}

void useSetting(uint32_t hz, int drive) {
  g_hz = hz;
  setDrive(drive);
}

void useSafeSetting() {
  useSetting(kSafeHz, kSafeDrive);
}

// Reset (also wakes a chip that slept through a restart of the board), all
// outputs high-Z, then power-down as soon as CS goes high.
void powerDownDisabled() {
  useSafeSetting();
  for (int m = 0; m < kModules; m++) {
    if (moduleOn(m)) {
      continue;
    }
    resetChip(m);
    delay(5);
    transfer2(kCs[m], kRegIocfg0, kGdoHighZ, nullptr);
    transfer2(kCs[m], kRegIocfg2, kGdoHighZ, nullptr);
    strobe(kCs[m], kStrobeSidle);
    delayMicroseconds(100);
    strobe(kCs[m], kStrobeSpwd);
    rtl433_log(5, "[radio] ch%d is switched off in the settings: its CC1101 is in power-down", m + 1);
  }
}

// Reset every module (also ones left out of the survey), then check that
// each one is IDLE with GDO1/SO back at high-Z, and hold GDO0 static.
void resetAllModules(const char* when) {
  useSafeSetting();
  for (int m = 0; m < kModules; m++) {
    if (moduleOn(m)) resetChip(m);
  }
  delay(5);  // SRES: crystal restart and register reset (~150 us)
  for (int m = 0; m < kModules; m++) {
    if (!moduleOn(m)) continue;
    const uint8_t cs = kCs[m];
    const uint8_t marc = transfer2(cs, kReadStatusReg | kRegMarcstate, 0, nullptr) & 0x1F;
    const uint8_t iocfg1 = transfer2(cs, kReadSingle | kRegIocfg1, 0, nullptr);
    transfer2(cs, kRegIocfg0, kGdoLow, nullptr);
    if (marc != kMarcIdle || iocfg1 != kIocfg1Default) {
      printf("[spi-check] ch%d %s: MARCSTATE 0x%02x, IOCFG1 0x%02x after reset (expected 0x%02x / 0x%02x)\n",
             m + 1, when, marc, iocfg1, kMarcIdle, kIocfg1Default);
    }
  }
}

// Most frequent result of n (<= 16) calls of read(); *agree = its count.
template <typename F>
uint8_t majority(F read, int n, int* agree) {
  uint8_t values[16];
  for (int i = 0; i < n; i++) {
    values[i] = read();
  }
  int bestCount = 0;
  uint8_t best = 0;
  for (int i = 0; i < n; i++) {
    int count = 0;
    for (int j = 0; j < n; j++) {
      count += values[j] == values[i] ? 1 : 0;
    }
    if (count > bestCount) {
      bestCount = count;
      best = values[i];
    }
  }
  *agree = bestCount;
  return best;
}

// At the safe setting, right after SRES: what this module answers when the
// link works. Requires 7 of 9 identical answers for each value.
bool learnReference(int m) {
  const uint8_t cs = kCs[m];
  constexpr int n = 9;
  constexpr int need = 7;
  int agreeVersion, agreePartnum, agreeReadStatus, agreeWriteStatus;
  Reference& ref = g_ref[m];
  ref.version = majority([&] { return transfer2(cs, kReadStatusReg | kRegVersion, 0, nullptr); }, n, &agreeVersion);
  ref.partnum = majority([&] { return transfer2(cs, kReadStatusReg | kRegPartnum, 0, nullptr); }, n, &agreePartnum);
  ref.readStatus = majority([&] { return strobe(cs, kReadSingle | kStrobeSnop); }, n, &agreeReadStatus);
  ref.writeStatus = majority([&] { return strobe(cs, kStrobeSnop); }, n, &agreeWriteStatus);
  // An absent/unpowered module reads 0x00 (MISO pull-down), a floating one 0xFF.
  ref.ok = agreeVersion >= need && agreePartnum >= need && agreeReadStatus >= need &&
           agreeWriteStatus >= need && ref.version != 0x00 && ref.version != 0xFF;
  printf("[spi-check] ch%d: VERSION 0x%02x PARTNUM 0x%02x, status bytes 0x%02x (read) 0x%02x (write) - "
         "%d/%d/%d/%d of %d reads agree%s\n",
         m + 1, ref.version, ref.partnum, ref.readStatus, ref.writeStatus, agreeVersion, agreePartnum,
         agreeReadStatus, agreeWriteStatus, n,
         ref.ok ? "" : " -> NOT answering reliably even at 250 kHz: left out of the survey");
  return ref.ok;
}

// At the safe setting: is the module still IDLE (status byte as learned),
// GDO0 configured as `gdo` and GDO1/GDO2 at their reset values? A corrupted
// header can hit any register; IOCFG1 matters most, because with GDO1
// enabled this chip drives the shared MISO while deselected and garbles
// every other module's reads. Read twice, so one torn read does not count.
bool moduleIdle(int m, uint8_t gdo) {
  const uint8_t cs = kCs[m];
  for (int attempt = 0; attempt < 2; attempt++) {
    if (strobe(cs, kReadSingle | kStrobeSnop) == g_ref[m].readStatus &&
        transfer2(cs, kReadSingle | kRegIocfg0, 0, nullptr) == gdo &&
        transfer2(cs, kReadSingle | kRegIocfg1, 0, nullptr) == kIocfg1Default &&
        transfer2(cs, kReadSingle | kRegIocfg2, 0, nullptr) == kIocfg2Default) {
      return true;
    }
  }
  return false;
}

// At the safe setting: IDLE, FIFOs flushed, GDO0 = `gdo`; reset the chip if
// it is not in that state afterwards.
void prepareModule(int m, uint8_t gdo) {
  const uint8_t cs = kCs[m];
  strobe(cs, kStrobeSidle);
  delayMicroseconds(100);
  strobe(cs, kStrobeSfrx);
  strobe(cs, kStrobeSftx);
  if (transfer2(cs, kReadSingle | kRegIocfg0, 0, nullptr) != gdo) {
    transfer2(cs, kRegIocfg0, gdo, nullptr);
  }
  if (!moduleIdle(m, gdo)) {
    g_resets[m]++;
    resetChip(m);
    delay(5);
    transfer2(cs, kRegIocfg0, gdo, nullptr);
  }
}

Errors runTest(int m, uint32_t seed) {
  Errors e = {};
  const uint8_t cs = kCs[m];
  const Reference& ref = g_ref[m];
  for (int i = 0; i < kIdReads; i++) {
    const bool versionTurn = (i & 1) == 0;
    uint8_t st;
    const uint8_t v = transfer2(cs, kReadStatusReg | (versionTurn ? kRegVersion : kRegPartnum), 0, &st);
    if (v != (versionTurn ? ref.version : ref.partnum)) {
      e.id++;
    }
    if (st != ref.readStatus) {
      e.status++;
    }
  }
  static const uint8_t kPatterns[] = {0x00, 0xFF, 0x55, 0xAA};
  uint32_t lcg = seed;
  for (int i = 0; i < kWrites; i++) {
    const uint8_t reg = kScratchRegs[i % 4];
    uint8_t value;
    if (i < 4) {
      value = kPatterns[i];
    } else {
      lcg = lcg * 1103515245u + 12345u;
      value = (uint8_t)(lcg >> 16);
    }
    uint8_t st;
    transfer2(cs, reg, value, &st);
    if (st != ref.writeStatus) {
      e.status++;
    }
    const uint8_t back = transfer2(cs, kReadSingle | reg, 0, &st);
    if (st != ref.readStatus) {
      e.status++;
    }
    if (back != value) {
      const uint8_t again = transfer2(cs, kReadSingle | reg, 0, nullptr);
      if (again == value) {
        e.readBack++;
      } else {
        e.write++;
      }
    }
  }
  return e;
}

// One module, one setting, one GDO0 state: start from a verified IDLE chip
// (safe setting), test at the setting, then check the chip was not knocked
// out of IDLE by a corrupted header.
Errors measure(int m, uint32_t hz, int drive, int phase, uint32_t seed) {
  useSafeSetting();
  prepareModule(m, kPhaseGdo[phase]);
  useSetting(hz, drive);
  Errors e = runTest(m, seed);
  useSafeSetting();
  if (!moduleIdle(m, kPhaseGdo[phase])) {
    e.disturbed++;
    // Repair it now, not at its next test: a chip left with GDO1 enabled
    // would spoil the other modules' results in the meantime.
    prepareModule(m, kPhaseGdo[phase]);
  }
  return e;
}

// GDO0 of every module to `gdo` before a phase; modules left out of the
// survey too (unchecked), so no 135 kHz clock keeps running on the bus.
void setGdo0All(uint8_t gdo) {
  useSafeSetting();
  for (int m = 0; m < kModules; m++) {
    if (moduleOn(m)) transfer2(kCs[m], kRegIocfg0, gdo, nullptr);
  }
}

// Lower is better when two settings have the same error count: prefer the
// weakest pad drive, then a clock near 1 MHz. The OOK radios hear the SPI
// edges while they are polled (a 1 kHz comb of noise pulses on GDO0, 2026-12:
// ch2 ~130-200 pulses/s at drive 1, ~45 at drive 0, ~540 at drive 3; the
// clock rate hardly mattered). Drive weighs 1.5 per step, so the ranking runs
// drive 0 at 1 MHz, 2 MHz and 500 kHz, then drive 1 at 1 MHz - which the
// confirmation below (kConfirmCandidates = 4) still reaches if drive 0 is
// marginal on this bus.
float tieBreak(int drive, int hzIndex) {
  return (float)drive * 1.5f + fabsf(log2f((float)kHz[hzIndex] / 1000000.0f));
}

uint32_t settingTotal(int drive, int h) {
  uint32_t total = 0;
  for (int phase = 0; phase < kPhases; phase++) {
    for (int m = 0; m < kModules; m++) {
      if (g_ref[m].ok) {
        total += g_err[phase][drive][h][m].total();
      }
    }
  }
  return total;
}

void printBreakdown(const char* label, int drive, int h, const Errors* perModule) {
  printf("[spi-check] %s (%lu kHz, drive %d), errors id/status/write/read-back/disturbed:", label,
         (unsigned long)(kHz[h] / 1000), drive);
  for (int m = 0; m < kModules; m++) {
    if (!g_ref[m].ok) {
      printf(" | ch%d --", m + 1);
      continue;
    }
    const Errors& e = perModule[m];
    printf(" | ch%d %u/%u/%u/%u/%u", m + 1, e.id, e.status, e.write, e.readBack, e.disturbed);
  }
  printf("\n");
}

// ---- wiring map --------------------------------------------------------
// Drives each module output (GDO0, GDO1/SO, GDO2) high in turn, everything
// else high-Z, and looks at which board pins follow. The pin verdict needs
// only writes, so it holds even on a link too corrupt to read back from; the
// register read-backs and chip-state values printed next to a failure are
// SPI reads and only as good as the link. Finds GDO wires on the wrong pin
// or on MISO, a CS line that selects another channel's module, and an SO
// that never reaches MISO.

const uint8_t kSensePins[] = {SHARED_SPI_MISO, CH1_GDO0, CH1_GDO2, CH2_GDO0, CH2_GDO2,
                              CH3_GDO0, CH3_GDO2, CH4_GDO0, CH4_GDO2};
const char* const kSenseNames[] = {"MISO", "ch1 GDO0", "ch1 GDO2", "ch2 GDO0", "ch2 GDO2",
                                   "ch3 GDO0", "ch3 GDO2", "ch4 GDO0", "ch4 GDO2"};
constexpr int kNumSense = sizeof(kSensePins) / sizeof(kSensePins[0]);
const uint8_t kOutputReg[3] = {kRegIocfg0, kRegIocfg1, kRegIocfg2};
const char* const kOutputName[3] = {"GDO0", "GDO1/SO", "GDO2"};
constexpr int kSenseSamples = 64;

// Index into kSensePins where module m's output o should appear.
int expectedSense(int m, int o) {
  return o == 1 ? 0 : 1 + 2 * m + (o == 0 ? 0 : 1);
}

int senseHighs(uint8_t pin) {
  int highs = 0;
  for (int i = 0; i < kSenseSamples; i++) {
    highs += gpio_get_level((gpio_num_t)pin) ? 1 : 0;
    delayMicroseconds(3 + (i % 5));
  }
  return highs;
}

// Write a register several times (no read-back: the link may be too bad).
void writeRepeated(int m, uint8_t reg, uint8_t value) {
  for (int i = 0; i < 3; i++) {
    transfer2(kCs[m], reg, value, nullptr);
  }
}

void allOutputsHighZ(int m) {
  for (uint8_t reg : kOutputReg) {
    writeRepeated(m, reg, kGdoHighZ);
  }
}

// Pins that are not low; returns a printable list ("" if none).
void describeActive(const int* highs, char* out, size_t outLen) {
  out[0] = '\0';
  size_t used = 0;
  for (int s = 0; s < kNumSense; s++) {
    if (highs[s] == 0) {
      continue;
    }
    const char* level = highs[s] == kSenseSamples ? "" : " (toggling)";
    const int n = snprintf(out + used, outLen - used, "%s%s GPIO%u%s", used ? " + " : "", kSenseNames[s],
                           kSensePins[s], level);
    if (n < 0 || (size_t)n >= outLen - used) {
      break;  // truncated; the buffer holds what fitted
    }
    used += (size_t)n;
  }
}

uint8_t readReg(int m, uint8_t reg) {
  return transfer2(kCs[m], kReadSingle | reg, 0, nullptr);
}

enum MapResult { kMapOk = 0, kMapIntermittent = 1, kMapFailed = 2 };

// Maps one module's three outputs, one printed line per output. Before the
// tests it records the chip state and its IOCFG registers (all 0x2e after
// allOutputsHighZ()). Each output is driven high up to 3 times, until its
// own pin (or any pin that was low with every output off) goes high; after
// every attempt the register is read back over SPI, which separates a lost
// write (register not 0x6f) from an output that does not reach its pin
// (register 0x6f, pin low). All read-backs are printed whenever an output
// needed more than one attempt or failed, together with the chip state.
MapResult mapModule(int m, const int* baseline) {
  const uint8_t marc = transfer2(kCs[m], kReadStatusReg | kRegMarcstate, 0, nullptr) & 0x1F;
  // Write-variant SNOP: 0x0f (TX FIFO free) in IDLE - unlike the read
  // variant's 0x00, not what MISO's pull-down returns when nothing answers.
  const uint8_t status = strobe(kCs[m], kStrobeSnop);
  uint8_t before[3];
  for (int o = 0; o < 3; o++) {
    before[o] = readReg(m, kOutputReg[o]);
  }

  MapResult result = kMapOk;
  for (int o = 0; o < 3; o++) {
    const int want = expectedSense(m, o);
    int highs[kNumSense] = {};
    uint8_t readBacks[3] = {};
    int attempts = 0;
    bool hit = false;
    while (attempts < 3 && !hit) {
      writeRepeated(m, kOutputReg[o], kGdoHigh);
      delayMicroseconds(200);
      for (int s = 0; s < kNumSense; s++) {
        highs[s] = senseHighs(kSensePins[s]);
        if (highs[s] != 0 && (s == want || baseline[s] == 0)) {
          hit = true;
        }
      }
      // Read back after sensing: CS low turns a driven GDO1 back into SO
      // for the duration of the read.
      readBacks[attempts] = readReg(m, kOutputReg[o]);
      attempts++;
    }
    // All three back to high-Z, in case a corrupted write hit another one.
    allOutputsHighZ(m);

    bool onlyExpected = highs[want] == kSenseSamples;
    for (int s = 0; s < kNumSense; s++) {
      if (s != want && highs[s] != 0) {
        onlyExpected = false;
      }
    }
    char reads[32];
    int n = 0;
    for (int a = 0; a < attempts; a++) {
      n += snprintf(reads + n, sizeof(reads) - n, "%s0x%02x", a ? "," : "", readBacks[a]);
    }
    if (onlyExpected && attempts == 1) {
      printf("[wiring] ch%d (CS GPIO%u) %s: ok\n", m + 1, kCs[m], kOutputName[o]);
    } else if (onlyExpected) {
      if (result < kMapIntermittent) {
        result = kMapIntermittent;
      }
      printf("[wiring] ch%d (CS GPIO%u) %s: ok only on attempt %d - register read back after each attempt: %s "
             "(0x6f = the write had taken effect) !!\n",
             m + 1, kCs[m], kOutputName[o], attempts, reads);
    } else {
      result = kMapFailed;
      char list[320];
      describeActive(highs, list, sizeof(list));
      printf("[wiring] ch%d (CS GPIO%u) %s: -> %s, expected %s GPIO%u - register read back after each of %d "
             "attempts: %s (0x6f = write took effect, so the output does not reach the pin; else = write lost) !!\n",
             m + 1, kCs[m], kOutputName[o], list[0] ? list : "no pin", kSenseNames[want], kSensePins[want],
             attempts, reads);
    }
  }
  if (result != kMapOk) {
    printf("[wiring]   ch%d before its tests: MARCSTATE 0x%02x, status byte 0x%02x, IOCFG0/1/2 0x%02x/0x%02x/0x%02x "
           "(expected 0x01, 0x0f, 0x2e each)\n",
           m + 1, marc, status, before[0], before[1], before[2]);
  }
  return result;
}

void wiringMap() {
  useSafeSetting();
  for (int s = 1; s < kNumSense; s++) {
    pinMode(kSensePins[s], INPUT_PULLDOWN);  // GDO inputs; MISO already has its pull-down
  }
  for (int m = 0; m < kModules; m++) {
    if (moduleOn(m)) allOutputsHighZ(m);
  }
  delayMicroseconds(200);

  int highs[kNumSense];
  char list[320];
  for (int s = 0; s < kNumSense; s++) {
    highs[s] = senseHighs(kSensePins[s]);
  }
  describeActive(highs, list, sizeof(list));
  printf("[wiring] every module output high-Z: %s\n",
         list[0] ? list : "all sensed pins low - ok");
  if (list[0]) {
    printf("[wiring] *** something still drives %s with all CC1101 outputs off (a module that ignored the "
           "writes, or another device / a short on that line) ***\n", list);
  }

  // Two passes in opposite module order: a failure that only shows up for
  // whichever module is mapped last depends on the sequence, not the module.
  MapResult worst = kMapOk;
  for (int pass = 0; pass < 2; pass++) {
    printf("[wiring] pass %d (%s):\n", pass + 1, pass == 0 ? "ch1 -> ch4" : "ch4 -> ch1");
    for (int i = 0; i < kModules; i++) {
      const int m = pass == 0 ? i : kModules - 1 - i;
      if (!moduleOn(m)) continue;
      const MapResult r = mapModule(m, highs);
      if (r > worst) {
        worst = r;
      }
    }
  }
  if (worst == kMapOk) {
    printf("[wiring] every module output reaches exactly its own pin - GDO0/GDO2/SO wiring and CS mapping ok\n");
  } else {
    printf("[wiring] *** %s - see the !! lines. A register that reads 0x6f while its pin stays low = the output "
           "does not reach the pin (wire open, wrong pin, weak/damaged output); any other value = the write was "
           "lost on the SPI link; another channel's pin = swapped wires or CS lines; MISO for a GDO = that GDO "
           "wire is on the MISO line ***\n",
           worst == kMapFailed ? "some outputs never reached their pin" : "some outputs reached their pin only on a retry (intermittent)");
  }
}

}  // namespace

void spiLinkApplyDrive() {
  setDrive(g_chosenDrive);
}

void spiLinkSetEnabled(uint8_t mask) {
  g_enabled = mask & 0x0F;
}

void spiLinkSurvey() {
  powerDownDisabled();
  if (g_enabled == 0) {
    return;
  }
#ifdef RTL433_SKIP_SPI_SURVEY
  setSharedSpiHz(2000000);
  g_chosenDrive = GPIO_DRIVE_CAP_DEFAULT;
  spiLinkApplyDrive();
#else
  const unsigned long startMs = millis();
  printf("[spi-check] SPI link survey: %d transfers per module and setting (ID reads, write/read-back pairs "
         "on scratch registers), each from a verified IDLE chip\n",
         kTransfers);

  resetAllModules("at start");
  wiringMap();
  resetAllModules("after the wiring map");
  int usable = 0;
  for (int m = 0; m < kModules; m++) {
    usable += moduleOn(m) && learnReference(m) ? 1 : 0;
  }
  if (usable == 0) {
    rtl433_log(3, "[spi-check] no module answers reliably - keeping 2 MHz / drive 2 (check VCC, GND and the SPI wires)");
    resetAllModules("at end");
    setSharedSpiHz(2000000);
    g_chosenDrive = GPIO_DRIVE_CAP_DEFAULT;
    spiLinkApplyDrive();
    return;
  }

  for (int phase = 0; phase < kPhases; phase++) {
    setGdo0All(kPhaseGdo[phase]);
    for (int d = 0; d < kNumDrive; d++) {
      for (int h = 0; h < kNumHz; h++) {
        for (int m = 0; m < kModules; m++) {
          if (g_ref[m].ok) {
            g_err[phase][d][h][m] = measure(m, kHz[h], d, phase, 0x1234u + m * 97u + h * 13u + d * 7u + phase * 1009u);
          }
        }
        delay(1);  // let the idle task run
      }
    }
  }

  printf("[spi-check] error events per module (%d transfers each; one bad transfer can count twice)\n", kTransfers);
  printf("[spi-check]   clock  drive | GDO0 135 kHz clocks running |     GDO0 static\n");
  printf("[spi-check]                |   ch1   ch2   ch3   ch4      |   ch1   ch2   ch3   ch4\n");
  struct Candidate {
    int d;
    int h;
    uint32_t total;
    float tie;
  };
  Candidate ranked[kNumDrive * kNumHz];
  int numRanked = 0;
  for (int d = 0; d < kNumDrive; d++) {
    for (int h = 0; h < kNumHz; h++) {
      printf("[spi-check] %5lu kHz   %d   |", (unsigned long)(kHz[h] / 1000), d);
      for (int phase = 0; phase < kPhases; phase++) {
        for (int m = 0; m < kModules; m++) {
          if (g_ref[m].ok) {
            printf(" %5lu", (unsigned long)g_err[phase][d][h][m].total());
          } else {
            printf("    --");
          }
        }
        printf(phase == 0 ? "      |" : "\n");
      }
      // Insertion into the ranking (fewest errors first, then tie-break).
      Candidate c = {d, h, settingTotal(d, h), tieBreak(d, h)};
      int i = numRanked++;
      while (i > 0 && (ranked[i - 1].total > c.total ||
                       (ranked[i - 1].total == c.total && ranked[i - 1].tie > c.tie))) {
        ranked[i] = ranked[i - 1];
        i--;
      }
      ranked[i] = c;
    }
  }

  Errors defaultErr[kModules] = {};
  for (int m = 0; m < kModules; m++) {
    for (int phase = 0; phase < kPhases; phase++) {
      defaultErr[m].add(g_err[phase][GPIO_DRIVE_CAP_DEFAULT][1][m]);
    }
  }
  printBreakdown("survey at RadioLib's default", GPIO_DRIVE_CAP_DEFAULT, 1, defaultErr);

  // A clean 192-transfer sample proves little; confirm the best candidates
  // with 16x as many transfers (both GDO0 states) and take the cleanest.
  int bestIndex = 0;
  uint32_t bestConfirmed = UINT32_MAX;
  Errors bestErr[kModules] = {};
  for (int c = 0; c < kConfirmCandidates && c < numRanked; c++) {
    Errors err[kModules] = {};
    for (int phase = 0; phase < kPhases; phase++) {
      setGdo0All(kPhaseGdo[phase]);
      for (int run = 0; run < kConfirmRuns; run++) {
        for (int m = 0; m < kModules; m++) {
          if (g_ref[m].ok) {
            err[m].add(measure(m, kHz[ranked[c].h], ranked[c].d, phase, 0xBEEFu + run * 31u + m * 7u + phase * 101u));
          }
        }
        delay(1);
      }
    }
    uint32_t total = 0;
    for (int m = 0; m < kModules; m++) {
      total += err[m].total();
    }
    printf("[spi-check] confirm %lu kHz / drive %d: %lu error events in %d transfers per module\n",
           (unsigned long)(kHz[ranked[c].h] / 1000), ranked[c].d, (unsigned long)total,
           kTransfers * kConfirmRuns * kPhases);
    if (total < bestConfirmed) {
      bestConfirmed = total;
      bestIndex = c;
      for (int m = 0; m < kModules; m++) {
        bestErr[m] = err[m];
      }
    }
    if (total == 0) {
      break;
    }
  }
  const int bestD = ranked[bestIndex].d;
  const int bestH = ranked[bestIndex].h;
  printBreakdown("confirmation at the chosen setting", bestD, bestH, bestErr);

  // Leave every chip freshly reset: a corrupted header during the survey may
  // have hit any register (IOCFG1 != high-Z would drive the shared MISO).
  resetAllModules("at end");
  printf("[spi-check] chip recoveries from a disturbed state during the survey: ch1 %u, ch2 %u, ch3 %u, ch4 %u\n",
         g_resets[0], g_resets[1], g_resets[2], g_resets[3]);

  setSharedSpiHz(kHz[bestH]);
  g_chosenDrive = bestD;
  spiLinkApplyDrive();
  if (bestConfirmed == 0) {
    rtl433_log(5, "[spi-check] using %lu kHz, drive %d: error-free in the confirmation run (%d of 4 modules tested, %lu ms)",
           (unsigned long)(kHz[bestH] / 1000), bestD, usable, millis() - startMs);
  } else {
    rtl433_log(3, "[spi-check] *** no setting is error-free - using the least bad, %lu kHz / drive %d (%lu error events "
           "in the confirmation run). Fix the wiring: shorter SCK/MOSI/MISO wires, a GND wire per module, firm "
           "breadboard contacts, or 33-100 ohm series resistors in SCK and MOSI at the board ***",
           (unsigned long)(kHz[bestH] / 1000), bestD, (unsigned long)bestConfirmed);
  }
#endif
}
