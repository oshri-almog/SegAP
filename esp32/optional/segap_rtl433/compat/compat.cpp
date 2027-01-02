#include "Arduino.h"
#include "SPI.h"
#include "rtl433_log.h"
#include "segap/core.h"

EspShim ESP;

void pinMode(uint8_t pin, uint8_t mode) {
  const gpio_num_t g = (gpio_num_t)pin;
  gpio_config_t c = {};
  c.pin_bit_mask = 1ULL << pin;
  c.mode = mode == OUTPUT ? GPIO_MODE_INPUT_OUTPUT : GPIO_MODE_INPUT;
  c.pull_up_en = mode == INPUT_PULLUP ? GPIO_PULLUP_ENABLE : GPIO_PULLUP_DISABLE;
  c.pull_down_en = mode == INPUT_PULLDOWN ? GPIO_PULLDOWN_ENABLE : GPIO_PULLDOWN_DISABLE;
  c.intr_type = GPIO_INTR_DISABLE;
  gpio_config(&c);
  (void)g;
}

static void (*s_isr[GPIO_NUM_MAX])(void);

// Not in IRAM: SegAP installs the GPIO interrupt service without ESP_INTR_FLAG_IRAM, so nothing here runs while flash is written.
static void onEdge(void* arg) { s_isr[(intptr_t)arg](); }

void attachInterrupt(uint8_t pin, void (*fn)(void), int mode) {
  const gpio_num_t g = (gpio_num_t)pin;
  s_isr[pin] = fn;
  gpio_set_intr_type(g, mode == CHANGE ? GPIO_INTR_ANYEDGE : mode == RISING ? GPIO_INTR_POSEDGE : GPIO_INTR_NEGEDGE);
  gpio_isr_handler_add(g, onEdge, (void*)(intptr_t)pin);
  gpio_intr_enable(g);
}

void detachInterrupt(uint8_t pin) {
  const gpio_num_t g = (gpio_num_t)pin;
  gpio_isr_handler_remove(g);  // disables it too
  gpio_set_intr_type(g, GPIO_INTR_DISABLE);
}

bool SPIClass::begin(int sck, int miso, int mosi) {
  if (device_) return true;
  spi_bus_config_t bus = {};
  bus.sclk_io_num = sck;
  bus.miso_io_num = miso;
  bus.mosi_io_num = mosi;
  bus.quadwp_io_num = bus.quadhd_io_num = -1;
  bus.max_transfer_sz = SOC_SPI_MAXIMUM_BUFFER_SIZE;
  esp_err_t e = spi_bus_initialize(host_, &bus, SPI_DMA_DISABLED);
  spi_device_interface_config_t dev = {};
  dev.clock_speed_hz = 4000000;  // the highest that is asked for; each transfer names its own
  dev.mode = 0;
  dev.spics_io_num = -1;
  dev.queue_size = 1;
  if (e == ESP_OK) e = spi_bus_add_device(host_, &dev, &device_);
  if (e == ESP_OK && !(lock_ = xSemaphoreCreateMutex())) e = ESP_ERR_NO_MEM;
  if (e != ESP_OK) rtl433_log(3, "the radios' SPI bus can't be started: %s", esp_err_to_name(e));
  return e == ESP_OK;
}

void SPIClass::beginTransaction(const SPISettings& settings) {
  xSemaphoreTake(lock_, portMAX_DELAY);
  hz_ = settings.hz;
}

void SPIClass::endTransaction() { xSemaphoreGive(lock_); }

uint8_t SPIClass::transfer(uint8_t out) {
  uint8_t in = 0;
  transferBytes(&out, &in, 1);
  return in;
}

void SPIClass::transferBytes(const uint8_t* out, uint8_t* in, size_t n) {
  while (n > 0) {
    const size_t part = n < 4 ? n : 4;
    spi_transaction_t t = {};
    t.flags = SPI_TRANS_USE_TXDATA | SPI_TRANS_USE_RXDATA;
    t.length = part * 8;
    t.override_freq_hz = hz_;
    if (out) memcpy(t.tx_data, out, part);
    if (spi_device_polling_transmit(device_, &t) != ESP_OK) memset(t.rx_data, 0, sizeof t.rx_data);
    if (in) memcpy(in, t.rx_data, part);
    out = out ? out + part : nullptr;
    in = in ? in + part : nullptr;
    n -= part;
  }
}

// rtl_433 ends the program when it gets no memory; here that is a restart, which the log explains afterwards.
extern "C" void rtl433_exit(int code) {
  rtl433_log(3, "out of memory in a decoder (%d)", code);
  segap_restart_now("rtl_433 got no memory");
}
