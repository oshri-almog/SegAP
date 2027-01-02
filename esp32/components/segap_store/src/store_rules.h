// The card's rules: what lies where, names, what may be thrown away, what an unreadable card is. Plain C, tested on a PC (test/test_store.c).
//
// Everything lies under /segap; other files on the card are neither shown nor touched. Times and dates are UTC.
//   logs/2027-01-01.log, 2027-01-01_02.log ...   the log; a new part at 8 MB
//   traffic/2027-01.csv   track/2027-01-01.csv   lines of segap_store_line()
//   config/2027-01-01_101500-<rev8>.json         the configuration after each change, passwords masked
//   crash/2027-01-01_101500.txt                  a short crash report
//   reports/...                                  the agent's, for the time without the server; it removes them itself
//   signals/2027-01-01.jsonl   decoded/2027-01-01.jsonl   what segap_rtl433 received, one JSON object in each line
//   images/<sha256>.bin                          the agent's: firmware for HaLow boards; it removes them itself
// Without a clock "start-0007" stands for the date: the 7th start of this kind on this card.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define STORE_NAME_MAX  80                  // a file's name ("<sha256>.bin" has 68)
#define STORE_PATH_MAX  112                 // "dir/name" with the final 0
#define STORE_LOG_PART  (8u << 20)

typedef enum { STORE_LOGS, STORE_TRAFFIC, STORE_REPORTS, STORE_TRACK, STORE_CONFIG, STORE_CRASH, STORE_IMAGES, STORE_SIGNALS, STORE_DECODED, STORE_KINDS } store_kind_t;
typedef struct {
    const char *dir;
    uint16_t days;                          // older ones go, 0 = any age (logs: the configuration says)
    uint16_t mb;                            // all together, 0 = no limit
    uint16_t files;                         // 0 = no limit
    bool spare;                             // may go when the card gets full: signals, decoded, then in the order of this list
    const char *head;                       // the first line of a new CSV file
} store_limits_t;
extern const store_limits_t store_kinds[STORE_KINDS];
int store_kind(const char *dir);            // index or -1

// "logs/2027-01-01.log": letters, digits, '.', '_' and '-', two parts, none begins with a dot. dir: only the first part.
bool store_path_ok(const char *path, bool dir);

// "<dir>/<date or start>[_<part>].<ext>"; now_ms 0 = no clock. part 1 has no number. For traffic the date is the month.
void store_day_path(char out[STORE_PATH_MAX], store_kind_t kind, int64_t now_ms, unsigned start, unsigned part);
// "2027-01-01_101500" or "start-0007"
void store_stamp(char out[24], int64_t now_ms, unsigned start);
unsigned store_start_of(const char *name);  // 7 for "start-0007...", else 0
int64_t store_fat_ms(uint16_t date, uint16_t time);     // FAT's time of a file; 0 = written without a clock

typedef struct { int64_t ms; uint32_t size; char name[STORE_NAME_MAX + 1]; } store_file_t;
void store_sort_by_age(store_file_t *f, int n);         // oldest first
void store_sort_by_name(store_file_t *f, int n);
// How many of the oldest have to go. f is sorted by age; keep (may be NULL): a file that is being written, it stays.
int store_too_many(const store_file_t *f, int n, const store_limits_t *k, int64_t now_ms, const char *keep);

// Room that stays free: 2 %, at least 100 MB, at most a tenth of the card
uint32_t store_reserve_mb(uint32_t total_mb);

// A sector that could be the beginning of a file system. MBR: *next is where its first partition begins.
typedef enum { STORE_BOOT_UNKNOWN, STORE_BOOT_FAT, STORE_BOOT_EXFAT, STORE_BOOT_NTFS, STORE_BOOT_MBR } store_boot_t;
store_boot_t store_boot(const uint8_t sector[512], uint32_t *next);

// Cluster size for formatting; 0 = FatFs chooses (a small card, possibly FAT16)
uint32_t store_cluster(uint64_t bytes);
// Seconds until the next look into an empty slot
unsigned store_look_again_s(int64_t empty_s);
