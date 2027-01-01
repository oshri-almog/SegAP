// The configuration store on the real LittleFS in memory, with the power cut at every single write to the flash.
// S=components/segap/src; J=<esp-idf>/components/json/cJSON; L=<an app>/managed_components/joltwallet__littlefs/src/littlefs
// gcc -g -std=gnu11 -fsanitize=address,undefined -Wall -Wextra -DLFS_NO_DEBUG -DLFS_NO_WARN -DLFS_NO_ERROR -I $S -I $J -I $L
//     test/test_config_power.c $S/config_rules.c $S/config_store.c $S/channels.c $S/text.c $L/lfs.c $L/lfs_util.c $J/cJSON.c -lm
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "config_store.h"
#include "lfs.h"

#define BLOCK 4096
#define BLOCKS 32
static uint8_t flash[BLOCK * BLOCKS];
static long left = -1;              // writes and erases until the power goes; -1 = never
static bool on(void) { if (left == 0) return false; if (left > 0) left--; return true; }

static int bd_read(const struct lfs_config *c, lfs_block_t b, lfs_off_t o, void *to, lfs_size_t n) { (void)c; memcpy(to, flash + b * BLOCK + o, n); return 0; }
static int bd_prog(const struct lfs_config *c, lfs_block_t b, lfs_off_t o, const void *from, lfs_size_t n) {
    (void)c;
    bool last = left == 1;          // the write in which the power goes is torn: half of it arrives
    if (!on()) return LFS_ERR_IO;
    const uint8_t *p = from;
    for (lfs_size_t i = 0; i < (last ? n / 2 : n); i++) flash[b * BLOCK + o + i] &= p[i];
    return last ? LFS_ERR_IO : 0;
}
static int bd_erase(const struct lfs_config *c, lfs_block_t b) { (void)c; if (!on()) return LFS_ERR_IO; memset(flash + b * BLOCK, 0xFF, BLOCK); return 0; }
static int bd_sync(const struct lfs_config *c) { (void)c; return 0; }
// the sizes of esp_littlefs
static const struct lfs_config conf = { .read = bd_read, .prog = bd_prog, .erase = bd_erase, .sync = bd_sync, .read_size = 128, .prog_size = 128,
    .block_size = BLOCK, .block_count = BLOCKS, .block_cycles = 512, .cache_size = 512, .lookahead_size = 128 };
static lfs_t fs;

static const char *const paths[2] = { "/config.a", "/config.b" };
static bool load(int slot, uint8_t **d, size_t *n) {
    lfs_file_t f;
    if (lfs_file_open(&fs, &f, paths[slot], LFS_O_RDONLY)) return false;
    *n = lfs_file_size(&fs, &f);
    *d = malloc(*n + 1);
    bool ok = lfs_file_read(&fs, &f, *d, *n) == (lfs_ssize_t)*n;
    lfs_file_close(&fs, &f);
    if (!ok) free(*d);
    return ok;
}
// What write_file() in config.c comes to: esp_littlefs syncs once after opening
static bool save(int slot, const uint8_t *d, size_t n) {
    lfs_file_t f;
    if (lfs_file_open(&fs, &f, "/config.new", LFS_O_WRONLY | LFS_O_CREAT | LFS_O_TRUNC)) return false;
    bool ok = !lfs_file_sync(&fs, &f) && lfs_file_write(&fs, &f, d, n) == (lfs_ssize_t)n && !lfs_file_sync(&fs, &f);
    ok = !lfs_file_close(&fs, &f) && ok;
    return ok && !lfs_rename(&fs, "/config.new", paths[slot]);
}
static void guard(bool x) { (void)x; }
static void no_hash(const void *d, size_t n, char out[65]) { (void)d; (void)n; memset(out, '0', 64); out[64] = 0; }
static const cfg_io_t io = { load, save, guard, no_hash };

static void close_store(cfg_store_t *s) { cfg_rules_wipe(s->doc); cfg_rules_wipe(s->pw); cfg_rules_wipe(s->back); cfg_rules_wipe(s->back_pw); cJSON_Delete(s->later); memset(s, 0, sizeof *s); }
static const char *ssid(const cfg_store_t *s) { return cJSON_GetObjectItem(s->doc, "ssid")->valuestring; }
static cfg_result_t name(cfg_store_t *s, const char *v, bool server) {
    cJSON *d = cJSON_Duplicate(s->doc, true), *p = cJSON_CreateArray();
    uint32_t bits;
    cJSON_ReplaceItemInObject(d, "ssid", cJSON_CreateString(v));
    cfg_result_t r = cfg_store_put(s, d, server ? CFG_BY_SERVER : CFG_BY_CONSOLE, p, &bits);
    cJSON_Delete(d); cJSON_Delete(p);
    return r;
}

typedef enum { LOCAL, TRIAL, TRIAL_AGAIN, CONFIRM, UNDO, OPS } op_t;
int main(void) {
    static uint8_t before[sizeof flash];
    long cuts = 0;
    for (int op = LOCAL; op < OPS; op++) for (int round = 0; round < 3; round++) {
        cfg_store_t s;
        left = -1;
        memset(flash, 0xFF, sizeof flash);
        assert(!lfs_format(&fs, &conf) && !lfs_mount(&fs, &conf));
        assert(cfg_store_load(&s, &io, NULL) == CFG_EMPTY && cfg_store_first(&s, cfg_rules_default("START", "test-pass-1")) == CFG_OK);
        for (int i = 0; i <= round; i++) assert(name(&s, "OTHER", false) == CFG_OK && name(&s, "OLD", false) == CFG_OK);    // both files, both ways round
        if (round == 1) assert(name(&s, "X", false) == CFG_OK && name(&s, "Y", false) == CFG_OK && name(&s, "OLD", false) == CFG_OK);
        if (op >= TRIAL_AGAIN) assert(name(&s, "T1", true) == CFG_OK && s.trial);
        close_store(&s);
        lfs_unmount(&fs);
        memcpy(before, flash, sizeof flash);
        bool done = false;
        for (long k = 1; !done; k++, cuts++) {
            memcpy(flash, before, sizeof flash);
            left = -1;
            assert(!lfs_mount(&fs, &conf));
            cfg_store_load(&s, &io, NULL);                // ends a trial: opened again below, before the cut is armed
            if (op >= TRIAL_AGAIN) assert(name(&s, "T1", true) == CFG_OK && s.trial);
            left = k;
            uint32_t bits;
            cfg_result_t r = op == CONFIRM ? cfg_store_confirm(&s) : op == UNDO ? cfg_store_undo(&s, &bits) : name(&s, "NEW", op != LOCAL);
            done = left != 0;                       // the power outlasted the operation
            assert(done ? r == CFG_OK : true);
            close_store(&s);
            left = 0;                               // the power is off: this only frees the memory
            lfs_unmount(&fs);
            left = -1;
            assert(!lfs_mount(&fs, &conf));
            cfg_loaded_t got = cfg_store_load(&s, &io, NULL);
            assert(got != CFG_EMPTY);
            const char *v = ssid(&s);
            bool ok = op == LOCAL ? !strcmp(v, "OLD") || !strcmp(v, "NEW") : op == CONFIRM ? !strcmp(v, "OLD") || !strcmp(v, "T1") : !strcmp(v, "OLD");
            if (op == LOCAL && done) ok = !strcmp(v, "NEW");
            if (op == CONFIRM && done) ok = !strcmp(v, "T1");
            if (!ok) { printf("operation %d, power cut at write %ld: came back with %s\n", op, k, v); abort(); }
            assert(name(&s, "AFTER", false) == CFG_OK);     // and it goes on working
            close_store(&s);
            lfs_unmount(&fs);
        }
    }
    printf("power: %ld cuts, all good\n", cuts);
}
