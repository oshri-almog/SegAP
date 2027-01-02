// The SD card: rules, files on ESP-IDF's FatFs with power cuts at every single write, and the task with cards that come, go and fail.
#include <assert.h>
#include <pthread.h>
#include <stdarg.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>
#include <fcntl.h>
#include "../src/store.c"
#include "../src/store_fs.c"
#include "diskio.h"

static int checks;
#define CHECK(x) do { checks++; if (!(x)) { printf("%s:%d: %s\n", __FILE__, __LINE__, #x); exit(1); } } while (0)

// ---------------------------------------------------------------- the pretended card

#define BLOCK 128                       // sectors
static struct {
    uint8_t **block;                    // BLOCK sectors each, NULL = zeros
    uint32_t sectors;
    bool there, bad, powered, protect;  // bad: answers, but can't be used
    bool no_write, no_read, deaf;       // errors; deaf: pulled out with the supply on
    long cut;                           // writes until the power goes, -1 = never; afterwards nothing arrives, but nobody notices
    long writes;
    int looks;
} disk = { .cut = -1 };
typedef struct { uint32_t sector; uint8_t old[512]; } undo_t;
static undo_t *undo;
static size_t undo_n, undo_room;
static bool keep_undo;

static uint8_t *at(uint32_t sector, bool make) {
    uint8_t **b = &disk.block[sector / BLOCK];
    if (!*b && make) *b = calloc(BLOCK, 512);
    return *b ? *b + sector % BLOCK * 512 : NULL;
}
static void new_card(uint64_t mb) {
    if (disk.block) for (uint32_t i = 0; i <= disk.sectors / BLOCK; i++) free(disk.block[i]);
    free(disk.block);
    disk.sectors = mb << 11;
    disk.block = calloc(disk.sectors / BLOCK + 1, sizeof *disk.block);
    disk.there = true;
    disk.bad = disk.protect = disk.no_write = disk.no_read = disk.deaf = false;
}
static void raw_write(uint32_t sector, const uint8_t *from) {
    static const uint8_t zero[512];
    uint8_t *p = at(sector, memcmp(from, zero, 512));
    if (keep_undo) {
        if (undo_n == undo_room) undo = realloc(undo, (undo_room = undo_room ? undo_room * 2 : 1024) * sizeof *undo);
        undo[undo_n].sector = sector;
        if (p) memcpy(undo[undo_n].old, p, 512); else memset(undo[undo_n].old, 0, 512);
        undo_n++;
    }
    if (p) memcpy(p, from, 512);
}
static void go_back(void) {
    keep_undo = false;
    while (undo_n) { undo_n--; raw_write(undo[undo_n].sector, undo[undo_n].old); }
}

PARTITION VolToPart[FF_VOLUMES] = { { 0, 0 }, { 1, 0 } };
DSTATUS disk_status(BYTE d) { return !disk.powered ? STA_NOINIT : disk.protect ? STA_PROTECT : 0; }
DSTATUS disk_initialize(BYTE d) { return disk_status(d); }
DRESULT disk_read(BYTE d, BYTE *to, LBA_t sector, UINT n) {
    if (!disk.powered || disk.deaf || disk.no_read || sector + n > disk.sectors) return RES_ERROR;
    for (; n--; sector++, to += 512) { const uint8_t *p = at(sector, false); if (p) memcpy(to, p, 512); else memset(to, 0, 512); }
    return RES_OK;
}
DRESULT disk_write(BYTE d, const BYTE *from, LBA_t sector, UINT n) {
    if (!disk.powered || disk.deaf || disk.no_write || disk.protect || sector + n > disk.sectors) return RES_ERROR;
    for (; n--; sector++, from += 512) {
        disk.writes++;
        if (!disk.cut) continue;
        if (disk.cut > 0) disk.cut--;
        raw_write(sector, from);
    }
    return RES_OK;
}
DRESULT disk_ioctl(BYTE d, BYTE cmd, void *buf) {
    if (cmd == GET_SECTOR_COUNT) *(LBA_t *)buf = disk.sectors;
    else if (cmd == GET_SECTOR_SIZE) *(WORD *)buf = 512;
    else if (cmd != CTRL_SYNC) return RES_PARERR;
    return RES_OK;
}
DWORD get_fattime(void) {
    time_t t = segap_time_ms() / 1000;
    struct tm c;
    gmtime_r(&t, &c);
    if (c.tm_year < 80) return 1 << 21 | 1 << 16;
    return (DWORD)(c.tm_year - 80) << 25 | (c.tm_mon + 1) << 21 | c.tm_mday << 16 | c.tm_hour << 11 | c.tm_min << 5 | c.tm_sec >> 1;
}

static const char *pins_taken;
esp_err_t card_start(segap_why_t *why) { return pins_taken ? segap_fail(why, ESP_ERR_INVALID_STATE, "%s", pins_taken) : ESP_OK; }
void card_stop(void) { card_off(); }
card_found_t card_on(void) { card_off(); disk.looks++; if (!disk.there || disk.deaf) return CARD_NONE; if (disk.bad) return CARD_BAD; disk.powered = true; return CARD_OK; }
void card_off(void) { disk.powered = disk.protect = false; }
bool card_is_on(void) { return disk.powered; }
bool card_alive(void) { return disk.powered && disk.there && !disk.deaf; }
bool card_sector(uint32_t sector, uint8_t out[512]) { return disk_read(0, out, sector, 1) == RES_OK; }
bool card_readable(void) { uint8_t b[512]; return card_sector(0, b); }
void card_write_protect(bool on) { disk.protect = on; }
int card_drive(void) { return 0; }
uint64_t card_bytes(void) { return (uint64_t)disk.sectors * 512; }
const char *card_maker_name(void) { return "SD32G"; }
int card_khz(void) { return 20000; }

// ---------------------------------------------------------------- FreeRTOS: one thread at a time, time of our own

struct queue { int n, room; size_t size; char *items; };
struct thread { pthread_t id; void (*fn)(void *); void *arg; int64_t wake; QueueHandle_t on; bool gone; };
static int64_t now_ms_;
static pthread_mutex_t baton = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t turn = PTHREAD_COND_INITIALIZER;
static struct thread *running;          // NULL = the test
static struct thread *the_task;
static int locked;

static void pass_to(struct thread *t, struct thread *self) {
    running = t;
    pthread_cond_broadcast(&turn);
    while (running != self) pthread_cond_wait(&turn, &baton);
}
static void *thread_main(void *p) {
    struct thread *t = p;
    pthread_mutex_lock(&baton);
    while (running != t) pthread_cond_wait(&turn, &baton);
    t->fn(t->arg);
    return NULL;
}
// The test waits: the task runs whenever its time has come
static bool step(int64_t until) {
    struct thread *t = the_task;
    if (t && (t->wake <= until || (t->on && t->on->n))) {
        if (!(t->on && t->on->n) && t->wake > now_ms_) now_ms_ = t->wake;
        pass_to(t, NULL);
        if (t->gone) { pthread_mutex_unlock(&baton); pthread_join(t->id, NULL); pthread_mutex_lock(&baton); if (the_task == t) the_task = NULL; free(t); }
        return true;
    }
    if (until > now_ms_) now_ms_ = until;
    return false;
}
static void run_s(int s) { for (int64_t until = now_ms_ + s * 1000; step(until);) {} }

QueueHandle_t xQueueCreate(int n, size_t size) { QueueHandle_t q = calloc(1, sizeof *q); q->room = n; q->size = size; q->items = calloc(n, size); return q; }
int xQueueSend(QueueHandle_t q, const void *item, uint32_t ms) { if (q->n == q->room) return 0; memcpy(q->items + q->n++ * q->size, item, q->size); return 1; }
int xQueueReceive(QueueHandle_t q, void *item, uint32_t ms) {
    if (!q->n && ms) {
        CHECK(!locked && running);      // nobody waits with the lock
        running->wake = now_ms_ + ms;
        running->on = q;
        pass_to(NULL, running);
        the_task->on = NULL;
    }
    if (!q->n) return 0;
    memcpy(item, q->items, q->size);
    memmove(q->items, q->items + q->size, --q->n * q->size);
    return 1;
}
SemaphoreHandle_t xSemaphoreCreateBinary(void) { return xQueueCreate(1, 1); }
SemaphoreHandle_t xSemaphoreCreateMutex(void) { QueueHandle_t q = xQueueCreate(1, 1); q->n = 1; return q; }
static bool no_patience;                // the caller's time is over before the task has begun
int xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms) {
    if (s == lock) { CHECK(!locked); locked++; return 1; }
    CHECK(!locked && !running);
    int64_t until = now_ms_ + (no_patience ? 0 : ms);
    while (!s->n && !no_patience && step(until)) {}
    return s->n ? (s->n = 0, 1) : 0;
}
int xSemaphoreGive(SemaphoreHandle_t s) { if (s == lock) { CHECK(locked == 1); locked = 0; } else s->n = 1; return 1; }
void vSemaphoreDelete(SemaphoreHandle_t s) { free(s->items); free(s); }
int xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *out, int caps) {
    CHECK(caps & MALLOC_CAP_INTERNAL);  // SDSPI has its buffers on the stack
    struct thread *t = calloc(1, sizeof *t);
    t->fn = fn;
    t->arg = arg;
    t->wake = now_ms_;
    *out = the_task = t;
    pthread_create(&t->id, NULL, thread_main, t);
    return pdPASS;
}
void vTaskDeleteWithCaps(TaskHandle_t t) {
    running->gone = true;
    running = NULL;
    pthread_cond_broadcast(&turn);
    pthread_mutex_unlock(&baton);
    pthread_exit(NULL);
}
static size_t memory = 150000;
size_t heap_caps_get_free_size(int caps) { return memory; }
int64_t esp_timer_get_time(void) { return now_ms_ * 1000; }

// ---------------------------------------------------------------- SegAP

static int64_t clock_at;                // ms since 1970 at start, 0 = no clock
int64_t segap_time_ms(void) { return clock_at ? clock_at + now_ms_ : 0; }
static char said[200][200];
static int said_n;
void segap_log(esp_log_level_t level, const char *tag, const char *format, ...) {
    va_list a;
    va_start(a, format);
    vsnprintf(said[said_n % 200], 200, format, a);
    va_end(a);
    if (getenv("SHOW")) printf("%8lld %s\n", (long long)now_ms_, said[said_n % 200]);
    said_n++;
}
static int said_times(const char *what) { int n = 0; for (int i = 0; i < said_n && i < 200; i++) n += !!strstr(said[i], what); return n; }
esp_err_t segap_fail(segap_why_t *why, esp_err_t e, const char *format, ...) {
    if (!why) return e;
    va_list a;
    va_start(a, format);
    vsnprintf(why->text, sizeof why->text, format, a);
    va_end(a);
    return e;
}
static char events[1000];
void segap_emit(segap_event_t id, const char *text, uint32_t flags, bool local) { CHECK(!locked && id == SEGAP_EVENT_STORAGE); strcat(strcat(events, text), " "); }
static segap_event_fn listener;
esp_err_t segap_listen(segap_event_fn fn, void *arg) { listener = fn; return ESP_OK; }
static segap_plan_t *plan;
segap_plan_t *segap_plan_get(void) { CHECK(!locked); segap_plan_t *p = plan ? malloc(sizeof *p) : NULL; if (p) *p = *plan; return p; }
void segap_plan_free(segap_plan_t *p) { free(p); }
static segap_board_t board = { .sd = { .clk = 43 } };
const segap_board_t *segap_board(void) { return &board; }
static bool allowed = true;
bool segap_safe_allows(const char *part) { CHECK(!strcmp(part, "card") && !locked); return allowed; }
segap_safe_t segap_safe_mode(void) { return SEGAP_SAFE_NO; }
static const char *starting;
void segap_starting(const char *driver) { CHECK(!locked); starting = driver; }
const segap_ident_t *segap_ident(void) { static const segap_ident_t i = { .product = "segap-p4", .version = "0.3.0-1" }; return &i; }
static const char *last_start = "power on";
const char *segap_last_start(void) { return last_start; }
char *segap_log_previous(void) { return strdup("2027-01-01 10:14:59 I net: the last line before the crash\n"); }
bool segap_crash(segap_crash_t *out) { *out = (segap_crash_t){ .task = "sg_usb", .sha = "abc", .version = "0.3.0-1", .pc = 0x40001234, .reason = "Load access fault" }; return true; }

static char ring[600000];               // the log: the cursor is the place in it + 1
static size_t ring_n;
static void log_line(const char *format, ...) { va_list a; va_start(a, format); ring_n += vsprintf(ring + ring_n, format, a); va_end(a); ring[ring_n++] = '\n'; ring[ring_n] = 0; }
char *segap_log_since(uint64_t *cursor, size_t max) {
    size_t n = ring_n - *cursor;
    if (!n) return NULL;
    if (n > max) for (n = max; ring[*cursor + n - 1] != '\n'; n--) {}
    char *t = strndup(ring + *cursor, n);
    *cursor += n;
    return t;
}
static char revision[SEGAP_REV_SIZE] = "0123456789abcdef";
cJSON *segap_cfg_stored(char rev[SEGAP_REV_SIZE]) { strcpy(rev, revision); return cJSON_Parse("{\"groups\":[{\"name\":\"Home\",\"password\":\"secret123\"}]}"); }
void segap_cfg_mask(cJSON *doc) { cJSON_SetValuestring(cJSON_GetObjectItem(cJSON_GetArrayItem(cJSON_GetObjectItem(doc, "groups"), 0), "password"), "***"); }

// ---------------------------------------------------------------- looking at the card from outside

static uint32_t u32(const uint8_t *p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }
static uint32_t fat_entry(uint32_t fat, uint32_t c) { const uint8_t *p = at(fat + c / 128, false); return p ? u32(p + c % 128 * 4) & 0x0FFFFFFF : 0; }

// Every cluster belongs to one name at most, and every chain is complete (FAT32)
static uint8_t *claimed;
static const char *unsound;
static bool wrong(const char *what) { unsound = what; return false; }
static bool sound_dir(uint32_t vol, uint32_t fat, uint32_t data, uint32_t per, uint32_t clusters, uint32_t first) {
    for (uint32_t c = first; c >= 2 && c < 0x0FFFFFF8; c = fat_entry(fat, c)) {
        if (c >= clusters + 2 || claimed[c]++) return wrong("folder");
        for (uint32_t s = 0; s < per; s++) {
            const uint8_t *p = at(data + (c - 2) * per + s, false);
            for (int i = 0; p && i < 16; i++) {
                const uint8_t *e = p + i * 32;
                if (!e[0]) return true;
                if (e[0] == 0xE5 || e[11] == 0x0F || (e[11] & 8) || e[0] == '.') continue;
                uint32_t child = (e[20] | e[21] << 8) << 16 | e[26] | e[27] << 8, size = u32(e + 28);
                if (e[11] & 0x10) { if (!sound_dir(vol, fat, data, per, clusters, child)) return false; continue; }
                uint64_t have = 0;
                for (uint32_t k = child; k >= 2 && k < 0x0FFFFFF8; k = fat_entry(fat, k)) {
                    if (k >= clusters + 2 || claimed[k]++) return wrong(k < clusters + 2 ? "two owners" : "beyond the end");
                    have += per * 512;
                }
                if (have < size) return wrong("too short");
            }
        }
    }
    return true;
}
static bool sound(void) {
    uint32_t vol = u32(at(0, true) + 454);
    const uint8_t *b = at(vol, true);
    uint32_t per = b[13], fat = vol + (b[14] | b[15] << 8), size = u32(b + 36), data = fat + b[16] * size, clusters = (u32(b + 32) - (data - vol)) / per;
    claimed = calloc(clusters + 2, 1);
    bool ok = sound_dir(vol, fat, data, per, clusters, u32(b + 44));
    free(claimed);
    return ok;
}

// fsck.vfat's opinion, when there is one: 0 = nothing wrong
static int fsck(const char *name) {
    if (access("/usr/sbin/fsck.vfat", X_OK)) return 0;
    uint32_t vol = u32(at(0, true) + 454);
    int f = open(name, O_RDWR | O_CREAT | O_TRUNC, 0600);
    for (uint32_t i = 0; i <= disk.sectors / BLOCK; i++) for (uint32_t s = 0; disk.block[i] && s < BLOCK; s++)
        if (i * BLOCK + s >= vol && pwrite(f, disk.block[i] + s * 512, 512, (off_t)(i * BLOCK + s - vol) * 512) != 512) abort();
    if (ftruncate(f, (off_t)(disk.sectors - vol) * 512)) abort();
    close(f);
    char c[300];        // FatFs writes the label into the root directory only: that is no fault
    snprintf(c, sizeof c, "/usr/sbin/fsck.vfat -n %s >%s.txt 2>&1; ! grep -vE '^fsck|no label in boot sector|Auto-copying|^$|^Leaving|files,' %s.txt", name, name, name);
    int r = system(c);
    unlink(name);
    return r;
}

static char *text_of(const char *path) {
    size_t n = 400000;
    char *t = malloc(n + 1);
    if (store_fs_read(&fs, path, 0, t, &n) != FR_OK) { free(t); return NULL; }
    t[n] = 0;
    return t;
}
static bool is(const char *path, const char *want) { char *t = text_of(path); bool r = t ? want && !strcmp(t, want) : !want; free(t); return r; }
static bool has(const char *path, const char *want) { char *t = text_of(path); bool r = t && strstr(t, want); free(t); return r; }
static int count_files(const char *dir) { cJSON *l; CHECK(store_fs_list(&fs, dir, 0, 10000, &l) == FR_OK); int n = cJSON_GetArraySize(l); cJSON_Delete(l); return n; }
static void format_card(void) {
    void *w = malloc(MKFS_WORK);
    disk.powered = true;
    FRESULT r = store_fs_format(&fs, 0, card_bytes(), w, MKFS_WORK);
    free(w);
    CHECK(r == FR_OK);
}

// ---------------------------------------------------------------- tests

#define T2027 1798761600000LL           // 2027-01-01 00:00 UTC

static void test_rules(void) {
    static const char *const good[] = { "logs/2027-01-01.log", "images/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.bin", "a/b" };
    static const char *const bad[] = { "", "/", "logs", "logs/", "/x", "logs/.new-x", "../x", "logs/..", "logs/a/b", "logs/a b", "logs/x~1.log", ".a/b", "logs/a.", "logs/\xC3\xA4", "0:/x",
        "waytoolongforafoldernamexx/a", "logs/0123456789012345678901234567890123456789012345678901234567890123456789012345678901" };
    for (size_t i = 0; i < sizeof good / sizeof *good; i++) CHECK(store_path_ok(good[i], false));
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) CHECK(!store_path_ok(bad[i], false));
    CHECK(store_path_ok("logs", true) && !store_path_ok("logs/x", true) && !store_path_ok("..", true) && !store_path_ok(NULL, false));
    char p[STORE_PATH_MAX], s[24];
    store_day_path(p, STORE_LOGS, T2027, 7, 1); CHECK(!strcmp(p, "logs/2027-01-01.log"));
    store_day_path(p, STORE_LOGS, T2027, 7, 2); CHECK(!strcmp(p, "logs/2027-01-01_02.log"));
    CHECK(strcmp("2027-01-01_02.log", "2027-01-01.log") > 0);
    store_day_path(p, STORE_TRAFFIC, T2027, 7, 1); CHECK(!strcmp(p, "traffic/2027-01.csv"));
    store_day_path(p, STORE_TRACK, 0, 7, 1); CHECK(!strcmp(p, "track/start-0007.csv"));
    store_day_path(p, STORE_SIGNALS, T2027, 7, 1); CHECK(!strcmp(p, "signals/2027-01-01.jsonl"));
    store_day_path(p, STORE_DECODED, 0, 7, 1); CHECK(!strcmp(p, "decoded/start-0007.jsonl"));
    store_stamp(s, T2027 + 3661000, 1); CHECK(!strcmp(s, "2027-01-01_010101"));
    CHECK(store_start_of("start-0012.log") == 12 && store_start_of("2027-01-01.log") == 0);
    for (int64_t t = T2027 - 400 * 86400000LL; t < T2027 + 1600 * 86400000LL; t += 7 * 3600000LL + 2000) {      // leap years too
        clock_at = t - now_ms_;
        DWORD f = get_fattime();
        CHECK(store_fat_ms(f >> 16, f & 0xFFFF) == t);
    }
    clock_at = 0;
    CHECK(store_fat_ms(1 << 5 | 1, 0) == 0);
    store_file_t f[10];
    for (int i = 0; i < 10; i++) f[i] = (store_file_t){ T2027 + i * 86400000LL, 50 << 20, "" }, snprintf(f[i].name, sizeof f[i].name, "f%d", i);
    store_limits_t k = { "x", 0, 0, 0, false, NULL };
    int64_t last = T2027 + 9 * 86400000LL;
    CHECK(store_too_many(f, 10, &k, last, NULL) == 0);
    k.days = 5; CHECK(store_too_many(f, 10, &k, last, NULL) == 4 && store_too_many(f, 10, &k, 0, NULL) == 0);
    k.mb = 250; CHECK(store_too_many(f, 10, &k, last, NULL) == 5);
    k.files = 3; CHECK(store_too_many(f, 10, &k, last, NULL) == 7 && store_too_many(f, 10, &k, last, "f2") == 2);
    f[0].ms = 0; k = (store_limits_t){ .days = 5 }; CHECK(store_too_many(f, 10, &k, last, NULL) == 0);      // its age isn't known
    CHECK(store_reserve_mb(500) == 50 && store_reserve_mb(2000) == 100 && store_reserve_mb(30000) == 600);
    CHECK(store_look_again_s(0) == 10 && store_look_again_s(299) == 10 && store_look_again_s(300) == 60);
}

// What fsck.vfat and our own eyes say about formatted cards of all sizes
static void test_format(void) {
    static const struct { int mb; uint32_t cluster; } cards[] = { { 128, 0 }, { 1900, 0 }, { 3800, 0 }, { 7600, 32768 }, { 30000, 32768 }, { 61000, 32768 }, { 122000, 65536 }, { 488000, 65536 } };
    clock_at = T2027;
    for (size_t i = 0; i < sizeof cards / sizeof *cards; i++) {
        new_card(cards[i].mb);
        format_card();
        CHECK(store_fs_mount(&fs, 0, true) == FR_OK);
        CHECK(!strcmp(fs.label, "SEGAP") && fs.total_mb > cards[i].mb * 0.95 && fs.total_mb <= (uint32_t)cards[i].mb && fs.total_mb - fs.free_mb < 2);
        if (cards[i].cluster) CHECK(fs.fs->fs_type == FS_FAT32 && fs.fs->csize * 512 == cards[i].cluster && sound());
        CHECK(store_fs_put(&fs, "config/a.json", "hello", 5) == FR_OK && is("config/a.json", "hello"));
        store_fs_unmount(&fs);
        if (cards[i].mb < 40000) CHECK(fsck("card.img") == 0);
    }
}

static void test_files(void) {
    new_card(200);
    format_card();
    CHECK(store_fs_mount(&fs, 0, true) == FR_OK && fs.start == 1);
    CHECK(store_fs_append(&fs, "track/start-0004.csv", "1,2\n", 4) == FR_OK && store_fs_append(&fs, "track/start-0004.csv", "3,4\n", 4) == FR_OK);
    CHECK(is("track/start-0004.csv", "time,lat,lon,alt_m,speed_kmh,course_deg,acc_m,sats\n1,2\n3,4\n"));
    CHECK(store_fs_put(&fs, "reports/b.json", "old", 3) == FR_OK && store_fs_put(&fs, "reports/b.json", "newer", 5) == FR_OK && store_fs_put(&fs, "reports/a.json", "", 0) == FR_OK);
    CHECK(is("reports/b.json", "newer") && is("reports/a.json", "") && is("reports/c.json", NULL));
    char buf[4];
    size_t n = 4;
    CHECK(store_fs_read(&fs, "reports/b.json", 3, buf, &n) == FR_OK && n == 2 && !memcmp(buf, "er", 2));
    n = 4;
    CHECK(store_fs_read(&fs, "reports/b.json", 9, buf, &n) == FR_OK && n == 0);
    cJSON *l;
    CHECK(store_fs_list(&fs, "reports", 0, 10, &l) == FR_OK);
    char *t = cJSON_PrintUnformatted(l);
    CHECK(!strcmp(t, "[{\"name\":\"a.json\",\"size\":0,\"time\":1798761600},{\"name\":\"b.json\",\"size\":5,\"time\":1798761600}]"));
    free(t);
    cJSON_Delete(l);
    CHECK(store_fs_list(&fs, "reports", 1, 10, &l) == FR_OK && cJSON_GetArraySize(l) == 1);
    cJSON_Delete(l);
    CHECK(store_fs_list(&fs, "nothing", 0, 10, &l) == FR_OK && cJSON_GetArraySize(l) == 0);
    cJSON_Delete(l);
    CHECK(store_fs_list(&fs, "", 0, 100, &l) == FR_OK && cJSON_GetArraySize(l) == STORE_KINDS);
    CHECK(cJSON_GetObjectItem(cJSON_GetArrayItem(l, STORE_REPORTS), "files")->valueint == 2 && cJSON_GetObjectItem(cJSON_GetArrayItem(l, STORE_REPORTS), "size")->valueint == 5);
    cJSON_Delete(l);
    CHECK(store_fs_delete(&fs, "reports/a.json") == FR_OK && store_fs_delete(&fs, "reports/a.json") == FR_NO_FILE && count_files("reports") == 1);
    store_fs_unmount(&fs);
    CHECK(store_fs_mount(&fs, 0, true) == FR_OK && fs.start == 5);

    // Room: old logs go by age, then what may go, oldest first; the configuration stays
    char *mb = malloc(4 << 20);
    memset(mb, 'x', 4 << 20);
    for (int i = 0; i < 40; i++) {
        clock_at = T2027 + i * 86400000LL;
        char p[STORE_PATH_MAX];
        store_day_path(p, i & 1 ? STORE_TRACK : STORE_LOGS, clock_at, 1, 1);
        CHECK(store_fs_append(&fs, p, mb, 4 << 20) == FR_OK);
    }
    CHECK(store_fs_put(&fs, "config/x.json", mb, 4 << 20) == FR_OK);
    store_fs_space(&fs);
    CHECK(fs.free_mb > store_reserve_mb(fs.total_mb) && count_files("logs") == 20);
    CHECK(store_fs_clean(&fs, clock_at, 30, "logs/2027-02-08.log", "track/2027-02-09.csv") == FR_OK);
    CHECK(count_files("logs") == 15 && count_files("track") == 12);    // 30 days; 50 MB
    clock_at += 86400000LL;
    for (int i = 0; i < 20; i++) {
        char p[STORE_PATH_MAX];
        snprintf(p, sizeof p, "images/%02d.bin", i);
        FRESULT r = store_fs_put(&fs, p, mb, 4 << 20);
        CHECK(r == FR_OK || r == FR_DENIED);
    }
    CHECK(store_fs_put(&fs, "images/full.bin", mb, 4 << 20) == FR_DENIED && is("images/full.bin", NULL));
    CHECK(store_fs_clean(&fs, clock_at, 30, "logs/2027-02-08.log", "track/2027-02-09.csv") == FR_OK);
    CHECK(fs.free_mb >= store_reserve_mb(fs.total_mb) && count_files("config") == 1 && count_files("logs") < 15 && has("logs/2027-02-08.log", "xxx"));
    // The day's log goes on in a new part at 8 MB
    char p[STORE_PATH_MAX];
    store_fs_log_path(&fs, p, clock_at); CHECK(!strcmp(p, "logs/2027-02-10.log"));
    CHECK(store_fs_append(&fs, p, mb, 4 << 20) == FR_OK && store_fs_append(&fs, p, mb, 4 << 20) == FR_OK);
    store_fs_log_path(&fs, p, clock_at); CHECK(!strcmp(p, "logs/2027-02-10_02.log"));
    free(mb);
    store_fs_unmount(&fs);
    CHECK(fsck("card.img") == 0);
}

// ---------------------------------------------------------------- the power goes at every single write

static char big_old[30000], big_new[50000];
#define LONG "images/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.bin"

static void work(void) {
    store_fs_append(&fs, "logs/2027-01-01.log", "three\n", 6);
    store_fs_put(&fs, "reports/2027-01-01_0000.json", big_new, sizeof big_new - 1);
    store_fs_put(&fs, LONG, "two", 3);
    store_fs_append(&fs, "logs/2027-01-01.log", "four\n", 5);
    store_fs_delete(&fs, "config/gone.json");
    store_fs_put(&fs, "config/2027-01-01_101500-01234567.json", "{}", 2);
    store_fs_put(&fs, LONG, "three", 5);
    store_fs_append(&fs, "track/2027-01-01.csv", "5,6\n", 4);
}

static void test_power_cuts(void) {
    memset(big_old, 'o', sizeof big_old - 1);
    memset(big_new, 'n', sizeof big_new - 1);
    clock_at = T2027;
    int once = 0, twice = 0;
    for (int shift = 0; shift < 16; shift += 5) {       // the names lie across the sectors of their folders in other ways
        new_card(4200);
        format_card();
        CHECK(store_fs_mount(&fs, 0, true) == FR_OK);
        for (int i = 0; i < shift; i++) for (int k = 0; k < STORE_KINDS; k++) {
            char p[STORE_PATH_MAX];
            snprintf(p, sizeof p, "%s/%d.x", store_kinds[k].dir, i);
            CHECK(store_fs_put(&fs, p, "x", 1) == FR_OK);
        }
        CHECK(store_fs_append(&fs, "logs/2027-01-01.log", "one\ntwo\n", 8) == FR_OK && store_fs_put(&fs, LONG, "one", 3) == FR_OK);
        CHECK(store_fs_put(&fs, "reports/2027-01-01_0000.json", big_old, sizeof big_old - 1) == FR_OK && store_fs_put(&fs, "config/gone.json", "gone", 4) == FR_OK);
        store_fs_unmount(&fs);
        for (long k = 0;; k++) {
            for (long again = -1; again < 60; again += again < 0 ? 1 : 1 + (k * 7 + again) % 29) {       // and once more while clearing up
                keep_undo = true;
                CHECK(store_fs_mount(&fs, 0, true) == FR_OK);
                disk.cut = k;
                work();
                bool complete = disk.cut > 0;
                store_fs_unmount(&fs);
                if (again >= 0) {
                    disk.cut = again;
                    store_fs_mount(&fs, 0, true);       // it can fail: what it reads back isn't what it wrote
                    store_fs_unmount(&fs);
                    twice++;
                }
                disk.cut = -1;
                CHECK(store_fs_mount(&fs, 0, true) == FR_OK);
                once++;
                char *log = text_of("logs/2027-01-01.log"), *report = text_of("reports/2027-01-01_0000.json"), *image = text_of(LONG);
                CHECK(log && (!strcmp(log, "one\ntwo\n") || !strcmp(log, "one\ntwo\nthree\n") || !strcmp(log, "one\ntwo\nthree\nfour\n")));
                CHECK(report && image);
                CHECK(!strcmp(report, big_old) || !strcmp(report, big_new));
                CHECK(!strcmp(image, "one") || !strcmp(image, "two") || !strcmp(image, "three"));
                if (complete) CHECK(!strcmp(report, big_new) && !strcmp(image, "three") && is("config/gone.json", NULL) && !strcmp(log, "one\ntwo\nthree\nfour\n"));
                free(log); free(report); free(image);
                store_file_t *f;
                int n;
                for (int d = 0; d < STORE_KINDS; d++) {
                    CHECK(load(&fs, store_kinds[d].dir, &f, &n) == FR_OK);
                    for (int i = 0; i < n; i++) CHECK(!leftover(f[i].name));
                    free(f);
                }
                store_fs_unmount(&fs);
                if (!sound()) { printf("not sound (%s): shift %d cut %ld again %ld\n", unsound, shift, k, again); exit(1); }
                go_back();
                if (complete && again < 0) goto next;
            }
        }
    next:;
    }
    printf("power cuts: %d, %d of them with a second one while clearing up\n", once, twice);
}

// ---------------------------------------------------------------- the task

static void change(void) { listener(&(segap_event_info_t){ .id = SEGAP_EVENT_CONFIG }, NULL); }
static segap_card_t state_now(void) { segap_store_state_t s; segap_store_state(&s); return s.state; }
static const char *error_now(void) { static segap_store_state_t s; segap_store_state(&s); return s.error; }

static void test_task(void) {
    segap_why_t why = { "" };
    now_ms_ = 5000;
    clock_at = 0;
    disk.there = false;
    plan = calloc(1, sizeof *plan);
    plan->storage.logs = plan->storage.traffic = plan->storage.backups = true;
    plan->storage.log_days = 30;
    CHECK(segap_store_start() == ESP_OK && !the_task && state_now() == SEGAP_CARD_OFF);
    CHECK(segap_store_put("reports/a.json", "x", 1, &why) == ESP_ERR_NOT_SUPPORTED && strstr(why.text, "isn't switched on"));

    // No card: one clean message, looks every 10 s, then every minute
    plan->storage.enabled = true;
    change();
    CHECK(the_task && !strcmp(starting, "card"));
    run_s(2);
    CHECK(!starting && state_now() == SEGAP_CARD_NONE && !strcmp(events, "none "));
    int looks = disk.looks;
    run_s(280);
    CHECK(disk.looks - looks >= 26 && disk.looks - looks <= 29);
    looks = disk.looks;
    run_s(600);
    CHECK(disk.looks - looks >= 9 && disk.looks - looks <= 12 && said_n == 1);
    CHECK(segap_store_put("reports/a.json", "x", 1, &why) == ESP_ERR_NOT_FOUND && strstr(why.text, "no card in the slot"));
    CHECK(segap_store_line("traffic", "a") == ESP_ERR_NOT_FOUND && segap_store_line("other", "a") == ESP_ERR_INVALID_ARG);

    // A card that isn't formatted, then one with exFAT, behind a partition table and without one
    new_card(7600);
    segap_store_mount();
    run_s(2);
    CHECK(state_now() == SEGAP_CARD_UNREADABLE && strstr(error_now(), "isn't formatted"));
    memcpy(at(0, true) + 3, "EXFAT   ", 8);
    at(0, true)[510] = 0x55; at(0, true)[511] = 0xAA;
    segap_store_mount();
    run_s(2);
    CHECK(state_now() == SEGAP_CARD_EXFAT && !disk.powered);
    memcpy(at(64, true), at(0, true), 512);
    memset(at(0, true), 0, 510);
    at(0, true)[450] = 7; at(0, true)[454] = 64;
    segap_store_mount();
    run_s(2);
    CHECK(state_now() == SEGAP_CARD_EXFAT && strstr(error_now(), "Format it here"));
    CHECK(segap_store_list("logs", 0, 10, &why) == NULL && strstr(why.text, "exFAT"));

    // Formatting it here. The log since the start goes onto it, without a clock under the number of the start.
    log_line("0:00:05 I core: started");
    last_start = "crash";
    CHECK(segap_store_format(&why) == ESP_OK && state_now() == SEGAP_CARD_READY);
    segap_store_state_t s;
    segap_store_state(&s);
    CHECK(!strcmp(s.name, "SEGAP") && s.total_mb > 7400 && s.free_mb > 7400);
    run_s(7);
    char *t = text_of("logs/start-0001.log");
    CHECK(!t);                          // not yet: nothing urgent
    run_s(30);
    CHECK(is("logs/start-0001.log", "0:00:05 I core: started\n"));
    CHECK(has("config/start-0001-01234567.json", "***") && !has("config/start-0001-01234567.json", "secret123") && count_files("config") == 1);
    CHECK(has("crash/start-0001.txt", "sg_usb") && has("crash/start-0001.txt", "the last line before the crash"));

    // The clock comes; an error is written at once
    clock_at = T2027;
    log_line("2027-01-01 00:16:00 W net: nothing special");
    run_s(6);
    CHECK(is("logs/2027-01-01.log", NULL));
    log_line("2027-01-01 00:16:06 E net: an error");
    run_s(6);
    CHECK(has("logs/2027-01-01.log", "special\n2027-01-01 00:16:06 E net: an error\n"));
    for (int i = 0; i < 3000; i++) log_line("2027-01-01 00:16:07 I net: line %d with some text so that it takes more than one piece", i);
    run_s(12);
    CHECK(has("logs/2027-01-01.log", "line 0 ") && has("logs/2027-01-01.log", "line 2999 "));

    // Each change leaves a masked copy, the same one doesn't
    change();
    run_s(3);
    CHECK(count_files("config") == 1);
    strcpy(revision, "ffeeddccbbaa");
    change();
    run_s(3);
    CHECK(count_files("config") == 2);

    // Lines of others; the track only when it is switched on
    CHECK(segap_store_line("traffic", "2027-01-01T01:00:00Z,uplink,wifi,1,2\n") == ESP_OK && segap_store_line("track", "x") == ESP_ERR_NOT_FOUND);
    plan->storage.track = true;
    change();
    CHECK(segap_store_line("track", "2027-01-01T01:00:00Z,1,2,,,,5,9") == ESP_OK);
    run_s(35);
    CHECK(is("traffic/2027-01.csv", "time,kind,name,rx_bytes,tx_bytes\n2027-01-01T01:00:00Z,uplink,wifi,1,2\n") && has("track/2027-01-01.csv", "sats\n2027"));
    int lost = 0;
    for (int i = 0; i < 3000; i++) lost += segap_store_line("track", "2027-01-01T01:00:00Z,1,2,,,,5,9") == ESP_ERR_NO_MEM;
    CHECK(lost > 1500 && said_times("lines for track are lost") == 1);
    run_s(35);
    CHECK(segap_store_line("track", "after") == ESP_OK);

    // Radio signals: on the card at once when asked, and when half of their room is used
    CHECK(segap_store_line("signals", "{\"id\":1}") == ESP_OK && segap_store_line("decoded", "{\"id\":1}") == ESP_OK);
    segap_store_flush();
    run_s(3);
    CHECK(is("signals/2027-01-01.jsonl", "{\"id\":1}\n") && is("decoded/2027-01-01.jsonl", "{\"id\":1}\n"));
    static char big[16000];
    memset(big, 'x', sizeof big - 1);
    for (int i = 0; i < 17; i++) CHECK(segap_store_line("signals", big) == ESP_OK);
    run_s(3);
    CHECK(has("signals/2027-01-01.jsonl", "}\nxxx"));

    // The agent's files
    CHECK(segap_store_put("reports/a.json", "{\"a\":1}", 7, &why) == ESP_OK);
    char buf[100];
    size_t n = sizeof buf;
    CHECK(segap_store_read("reports/a.json", 1, buf, &n, &why) == ESP_OK && n == 6 && !memcmp(buf, "\"a\":1}", 6));
    n = sizeof buf;
    CHECK(segap_store_read("reports/b.json", 0, buf, &n, &why) == ESP_ERR_NOT_FOUND && n == 0 && !strcmp(why.text, "reports/b.json isn't on the card any more"));
    n = sizeof buf;
    CHECK(segap_store_read("../secret", 0, buf, &n, &why) == ESP_ERR_INVALID_ARG && segap_store_delete("x", &why) == ESP_ERR_INVALID_ARG && segap_store_list("a/b", 0, 1, &why) == NULL);
    cJSON *l = segap_store_list("reports", 0, 10, &why);
    CHECK(cJSON_GetArraySize(l) == 1);
    cJSON_Delete(l);
    l = segap_store_list(NULL, 0, 100, &why);
    CHECK(cJSON_GetArraySize(l) == STORE_KINDS);
    cJSON_Delete(l);
    CHECK(segap_store_delete("reports/a.json", &why) == ESP_OK && segap_store_delete("reports/a.json", &why) == ESP_ERR_NOT_FOUND);

    // A caller whose time is over: the job isn't done afterwards, and nobody leaks
    no_patience = true;
    CHECK(segap_store_put("reports/late.json", "x", 1, &why) == ESP_ERR_TIMEOUT && segap_store_format(&why) == ESP_ERR_TIMEOUT);
    for (int i = 0; i < 6; i++) CHECK(segap_store_delete("logs/2027-01-01.log", &why) == ESP_ERR_TIMEOUT);
    CHECK(segap_store_delete("logs/2027-01-01.log", &why) == ESP_ERR_INVALID_STATE && strstr(why.text, "busy"));
    no_patience = false;
    run_s(2);
    CHECK(is("reports/late.json", NULL) && has("logs/2027-01-01.log", "line 2999"));

    // Pulled out while nothing happens, put in again
    events[0] = 0;
    said_n = 0;
    disk.there = false;
    disk.deaf = true;
    for (int i = 0; i < 7 && state_now() != SEGAP_CARD_NONE; i++) run_s(1);      // noticed at the next look, every 5 s
    CHECK(state_now() == SEGAP_CARD_NONE && strstr(error_now(), "pulled out"));
    run_s(5);
    CHECK(!*error_now());
    disk.there = true;
    disk.deaf = false;
    log_line("2027-01-01 00:20:00 E usb: while the card was out");
    run_s(20);
    CHECK(state_now() == SEGAP_CARD_READY && !strcmp(events, "none none ready ") && said_n == 3 && has("logs/2027-01-01.log", "while the card was out"));
    CHECK(count_files("config") == 2);

    // Pulled out in the middle of a write: the lines aren't lost
    disk.there = false;
    disk.deaf = true;
    log_line("2027-01-01 00:21:00 E usb: not lost");
    run_s(20);
    CHECK(state_now() == SEGAP_CARD_NONE);
    disk.there = true;
    disk.deaf = false;
    run_s(20);
    CHECK(has("logs/2027-01-01.log", "not lost"));

    // A card that fails again and again is left alone until somebody asks
    for (int i = 0; i < 3; i++) {
        disk.no_read = disk.no_write = true;
        CHECK(segap_store_put("reports/a.json", "x", 1, &why) == ESP_FAIL);
        disk.no_read = disk.no_write = false;
        run_s(4);
        CHECK(state_now() == (i < 2 ? SEGAP_CARD_READY : SEGAP_CARD_UNREADABLE));
    }
    CHECK(strstr(error_now(), "three times"));
    run_s(900);
    CHECK(state_now() == SEGAP_CARD_UNREADABLE && !disk.powered);
    segap_store_mount();
    run_s(2);
    CHECK(state_now() == SEGAP_CARD_READY);

    // Worn out: can be read, not written
    disk.no_write = true;
    CHECK(segap_store_put("reports/a.json", "x", 1, &why) == ESP_ERR_NOT_ALLOWED && state_now() == SEGAP_CARD_READONLY);
    CHECK(segap_store_put("reports/a.json", "x", 1, &why) == ESP_ERR_NOT_ALLOWED && segap_store_line("traffic", "x") == ESP_ERR_NOT_FOUND);
    n = sizeof buf;
    CHECK(segap_store_read("traffic/2027-01.csv", 0, buf, &n, &why) == ESP_OK && n > 30);
    log_line("2027-01-01 01:00:00 E usb: later");
    run_s(4000);
    CHECK(state_now() == SEGAP_CARD_READONLY);
    disk.no_write = false;

    // Removed safely: stays off until asked, also over a change of the configuration
    CHECK(segap_store_eject(&why) == ESP_OK && state_now() == SEGAP_CARD_EJECTED && !disk.powered);
    change();
    run_s(300);
    CHECK(state_now() == SEGAP_CARD_EJECTED && !disk.powered && segap_store_eject(&why) == ESP_ERR_NOT_FOUND && strstr(why.text, "removed safely"));
    segap_store_mount();
    run_s(3);
    CHECK(state_now() == SEGAP_CARD_READY);
    log_line("2027-01-01 02:30:00 I usb: just before it was removed");
    CHECK(segap_store_eject(&why) == ESP_OK);
    segap_store_mount();
    run_s(3);
    CHECK(has("logs/2027-01-01.log", "just before it was removed"));

    // Answers, but can't be used
    disk.bad = true;
    segap_store_eject(NULL);
    segap_store_mount();
    run_s(3);
    CHECK(state_now() == SEGAP_CARD_UNREADABLE && strstr(error_now(), "contacts") && segap_store_format(&why) == ESP_FAIL);
    disk.bad = false;

    // Full of somebody else's files
    new_card(200);
    segap_store_mount();
    run_s(3);
    CHECK(segap_store_format(&why) == ESP_OK);
    FIL f = { 0 };
    UINT w;
    CHECK(f_open(&f, "0:/film.mp4", FA_CREATE_ALWAYS | FA_WRITE) == FR_OK);
    char *mb = calloc(1, 1 << 20);
    for (int i = 0; i < 190 && f_write(&f, mb, 1 << 20, &w) == FR_OK && w == 1 << 20; i++) {}
    f_close(&f);
    CHECK(segap_store_put("images/a.bin", mb, 1 << 20, &why) == ESP_OK);
    run_s(3);
    CHECK(state_now() == SEGAP_CARD_FULL && strstr(error_now(), "19 MB are free"));
    CHECK(segap_store_put("images/b.bin", mb, 1 << 20, &why) == ESP_ERR_NO_MEM && strstr(why.text, "full"));
    free(mb);
    CHECK(f_unlink("0:/film.mp4") == FR_OK);
    run_s(620);
    CHECK(state_now() == SEGAP_CARD_READY && segap_store_put("images/b.bin", "x", 1, &why) == ESP_OK);

    // Off, and everybody gets an answer; on again
    no_patience = true;
    CHECK(segap_store_put("reports/late.json", "x", 1, &why) == ESP_ERR_TIMEOUT);
    no_patience = false;
    plan->storage.enabled = false;
    change();
    CHECK(segap_store_put("reports/a.json", "x", 1, &why) != ESP_OK);
    run_s(3);
    CHECK(!the_task && state_now() == SEGAP_CARD_OFF && !disk.powered && !*error_now());
    plan->storage.enabled = true;
    pins_taken = "GPIO 43 is used by GPS";
    change();
    run_s(3);
    CHECK(the_task && state_now() == SEGAP_CARD_OFF && !strcmp(error_now(), pins_taken) && segap_store_format(&why) == ESP_ERR_NOT_SUPPORTED);
    pins_taken = NULL;
    segap_store_mount();
    run_s(3);
    CHECK(state_now() == SEGAP_CARD_READY);
    plan->storage.enabled = false;
    change();
    run_s(3);
    CHECK(!the_task);

    // What keeps it off
    plan->storage.enabled = true;
    memory = 30000;
    change();
    CHECK(!the_task && strstr(error_now(), "free memory"));
    memory = 150000;
    allowed = false;
    change();
    CHECK(!the_task && strstr(error_now(), "restarting"));
    allowed = true;
    board.sd.clk = -1;
    change();
    CHECK(!the_task && strstr(error_now(), "no slot"));
    board.sd.clk = 43;
    change();
    run_s(2);
    CHECK(the_task && state_now() == SEGAP_CARD_READY);
    plan->storage.enabled = false;
    change();
    run_s(2);
    CHECK(!the_task);
}

int main(void) {
    pthread_mutex_lock(&baton);
    test_rules();
    test_format();
    test_files();
    test_power_cuts();
    test_task();
    new_card(1);
    printf("store: %d checks\n", checks);
    return 0;
}
