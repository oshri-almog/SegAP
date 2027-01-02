#include "store_fs.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define NEW ".new-"                 // is being written
#define OK  ".ok-"                  // complete, takes the place of the old one
#define FULL_PATH (STORE_PATH_MAX + 16)
#define FILES_MAX 6000              // 14 days of reports are 4032

static void full(const store_fs_t *s, char out[FULL_PATH], const char *path) { snprintf(out, FULL_PATH, "%s/segap%s%s", s->drive, *path ? "/" : "", path); }

// "logs", ".new-" + "x.log"
static void beside(const store_fs_t *s, char out[FULL_PATH], const char *path, const char *mark) {
    const char *name = strchr(path, '/') + 1;
    snprintf(out, FULL_PATH, "%s/segap/%.*s%s%s", s->drive, (int)(name - path), path, mark, name);
}

static FRESULT make_dir(const char *dir) {
    FRESULT r = f_mkdir(dir);
    return r == FR_EXIST ? FR_OK : r;
}

static FRESULT dir_of(const store_fs_t *s, const char *path) {
    char p[FULL_PATH], dir[32];
    snprintf(dir, sizeof dir, "%.*s", (int)strcspn(path, "/"), path);
    full(s, p, dir);
    FILINFO *i = malloc(sizeof *i);
    if (!i) return FR_NOT_ENOUGH_CORE;
    FRESULT r = f_stat(p, i);
    free(i);
    return r == FR_NO_FILE ? make_dir(p) : r;
}

// All files of a folder, also hidden ones. Caller owns *out. A folder that isn't there is empty.
static FRESULT load(const store_fs_t *s, const char *dir, store_file_t **out, int *count) {
    char p[FULL_PATH];
    FF_DIR d;
    FILINFO *i = malloc(sizeof *i);
    store_file_t *f = NULL;
    int n = 0, room = 0;
    *out = NULL;
    *count = 0;
    if (!i) return FR_NOT_ENOUGH_CORE;
    full(s, p, dir);
    FRESULT r = f_opendir(&d, p);
    if (r == FR_OK) {
        while ((r = f_readdir(&d, i)) == FR_OK && i->fname[0] && n < FILES_MAX) {
            if (i->fattrib & AM_DIR) continue;
            if (n == room) {
                store_file_t *more = realloc(f, (room = room ? room * 2 : 64) * sizeof *f);
                if (!more) { r = FR_NOT_ENOUGH_CORE; break; }
                f = more;
            }
            // A name too long for us keeps its short one, so that it can be thrown away
            strcpy(f[n].name, strlen(i->fname) > STORE_NAME_MAX ? i->altname : i->fname);
            f[n].size = i->fsize;
            f[n++].ms = store_fat_ms(i->fdate, i->ftime);
        }
        FRESULT c = f_closedir(&d);
        if (r == FR_OK) r = c;
    }
    free(i);
    if (r != FR_OK) { free(f); return r == FR_NO_PATH || r == FR_NO_FILE ? FR_OK : r; }
    *out = f;
    *count = n;
    return FR_OK;
}

static FRESULT file_in(const store_fs_t *s, char p[FULL_PATH], const char *dir, const char *name) {
    int n = snprintf(p, FULL_PATH, "%s/segap/%s/%s", s->drive, dir, name);
    return n < FULL_PATH ? FR_OK : FR_INVALID_NAME;
}

// A FIL has to be zeros: f_open() frees a buffer that seems to be there
static FRESULT write_file(const char *p, BYTE mode, const void *a, size_t na, const void *b, size_t nb) {
    FIL f = { 0 };
    UINT w = 0, v = 0;
    FRESULT r = f_open(&f, p, FA_WRITE | mode);
    if (r != FR_OK) return r;
    if (na && !f_size(&f)) r = f_write(&f, a, na, &w); else na = 0;
    if (r == FR_OK && nb) r = f_write(&f, b, nb, &v);
    FRESULT c = f_close(&f);
    if (r == FR_OK) r = c;
    return r == FR_OK && (w < na || v < nb) ? FR_DENIED : r;       // less written: the card is full
}

// ---------------------------------------------------------------- after a power cut

static DWORD first_cluster(const store_fs_t *s, const char *dir, const char *name) {
    char p[FULL_PATH];
    FIL f = { 0 };
    if (file_in(s, p, dir, name) != FR_OK || f_open(&f, p, FA_READ) != FR_OK) return 0;
    DWORD c = f.obj.sclust;
    f_close(&f);
    return c;
}

static FRESULT remove_in(const store_fs_t *s, const char *dir, const char *name) {
    char p[FULL_PATH];
    FRESULT r = file_in(s, p, dir, name);
    return r == FR_OK ? f_unlink(p) : r;
}

static bool is_ok(const char *name) { return !strncmp(name, OK, strlen(OK)); }
// '~': the long name is already gone, the short one isn't
static bool leftover(const char *name) { return !strncmp(name, NEW, strlen(NEW)) || is_ok(name) || strchr(name, '~'); }
static int find(const store_file_t *f, int n, const char *name) { while (n-- && strcmp(f[n].name, name)) {} return n; }

// Two names for the same content: the cut came while renaming. Deleting one of them would free the other one's content too. So its entry
// is emptied first, without touching the content: one sector, written or not.
static FRESULT remove_twin(const store_fs_t *s, const char *dir, const char *name) {
    char p[FULL_PATH];
    FIL f = { 0 };
    FRESULT r = file_in(s, p, dir, name);
    if (r == FR_OK) r = f_open(&f, p, FA_WRITE);
    if (r != FR_OK) return r;
    f.obj.sclust = 0;
    f.obj.objsize = 0;
    f.flag |= 0x40;                 // ff.c's FA_MODIFIED: the entry is written when the file is closed
    r = f_close(&f);
    return r == FR_OK ? f_unlink(p) : r;
}

static FRESULT clear_up(store_fs_t *s, const char *dir) {
    store_file_t *f;
    int n;
    FRESULT r = load(s, dir, &f, &n);
    for (int i = 0; r == FR_OK && i < n; i++) {
        if (!leftover(f[i].name)) continue;
        int twin = -1;
        DWORD c = f[i].size ? first_cluster(s, dir, f[i].name) : 0;
        for (int k = 0; c && k < n && twin < 0; k++)
            if (k != i && f[k].name[0] && f[k].size == f[i].size && first_cluster(s, dir, f[k].name) == c) twin = k;
        if (twin >= 0 && is_ok(f[i].name) && leftover(f[twin].name)) {     // from NEW to OK: OK is complete
            if ((r = remove_twin(s, dir, f[twin].name)) != FR_OK) break;
            f[twin].name[0] = 0;
            twin = -1;
        }
        if (twin >= 0) r = remove_twin(s, dir, f[i].name);
        // Empty beside the file itself: remove_twin() had just done its first half
        else if (is_ok(f[i].name) && (f[i].size || find(f, n, f[i].name + strlen(OK)) < 0)) {
            char from[FULL_PATH], to[FULL_PATH];
            r = remove_in(s, dir, f[i].name + strlen(OK));
            if (r == FR_OK || r == FR_NO_FILE) r = file_in(s, from, dir, f[i].name);
            if (r == FR_OK) r = file_in(s, to, dir, f[i].name + strlen(OK));
            if (r == FR_OK) r = f_rename(from, to);
        } else r = remove_in(s, dir, f[i].name);
        f[i].name[0] = 0;
    }
    free(f);
    return r;
}

// ---------------------------------------------------------------- mounting

static FRESULT attach(store_fs_t *s, int drive) {
    memset(s, 0, sizeof *s);
    snprintf(s->drive, sizeof s->drive, "%d:", drive);
    s->fs = calloc(1, sizeof *s->fs);
    if (!s->fs) return FR_NOT_ENOUGH_CORE;
    FRESULT r = f_mount(s->fs, s->drive, 1);
    if (r != FR_OK) store_fs_unmount(s);
    return r;
}

void store_fs_unmount(store_fs_t *s) {
    if (!s->fs) return;
    f_mount(NULL, s->drive, 0);
    free(s->fs);
    s->fs = NULL;
}

FRESULT store_fs_mount(store_fs_t *s, int drive, bool write) {
    FRESULT r = attach(s, drive);
    if (r != FR_OK) return r;
#if FF_USE_LABEL
    char label[FF_LFN_UNICODE ? 34 : 12];
    if (f_getlabel(s->drive, label, NULL) == FR_OK) snprintf(s->label, sizeof s->label, "%.15s", label);
#endif
    if (write) {
        char p[FULL_PATH];
        full(s, p, "");
        r = make_dir(p);
        for (int k = 0; (r == FR_OK || r == FR_DENIED) && k < STORE_KINDS; k++) r = clear_up(s, store_kinds[k].dir);
        if (r == FR_DENIED) r = FR_OK;      // the card is full, perhaps of other files: that shows elsewhere
    }
    for (int k = 0; r == FR_OK && k < STORE_KINDS; k++) {
        store_file_t *f;
        int n;
        r = load(s, store_kinds[k].dir, &f, &n);
        for (int i = 0; i < n; i++) if (store_start_of(f[i].name) > s->start) s->start = store_start_of(f[i].name);
        free(f);
    }
    s->start++;
    if (r == FR_OK) r = store_fs_space(s);
    if (r != FR_OK) store_fs_unmount(s);
    return r;
}

FRESULT store_fs_format(store_fs_t *s, int drive, uint64_t bytes, void *work, size_t size) {
    store_fs_unmount(s);
    memset(s, 0, sizeof *s);
    snprintf(s->drive, sizeof s->drive, "%d:", drive);
    // f_mkfs needs the drive registered, not mounted; the partition table is made with it
    FATFS *fs = calloc(1, sizeof *fs);
    if (!fs) return FR_NOT_ENOUGH_CORE;
    FRESULT r = f_mount(fs, s->drive, 0);
    uint32_t cluster = store_cluster(bytes);
    MKFS_PARM how = { .fmt = cluster ? FM_FAT32 : FM_FAT | FM_FAT32, .n_fat = 2, .align = 8192, .au_size = cluster };    // align: 4 MB, a card's erase block
    if (r == FR_OK) r = f_mkfs(s->drive, &how, work, size);
#if FF_USE_LABEL
    char label[16];
    snprintf(label, sizeof label, "%sSEGAP", s->drive);
    if (r == FR_OK) r = f_setlabel(label);
#endif
    f_mount(NULL, s->drive, 0);
    free(fs);
    return r;
}

// ---------------------------------------------------------------- files

FRESULT store_fs_append(store_fs_t *s, const char *path, const char *text, size_t n) {
    char p[FULL_PATH], dir[32];
    FRESULT r = dir_of(s, path);
    if (r != FR_OK) return r;
    snprintf(dir, sizeof dir, "%.*s", (int)strcspn(path, "/"), path);
    int k = store_kind(dir);
    const char *head = k >= 0 && store_kinds[k].head ? store_kinds[k].head : "";
    full(s, p, path);
    return write_file(p, FA_OPEN_APPEND, head, strlen(head), text, n);
}

void store_fs_log_path(store_fs_t *s, char out[STORE_PATH_MAX], int64_t now_ms) {
    FILINFO *i = malloc(sizeof *i);
    for (unsigned part = 1; part < 100; part++) {
        char p[FULL_PATH];
        store_day_path(out, STORE_LOGS, now_ms, s->start, part);
        full(s, p, out);
        if (!i || f_stat(p, i) != FR_OK || i->fsize < STORE_LOG_PART) break;
    }
    free(i);
}

FRESULT store_fs_put(store_fs_t *s, const char *path, const void *data, size_t n) {
    char p[FULL_PATH], fresh[FULL_PATH], ok[FULL_PATH];
    full(s, p, path);
    beside(s, fresh, path, NEW);
    beside(s, ok, path, OK);
    FRESULT r = dir_of(s, path);
    if (r == FR_OK) r = write_file(fresh, FA_CREATE_ALWAYS, NULL, 0, data, n);
    if (r == FR_DENIED) f_unlink(fresh);
    if (r == FR_OK) r = f_rename(fresh, ok);
    if (r == FR_OK) r = f_unlink(p);
    if (r == FR_OK || r == FR_NO_FILE) r = f_rename(ok, p);
    return r;
}

FRESULT store_fs_read(store_fs_t *s, const char *path, size_t at, void *buf, size_t *n) {
    char p[FULL_PATH];
    FIL f = { 0 };
    UINT got = 0;
    full(s, p, path);
    FRESULT r = f_open(&f, p, FA_READ);
    if (r == FR_OK) {
        if (at < f_size(&f)) {
            r = f_lseek(&f, at);
            if (r == FR_OK) r = f_read(&f, buf, *n, &got);
        }
        f_close(&f);
    }
    *n = r == FR_OK ? got : 0;
    return r;
}

FRESULT store_fs_delete(store_fs_t *s, const char *path) {
    char p[FULL_PATH];
    full(s, p, path);
    return f_unlink(p);
}

static void add_file(cJSON *list, const char *name, double size, int64_t ms, int files) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "name", name);
    cJSON_AddNumberToObject(o, "size", size);
    if (ms) cJSON_AddNumberToObject(o, "time", ms / 1000); else cJSON_AddNullToObject(o, "time");
    if (files >= 0) cJSON_AddNumberToObject(o, "files", files);
    cJSON_AddItemToArray(list, o);
}

FRESULT store_fs_list(store_fs_t *s, const char *dir, int from, int max, cJSON **out) {
    cJSON *list = cJSON_CreateArray();
    FRESULT r = FR_OK;
    bool top = !*dir;
    for (int k = 0; r == FR_OK && k < (top ? STORE_KINDS : 1); k++) {
        store_file_t *f;
        int n, seen = 0;
        r = load(s, top ? store_kinds[k].dir : dir, &f, &n);
        store_sort_by_name(f, n);
        double size = 0;
        int64_t newest = 0;
        for (int i = 0; i < n; i++) {
            char path[STORE_PATH_MAX];
            snprintf(path, sizeof path, "x/%s", f[i].name);
            if (!store_path_ok(path, false)) continue;
            size += f[i].size;
            if (f[i].ms > newest) newest = f[i].ms;
            if (!top && seen >= from && seen < from + max) add_file(list, f[i].name, f[i].size, f[i].ms, -1);
            seen++;
        }
        if (r == FR_OK && top && k >= from && k < from + max) add_file(list, store_kinds[k].dir, size, newest, seen);
        free(f);
    }
    if (r != FR_OK) { cJSON_Delete(list); list = NULL; }
    *out = list;
    return r;
}

bool store_fs_newest(store_fs_t *s, store_kind_t kind, char name[STORE_NAME_MAX + 1]) {
    store_file_t *f;
    int n;
    if (load(s, store_kinds[kind].dir, &f, &n) != FR_OK || !n) { free(f); return false; }
    store_sort_by_age(f, n);
    strcpy(name, f[n - 1].name);
    free(f);
    return true;
}

// ---------------------------------------------------------------- room

FRESULT store_fs_space(store_fs_t *s) {
    DWORD free_clusters;
    FATFS *fs;
    FRESULT r = f_getfree(s->drive, &free_clusters, &fs);
    if (r != FR_OK) return r;
#if FF_MAX_SS != FF_MIN_SS
    uint32_t sector = fs->ssize;
#else
    uint32_t sector = FF_MAX_SS;
#endif
    s->total_mb = ((uint64_t)(fs->n_fatent - 2) * fs->csize * sector) >> 20;
    s->free_mb = ((uint64_t)free_clusters * fs->csize * sector) >> 20;
    return FR_OK;
}

FRESULT store_fs_clean(store_fs_t *s, int64_t now_ms, unsigned log_days, const char *log, const char *track) {
    FRESULT r = FR_OK;
    char today[2][STORE_PATH_MAX];
    store_day_path(today[0], STORE_SIGNALS, now_ms, s->start, 1);
    store_day_path(today[1], STORE_DECODED, now_ms, s->start, 1);
    for (int i = 0; r == FR_OK && i < STORE_KINDS; i++) {
        int k = (STORE_SIGNALS + i) % STORE_KINDS;      // the radio signals first: they are by far the most, the log and the reports stay longer
        store_limits_t limits = store_kinds[k];
        if (k == STORE_LOGS) limits.days = log_days;
        const char *keep = k == STORE_LOGS ? log : k == STORE_TRACK ? track : k == STORE_SIGNALS ? today[0] : k == STORE_DECODED ? today[1] : NULL;
        if (keep) keep = strchr(keep, '/') + 1;
        store_file_t *f;
        int n;
        if ((r = load(s, limits.dir, &f, &n)) != FR_OK) break;
        store_sort_by_age(f, n);
        int go = store_too_many(f, n, &limits, now_ms, keep), i = 0;
        for (; r == FR_OK && i < go; i++) r = remove_in(s, limits.dir, f[i].name);
        if (r == FR_OK) r = store_fs_space(s);
        for (; r == FR_OK && limits.spare && s->free_mb < store_reserve_mb(s->total_mb) && i < n; i++) {
            if (keep && !strcmp(f[i].name, keep)) continue;
            r = remove_in(s, limits.dir, f[i].name);
            if (r == FR_OK) r = store_fs_space(s);
        }
        free(f);
    }
    return r;
}
