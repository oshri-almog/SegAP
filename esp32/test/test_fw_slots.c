// Which firmware starts after updates, failed trials and power cuts: fw_slots.c with ESP-IDF's own code for the OTA data and the
// boot loader's choice. test/run.sh cuts those functions out of esp_ota_ops.c, bootloader_common_loader.c and
// bootloader_utility.c into idf_ota.inc. Only the flash, the images and the partition table are models.
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "fw_slots.h"

#define CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE 1
#define ESP_LOGD(...) ((void)0)
#define ESP_LOGI(...) ((void)0)
#define ESP_LOGW(...) ((void)0)
#define ESP_LOGE(...) ((void)0)
#define MAX(a, b) ((a) > (b) ? (a) : (b))
#define MIN(a, b) ((a) < (b) ? (a) : (b))
#define SUB_TYPE_ID(i) (i & 0x0F)
#define FLASH_SECTOR_SIZE 4096
#define FACTORY_INDEX (-1)
#define INVALID_INDEX (-99)

typedef struct { uint32_t offset, size; } esp_partition_pos_t;
typedef struct { esp_partition_pos_t ota_info, factory, test, ota[16]; uint32_t app_count; } bootloader_state_t;

// ---------------------------------------------------------------- the flash

static uint8_t otaflash[2 * FLASH_SECTOR_SIZE];
static const esp_partition_t otadata_part = { ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_OTA, 0x19000, 0x2000, 0x1000, "otadata" };
static const esp_partition_t app[2] = {
    { ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_APP_OTA_MIN, 0x20000, 0x400000, 0x1000, "ota_0" },
    { ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_APP_OTA_MIN + 1, 0x420000, 0x400000, 0x1000, "ota_1" } };
static int image[2];                // 0 = none or half written, else its version
static int running, writes_left;    // writes_left: the power goes after that many erases and writes

static bool power(void) { return writes_left > 0 && writes_left-- > 0; }

const esp_partition_t *esp_partition_find_first(int type, int subtype, const char *label) {
    (void)label;
    if (type == ESP_PARTITION_TYPE_DATA) return &otadata_part;
    int i = subtype - ESP_PARTITION_SUBTYPE_APP_OTA_MIN;
    return i == 0 || i == 1 ? &app[i] : NULL;
}
static esp_err_t esp_partition_mmap(const esp_partition_t *p, size_t at, size_t n, int kind, const void **out, int *h) {
    (void)p; (void)n; (void)kind; (void)h;
    *out = otaflash + at;
    return ESP_OK;
}
static void esp_partition_munmap(int h) { (void)h; }
esp_err_t esp_partition_read(const esp_partition_t *p, size_t at, void *d, size_t n) { assert(p == &otadata_part); memcpy(d, otaflash + at, n); return ESP_OK; }
esp_err_t esp_partition_erase_range(const esp_partition_t *p, size_t at, size_t n) {
    if (p == &otadata_part && power()) memset(otaflash + at, 0xFF, n);
    return ESP_OK;
}
esp_err_t esp_partition_write(const esp_partition_t *p, size_t at, const void *d, size_t n) {
    if (p == &otadata_part && power()) memcpy(otaflash + at, d, n);
    return ESP_OK;
}
static uint32_t esp_rom_crc32_le(uint32_t c, const uint8_t *p, uint32_t n) {
    for (c = ~c; n--; ) {
        c ^= *p++;
        for (int i = 0; i < 8; i++) c = c >> 1 ^ (0xEDB88320u & -(c & 1));
    }
    return ~c;
}
uint8_t esp_ota_get_app_partition_count(void) { return 2; }
static esp_err_t image_validate(const esp_partition_t *p, int mode) { (void)mode; return image[p == &app[1]] ? ESP_OK : ESP_FAIL; }
static const esp_partition_t *find_default_boot_partition(void) { return &app[0]; }
const esp_partition_t *esp_ota_get_running_partition(void) { return &app[running]; }
const esp_partition_t *esp_ota_get_next_update_partition(const esp_partition_t *from) { (void)from; return &app[!running]; }
static int bootloader_common_read_otadata(const esp_partition_pos_t *at, void *two) {
    (void)at;
    for (int i = 0; i < 2; i++) memcpy((uint8_t *)two + 32 * i, otaflash + FLASH_SECTOR_SIZE * i, 32);
    return ESP_OK;
}
static bool esp_flash_encryption_enabled(void) { return false; }
static bool ota_has_initial_contents;

#include "idf_ota.inc"

static esp_err_t write_otadata(esp_ota_select_entry_t *e, uint32_t offset, bool encrypted) {
    (void)encrypted;
    memset(otaflash + offset - 0x19000, 0xFF, FLASH_SECTOR_SIZE);
    memcpy(otaflash + offset - 0x19000, e, sizeof *e);
    return ESP_OK;
}
#include "idf_boot.inc"

// As the real one: refuses during a trial, drops the entry of the other slot, and that slot's image is gone from here on
esp_err_t esp_ota_begin(const esp_partition_t *p, size_t n, esp_ota_handle_t *h) {
    esp_ota_img_states_t s;
    assert(n == OTA_WITH_SEQUENTIAL_WRITES && p != &app[running]);
    if (esp_ota_get_state_partition(&app[running], &s) == ESP_OK && s == ESP_OTA_IMG_PENDING_VERIFY) return ESP_ERR_INVALID_STATE;
    erase_last_boot_app_partition(true);
    if (power()) image[p == &app[1]] = 0;
    *h = 1;
    return ESP_OK;
}

// ---------------------------------------------------------------- the board

static bool trial;
static void boot(void) {
    static const bootloader_state_t bs = { .ota_info = { 0x19000, 0x2000 }, .app_count = 2 };
    writes_left = 1 << 30;
    int first = bootloader_utility_get_selected_boot_partition(&bs), at = -1;
    for (int i = first; i >= 0 && at < 0; i--) if (image[i]) at = i;        // bootloader_utility_load_boot_image()
    for (int i = first + 1; i < 2 && at < 0; i++) if (i >= 0 && image[i]) at = i;
    assert(at >= 0);
    if (ota_has_initial_contents) {                                         // set_actual_ota_seq()
        esp_ota_select_entry_t e;
        memset(&e, 0xFF, sizeof e);
        e.ota_seq = (uint32_t)at + 1;
        e.ota_state = ESP_OTA_IMG_VALID;
        e.crc = bootloader_common_ota_select_crc(&e);
        write_otadata(&e, 0x19000, false);
    }
    running = at;
    esp_ota_img_states_t s;
    trial = esp_ota_get_state_partition(&app[at], &s) == ESP_OK && s == ESP_OTA_IMG_PENDING_VERIFY;
}
static void fresh(void) {       // flashed over USB
    memset(otaflash, 0xFF, sizeof otaflash);
    image[0] = 1;
    image[1] = 0;
    boot();
    assert(running == 0 && !trial);
}
static void begin(void) { esp_ota_handle_t h; assert(fw_slots_begin(&app[!running], &h) == ESP_OK); }
static void finish(int version) { image[!running] = version; assert(esp_ota_set_boot_partition(&app[!running]) == ESP_OK); }
static void update(int version) { begin(); finish(version); }
static void prove(void) { assert(esp_ota_mark_app_valid_cancel_rollback() == ESP_OK); trial = false; }
static int version(void) { return image[running]; }

int main(void) {
    for (int turn = 0; turn < 2; turn++) {      // the good firmware in either slot
        // written, proven
        fresh();
        if (turn) { update(1); boot(); assert(trial && running == 1); prove(); boot(); }
        assert(version() == 1 && !trial);

        // written twice without a restart in between, then the second one fails its trial
        update(2);
        update(3);
        boot();
        assert(version() == 3 && trial);
        assert(esp_ota_check_rollback_is_possible());
        boot();
        assert(version() == 1 && !trial);       // before the repair: on trial again
        boot();
        assert(version() == 1 && !trial);       // before the repair: the bad firmware, and for good

        // the second one breaks off: the running firmware stays, without a trial
        update(2);
        begin();
        boot();
        assert(version() == 1 && !trial);

        // the power goes at any step of the second begin: something proven or on trial starts, never nothing
        for (int cut = 0; cut < 8; cut++) {
            fresh();
            if (turn) { update(1); boot(); prove(); boot(); }
            update(2);
            writes_left = cut;
            begin();
            boot();
            assert(version() == 1 || (version() == 2 && trial));
            boot();
            boot();
            assert(version() == 1);
        }
    }
    // back and forth between two proven ones as often as somebody likes; one on trial that is left is not run again
    fresh();
    update(2); boot(); prove(); boot();
    for (int i = 0; i < 6; i++) {
        assert(version() == (i % 2 ? 1 : 2) && !trial && esp_ota_check_rollback_is_possible());
        assert(fw_slots_back() == ESP_OK);
        boot();
        assert(version() == (i % 2 ? 2 : 1) && !trial);
        boot();
        assert(version() == (i % 2 ? 2 : 1) && !trial);
    }
    update(3); boot();
    assert(trial && fw_slots_back() == ESP_OK);
    boot();
    assert(version() != 3 && !trial && !esp_ota_check_rollback_is_possible());
    for (int cut = 0; cut < 6; cut++) {         // the power goes meanwhile: one of the two starts
        fresh();
        update(2); boot(); prove(); boot();
        writes_left = cut;
        fw_slots_back();
        boot();
        assert(version() == 1 || version() == 2);
        boot();
        assert(version() == 1 || version() == 2);
    }
    puts("fw_slots: ok");
}
