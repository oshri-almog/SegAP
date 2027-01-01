// Ethernet's hardware: ESP-IDF's drivers for a PHY on RMII and for modules over SPI.
// The modules' SPI frames go through spi_read and spi_write here instead of the drivers' own, for three reasons: the module can be
// asked who it is while its driver runs; a driver's receiving task can be stopped at a place where it holds nothing (the drivers delete
// it wherever it stands); and a module that has gone can't keep that task going round (eth_rules.h, eth_spin).
#include "eth_int.h"
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_eth.h"
#include "esp_eth_mac_ch390.h"
#include "esp_eth_mac_esp.h"
#include "esp_eth_mac_w6100.h"
#include "esp_eth_phy_ch390.h"
#include "esp_eth_phy_w6100.h"
#include "esp_event.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#define HOST SPI2_HOST      // the SD card has SPI3

static struct {
    spi_device_handle_t dev;
    SemaphoreHandle_t lock;
    eth_pins_t pins;
    bool open;
    const eth_chip_t *chip;             // while its driver runs
    TaskHandle_t rx;                    // the driver's receiving task
    atomic_bool park, silent;           // park: rx stops at its next access. silent: nobody reaches the module any more
    eth_spin_t spin;                    // rx only
} bus;

static SemaphoreHandle_t send_lock;     // the handle below, between lwIP's task and sg_eth
static esp_eth_handle_t eth;
static esp_eth_mac_t *mac;
static esp_eth_phy_t *phy;
static atomic_bool link_up, link_fell, trouble;
static atomic_uint frames;
static uint32_t send_failed;            // in a row, since; lwIP's task
static int64_t send_failed_since;

// ---------------------------------------------------------------- pins

void eth_hw_levels(const int8_t *pins, int n, eth_levels_t *out) {
    memset(out, 0, (size_t)n * sizeof *out);
    for (int up = 0; up < 2; up++) {
        for (int i = 0; i < n; i++) {
            const gpio_config_t c = { .pin_bit_mask = 1ULL << pins[i], .mode = GPIO_MODE_INPUT, .pull_up_en = up, .pull_down_en = !up };
            gpio_config(&c);
        }
        vTaskDelay(pdMS_TO_TICKS(5));
        for (int look = 0; look < 48; look++, vTaskDelay(pdMS_TO_TICKS(2))) for (int i = 0; i < n; i++) {
            bool high = gpio_get_level(pins[i]);
            if (up) *(high ? &out[i].up_high : &out[i].up_low) = true;
            else *(high ? &out[i].down_high : &out[i].down_low) = true;
        }
    }
    for (int i = 0; i < n; i++) gpio_reset_pin(pins[i]);
}

// ---------------------------------------------------------------- SPI

static esp_err_t transfer(spi_transaction_ext_t *t) {
    if (xSemaphoreTake(bus.lock, pdMS_TO_TICKS(1000)) != pdTRUE) return ESP_ERR_TIMEOUT;
    t->base.flags |= SPI_TRANS_VARIABLE_CMD | SPI_TRANS_VARIABLE_ADDR | SPI_TRANS_VARIABLE_DUMMY;
    esp_err_t e = bus.dev ? spi_device_polling_transmit(bus.dev, &t->base) : ESP_ERR_INVALID_STATE;
    xSemaphoreGive(bus.lock);
    return e;
}

bool eth_hw_xfer(void *arg, const uint8_t *out, uint8_t *in, size_t n) {
    spi_transaction_ext_t t = { .base = { .length = 8 * n, .tx_buffer = out, .rx_buffer = in } };
    return transfer(&t) == ESP_OK;
}

esp_err_t eth_hw_rate(int mhz) {
    if (bus.dev) spi_bus_remove_device(bus.dev);
    bus.dev = NULL;
    const spi_device_interface_config_t c = { .mode = 0, .clock_speed_hz = mhz * 1000000, .spics_io_num = bus.pins.cs, .queue_size = 1 };
    return spi_bus_add_device(HOST, &c, &bus.dev);
}

void eth_hw_reset(void) {
    int pin = bus.pins.rst;
    if (pin < 0) return;
    gpio_set_level(pin, 0);
    gpio_set_direction(pin, GPIO_MODE_OUTPUT);
    vTaskDelay(pdMS_TO_TICKS(2));
    gpio_set_level(pin, 1);
    vTaskDelay(pdMS_TO_TICKS(65));      // W6100: 60.3 ms
}

esp_err_t eth_hw_bus(const eth_pins_t *p) {
    const spi_bus_config_t c = { .sclk_io_num = p->sclk, .mosi_io_num = p->mosi, .miso_io_num = p->miso, .quadwp_io_num = -1, .quadhd_io_num = -1,
                                 .data4_io_num = -1, .data5_io_num = -1, .data6_io_num = -1, .data7_io_num = -1 };
    esp_err_t e = spi_bus_initialize(HOST, &c, SPI_DMA_CH_AUTO);
    if (e != ESP_OK) return e;
    bus.open = true;
    bus.pins = *p;
    e = eth_hw_rate(ETH_MHZ_LOOK);      // CS is high from here on
    if (e == ESP_OK) eth_hw_reset();
    if (e != ESP_OK) eth_hw_bus_end();
    return e;
}

void eth_hw_bus_end(void) {
    if (!bus.open) return;
    if (bus.dev) spi_bus_remove_device(bus.dev);
    bus.dev = NULL;
    spi_bus_free(HOST);
    bus.open = false;
    const int8_t all[] = { bus.pins.sclk, bus.pins.mosi, bus.pins.miso, bus.pins.cs, bus.pins.rst };
    for (size_t i = 0; i < sizeof all; i++) if (all[i] >= 0) gpio_reset_pin(all[i]);
}

// True: go on. False: nobody is there; the answer is zeros, which ends every loop that waits for a chip.
static bool may_ask(void) {
    if (bus.rx && xTaskGetCurrentTaskHandle() == bus.rx) {
        if (!atomic_load(&bus.park) && eth_spin(&bus.spin, esp_timer_get_time())) {
            atomic_store(&bus.park, true);
            eth_note(ETH_NOTE_STUCK);
        }
        while (atomic_load(&bus.park)) vTaskSuspend(NULL);      // until it is deleted
    }
    return !atomic_load(&bus.silent);
}

static uint8_t addr_bits(uint32_t cmd) { return bus.chip->fifo && cmd >= 2 ? 6 : bus.chip->addr_bits; }
static void *spi_init(const void *config) { return &bus; }
static esp_err_t spi_deinit(void *ctx) { return ESP_OK; }

static esp_err_t spi_read(void *ctx, uint32_t cmd, uint32_t addr, void *data, uint32_t n) {
    if (!may_ask()) { memset(data, 0, n); return ESP_OK; }
    bool small = n <= 4;        // into the transaction itself: a cache line written back would overwrite the caller's neighbours
    spi_transaction_ext_t t = { .base = { .flags = small ? SPI_TRANS_USE_RXDATA : 0, .cmd = (uint16_t)cmd, .addr = addr, .length = 8 * n },
                                .command_bits = bus.chip->cmd_bits, .address_bits = addr_bits(cmd) };
    if (!small) t.base.rx_buffer = data;
    esp_err_t e = transfer(&t);
    if (small) memcpy(data, t.base.rx_data, n);
    return e;
}

static esp_err_t spi_write(void *ctx, uint32_t cmd, uint32_t addr, const void *data, uint32_t n) {
    if (!may_ask()) return ESP_OK;
    spi_transaction_ext_t t = { .base = { .cmd = (uint16_t)cmd, .addr = addr, .length = 8 * n, .tx_buffer = data },
                                .command_bits = bus.chip->cmd_bits, .address_bits = addr_bits(cmd) };
    return transfer(&t);
}

// ---------------------------------------------------------------- drivers

static esp_err_t on_frame(esp_eth_handle_t h, uint8_t *frame, uint32_t n, void *arg) {
    bus.spin.reads = 0;
    atomic_fetch_add(&frames, 1);
    eth_frame(frame, n);
    return ESP_OK;
}

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data) {
    if (id == ETHERNET_EVENT_CONNECTED) atomic_store(&link_up, true);
    else if (id == ETHERNET_EVENT_DISCONNECTED) {
        atomic_store(&link_up, false);
        atomic_store(&link_fell, true);
    } else return;
    eth_note(ETH_NOTE_LINK);
}

esp_err_t eth_hw_init(void) {
    bus.lock = xSemaphoreCreateMutex();
    send_lock = xSemaphoreCreateMutex();
    if (!bus.lock || !send_lock) return ESP_ERR_NO_MEM;
    return esp_event_handler_register(ETH_EVENT, ESP_EVENT_ANY_ID, on_event, NULL);
}

static void new_phy(const eth_phy_t *p, bool own) {
    eth_mac_config_t mc = ETH_MAC_DEFAULT_CONFIG();
    eth_esp32_emac_config_t ec = ETH_ESP32_EMAC_DEFAULT_CONFIG();   // the data pins are the same on all these boards
    ec.smi_gpio.mdc_num = p->mdc;
    ec.smi_gpio.mdio_num = p->mdio;
    ec.clock_config.rmii.clock_mode = EMAC_CLK_EXT_IN;
    ec.clock_config.rmii.clock_gpio = p->clk;
    eth_phy_config_t pc = ETH_PHY_DEFAULT_CONFIG();
    pc.phy_addr = p->address;
    pc.reset_gpio_num = p->reset;
    pc.hw_reset_assert_time_us = 10000;
    pc.post_hw_reset_delay_ms = own ? 10 : 100;
    mac = esp_eth_mac_new_esp32(&ec, &mc);
    phy = own ? esp_eth_phy_new_ip101(&pc) : esp_eth_phy_new_generic(&pc);      // a module on the header: LAN8720, IP101, RTL8201, ...
}

static void new_module(int chip, int irq) {
    eth_mac_config_t mc = ETH_MAC_DEFAULT_CONFIG();
    eth_phy_config_t pc = ETH_PHY_DEFAULT_CONFIG();
    pc.phy_addr = 1;
    pc.reset_gpio_num = -1;         // eth_hw_bus has done it
    const eth_spi_custom_driver_config_t spi = { .config = &bus, .init = spi_init, .deinit = spi_deinit, .read = spi_read, .write = spi_write };
    uint32_t every = irq < 0 ? 1 : 0;
    const char *key = eth_chips[chip].key;
    if (!strcmp(key, "w5500")) {
        const eth_w5500_config_t c = { .int_gpio_num = irq, .poll_period_ms = every, .custom_spi_driver = spi };
        mac = esp_eth_mac_new_w5500(&c, &mc);
        phy = esp_eth_phy_new_w5500(&pc);
    } else if (!strcmp(key, "w6100")) {
        const eth_w6100_config_t c = { .base = { .int_gpio_num = irq, .poll_period_ms = every, .custom_spi_driver = spi } };
        mac = esp_eth_mac_new_w6100(&c, &mc);
        phy = esp_eth_phy_new_w6100(&pc);
    } else if (!strcmp(key, "ch390")) {
        const eth_ch390_config_t c = { .int_gpio_num = irq, .poll_period_ms = every, .custom_spi_driver = spi };
        mac = esp_eth_mac_new_ch390(&c, &mc);
        phy = esp_eth_phy_new_ch390(&pc);
    } else if (!strcmp(key, "dm9051")) {
        const eth_dm9051_config_t c = { .int_gpio_num = irq, .poll_period_ms = every, .custom_spi_driver = spi };
        mac = esp_eth_mac_new_dm9051(&c, &mc);
        phy = esp_eth_phy_new_dm9051(&pc);
    } else {
        const eth_ksz8851snl_config_t c = { .int_gpio_num = irq, .poll_period_ms = every, .custom_spi_driver = spi };
        mac = esp_eth_mac_new_ksz8851snl(&c, &mc);
        phy = esp_eth_phy_new_ksz8851snl(&pc);
    }
}

// The receiving task stands still before it is deleted: waiting for work, or parked in may_ask()
static void park(void) {
    if (!bus.rx) return;
    atomic_store(&bus.park, true);
    for (int i = 0; i < 100; i++) {
        eTaskState s = eTaskGetState(bus.rx);
        if (s == eSuspended || s == eBlocked) break;
        vTaskDelay(pdMS_TO_TICKS(10));
    }
}

static void delete_objects(void) {
    park();
    if (mac) mac->del(mac);
    if (phy) phy->del(phy);
    mac = NULL;
    phy = NULL;
    bus.rx = NULL;
    bus.chip = NULL;
}

esp_err_t eth_hw_start(const eth_want_t *w, int chip, bool poll, const uint8_t address[6]) {
    int irq = poll ? -1 : w->pins.irq;
    bool module = w->kind == ETH_MODULE;
    atomic_store(&bus.park, false);
    atomic_store(&bus.silent, false);
    atomic_store(&link_up, false);
    atomic_store(&link_fell, false);
    atomic_store(&trouble, false);
    atomic_store(&frames, 0);
    send_failed = 0;
    memset(&bus.spin, 0, sizeof bus.spin);
    if (module) {
        if (irq >= 0) {
            esp_err_t e = segap_gpio_isr();
            if (e != ESP_OK) return e;
        }
        bus.chip = &eth_chips[chip];
        new_module(chip, irq);
        bus.rx = mac ? xTaskGetHandle(bus.chip->task) : NULL;
    } else new_phy(&w->phy, w->own);
    esp_eth_config_t c = ETH_DEFAULT_CONFIG(mac, phy);
    c.check_link_period_ms = 1000;
    esp_eth_handle_t h = NULL;
    esp_err_t e = mac && phy ? esp_eth_driver_install(&c, &h) : ESP_ERR_NO_MEM;
    if (e != ESP_OK) {
        // When only the PHY refuses, the MAC's interrupt stays registered, and its deinit() would use the driver's freed memory
        if (irq >= 0 && module) { gpio_isr_handler_remove(irq); gpio_reset_pin(irq); }
        delete_objects();
        return e;
    }
    bool all = true;
    e = esp_eth_ioctl(h, ETH_CMD_S_MAC_ADDR, (void *)address);      // the modules have none of their own, or a made-up one
    if (e == ESP_OK) e = esp_eth_ioctl(h, ETH_CMD_S_ALL_MULTICAST, &all);   // mDNS
    if (e == ESP_ERR_NOT_SUPPORTED) e = ESP_OK;
    if (e == ESP_OK) e = esp_eth_update_input_path(h, on_frame, NULL);
    if (e == ESP_OK) e = esp_eth_start(h);
    xSemaphoreTake(send_lock, portMAX_DELAY);
    eth = h;
    xSemaphoreGive(send_lock);
    if (e != ESP_OK) eth_hw_stop(false);
    return e;
}

void eth_hw_stop(bool silent) {
    xSemaphoreTake(send_lock, portMAX_DELAY);
    esp_eth_handle_t h = eth;
    eth = NULL;
    xSemaphoreGive(send_lock);
    if (!h) return;
    atomic_store(&bus.silent, silent);
    esp_eth_stop(h);
    park();
    vTaskDelay(pdMS_TO_TICKS(50));      // the driver's look at the cable may be under way in esp_timer's task
    // A silent PHY can't be switched off, and uninstalling ends there: then the MAC by hand. The driver's 150 bytes are lost.
    if (esp_eth_driver_uninstall(h) != ESP_OK) mac->deinit(mac);
    delete_objects();
    atomic_store(&link_up, false);
}

esp_err_t eth_hw_send(void *arg, const void *frame, size_t n) {
    if (xSemaphoreTake(send_lock, 0) != pdTRUE) return ESP_ERR_NO_MEM;
    esp_err_t e = ESP_ERR_INVALID_STATE;
    if (eth && atomic_load(&link_up) && !atomic_load(&trouble)) {
        int64_t from = esp_timer_get_time();
        e = esp_eth_transmit(eth, (void *)frame, n);
        if (e != ESP_OK && !send_failed++) send_failed_since = from;
        // A module that has gone costs 0.1 s per frame, and this is lwIP's task: one such frame is enough. Or nothing goes out for a
        // second; less can be a burst on a cable with 10 Mbit/s, which the drivers of DM9051 and CH390 don't wait for.
        if (e == ESP_OK) send_failed = 0;
        else if (bus.chip && (esp_timer_get_time() - from > 20000 || (send_failed >= 10 && from - send_failed_since > 1000000))) {
            send_failed = 0;
            atomic_store(&trouble, true);
            eth_note(ETH_NOTE_TROUBLE);
        }
    }
    xSemaphoreGive(send_lock);
    return e;
}

void eth_hw_calm(void) { atomic_store(&trouble, false); }

bool eth_hw_link(uint16_t *mbit, bool *fell) {
    *fell = atomic_exchange(&link_fell, false);
    bool up = eth && atomic_load(&link_up);
    eth_speed_t s = ETH_SPEED_10M;
    if (up) esp_eth_ioctl(eth, ETH_CMD_G_SPEED, &s);
    *mbit = up ? s == ETH_SPEED_100M ? 100 : 10 : 0;
    return up;
}

uint32_t eth_hw_frames(void) { return atomic_load(&frames); }
bool eth_hw_irq_idle(void) { return bus.chip && bus.pins.irq >= 0 && gpio_get_level(bus.pins.irq) != bus.chip->irq_level; }
