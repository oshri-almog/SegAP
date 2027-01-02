// Starts the four radios and looks after them. Everything about the pins' safety comes from the project rtl433_p4_4ch.
#include <Arduino.h>

#include <atomic>

#include "channels.h"
#include "nvs.h"
#include "pins.h"
#include "rtl433_int.h"
#include "rtl433_log.h"
#include "segap/board.h"
#include "segap/config.h"
#include "segap/core.h"
#include "segap/web.h"
#include "segap_rtl433.h"
#include "shared_spi.h"
#include "signal_hub.h"
#include "spi_link_check.h"

namespace {

constexpr int kRecheckMs = 5000;
constexpr int kSamples = 64;
constexpr char kOwner[] = "the 315/433 MHz radios";

const uint8_t kAllPins[] = {SHARED_SPI_SCK, SHARED_SPI_MISO, SHARED_SPI_MOSI, CH1_CS, CH1_GDO0, CH1_GDO2, CH2_CS, CH2_GDO0,
                            CH2_GDO2,       CH3_CS,          CH3_GDO0,        CH3_GDO2, CH4_CS, CH4_GDO0, CH4_GDO2};
struct Pin {
  uint8_t pin;
  const char* name;
};
const Pin kDriven[] = {{SHARED_SPI_SCK, "SCK"}, {SHARED_SPI_MOSI, "MOSI"}, {CH1_CS, "ch1 CS"},
                       {CH2_CS, "ch2 CS"},      {CH3_CS, "ch3 CS"},        {CH4_CS, "ch4 CS"}};
constexpr size_t kDrivenCount = sizeof kDriven / sizeof *kDriven;

std::atomic<uint8_t> s_mask{0x0F}, s_stored{0x0F};
std::atomic<int> s_state{RADIOS_WAITING};
char s_problem[200];
portMUX_TYPE s_mux = portMUX_INITIALIZER_UNLOCKED;

void setState(RadiosState state, const char* problem) {
  taskENTER_CRITICAL(&s_mux);
  strlcpy(s_problem, problem, sizeof s_problem);
  taskEXIT_CRITICAL(&s_mux);
  s_state = state;
}

// NVS is used in SegAP's flash task only: this component's stacks are in PSRAM.
esp_err_t loadMask(void*) {
  nvs_handle_t h;
  uint8_t mask;
  if (nvs_open("rtl433", NVS_READONLY, &h) != ESP_OK) return ESP_OK;
  if (nvs_get_u8(h, "radios", &mask) == ESP_OK) s_mask = s_stored = mask & 0x0F;
  nvs_close(h);
  return ESP_OK;
}

esp_err_t saveMask(void* arg) {
  nvs_handle_t h;
  esp_err_t e = nvs_open("rtl433", NVS_READWRITE, &h);
  if (e != ESP_OK) return e;
  e = nvs_set_u8(h, "radios", *(const uint8_t*)arg);
  if (e == ESP_OK) e = nvs_commit(h);
  nvs_close(h);
  return e;
}

// A new device of this kind has its GPS receiver and its card on: without them the records have no position and aren't kept. Only once,
// so that whoever switches them off isn't overruled.
esp_err_t wantSensors(cJSON* doc, void*, segap_why_t*) {
  cJSON* esp = cJSON_GetObjectItem(doc, "esp32");
  if (!esp) esp = cJSON_AddObjectToObject(doc, "esp32");
  const segap_board_t* b = segap_board();
  auto want = [&](const char* part, const char* key, cJSON* value) {  // a new configuration has "off" written out
    cJSON* o = cJSON_GetObjectItem(esp, part);
    if (!o) o = cJSON_AddObjectToObject(esp, part);
    cJSON_DeleteItemFromObject(o, key);
    cJSON_AddItemToObject(o, key, value);
  };
  if (b->gps.rx >= 0) want("gps", "mode", cJSON_CreateString("auto"));
  if (b->sd.clk >= 0) want("storage", "enabled", cJSON_CreateTrue());
  return ESP_OK;
}

esp_err_t firstStart(void* first) {
  nvs_handle_t h;
  uint8_t done = 0;
  if (nvs_open("rtl433", NVS_READWRITE, &h) != ESP_OK) return ESP_FAIL;
  *(bool*)first = nvs_get_u8(h, "first", &done) != ESP_OK;
  nvs_set_u8(h, "first", 1);
  nvs_commit(h);
  nvs_close(h);
  return ESP_OK;
}

void newDevice() {
  bool first = false;
  if (segap_flash_run(firstStart, &first) != ESP_OK || !first) return;
  segap_cfg_result_t res = {};
  const esp_err_t e = segap_cfg_edit(wantSensors, nullptr, SEGAP_BY_CONSOLE, &res);
  char* why = res.problems ? cJSON_PrintUnformatted(res.problems) : nullptr;
  rtl433_log(e == ESP_OK ? 5 : 4, e == ESP_OK ? "a new device: GPS receiver and SD card are switched on" : "GPS receiver and SD card stay as they are: %s", why ? why : esp_err_to_name(e));
  free(why);
  cJSON_Delete(res.problems);
}

// Nothing is driven or pulled up until every line has passed the check: an unpowered module would be fed through its inputs.
// SCK low also keeps a loose wire from clocking garbage into a powered one.
void holdPinsSafe() {
  for (uint8_t pin : kAllPins) pinMode(pin, INPUT);
  pinMode(SHARED_SPI_SCK, INPUT_PULLDOWN);
  pinMode(SHARED_SPI_MOSI, INPUT_PULLDOWN);
  pinMode(SHARED_SPI_MISO, INPUT_PULLDOWN);
}

int countHigh(uint8_t pin) {
  int highs = 0;
  for (int i = 0; i < kSamples; i++) {
    for (int d = 0; d < (i % 7) * 3; d++) __asm__ __volatile__("nop");  // uneven, so that a fast clock doesn't look constant
    highs += digitalRead(pin) ? 1 : 0;
  }
  return highs;
}

// Each driven line is an input of a powered CC1101, so it has to follow this chip's own weak pull-down and pull-up. One that
// doesn't is held by something else: an unpowered module (low), or another part of the board (high, or toggling).
bool checkPins(char* problem, size_t size) {
  int highWithPulldown[kDrivenCount], lowWithPullup[kDrivenCount];
  bool ok = true;
  for (size_t i = 0; i < kDrivenCount; i++) {
    pinMode(kDriven[i].pin, INPUT_PULLDOWN);
    delayMicroseconds(200);
    highWithPulldown[i] = countHigh(kDriven[i].pin);
    pinMode(kDriven[i].pin, INPUT_PULLUP);
    delayMicroseconds(200);
    lowWithPullup[i] = kSamples - countHigh(kDriven[i].pin);
    pinMode(kDriven[i].pin, INPUT);
    ok = ok && !highWithPulldown[i] && !lowWithPullup[i];
  }
  holdPinsSafe();
  if (ok) return true;
  auto heldLow = [&](size_t i) { return lowWithPullup[i] == kSamples && !highWithPulldown[i]; };
  const bool busLow = heldLow(0) || heldLow(1);
  for (size_t i = 0; i < kDrivenCount; i++) {
    if (!highWithPulldown[i] && !lowWithPullup[i]) continue;
    const char* why = heldLow(i) && (i < 2 || busLow) ? "is held low: a CC1101 module has no 3.3 V, or the line is shorted to GND"
                      : heldLow(i)                     ? "is held low by another part of the board, or shorted to GND"
                      : highWithPulldown[i] == kSamples ? "is held high by another part of the board"
                                                        : "is driven by another part of the board; don't power the modules";
    snprintf(problem, size, "GPIO%u (%s) %s", kDriven[i].pin, kDriven[i].name, why);
    break;
  }
  return false;
}

bool claimPins(char* problem, size_t size) {
  for (uint8_t pin : kAllPins) {
    segap_why_t why = {""};
    if (segap_pin_ok(pin, true, &why)) {
      if (segap_pin_claim(pin, kOwner, &why) == ESP_OK) continue;
    }
    snprintf(problem, size, "GPIO%u can't be used: %s", pin, why.text);
    for (uint8_t p : kAllPins) segap_pin_release(p, kOwner);
    return false;
  }
  return true;
}

char s_buf[4][1024];
void onMessage(int ch, char* message) {
  // The library also reports signals that no decoder knows; the record of the signal says that by itself.
  if (strstr(message, "\"model\":\"undecoded signal\"")) return;
  static std::atomic<uint32_t> told{0};
  if (millis() - told > 2000) {  // a remote repeats itself many times
    told = millis();
    rtl433_log(5, "ch%d decoded: %.300s", ch, message);
  }
  signalHubDecodedMessage(ch, message);
}
void onCh1(char* m) { onMessage(1, m); }
void onCh2(char* m) { onMessage(2, m); }
void onCh3(char* m) { onMessage(3, m); }
void onCh4(char* m) { onMessage(4, m); }

void startRadios() {
  for (uint8_t cs : {CH1_CS, CH2_CS, CH3_CS, CH4_CS}) {  // before the bus starts: a floating CS would let its chip answer too
    digitalWrite(cs, HIGH);
    pinMode(cs, OUTPUT);
  }
  if (!sharedSPI().begin(SHARED_SPI_SCK, SHARED_SPI_MISO, SHARED_SPI_MOSI)) {
    setState(RADIOS_FAILED, "The radios' SPI bus can't be started: an Ethernet module uses it");
    return;
  }
  gpio_pulldown_en((gpio_num_t)SHARED_SPI_MISO);  // a missing module then reads 0x00
  spiLinkSetEnabled(s_mask);
  spiLinkSurvey();
  // Each channel registers about 200 decoders, small blocks that would take 100 KB of the internal memory
  heap_caps_malloc_extmem_enable(64);
  void (*const setup[])(void (*)(char*), char*, int) = {ch1_setup, ch2_setup, ch3_setup, ch4_setup};
  void (*const message[])(char*) = {onCh1, onCh2, onCh3, onCh4};
  for (int i = 0; i < 4; i++) {
    if (!(s_mask >> i & 1)) continue;
    setup[i](message[i], s_buf[i], sizeof s_buf[i]);
    delay(100);
  }
  heap_caps_malloc_extmem_enable(CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL);
  spiLinkApplyDrive();
  setState(RADIOS_RUNNING, "");
}

void radiosTask(void* installed) {
  // Here, on core 1, so that up to 1000 edges per ms from four radios don't meet Wi-Fi's work on core 0
  segap_gpio_isr();
  xTaskNotifyGive((TaskHandle_t)installed);
  while (!segap_board()) delay(10);
  char problem[200];
  const bool pins = claimPins(problem, sizeof problem);
  if (pins) holdPinsSafe();          // some of them have pull-ups after a reset, which would feed a module without power
  while (!segap_httpd()) delay(100);  // the last of SegAP's parts that is needed here
  if (!segap_safe_allows("rtl433")) {
    const bool safe = segap_safe_mode() != SEGAP_SAFE_NO;
    setState(RADIOS_OFF, safe ? "Switched off in safe mode" : "The device crashed three times with the radios, so they stay off");
    rtl433_log(4, "the radios stay off%s", safe ? " in safe mode" : ": the device crashed three times with them");
    vTaskDeleteWithCaps(nullptr);
  }
  segap_flash_run(loadMask, nullptr);
  newDevice();
  signalHubBegin();
  ch1_register();
  ch2_register();
  ch3_register();
  ch4_register();
  if (!pins) {
    setState(RADIOS_FAILED, problem);
    rtl433_log(3, "%s", problem);
    vTaskDeleteWithCaps(nullptr);
  }
  for (char told[200] = "";;) {
    if (checkPins(problem, sizeof problem)) break;
    setState(RADIOS_WAITING, problem);
    if (strcmp(told, problem)) rtl433_log(4, "the radios aren't started: %s", problem);
    strlcpy(told, problem, sizeof told);
    delay(kRecheckMs);
  }
  startRadios();
  void (*const loops[])() = {ch1_loop, ch2_loop, ch3_loop, ch4_loop};
  while (s_state == RADIOS_RUNNING) {
    for (int i = 0; i < 4; i++) {
      if (s_mask >> i & 1) loops[i]();
    }
    delay(10);
  }
  vTaskDeleteWithCaps(nullptr);
}

}  // namespace

uint8_t radiosMask() { return s_mask; }
RadiosState radiosState(char* problem, size_t size) {
  taskENTER_CRITICAL(&s_mux);
  strlcpy(problem, s_problem, size);
  taskEXIT_CRITICAL(&s_mux);
  return (RadiosState)s_state.load();
}
uint8_t radiosStoredMask() { return s_stored; }
esp_err_t radiosSetMask(uint8_t mask) {
  const esp_err_t e = segap_flash_run(saveMask, &mask);
  if (e == ESP_OK) s_stored = mask;
  return e;
}

extern "C" esp_err_t segap_rtl433_start(void) {
  static bool started = false;
  if (started) return ESP_ERR_INVALID_STATE;
  started = true;
  esp_err_t e = rtl433WebRegister();
  if (e != ESP_OK) return e;
  // 8 KB like Arduino's loop task, where this ran before; priority 2 as the decoders', which could starve it else
  if (xTaskCreatePinnedToCoreWithCaps(radiosTask, "rtl433", 8192, xTaskGetCurrentTaskHandle(), 2, nullptr, 1,
                                      MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) != pdPASS) {
    return ESP_ERR_NO_MEM;
  }
  ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(1000));  // the interrupt service is installed: whoever comes next finds it there
  return ESP_OK;
}
