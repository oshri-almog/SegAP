#include "config_store.h"
#include <stdlib.h>
#include <string.h>
#include "text.h"

#define MAX_PW_TEXT 8192

// ---------------------------------------------------------------- one file

static void put32(uint8_t *p, uint32_t v) { p[0] = v; p[1] = v >> 8; p[2] = v >> 16; p[3] = v >> 24; }
static uint32_t get32(const uint8_t *p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }

uint8_t *cfg_file_encode(const cfg_file_t *f, size_t *len) {
    *len = CFG_FILE_HEAD + f->doc_len + f->pw_len;
    uint8_t *b = malloc(*len);
    if (!b) return NULL;
    memcpy(b, "SGC1", 4);
    put32(b + 4, f->trial);
    put32(b + 8, f->count);
    put32(b + 12, f->doc_len);
    put32(b + 16, f->pw_len);
    memcpy(b + CFG_FILE_HEAD, f->doc, f->doc_len);
    memcpy(b + CFG_FILE_HEAD + f->doc_len, f->pw, f->pw_len);
    put32(b + 20, sg_crc32(sg_crc32(0, b, 20), b + CFG_FILE_HEAD, *len - CFG_FILE_HEAD));
    return b;
}

bool cfg_file_decode(const uint8_t *b, size_t len, cfg_file_t *f) {
    if (len < CFG_FILE_HEAD || memcmp(b, "SGC1", 4)) return false;
    f->trial = get32(b + 4) & 1;
    f->count = get32(b + 8);
    f->doc_len = get32(b + 12);
    f->pw_len = get32(b + 16);
    if (f->doc_len > CFG_MAX_TEXT || f->pw_len > MAX_PW_TEXT || len != CFG_FILE_HEAD + f->doc_len + f->pw_len) return false;
    f->doc = (const char *)b + CFG_FILE_HEAD;
    f->pw = f->doc + f->doc_len;
    return get32(b + 20) == sg_crc32(sg_crc32(0, b, 20), b + CFG_FILE_HEAD, len - CFG_FILE_HEAD);
}

// ---------------------------------------------------------------- reading both

typedef struct { bool ok, trial; uint32_t count; cJSON *doc, *pw; } copy_t;

static copy_t read_copy(cfg_store_t *s, int slot) {
    copy_t c = { 0 };
    uint8_t *data = NULL;
    size_t len = 0;
    cfg_file_t f;
    if (!s->io->load(slot, &data, &len)) return c;
    if (cfg_file_decode(data, len, &f)) {
        c.trial = f.trial;
        c.count = f.count;
        c.doc = cJSON_ParseWithLength(f.doc, f.doc_len);
        c.pw = cJSON_ParseWithLength(f.pw, f.pw_len);
        c.ok = cJSON_IsObject(c.doc) && cJSON_IsObject(c.pw);
    }
    if (data) sg_wipe(data, len);
    free(data);
    if (!c.ok) {
        cfg_rules_wipe(c.doc);
        cfg_rules_wipe(c.pw);
        c.doc = c.pw = NULL;
    }
    return c;
}

static bool newer(uint32_t a, uint32_t b) { return (int32_t)(a - b) > 0; }

// ---------------------------------------------------------------- writing

// Writes doc and pw into the slot. rev: the new revision. too_big: the text is over the limit (then nothing is written).
static cfg_result_t write_copy(cfg_store_t *s, int slot, const cJSON *doc, const cJSON *pw, bool trial, char rev[65], bool *too_big) {
    char *d = cfg_rules_text(doc), *p = cfg_rules_text(pw);
    cfg_result_t r = d && p ? CFG_OK : CFG_NO_MEM;
    if (r == CFG_OK && (strlen(d) > CFG_MAX_TEXT || strlen(p) > MAX_PW_TEXT)) {
        if (too_big) *too_big = true;
        r = CFG_REFUSED;
    }
    if (r == CFG_OK) {
        cfg_file_t f = { .trial = trial, .count = s->count + 1, .doc = d, .pw = p, .doc_len = strlen(d), .pw_len = strlen(p) };
        s->io->sha256_hex(d, f.doc_len, rev);
        size_t len;
        uint8_t *data = cfg_file_encode(&f, &len);
        if (!data) r = CFG_NO_MEM;
        else {
            if (s->io->save(slot, data, len)) s->count++; else r = CFG_NOT_WRITTEN;
            sg_wipe(data, len);
            free(data);
        }
    }
    if (d) sg_wipe(d, strlen(d));
    if (p) sg_wipe(p, strlen(p));
    cJSON_free(d);
    cJSON_free(p);
    return r;
}

static void drop_back(cfg_store_t *s) {
    cfg_rules_wipe(s->back);
    cfg_rules_wipe(s->back_pw);
    s->back = s->back_pw = NULL;
}

static cJSON *later_of(const cJSON *doc, const cJSON *pw) {
    cJSON *wrong = cJSON_CreateArray(), *later = cJSON_CreateArray();
    cfg_rules_check(doc, pw, wrong, later);
    cJSON_Delete(wrong);
    return later;
}

// Puts doc and pw in force; what was in force is thrown away, or kept as the way back.
static void swap(cfg_store_t *s, cJSON *doc, cJSON *pw, const char *rev, bool trial, bool keep) {
    cJSON *old = s->doc, *old_pw = s->pw, *old_later = s->later, *later = later_of(doc, pw);
    s->io->guard(true);
    s->later = later;
    s->doc = doc;
    s->pw = pw;
    s->trial = trial;
    memcpy(s->rev, rev, sizeof s->rev);
    s->io->guard(false);
    cJSON_Delete(old_later);
    if (keep) { s->back = old; s->back_pw = old_pw; return; }
    cfg_rules_wipe(old);
    cfg_rules_wipe(old_pw);
}

static void set_next(cfg_store_t *s, cJSON *doc, cJSON *pw, const char *rev) {
    cJSON *old = s->next.doc, *old_pw = s->next.pw, *old_later = s->next.later, *later = later_of(doc, pw);
    s->io->guard(true);
    s->next.doc = doc;
    s->next.pw = pw;
    s->next.later = later;
    memcpy(s->next.rev, rev, sizeof s->next.rev);
    s->io->guard(false);
    cJSON_Delete(old_later);
    cfg_rules_wipe(old);
    cfg_rules_wipe(old_pw);
}

static void hash(cfg_store_t *s, const cJSON *doc, char rev[65]) {
    char *t = cfg_rules_text(doc);
    s->io->sha256_hex(t ? t : "", t ? strlen(t) : 0, rev);
    cJSON_free(t);
}

// ---------------------------------------------------------------- the calls

cfg_loaded_t cfg_store_load(cfg_store_t *s, const cfg_io_t *io) {
    memset(s, 0, sizeof *s);
    s->io = io;
    copy_t c[2] = { read_copy(s, 0), read_copy(s, 1) };
    if (!c[0].ok && !c[1].ok) return CFG_EMPTY;
    int at = !c[0].ok || (c[1].ok && newer(c[1].count, c[0].count)), use = at;
    s->count = c[at].count;
    if (c[at].trial && c[!at].ok) use = !at;        // restarted during a trial: what was there before it
    char rev[65];
    hash(s, c[use].doc, rev);
    s->slot = at;
    // A trial is over in any case; should this write fail, the next start comes to the same result.
    if (c[at].trial && write_copy(s, at, c[use].doc, c[use].pw, false, rev, NULL) != CFG_OK) s->slot = use;
    swap(s, c[use].doc, c[use].pw, rev, false, false);
    cfg_rules_wipe(c[!use].doc);
    cfg_rules_wipe(c[!use].pw);
    return use == at ? CFG_LOADED : CFG_WENT_BACK;
}

cfg_result_t cfg_store_first(cfg_store_t *s, cJSON *doc) {
    char rev[65];
    cJSON *pw = cJSON_CreateObject();
    if (!doc || !pw) { cJSON_Delete(pw); return CFG_NO_MEM; }
    cfg_result_t r = write_copy(s, 0, doc, pw, false, rev, NULL);
    if (r != CFG_OK) hash(s, doc, rev);
    s->slot = 0;
    swap(s, doc, pw, rev, false, false);
    return r;
}

bool cfg_store_previous(cfg_store_t *s) {
    copy_t c = read_copy(s, !s->slot);
    if (!c.ok) return false;
    char rev[65];
    hash(s, c.doc, rev);
    if (!strcmp(rev, s->rev) && !cfg_rules_diff_pw(s->pw, c.pw)) {
        cfg_rules_wipe(c.doc);
        cfg_rules_wipe(c.pw);
        return false;
    }
    cJSON *newest = s->doc, *newest_pw = s->pw;
    char newest_rev[65];
    memcpy(newest_rev, s->rev, sizeof newest_rev);
    s->doc = s->pw = NULL;          // at the start: nobody reads yet
    swap(s, c.doc, c.pw, rev, false, false);
    set_next(s, newest, newest_pw, newest_rev);
    return true;
}

cfg_result_t cfg_store_put(cfg_store_t *s, const cJSON *doc, bool server, cJSON *problems, uint32_t *bits) {
    *bits = 0;
    if (!cfg_rules_readable(doc, problems)) return CFG_REFUSED;
    const bool waits = s->next.doc;
    const cJSON *now = waits ? s->next.doc : s->doc, *now_pw = waits ? s->next.pw : s->pw;
    cJSON *pw = NULL, *next = cfg_rules_prepare(doc, now, now_pw, &pw);
    if (!next) return CFG_NO_MEM;
    cfg_result_t r = CFG_OK;
    cJSON *later = cJSON_CreateArray(), *t;
    cfg_rules_check(next, pw, problems, later);
    if (!cJSON_GetArraySize(waits ? s->next.later : s->later)) while ((t = cJSON_DetachItemFromArray(later, 0))) cJSON_AddItemToArray(problems, t);
    cJSON_Delete(later);
    if (cJSON_GetArraySize(problems)) r = CFG_REFUSED;
    else {
        *bits = cfg_rules_diff(now, next) | cfg_rules_diff_pw(now_pw, pw);
        if (!*bits) r = CFG_SAME;
    }
    if (r == CFG_OK) {
        bool stay = s->trial && server;             // the way back stays the one from before the first of them
        bool trial = stay || (server && !waits && *bits & (CFG_HOTSPOT | CFG_UPLINKS | CFG_USB));
        int slot = stay || waits ? s->slot : !s->slot;
        char rev[65];
        bool too_big = false;
        r = write_copy(s, slot, next, pw, trial, rev, &too_big);
        if (too_big) cJSON_AddItemToArray(problems, cJSON_CreateString("The configuration is too large (at most 64 KB)"));
        if (r == CFG_OK && waits) {
            set_next(s, next, pw, rev);
            return CFG_OK;
        }
        if (r == CFG_OK) {
            s->slot = slot;
            if (!trial) drop_back(s);               // a local change ends a trial and keeps what is there
            swap(s, next, pw, rev, trial, trial && !stay);
            return CFG_OK;
        }
    }
    if (r != CFG_OK) *bits = 0;
    cfg_rules_wipe(next);
    cfg_rules_wipe(pw);
    return r;
}

cfg_result_t cfg_store_confirm(cfg_store_t *s) {
    if (!s->trial) return CFG_SAME;
    char rev[65];
    cfg_result_t r = write_copy(s, s->slot, s->doc, s->pw, false, rev, NULL);
    if (r != CFG_OK) return r;
    s->io->guard(true);
    s->trial = false;
    s->io->guard(false);
    drop_back(s);
    return CFG_OK;
}

cfg_result_t cfg_store_undo(cfg_store_t *s, uint32_t *bits) {
    *bits = 0;
    if (!s->trial) return CFG_SAME;
    *bits = cfg_rules_diff(s->doc, s->back) | cfg_rules_diff_pw(s->pw, s->back_pw);
    char rev[65];
    cfg_result_t r = write_copy(s, s->slot, s->back, s->back_pw, false, rev, NULL);
    if (r != CFG_OK) {
        hash(s, s->back, rev);
        s->slot = !s->slot;     // the other file still holds it, and the trial's is the next to be overwritten
    }
    cJSON *doc = s->back, *pw = s->back_pw;
    s->back = s->back_pw = NULL;
    swap(s, doc, pw, rev, false, false);
    return r;
}
