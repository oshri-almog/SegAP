// The SD card: logs, lines of others, masked copies of the configuration, and files for the agent and the pages (DESIGN.md 16).
// Only the task sg_store touches it. Everybody else leaves a job and waits for it a limited time, or leaves lines: a slow, full or
// pulled card then holds up nobody. The task isn't watched (segap_watch_add): a card must not be able to restart the device.
#include <stdlib.h>
#include <string.h>
#include "card.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "segap_int.h"
#include "store_fs.h"

#define TAG SEGAP_LOG_STORE
#define LINES_SIZE (32 * 1024)          // of each kind
#define SIGNALS_SIZE (512 * 1024)       // one signal with its pulses has up to 15 KB
#define LOG_PIECE  (32 * 1024)
#define READ_MAX   (1024 * 1024)
#define MKFS_WORK  (64 * 1024)
#define MEMORY_MIN (40 * 1024)          // below this no new driver starts
#define LOOK_MS    5000                 // at the log for errors, and whether the card is still there
#define FLUSH_MS   30000                // a power cut costs at most this much
#define CLEAN_MS   3600000

typedef enum { JOB_PUT, JOB_READ, JOB_LIST, JOB_DELETE, JOB_FORMAT, JOB_EJECT } op_t;
typedef struct {
    op_t op;
    char path[STORE_PATH_MAX];
    void *data;
    size_t at, n;
    int from, max;
    cJSON *list;
    esp_err_t result;
    segap_why_t why;
    SemaphoreHandle_t done;
    uint8_t users;          // the caller and the task; the last one frees it
    bool gone;              // the caller waits no longer
} job_t;
typedef struct { const char *kind; store_kind_t as; size_t size; char *text; size_t used; bool full; } lines_t;

// ---- under lock
static SemaphoreHandle_t lock;
static QueueHandle_t jobs;
static TaskHandle_t task;
static segap_store_state_t shown;
static struct { bool enabled, logs, traffic, track, backups; uint16_t log_days; } cfg;
static lines_t lines[] = { { .kind = "traffic", .as = STORE_TRAFFIC, .size = LINES_SIZE }, { .kind = "track", .as = STORE_TRACK, .size = LINES_SIZE },
    { .kind = "signals", .as = STORE_SIGNALS, .size = SIGNALS_SIZE }, { .kind = "decoded", .as = STORE_DECODED, .size = SIGNALS_SIZE / 4 } };
static bool asked, backup_due;          // "mount" was pressed; the configuration changed
// ---- the task's own
static store_fs_t fs;
static bool usable;                     // card_start() has worked
static int64_t next_try, empty_since, lost_at, looked, flushed, cleaned, touched;
static int64_t failed[3];               // the last failures of a card that was there
static bool stopped, damaged;           // failed too often: not before it was asked for or taken out; it was the files, not the card
static uint64_t log_at;
static bool hurry;                      // lines or the log are to be written now
static char backed_up[SEGAP_REV_SIZE];

static int64_t ms(void) { return esp_timer_get_time() / 1000; }
static void take(void) { xSemaphoreTake(lock, portMAX_DELAY); }
static void give(void) { xSemaphoreGive(lock); }
static void *psram(size_t n) { return heap_caps_malloc_prefer(n ? n : 1, 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT, MALLOC_CAP_DEFAULT); }
static bool writable(void) { return fs.fs && shown.state == SEGAP_CARD_READY; }     // only the task writes `shown.state`

// ---------------------------------------------------------------- state

static const char *const words[] = { "off", "none", "ready", "unreadable", "exfat", "full", "readonly", "ejected" };

static void set_state(segap_card_t state, const char *error) {
    take();
    bool news = state != shown.state || strcmp(error, shown.error);
    shown.state = state;
    strlcpy(shown.error, error, sizeof shown.error);
    shown.total_mb = fs.fs ? fs.total_mb : 0;
    shown.free_mb = fs.fs ? fs.free_mb : 0;
    strlcpy(shown.name, !fs.fs ? "" : fs.label[0] ? fs.label : card_maker_name(), sizeof shown.name);
    give();
    if (!news) return;
    bool bad = state == SEGAP_CARD_UNREADABLE || state == SEGAP_CARD_EXFAT || state == SEGAP_CARD_FULL || state == SEGAP_CARD_READONLY;
    if (state == SEGAP_CARD_READY) segap_log(ESP_LOG_INFO, TAG, "ready: %s, %lu of %lu MB free, %d kHz", shown.name, (unsigned long)fs.free_mb, (unsigned long)fs.total_mb, card_khz());
    else segap_log(bad ? ESP_LOG_WARN : ESP_LOG_INFO, TAG, "%s", *error ? error : state == SEGAP_CARD_NONE ? "no card in the slot" : state == SEGAP_CARD_EJECTED ? "removed safely" : "off");
    segap_emit(SEGAP_EVENT_STORAGE, words[state], 0, true);
}

static void show_space(void) {
    take();
    shown.total_mb = fs.total_mb;
    shown.free_mb = fs.free_mb;
    give();
}

static void leave_card(void) {
    store_fs_unmount(&fs);
    card_off();
}

// Why a file system can't be used, from the card's first sectors
static void explain(void) {
    uint8_t *s = psram(512);
    uint32_t next = 0;
    store_boot_t b = s && card_sector(0, s) ? store_boot(s, &next) : STORE_BOOT_UNKNOWN;
    if (b == STORE_BOOT_MBR) b = card_sector(next, s) ? store_boot(s, &next) : STORE_BOOT_UNKNOWN;
    free(s);
    if (b == STORE_BOOT_EXFAT) set_state(SEGAP_CARD_EXFAT, "This card has the file system exFAT, which this device can't use. Format it here; that deletes everything on it");
    else if (b == STORE_BOOT_NTFS) set_state(SEGAP_CARD_UNREADABLE, "This card has the file system NTFS, which this device can't use. Format it here; that deletes everything on it");
    else if (b == STORE_BOOT_FAT) set_state(SEGAP_CARD_UNREADABLE, "The files on this card are damaged. Save them on a computer if you need them, then format the card here");
    else set_state(SEGAP_CARD_UNREADABLE, "This card isn't formatted. Format it here; that deletes everything on it");
}

// A card that was there failed (not: was pulled out). Three times in 10 minutes are enough.
static void count_failure(void) {
    int64_t now = ms();
    stopped = failed[1] && now - failed[1] < 600000;
    failed[1] = failed[0];
    failed[0] = now;
}

static void try_mount(void) {
    int64_t now = ms();
    bool again = lost_at && now - lost_at < 10000;
    lost_at = 0;
    card_found_t found = card_on();
    next_try = ms() + 60000;
    if (found == CARD_NONE) {
        stopped = false;
        if (!empty_since) empty_since = now;
        next_try = ms() + store_look_again_s((now - empty_since) / 1000) * 1000;
        set_state(SEGAP_CARD_NONE, "");
        return;
    }
    empty_since = 0;
    if (again) count_failure();
    if (stopped) {
        card_off();
        set_state(SEGAP_CARD_UNREADABLE, damaged ? "The files on this card are damaged. Save them on a computer if you need them, then format the card here"
                                                 : "The card failed three times within 10 minutes. Use another card, or switch this one on again here");
        return;
    }
    if (found == CARD_BAD) {
        set_state(SEGAP_CARD_UNREADABLE, "The card answers, but can't be used: clean its contacts and put it in again, or use another card");
        return;
    }
    FRESULT r = store_fs_mount(&fs, card_drive(), true);
    if (r == FR_DISK_ERR && card_readable()) {      // reading works, writing doesn't
        card_write_protect(true);
        r = store_fs_mount(&fs, card_drive(), false);
        if (r == FR_OK) { set_state(SEGAP_CARD_READONLY, "This card can't be written any more, only read. Save its files and use another card"); return; }
    }
    if (r != FR_OK) {
        explain();
        leave_card();
        return;
    }
    looked = flushed = touched = ms();
    cleaned = 0;
    backed_up[0] = 0;
    take();
    backup_due = true;
    give();
    set_state(SEGAP_CARD_READY, "");
}

// ---------------------------------------------------------------- what an operation ended with

static bool is_trouble(FRESULT r) { return r == FR_DISK_ERR || r == FR_NOT_READY || r == FR_INT_ERR || r == FR_INVALID_OBJECT || r == FR_NO_FILESYSTEM || r == FR_NOT_ENABLED; }

// After an error the file counts as open and FatFs keeps what it couldn't write: only mounting again clears that
static bool mount_again(void) {
    store_fs_unmount(&fs);
    return store_fs_mount(&fs, card_drive(), shown.state != SEGAP_CARD_READONLY) == FR_OK;
}

// The card, or what is on it, failed twice in a row. After this it may not be mounted any more.
static void trouble(FRESULT r, bool writing) {
    if (r == FR_DISK_ERR && writing && card_readable()) {
        store_fs_unmount(&fs);
        card_write_protect(true);
        if (store_fs_mount(&fs, card_drive(), false) == FR_OK) {
            set_state(SEGAP_CARD_READONLY, "This card can't be written any more, only read. Save its files and use another card");
            return;
        }
    }
    damaged = r != FR_DISK_ERR && r != FR_NOT_READY;
    leave_card();
    lost_at = ms();
    next_try = lost_at + 2000;
    set_state(SEGAP_CARD_NONE, damaged ? "The files on the card are damaged: looking at it again" : "The card was pulled out or stopped answering");
}

static void check_space(FRESULT r) {
    if (!fs.fs) return;
    if (r == FR_DENIED || store_fs_space(&fs) != FR_OK || fs.free_mb < store_reserve_mb(fs.total_mb)) cleaned = 0;      // clean at once
    show_space();
}

// ---------------------------------------------------------------- writing by itself

static FRESULT append(const char *path, const char *text, size_t n) {
    FRESULT r = store_fs_append(&fs, path, text, n);
    if (is_trouble(r) && mount_again()) r = store_fs_append(&fs, path, text, n);
    touched = ms();
    if (is_trouble(r)) trouble(r, true);
    else check_space(r);
    return r;
}

static FRESULT put(const char *path, const void *data, size_t n) {
    FRESULT r = store_fs_put(&fs, path, data, n);
    if (is_trouble(r) && mount_again()) r = store_fs_put(&fs, path, data, n);
    touched = ms();
    if (is_trouble(r)) trouble(r, true);
    else check_space(r);
    return r;
}

// At the start the clock isn't set yet, and a file with a date is better: it may take a minute
static bool wait_for_clock(void) { return !segap_time_ms() && ms() < 60000; }

// all: now. Else when there is much, an error among it, or time.
static void write_log(bool all) {
    while (writable() && cfg.logs && !wait_for_clock()) {
        uint64_t at = log_at;       // it moves on only when the lines are on the card
        char *t = segap_log_since(&at, LOG_PIECE);
        if (!t) return;
        size_t n = strlen(t);
        bool now = all || n > LOG_PIECE / 2 || strstr(t, " E ") || ms() - flushed >= FLUSH_MS;
        char path[STORE_PATH_MAX];
        if (now) store_fs_log_path(&fs, path, segap_time_ms());
        bool ok = now && append(path, t, n) == FR_OK;
        free(t);
        if (!ok) return;
        log_at = at;
        if (n < LOG_PIECE / 2) return;
    }
}

static void write_lines(void) {
    for (size_t i = 0; i < sizeof lines / sizeof *lines; i++) {
        take();
        size_t n = lines[i].used;
        char *copy = n ? psram(n) : NULL;
        if (copy) memcpy(copy, lines[i].text, n);
        if (copy || !writable()) lines[i].used = 0, lines[i].full = false;
        give();
        if (copy && writable()) {
            char path[STORE_PATH_MAX];
            store_day_path(path, lines[i].as, segap_time_ms(), fs.start, 1);
            append(path, copy, n);
        }
        free(copy);
    }
}

static void write_backup(void) {
    take();
    bool due = backup_due && cfg.backups;
    give();
    if (!due || !writable() || wait_for_clock()) return;
    char rev[SEGAP_REV_SIZE], name[STORE_NAME_MAX + 1], path[STORE_PATH_MAX], stamp[24], tail[16];
    take();
    backup_due = false;
    give();
    cJSON *doc = segap_cfg_stored(rev);
    if (!doc) return;
    snprintf(tail, sizeof tail, "-%.8s.json", rev);
    if (strcmp(rev, backed_up) && !(store_fs_newest(&fs, STORE_CONFIG, name) && strstr(name, tail))) {
        segap_cfg_mask(doc);
        char *text = cJSON_Print(doc);
        store_stamp(stamp, segap_time_ms(), fs.start);
        snprintf(path, sizeof path, "config/%s%s", stamp, tail);
        if (text && put(path, text, strlen(text)) != FR_OK) rev[0] = 0;
        cJSON_free(text);
    }
    strcpy(backed_up, rev);
    cJSON_Delete(doc);
}

// The last lines before a crash never reached the card: the log of the card is up to 30 s behind
static void write_crash(void) {
    static bool done;
    if (done || !writable() || !cfg.logs || wait_for_clock()) return;
    done = true;
    const char *start = segap_last_start();
    if (strcmp(start, "crash") && strcmp(start, "watchdog")) return;
    char *before = segap_log_previous(), stamp[24], path[STORE_PATH_MAX];
    size_t n = before ? strlen(before) : 0;
    char *text = psram(n + 512);
    segap_crash_t c;
    bool known = segap_crash(&c);
    if (text && (known || n)) {
        int w = snprintf(text, 512, "%s %s started again after: %s\n", segap_ident()->product, segap_ident()->version, start);
        if (known) w += snprintf(text + w, 512 - w, "Firmware %s (%s), task %s, address 0x%08lx, %s\nThe full crash dump is in the device's flash.\n", c.version, c.sha, c.task, (unsigned long)c.pc, c.reason);
        w += snprintf(text + w, 512 - w, "\nThe last lines of the log before it:\n");
        if (n) memcpy(text + w, before, n);
        store_stamp(stamp, segap_time_ms(), fs.start);
        snprintf(path, sizeof path, "crash/%s.txt", stamp);
        put(path, text, w + n);
    }
    free(text);
    free(before);
}

static void clean(void) {
    char log[STORE_PATH_MAX], track[STORE_PATH_MAX];
    cleaned = ms();
    store_fs_log_path(&fs, log, segap_time_ms());
    store_day_path(track, STORE_TRACK, segap_time_ms(), fs.start, 1);
    FRESULT r = store_fs_clean(&fs, segap_time_ms(), cfg.log_days ? cfg.log_days : 30, log, track);
    touched = ms();
    if (is_trouble(r)) { trouble(r, true); return; }
    if (r != FR_OK) segap_log(ESP_LOG_WARN, TAG, "old files can't be deleted (error %d)", r);
    uint32_t need = store_reserve_mb(fs.total_mb);
    if (fs.free_mb >= need) { set_state(SEGAP_CARD_READY, ""); return; }
    char t[120];
    snprintf(t, sizeof t, "Nothing is stored any more: delete files on the card until %lu MB are free", (unsigned long)need);
    set_state(SEGAP_CARD_FULL, t);
}

static void flush(bool all) {
    write_log(all);
    if (!all && ms() - flushed < FLUSH_MS) return;
    flushed = ms();
    write_lines();
}

// ---------------------------------------------------------------- jobs

static esp_err_t no_card(segap_why_t *why) {
    segap_store_state_t s;
    segap_store_state(&s);
    if (s.state == SEGAP_CARD_OFF) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "%s", *s.error ? s.error : "The SD card isn't switched on in the settings");
    if (s.state == SEGAP_CARD_EJECTED) return segap_fail(why, ESP_ERR_NOT_FOUND, "The card was removed safely: switch it on again first");
    return segap_fail(why, ESP_ERR_NOT_FOUND, "%s", *s.error ? s.error : "There is no card in the slot");
}

static esp_err_t answer(job_t *j, FRESULT r) {
    switch (r) {
    case FR_OK: return ESP_OK;
    case FR_NO_FILE: case FR_NO_PATH: return segap_fail(&j->why, ESP_ERR_NOT_FOUND, "%s isn't on the card any more", j->path);
    case FR_DENIED: return segap_fail(&j->why, ESP_ERR_NO_MEM, "The card is full: delete files first");
    case FR_WRITE_PROTECTED: return segap_fail(&j->why, ESP_ERR_NOT_ALLOWED, "This card can't be written any more, only read");
    case FR_NOT_ENOUGH_CORE: return segap_fail(&j->why, ESP_ERR_NO_MEM, "Not enough memory for it");
    case FR_DISK_ERR: case FR_NOT_READY:
        if (shown.state == SEGAP_CARD_READONLY && j->op != JOB_READ && j->op != JOB_LIST) return answer(j, FR_WRITE_PROTECTED);
        return segap_fail(&j->why, ESP_FAIL, fs.fs ? "%s can't be read: the card is damaged at this place" : "The card was pulled out or stopped answering", j->path);
    default: return segap_fail(&j->why, ESP_FAIL, "The card's files are damaged (error %d)", r);
    }
}

static esp_err_t format(job_t *j) {
    if (!card_is_on()) {
        card_found_t found = card_on();
        if (found == CARD_NONE) return segap_fail(&j->why, ESP_ERR_NOT_FOUND, "There is no card in the slot");
        if (found == CARD_BAD) return segap_fail(&j->why, ESP_FAIL, "The card answers, but can't be used: clean its contacts and put it in again, or use another card");
    }
    void *work = psram(MKFS_WORK);
    if (!work) return segap_fail(&j->why, ESP_ERR_NO_MEM, "Not enough memory for formatting");
    segap_log(ESP_LOG_INFO, TAG, "formatting %lu MB", (unsigned long)(card_bytes() >> 20));
    card_write_protect(false);
    store_fs_unmount(&fs);
    set_state(SEGAP_CARD_NONE, "The card is being formatted");
    FRESULT r = store_fs_format(&fs, card_drive(), card_bytes(), work, MKFS_WORK);
    free(work);
    memset(failed, 0, sizeof failed);
    stopped = false;
    lost_at = 0;
    if (r == FR_OK) try_mount();
    else leave_card(), set_state(SEGAP_CARD_UNREADABLE, "Formatting failed: the card is worn out or protected. Use another card");
    if (writable()) return ESP_OK;
    return segap_fail(&j->why, ESP_FAIL, "%s", *shown.error ? shown.error : "The card was pulled out while it was being formatted");
}

static esp_err_t run(job_t *j) {
    FRESULT r = FR_OK;
    if (j->op == JOB_FORMAT && usable) return format(j);
    if (!fs.fs) return no_card(&j->why);
    if (j->op == JOB_EJECT) {
        flush(true);
        leave_card();
        set_state(SEGAP_CARD_EJECTED, "");
        return ESP_OK;
    }
    for (int i = 0; i < 2; i++) {       // a second time after an error of the card
        size_t n = j->n;
        if (j->op == JOB_READ) r = store_fs_read(&fs, j->path, j->at, j->data, &n);
        else if (j->op == JOB_LIST) r = store_fs_list(&fs, j->path, j->from, j->max, &j->list);
        else if (j->op == JOB_DELETE) r = store_fs_delete(&fs, j->path);
        else if (shown.state == SEGAP_CARD_FULL || n >> 20 >= fs.free_mb) r = FR_DENIED;
        else r = store_fs_put(&fs, j->path, j->data, n);
        if (j->op == JOB_READ && !is_trouble(r)) j->n = n;
        if (!is_trouble(r) || i || !mount_again()) break;
    }
    touched = ms();
    // One file that can't be read is no reason to give up the card
    bool card = r == FR_DISK_ERR || r == FR_NOT_READY, writing = j->op == JOB_PUT || j->op == JOB_DELETE;
    if (!fs.fs || (writing ? is_trouble(r) : card && !card_readable())) trouble(r, writing);
    else if (writing) check_space(r);
    return answer(j, r);
}

static void drop(job_t *j) {
    take();
    bool last = !--j->users;
    give();
    if (!last) return;
    vSemaphoreDelete(j->done);
    cJSON_Delete(j->list);
    free(j->data);
    free(j);
}

static job_t *new_job(op_t op, const char *path, size_t n) {
    job_t *j = psram(sizeof *j);
    if (!j) return NULL;
    *j = (job_t){ .op = op, .users = 2, .n = n };
    strlcpy(j->path, path ? path : "", sizeof j->path);
    j->data = n ? psram(n) : NULL;
    j->done = xSemaphoreCreateBinary();
    if (j->done && (!n || j->data)) return j;
    if (j->done) vSemaphoreDelete(j->done);
    free(j->data);
    free(j);
    return NULL;
}

// Leaves the job and waits. The caller looks into it afterwards and drops it.
static esp_err_t ask(job_t *j, uint32_t wait_ms, segap_why_t *why) {
    if (!j) return segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory for it");
    take();
    bool there = task, sent = there && xQueueSend(jobs, &j, 0) == pdTRUE;
    if (!sent) j->users = 1;
    give();
    if (!there) return no_card(why);
    if (!sent) return segap_fail(why, ESP_ERR_INVALID_STATE, "The card is busy: try again in a moment");
    if (xSemaphoreTake(j->done, pdMS_TO_TICKS(wait_ms)) != pdTRUE) {
        take();
        j->gone = true;
        give();
        return j->op == JOB_FORMAT ? segap_fail(why, ESP_ERR_TIMEOUT, "Formatting takes longer than a minute and goes on: look at the card's state again later")
                                   : segap_fail(why, ESP_ERR_TIMEOUT, "The card took too long: try again");
    }
    if (j->result != ESP_OK && why) *why = j->why;
    return j->result;
}

static void do_job(job_t *j) {
    take();
    bool skip = j->gone;
    give();
    j->result = skip ? ESP_ERR_TIMEOUT : run(j);
    xSemaphoreGive(j->done);
    drop(j);
}

static esp_err_t bad_path(segap_why_t *why) { return segap_fail(why, ESP_ERR_INVALID_ARG, "Not a file on the card: folder/name with letters, digits, dot, dash and underscore"); }

esp_err_t segap_store_put(const char *path, const void *data, size_t n, segap_why_t *why) {
    if (!store_path_ok(path, false) || (n && !data)) return bad_path(why);
    job_t *j = new_job(JOB_PUT, path, n);
    if (j && n) memcpy(j->data, data, n);
    esp_err_t e = ask(j, 6000 + n / 256, why);      // an image of 4 MB needs more than the 6 s: 256 KB/s at least
    if (j) drop(j);
    return e;
}

esp_err_t segap_store_read(const char *path, size_t at, void *buf, size_t *n, segap_why_t *why) {
    size_t want = *n < READ_MAX ? *n : READ_MAX;
    *n = 0;
    if (!store_path_ok(path, false)) return bad_path(why);
    job_t *j = new_job(JOB_READ, path, want);
    if (j) j->at = at;
    esp_err_t e = ask(j, 6000, why);
    if (e == ESP_OK && j->n) memcpy(buf, j->data, *n = j->n);
    if (j) drop(j);
    return e;
}

cJSON *segap_store_list(const char *dir, int from, int max, segap_why_t *why) {
    if (dir && *dir && !store_path_ok(dir, true)) { bad_path(why); return NULL; }
    job_t *j = new_job(JOB_LIST, dir, 0);
    if (j) j->from = from > 0 ? from : 0, j->max = max > 0 && max < 1000 ? max : 1000;
    cJSON *list = NULL;
    if (ask(j, 6000, why) == ESP_OK) list = j->list, j->list = NULL;
    if (j) drop(j);
    return list;
}

static esp_err_t simple(op_t op, const char *path, uint32_t wait_ms, segap_why_t *why) {
    job_t *j = new_job(op, path, 0);
    esp_err_t e = ask(j, wait_ms, why);
    if (j) drop(j);
    return e;
}
esp_err_t segap_store_delete(const char *path, segap_why_t *why) { return store_path_ok(path, false) ? simple(JOB_DELETE, path, 6000, why) : bad_path(why); }
esp_err_t segap_store_format(segap_why_t *why) { return simple(JOB_FORMAT, NULL, 60000, why); }
esp_err_t segap_store_eject(segap_why_t *why) { return simple(JOB_EJECT, NULL, 6000, why); }

// ---------------------------------------------------------------- without waiting

static void wake(void) {        // under lock
    job_t *none = NULL;
    if (task) xQueueSend(jobs, &none, 0);
}

void segap_store_flush(void) {
    if (!lock) return;
    take();
    hurry = true;
    wake();
    give();
}

void segap_store_mount(void) {
    if (!lock) return;
    take();
    asked = true;
    wake();
    give();
}

void segap_store_state(segap_store_state_t *out) {
    memset(out, 0, sizeof *out);
    if (!lock) return;
    take();
    *out = shown;
    give();
}

esp_err_t segap_store_line(const char *kind, const char *line) {
    lines_t *l = NULL;
    for (size_t i = 0; i < sizeof lines / sizeof *lines; i++) if (kind && !strcmp(lines[i].kind, kind)) l = &lines[i];
    if (!l || !line) return ESP_ERR_INVALID_ARG;
    if (!lock) return ESP_ERR_NOT_FOUND;
    size_t n = strcspn(line, "\r\n");
    esp_err_t e = ESP_OK;
    take();
    bool wanted = l->as == STORE_TRACK ? cfg.track : l->as == STORE_TRAFFIC ? cfg.traffic : true;
    if (!task || !wanted || shown.state != SEGAP_CARD_READY) e = ESP_ERR_NOT_FOUND;
    else if (!l->text && !(l->text = psram(l->size))) e = ESP_ERR_NO_MEM;
    else if (l->used + n + 1 > l->size) e = ESP_ERR_NO_MEM;
    else {
        memcpy(l->text + l->used, line, n);
        l->text[l->used + n] = '\n';
        l->used += n + 1;
        if (l->used > l->size / 2 && !hurry) { hurry = true; wake(); }
    }
    bool news = e == ESP_ERR_NO_MEM && !l->full;
    if (news) l->full = true;
    give();
    if (news) segap_log(ESP_LOG_WARN, TAG, "lines for %s are lost: the card is too slow", kind);
    return e;
}

// ---------------------------------------------------------------- the task

static void round_trip(void) {
    take();
    bool now = asked, soon = hurry;
    asked = hurry = false;
    segap_card_t state = shown.state;
    give();
    if (now) {
        memset(failed, 0, sizeof failed);
        stopped = false;
        empty_since = 0;
        next_try = 0;
    }
    if (!fs.fs) {
        if (state != SEGAP_CARD_EJECTED || now) if (ms() >= next_try) try_mount();
        if (!fs.fs) write_lines();      // nothing is kept for a card that isn't there
        return;
    }
    if (soon) flush(true);
    if (fs.fs && ms() - looked >= LOOK_MS) {
        looked = ms();
        if (ms() - touched >= LOOK_MS && !card_alive()) { trouble(FR_NOT_READY, false); return; }
        flush(false);
    }
    write_crash();
    write_backup();
    if (fs.fs && shown.state != SEGAP_CARD_READONLY && (!cleaned || ms() - cleaned >= (shown.state == SEGAP_CARD_FULL ? 600000 : CLEAN_MS))) clean();
}

// Ends when the configuration switches the card off; true: the task is gone for everybody
static bool finished(void) {
    take();
    bool end = !cfg.enabled;
    if (end) task = NULL;
    give();
    for (job_t *j; end && xQueueReceive(jobs, &j, 0) == pdTRUE;) if (j) do_job(j);      // nothing is mounted: each gets its answer
    return end;
}

static void begin(void) {
    segap_why_t why = { "" };
    usable = card_start(&why) == ESP_OK;
    next_try = empty_since = lost_at = 0;
    stopped = false;
    if (!usable) { set_state(SEGAP_CARD_OFF, why.text); return; }
    take();                             // without an event: it isn't known yet
    shown.state = SEGAP_CARD_NONE;
    strlcpy(shown.error, "Looking for a card", sizeof shown.error);
    give();
}

static void store_task(void *arg) {
    for (bool fresh = true, first = true;;) {
        take();
        bool enabled = cfg.enabled, again = asked;
        if (!usable) asked = false;
        give();
        if (!enabled) {
            if (fs.fs) flush(true);
            store_fs_unmount(&fs);
            if (usable) card_stop();
            usable = false;
            set_state(SEGAP_CARD_OFF, "");
            if (finished()) break;
            fresh = true;               // switched on again meanwhile
            continue;
        }
        if (!usable && (fresh || again)) begin();
        fresh = false;
        if (usable) round_trip();
        if (first) segap_starting(NULL);
        first = false;
        job_t *j = NULL;
        if (xQueueReceive(jobs, &j, pdMS_TO_TICKS(1000)) == pdTRUE && j) do_job(j);
    }
    vTaskDeleteWithCaps(NULL);
}

static const char *why_not(void) {
    if (segap_board()->sd.clk < 0) return "This device has no slot for an SD card";
    if (!segap_safe_allows("card")) return segap_safe_mode() != SEGAP_SAFE_NO ? "The SD card stays off in safe mode" : "The SD card stays off: the device kept restarting while it was being started";
    if (heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA) < MEMORY_MIN) return "The SD card stays off: not enough free memory. Switch off something else, then restart the device";
    return NULL;
}

// Follows the configuration: starts the task, or tells it. Called at the start and from the event.
static void follow(bool changed) {
    segap_plan_t *p = segap_plan_get();
    if (!p) return;
    bool begin = p->storage.enabled && !task;
    const char *off = begin ? why_not() : NULL;
    if (off) begin = false;
    if (begin) segap_starting("card");
    take();
    cfg.enabled = p->storage.enabled && !off;
    cfg.logs = p->storage.logs;
    cfg.traffic = p->storage.traffic;
    cfg.track = p->storage.track;
    cfg.backups = p->storage.backups;
    cfg.log_days = p->storage.log_days;
    if (changed) backup_due = true;
    if (cfg.enabled && !task) {
        if (xTaskCreateWithCaps(store_task, "sg_store", 6144, NULL, 2, &task, MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT) != pdPASS) {
            task = NULL;
            cfg.enabled = false;
            off = "The SD card stays off: not enough free memory. Restart the device";
        }
    } else wake();
    bool idle = !task;
    give();
    segap_plan_free(p);
    if (idle && begin) segap_starting(NULL);
    if (idle) set_state(SEGAP_CARD_OFF, off ? off : "");
}

static void on_event(const segap_event_info_t *e, void *arg) { if (e->id == SEGAP_EVENT_CONFIG) follow(true); }

esp_err_t segap_store_start(void) {
    lock = xSemaphoreCreateMutex();
    jobs = xQueueCreate(8, sizeof(job_t *));
    if (!lock || !jobs) return ESP_ERR_NO_MEM;
    esp_err_t e = segap_listen(on_event, NULL);
    follow(false);
    return e;
}
