#include "store_rules.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define DAY_MS 86400000LL
#define CLOCK_MS 1735689600000LL            // 2025: an earlier time is a board without a clock

const store_limits_t store_kinds[STORE_KINDS] = {
    [STORE_LOGS]    = { "logs", 30, 200, 0, true, NULL },
    [STORE_TRAFFIC] = { "traffic", 366, 20, 0, true, "time,kind,name,rx_bytes,tx_bytes\n" },
    [STORE_REPORTS] = { "reports", 0, 0, 0, true, NULL },
    [STORE_TRACK]   = { "track", 90, 50, 0, true, "time,lat,lon,alt_m,speed_kmh,course_deg,acc_m,sats\n" },
    [STORE_CONFIG]  = { "config", 0, 0, 50, false, NULL },
    [STORE_CRASH]   = { "crash", 0, 0, 20, false, NULL },
    [STORE_IMAGES]  = { "images", 0, 0, 0, false, NULL },
    [STORE_SIGNALS] = { "signals", 90, 2000, 0, true, NULL },
    [STORE_DECODED] = { "decoded", 366, 500, 0, true, NULL },
};

int store_kind(const char *dir) {
    for (int i = 0; i < STORE_KINDS; i++) if (!strcmp(store_kinds[i].dir, dir)) return i;
    return -1;
}

static size_t part_ok(const char *p) {
    size_t n = strspn(p, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-");
    return *p == '.' || n > STORE_NAME_MAX ? 0 : n;
}

bool store_path_ok(const char *path, bool dir) {
    size_t n = path ? part_ok(path) : 0;
    if (!n || n > 24) return false;
    if (dir) return !path[n];
    if (path[n] != '/') return false;
    size_t m = part_ok(path + n + 1);
    return m && !path[n + 1 + m] && path[n + m] != '.';     // FAT drops a dot at the end
}

void store_stamp(char out[24], int64_t now_ms, unsigned start) {
    if (now_ms < CLOCK_MS) { snprintf(out, 24, "start-%04u", start % 10000); return; }
    time_t t = now_ms / 1000;
    struct tm c;
    gmtime_r(&t, &c);
    strftime(out, 24, "%Y-%m-%d_%H%M%S", &c);
}

void store_day_path(char out[STORE_PATH_MAX], store_kind_t kind, int64_t now_ms, unsigned start, unsigned part) {
    char day[24], number[12] = "";
    store_stamp(day, now_ms, start);
    if (now_ms >= CLOCK_MS) day[kind == STORE_TRAFFIC ? 7 : 10] = 0;
    if (part > 1) snprintf(number, sizeof number, "_%02u", part);
    snprintf(out, STORE_PATH_MAX, "%s/%s%s.%s", store_kinds[kind].dir, day, number, kind == STORE_LOGS ? "log" : kind == STORE_SIGNALS || kind == STORE_DECODED ? "jsonl" : "csv");
}

unsigned store_start_of(const char *name) { return strncmp(name, "start-", 6) ? 0 : strtoul(name + 6, NULL, 10); }

int64_t store_fat_ms(uint16_t date, uint16_t time) {
    struct tm c = { .tm_year = (date >> 9) + 80, .tm_mon = (date >> 5 & 15) - 1, .tm_mday = date & 31, .tm_hour = time >> 11, .tm_min = time >> 5 & 63, .tm_sec = (time & 31) * 2 };
    // Days since 1970: March is the first month, so that the leap day is the last one
    int y = c.tm_year + 1900 - (c.tm_mon < 2), m = (c.tm_mon + 10) % 12;
    int64_t days = 365LL * y + y / 4 - y / 100 + y / 400 + (m * 306 + 5) / 10 + c.tm_mday - 1 - 719468;
    int64_t ms = (days * 86400 + c.tm_hour * 3600 + c.tm_min * 60 + c.tm_sec) * 1000;
    return ms < CLOCK_MS ? 0 : ms;
}

static int by_name(const void *a, const void *b) { return strcmp(((const store_file_t *)a)->name, ((const store_file_t *)b)->name); }
static int by_age(const void *a, const void *b) {
    int64_t x = ((const store_file_t *)a)->ms, y = ((const store_file_t *)b)->ms;
    return x < y ? -1 : x > y ? 1 : by_name(a, b);
}
void store_sort_by_age(store_file_t *f, int n) { if (n > 1) qsort(f, n, sizeof *f, by_age); }
void store_sort_by_name(store_file_t *f, int n) { if (n > 1) qsort(f, n, sizeof *f, by_name); }

int store_too_many(const store_file_t *f, int n, const store_limits_t *k, int64_t now_ms, const char *keep) {
    uint64_t sum = 0;
    for (int i = 0; i < n; i++) sum += f[i].size;
    int go = 0;
    for (; go < n && !(keep && !strcmp(f[go].name, keep)); go++) {
        bool old = k->days && now_ms >= CLOCK_MS && f[go].ms && now_ms - f[go].ms > k->days * DAY_MS;
        if (!old && !(k->mb && sum > (uint64_t)k->mb << 20) && !(k->files && n - go > k->files)) break;
        sum -= f[go].size;
    }
    return go;
}

uint32_t store_reserve_mb(uint32_t total_mb) {
    uint32_t r = total_mb / 50 > 100 ? total_mb / 50 : 100;
    return r < total_mb / 10 ? r : total_mb / 10;
}

store_boot_t store_boot(const uint8_t s[512], uint32_t *next) {
    if (s[510] != 0x55 || s[511] != 0xAA) return STORE_BOOT_UNKNOWN;
    if (!memcmp(s + 3, "EXFAT   ", 8)) return STORE_BOOT_EXFAT;
    if (!memcmp(s + 3, "NTFS    ", 8)) return STORE_BOOT_NTFS;
    if (!memcmp(s + 82, "FAT32", 5) || !memcmp(s + 54, "FAT1", 4)) return STORE_BOOT_FAT;
    const uint8_t *p = s + 446;
    *next = p[8] | p[9] << 8 | p[10] << 16 | (uint32_t)p[11] << 24;
    return p[4] && *next ? STORE_BOOT_MBR : STORE_BOOT_UNKNOWN;
}

uint32_t store_cluster(uint64_t bytes) { return bytes < 4ull << 30 ? 0 : bytes <= 64ull << 30 ? 32768 : 65536; }
unsigned store_look_again_s(int64_t empty_s) { return empty_s < 300 ? 10 : 60; }
