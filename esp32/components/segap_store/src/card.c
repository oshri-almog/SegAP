// SPI3, not the SDMMC controller: that one belongs to the radio, and a card that is slow, hung or pulled out would hold it up.
#include "card.h"
#include <string.h>
#include "diskio_impl.h"
#include "driver/gpio.h"
#include "driver/sdspi_host.h"
#include "driver/spi_master.h"
#include "esp_heap_caps.h"
#include "esp_ldo_regulator.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdmmc_cmd.h"
#include "segap_int.h"

#define OWNER "SD card"
#define CHUNK 4096                  // at once: one multiple write is much faster than eight single ones
#define REST_AFTER (64 * 1024)      // then the others get a turn: the driver polls

static const int speeds[] = { 20000, 10000, 4000 };     // kHz; the chip's own pull-ups may be too weak for the first one
static sdmmc_card_t *card;
static uint8_t *chunk;              // internal memory: SPI3 can't reach PSRAM
static BYTE drive = FF_DRV_NOT_USED;
static bool on, protect;
static int speed;                   // the one that worked last
static uint32_t since_rest;

#define PINS 7
static void pins_of(int8_t out[PINS]) {
    const segap_board_t *b = segap_board();
    memcpy(out, (int8_t[PINS]){ b->sd.clk, b->sd.mosi, b->sd.miso, b->sd.cs, b->sd.d1, b->sd.d2, b->sd.power }, PINS);
}

// ---------------------------------------------------------------- FatFs's disk

static void rest(size_t n) {
    if ((since_rest += n) < REST_AFTER) return;
    since_rest = 0;
    vTaskDelay(1);
}

static DRESULT transfer(BYTE *to, const BYTE *from, LBA_t sector, UINT count) {
    if (!on) return RES_NOTRDY;
    const size_t ss = card->csd.sector_size, most = CHUNK / ss;
    while (count) {
        size_t n = count < most ? count : most;
        if (from) memcpy(chunk, from, n * ss);
        if ((from ? sdmmc_write_sectors(card, chunk, sector, n) : sdmmc_read_sectors(card, chunk, sector, n)) != ESP_OK) return RES_ERROR;
        if (to) memcpy(to, chunk, n * ss), to += n * ss;
        if (from) from += n * ss;
        sector += n;
        count -= n;
        rest(n * ss);
    }
    return RES_OK;
}

static DSTATUS disk_state(BYTE d) { return !on ? STA_NOINIT : protect ? STA_PROTECT : 0; }
static DRESULT disk_in(BYTE d, BYTE *to, LBA_t sector, UINT count) { return transfer(to, NULL, sector, count); }
static DRESULT disk_out(BYTE d, const BYTE *from, LBA_t sector, UINT count) { return protect ? RES_WRPRT : transfer(NULL, from, sector, count); }
static DRESULT disk_do(BYTE d, BYTE cmd, void *buf) {
    if (!on) return RES_NOTRDY;
    if (cmd == GET_SECTOR_COUNT) *(LBA_t *)buf = card->csd.capacity;
    else if (cmd == GET_SECTOR_SIZE) *(WORD *)buf = card->csd.sector_size;
    else if (cmd != CTRL_SYNC) return RES_PARERR;       // each write waits until the card has it
    return RES_OK;
}

// ---------------------------------------------------------------- supply and bus

static void supply(bool give) {
    const segap_board_t *b = segap_board();
    if (b->sd.power < 0) return;
    gpio_set_level(b->sd.power, give != b->sd.power_low);
    gpio_set_direction(b->sd.power, GPIO_MODE_OUTPUT);
}

// Nothing may feed the card through its lines while its supply is off
static void lines(bool pull_up) {
    int8_t p[PINS];
    pins_of(p);
    for (int i = 0; i < PINS - 1; i++) {
        if (p[i] < 0) continue;
        gpio_config(&(gpio_config_t){ .pin_bit_mask = 1ull << p[i], .mode = GPIO_MODE_INPUT, .pull_up_en = pull_up });
    }
}

esp_err_t card_start(segap_why_t *why) {
    const segap_board_t *b = segap_board();
    int8_t p[PINS];
    pins_of(p);
    for (int i = 0; i < PINS; i++) {
        esp_err_t e = p[i] < 0 ? ESP_OK : segap_pin_claim(p[i], OWNER, why);
        if (e == ESP_OK) continue;
        while (i--) if (p[i] >= 0) segap_pin_release(p[i], OWNER);
        return e;
    }
    // The supply of GPIO39-48. It stays on: without it the switch for the card's own supply would have no level. Not adjustable, so
    // that others may share it.
    static esp_ldo_channel_handle_t ldo;
    if (b->sd.ldo >= 0 && !ldo && esp_ldo_acquire_channel(&(esp_ldo_channel_config_t){ .chan_id = b->sd.ldo, .voltage_mv = 3300 }, &ldo) != ESP_OK) {
        card_stop();
        return segap_fail(why, ESP_FAIL, "The supply of the card slot can't be switched on: another part of the firmware uses it with another voltage");
    }
    card = heap_caps_calloc(1, sizeof *card, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    chunk = heap_caps_aligned_alloc(64, CHUNK, MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA);
    if (card && chunk && (drive != FF_DRV_NOT_USED || ff_diskio_get_drive(&drive) == ESP_OK)) {
        ff_diskio_register(drive, &(ff_diskio_impl_t){ .init = disk_state, .status = disk_state, .read = disk_in, .write = disk_out, .ioctl = disk_do });
        return ESP_OK;
    }
    card_stop();
    return segap_fail(why, ESP_ERR_NO_MEM, "No memory for the SD card");
}

void card_stop(void) {
    card_off();
    if (drive != FF_DRV_NOT_USED) ff_diskio_unregister(drive);
    drive = FF_DRV_NOT_USED;
    free(card);
    free(chunk);
    card = NULL;
    chunk = NULL;
    int8_t p[PINS];
    pins_of(p);
    for (int i = 0; i < PINS; i++) if (p[i] >= 0) segap_pin_release(p[i], OWNER);
}

static bool bus_on(void) {
    const segap_board_t *b = segap_board();
    spi_bus_config_t bus = { .mosi_io_num = b->sd.mosi, .miso_io_num = b->sd.miso, .sclk_io_num = b->sd.clk, .quadwp_io_num = -1, .quadhd_io_num = -1 };
    if (spi_bus_initialize(SPI3_HOST, &bus, SPI_DMA_CH_AUTO) != ESP_OK) return false;
    gpio_set_pull_mode(b->sd.miso, GPIO_PULLUP_ONLY);       // an empty slot then reads 0xFF, and a command ends at once
    return true;
}

// The libraries report every command that an empty slot doesn't answer, and our log keeps their errors. The radio uses some of the same
// names, so they are silent only while we look.
static void hush(bool quiet) {
    static const char *const tags[] = { "sdmmc_cmd", "sdmmc_common", "sdmmc_init", "sdmmc_sd", "sdmmc_io", "sdspi_host", "sdspi_transaction" };
    static esp_log_level_t before[sizeof tags / sizeof *tags];
    for (size_t i = 0; i < sizeof tags / sizeof *tags; i++) {
        if (quiet) before[i] = esp_log_level_get(tags[i]);
        esp_log_level_set(tags[i], quiet ? ESP_LOG_NONE : before[i]);
    }
}

static card_found_t look(int khz) {
    sdspi_device_config_t device = SDSPI_DEVICE_CONFIG_DEFAULT();
    device.host_id = SPI3_HOST;
    device.gpio_cs = segap_board()->sd.cs;
    sdmmc_host_t host = SDSPI_HOST_DEFAULT();
    host.max_freq_khz = khz;
    sdspi_dev_handle_t h;
    if (sdspi_host_init_device(&device, &h) != ESP_OK) return CARD_NONE;
    host.slot = h;
    esp_err_t e = sdmmc_card_init(&host, card);
    on = e == ESP_OK && card->is_mem && card->csd.sector_size >= 512 && card->csd.sector_size <= FF_MAX_SS;
    if (on && card_readable()) return CARD_OK;
    on = false;
    sdspi_host_remove_device(h);
    return card->ocr ? CARD_BAD : CARD_NONE;                // ocr is set once a card has answered
}

card_found_t card_on(void) {
    card_off();
    vTaskDelay(pdMS_TO_TICKS(250));     // a card that hung, or was in another mode, starts clean
    lines(true);
    supply(true);
    vTaskDelay(pdMS_TO_TICKS(50));
    card_found_t found = CARD_NONE;
    hush(true);
    if (bus_on()) {
        for (int i = speed; i < (int)(sizeof speeds / sizeof *speeds); i++) {
            if ((found = look(speeds[i])) != CARD_BAD) { if (found == CARD_OK) speed = i; break; }
        }
        if (found == CARD_BAD) speed = 0;
        if (found != CARD_OK) spi_bus_free(SPI3_HOST);
    }
    hush(false);
    if (found != CARD_OK) card_off();
    return found;
}

void card_off(void) {
    if (on) {
        on = false;
        sdspi_host_remove_device(card->host.slot);
        spi_bus_free(SPI3_HOST);
    }
    protect = false;
    lines(false);
    supply(false);
}

bool card_is_on(void) { return on; }
bool card_alive(void) {
    hush(true);
    bool ok = on && (sdmmc_get_status(card) == ESP_OK || sdmmc_get_status(card) == ESP_OK);
    hush(false);
    return ok;
}
bool card_sector(uint32_t at, uint8_t out[512]) {
    if (!on || sdmmc_read_sectors(card, chunk, at, 1) != ESP_OK) return false;
    memcpy(out, chunk, 512);
    return true;
}
bool card_readable(void) { return on && sdmmc_read_sectors(card, chunk, 0, CHUNK / card->csd.sector_size) == ESP_OK; }
void card_write_protect(bool p) { protect = p; }
int card_drive(void) { return drive; }
uint64_t card_bytes(void) { return card ? (uint64_t)card->csd.capacity * card->csd.sector_size : 0; }
const char *card_maker_name(void) { return card && strncmp(card->cid.name, "N/A", 3) ? card->cid.name : ""; }      // what IDF says over SPI when the card has none
int card_khz(void) { return on ? card->real_freq_khz : 0; }
