// The files under /segap, on FatFs without ESP-IDF's file functions: one task uses them, and the PC test runs the same code on a
// pretended card (test/test_store.c). FAT has no journal. So a log line is appended and the file closed at once, and a whole file is
// written beside the old one and renamed; what a power cut leaves in the middle of that is put right at the next mount.
#pragma once
#include "cJSON.h"
#include "ff.h"
#include "store_rules.h"

typedef struct {
    FATFS *fs;                      // NULL = not mounted
    char drive[4];                  // "0:"
    char label[16];                 // the card's name, "" = none
    unsigned start;                 // for names without a clock
    uint32_t total_mb, free_mb;     // as of store_fs_space()
} store_fs_t;

FRESULT store_fs_mount(store_fs_t *s, int drive, bool write);   // write: clears up, makes /segap
void store_fs_unmount(store_fs_t *s);
// Everything on the card goes. work: 64 KB. The card isn't mounted afterwards.
FRESULT store_fs_format(store_fs_t *s, int drive, uint64_t bytes, void *work, size_t size);

FRESULT store_fs_append(store_fs_t *s, const char *path, const char *text, size_t n);   // also for kinds with a first line of their own
void store_fs_log_path(store_fs_t *s, char out[STORE_PATH_MAX], int64_t now_ms);        // today's part that has room
FRESULT store_fs_put(store_fs_t *s, const char *path, const void *data, size_t n);
FRESULT store_fs_read(store_fs_t *s, const char *path, size_t at, void *buf, size_t *n);
FRESULT store_fs_delete(store_fs_t *s, const char *path);
// By name from the from-th on: [{ name, size, time }], time in seconds since 1970, null when written without a clock. dir "": the folders, with size and time of
// all their files together and their number as `files`. Names that segap_store doesn't make itself are left out.
FRESULT store_fs_list(store_fs_t *s, const char *dir, int from, int max, cJSON **out);
bool store_fs_newest(store_fs_t *s, store_kind_t kind, char name[STORE_NAME_MAX + 1]);

FRESULT store_fs_space(store_fs_t *s);
// Throws away what is too old or too much, and with the card nearly full more of it. keep: the paths being written now, 2 of them
FRESULT store_fs_clean(store_fs_t *s, int64_t now_ms, unsigned log_days, const char *log, const char *track);
