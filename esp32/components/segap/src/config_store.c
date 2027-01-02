#include "config_store.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "config_doc.h"
#include "text.h"

#define MAX_PW_TEXT 8192

// ---------------------------------------------------------------- one file

static uint32_t crc32(uint32_t c, const uint8_t *p, size_t n) {
    c = ~c;
    while (n--) {
        c ^= *p++;
        for (int i = 0; i < 8; i++) c = c >> 1 ^ (0xEDB88320u & -(c & 1));
    }
    return ~c;
}
static void put32(uint8_t *p, uint32_t v) { p[0] = v; p[1] = v >> 8; p[2] = v >> 16; p[3] = v >> 24; }
static uint32_t get32(const uint8_t *p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }

uint8_t *cfg_file_encode(const cfg_file_t *f, size_t *len) {
    *len = CFG_FILE_HEAD + f->doc_len + f->pw_len;
    uint8_t *b = malloc(*len);
    if (!b) return NULL;
    memcpy(b, "SGC1", 4);
    put32(b + 4, f->trial | f->planned << 1 | (uint32_t)f->by << 2);
    put32(b + 8, f->count);
    put32(b + 12, f->doc_len);
    put32(b + 16, f->pw_len);
    memcpy(b + CFG_FILE_HEAD, f->doc, f->doc_len);
    memcpy(b + CFG_FILE_HEAD + f->doc_len, f->pw, f->pw_len);
    put32(b + 20, crc32(crc32(0, b, 20), b + CFG_FILE_HEAD, *len - CFG_FILE_HEAD));
    return b;
}

bool cfg_file_decode(const uint8_t *b, size_t len, cfg_file_t *f) {
    if (len < CFG_FILE_HEAD || memcmp(b, "SGC1", 4)) return false;
    uint32_t flags = get32(b + 4);
    f->trial = flags & 1;
    f->planned = flags >> 1 & 1;
    f->by = (cfg_by_t)(flags >> 2 & 7);
    f->count = get32(b + 8);
    f->doc_len = get32(b + 12);
    f->pw_len = get32(b + 16);
    if (f->doc_len > CFG_MAX_TEXT || f->pw_len > MAX_PW_TEXT || len != CFG_FILE_HEAD + f->doc_len + f->pw_len) return false;
    f->doc = (const char *)b + CFG_FILE_HEAD;
    f->pw = f->doc + f->doc_len;
    return get32(b + 20) == crc32(crc32(0, b, 20), b + CFG_FILE_HEAD, len - CFG_FILE_HEAD);
}

// ---------------------------------------------------------------- reading both

typedef struct { bool ok, trial, planned; cfg_by_t by; uint32_t count; cJSON *doc, *pw; } copy_t;

static copy_t read_copy(cfg_store_t *s, int slot) {
    copy_t c = { 0 };
    uint8_t *data = NULL;
    size_t len = 0;
    cfg_file_t f;
    if (!s->io->load(slot, &data, &len)) return c;
    if (cfg_file_decode(data, len, &f)) {
        c.trial = f.trial;
        c.planned = f.planned;
        c.by = f.by;
        c.count = f.count;
        c.doc = cJSON_ParseWithLength(f.doc, f.doc_len);
        c.pw = cJSON_ParseWithLength(f.pw, f.pw_len);
        c.ok = cJSON_IsObject(c.doc) && cJSON_IsObject(c.pw) && cfg_rules_hide(c.doc, c.pw);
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
// as: whose trial it is on, NOT_ON_TRIAL = none. planned: it survives the next start.
#define NOT_ON_TRIAL CFG_BY_ROLLBACK
static cfg_result_t write_copy(cfg_store_t *s, int slot, const cJSON *doc, const cJSON *pw, cfg_by_t as, bool planned, char rev[65], bool *too_big) {
    char *d = cfg_rules_text(doc), *p = cfg_rules_text(pw);
    cfg_result_t r = d && p ? CFG_OK : CFG_NO_MEM;
    if (r == CFG_OK && (strlen(d) > CFG_MAX_TEXT || strlen(p) > MAX_PW_TEXT)) {
        if (too_big) *too_big = true;
        r = CFG_REFUSED;
    }
    if (r == CFG_OK) {
        cfg_file_t f = { .trial = as != NOT_ON_TRIAL, .planned = planned, .by = as != NOT_ON_TRIAL ? as : 0, .count = s->count + 1, .doc = d, .pw = p, .doc_len = strlen(d), .pw_len = strlen(p) };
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

static cJSON *limits(const cfg_store_t *s, const cJSON *doc, const cJSON *pw) {
    cJSON *wrong = cJSON_CreateArray(), *later = cJSON_CreateObject();
    cfg_rules_check(doc, pw, s->able, wrong, later);
    cJSON_Delete(wrong);
    return later;
}

// Puts doc and pw in force; what was in force is thrown away, or kept as the way back.
static void swap(cfg_store_t *s, cJSON *doc, cJSON *pw, const char *rev, bool trial, bool keep) {
    cJSON *old = s->doc, *old_pw = s->pw, *old_later = s->later, *later = limits(s, doc, pw);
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
    cJSON *old = s->next.doc, *old_pw = s->next.pw, *old_later = s->next.later, *later = limits(s, doc, pw);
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

static void set_running(cfg_store_t *s, const char *use) { snprintf(s->running, sizeof s->running, "%s", use); }
static const char *port_use(const cJSON *doc) { return str(get(get(doc, "esp32"), "usbPort"), "use", "console"); }

bool cfg_store_new_job(const cfg_store_t *s, const cJSON *doc) { return !s->no_restart && !s->next.doc && strcmp(port_use(doc), s->running); }

cfg_loaded_t cfg_store_load(cfg_store_t *s, const cfg_io_t *io, const cfg_ability_t *able) {
    memset(s, 0, sizeof *s);
    s->io = io;
    s->able = able;
    s->waiting = -1;
    copy_t c[2] = { read_copy(s, 0), read_copy(s, 1) };
    if (!c[0].ok && !c[1].ok) { set_running(s, "console"); return CFG_EMPTY; }
    int at = !c[0].ok || (c[1].ok && newer(c[1].count, c[0].count)), use = at;
    bool way_back = c[at].trial && c[!at].ok;
    char rev[65];
    s->count = c[at].count;
    s->slot = at;
    // The planned restart: still on trial. The mark goes first, so that no second restart passes for the planned one.
    if (way_back && c[at].planned && write_copy(s, at, c[at].doc, c[at].pw, c[at].by, false, rev, NULL) == CFG_OK) {
        s->by = c[at].by;
        swap(s, c[at].doc, c[at].pw, rev, true, false);
        s->back = c[!at].doc;
        s->back_pw = c[!at].pw;
        s->restarted = true;
        set_running(s, port_use(s->doc));
        return CFG_STILL_TRIAL;
    }
    if (way_back) use = !at;        // restarted during a trial: what was there before it
    hash(s, c[use].doc, rev);
    // A trial is over in any case; should this write fail, the next start comes to the same result.
    if (c[at].trial && write_copy(s, at, c[use].doc, c[use].pw, NOT_ON_TRIAL, false, rev, NULL) != CFG_OK) s->slot = use;
    swap(s, c[use].doc, c[use].pw, rev, false, false);
    cfg_rules_wipe(c[!use].doc);
    cfg_rules_wipe(c[!use].pw);
    set_running(s, port_use(s->doc));
    return use == at ? CFG_LOADED : CFG_WENT_BACK;
}

cfg_result_t cfg_store_first(cfg_store_t *s, cJSON *doc) {
    char rev[65];
    cJSON *pw = cJSON_CreateObject();
    if (!doc || !pw) { cJSON_Delete(pw); return CFG_NO_MEM; }
    cfg_result_t r = write_copy(s, 0, doc, pw, NOT_ON_TRIAL, false, rev, NULL);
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
    cJSON *newest = s->doc, *newest_pw = s->pw;
    if (!strcmp(rev, s->rev) && !cfg_rules_diff_pw(s->pw, c.pw)) {
        cfg_rules_wipe(c.doc);
        cfg_rules_wipe(c.pw);
        return false;
    }
    char newest_rev[65];
    memcpy(newest_rev, s->rev, sizeof newest_rev);
    s->doc = s->pw = NULL;          // at the start: nobody reads yet
    drop_back(s);
    swap(s, c.doc, c.pw, rev, false, false);
    set_next(s, newest, newest_pw, newest_rev);
    set_running(s, port_use(s->doc));
    return true;
}

void cfg_store_recheck(cfg_store_t *s) {
    cJSON *later = limits(s, s->doc, s->pw), *old = s->later;
    s->io->guard(true);
    s->later = later;
    s->io->guard(false);
    cJSON_Delete(old);
}

// Whether a change by `by` may be made while a trial is running
static bool may_change(const cfg_store_t *s, cfg_by_t by) {
    if (!s->trial || by == CFG_BY_CONSOLE) return true;         // the last word, at the device itself
    if (by == CFG_BY_SERVER) return s->by == CFG_BY_SERVER;
    return (by == CFG_BY_PAGE || by == CFG_BY_PAGE_TRIAL) && s->by == CFG_BY_PAGE_TRIAL;     // CFG_BY_BOARD: nobody decided that
}

cfg_result_t cfg_store_put(cfg_store_t *s, const cJSON *doc, cfg_by_t by, cJSON *problems, uint32_t *bits) {
    *bits = 0;
    if (!may_change(s, by)) return CFG_BUSY;
    if (!cfg_rules_readable(doc, problems)) return CFG_REFUSED;
    const bool waits = s->next.doc;
    const cJSON *now = waits ? s->next.doc : s->doc, *now_pw = waits ? s->next.pw : s->pw;
    cJSON *pw = NULL, *next = cfg_rules_prepare(doc, now, now_pw, &pw);
    if (!next) return CFG_NO_MEM;
    cfg_result_t r = CFG_OK;
    cJSON *later = cJSON_CreateObject();
    const cJSON *t, *had = waits ? s->next.later : s->later;
    cfg_rules_check(next, pw, s->able, problems, later);
    cJSON_ArrayForEach(t, later) if (!cJSON_GetObjectItemCaseSensitive(had, t->string)) cJSON_AddItemToArray(problems, cJSON_CreateString(elem(t)));
    cJSON_Delete(later);
    if (cJSON_GetArraySize(problems)) r = CFG_REFUSED;
    else {
        *bits = cfg_rules_diff(now, next) | cfg_rules_diff_pw(now_pw, pw);
        if (!*bits) r = CFG_SAME;
    }
    if (r == CFG_OK) {
        bool stay = s->trial && by != CFG_BY_CONSOLE;       // the way back stays the one from before the first of them
        bool asks = by == CFG_BY_SERVER || by == CFG_BY_PAGE_TRIAL, new_job = cfg_store_new_job(s, next);
        bool trial = !waits && (stay || (asks && *bits & CFG_TRIAL) || (new_job && by != CFG_BY_BOARD));
        cfg_by_t as = stay ? s->by : asks && *bits & CFG_TRIAL ? by : CFG_BY_CONSOLE;
        int slot = stay || waits ? s->slot : !s->slot;
        char rev[65];
        bool too_big = false;
        r = write_copy(s, slot, next, pw, trial ? as : NOT_ON_TRIAL, false, rev, &too_big);
        if (too_big) cJSON_AddItemToArray(problems, cJSON_CreateString("The configuration is too large (at most 64 KB)"));
        if (r == CFG_OK && waits) {
            set_next(s, next, pw, rev);
            return CFG_OK;
        }
        if (r == CFG_OK) {
            s->slot = slot;
            if (!stay) drop_back(s);        // the console ends a trial and keeps what is there
            s->by = as;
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
    cfg_result_t r = write_copy(s, s->slot, s->doc, s->pw, NOT_ON_TRIAL, false, rev, NULL);
    if (r != CFG_OK) return r;
    s->io->guard(true);
    s->trial = s->confirmed = false;
    s->io->guard(false);
    drop_back(s);
    return CFG_OK;
}

cfg_result_t cfg_store_undo(cfg_store_t *s, uint32_t *bits) {
    *bits = 0;
    if (!s->trial) return CFG_SAME;
    *bits = cfg_rules_diff(s->doc, s->back) | cfg_rules_diff_pw(s->pw, s->back_pw);
    char rev[65];
    cfg_result_t r = write_copy(s, s->slot, s->back, s->back_pw, NOT_ON_TRIAL, false, rev, NULL);
    if (r != CFG_OK) {
        hash(s, s->back, rev);
        s->slot = !s->slot;     // the other file still holds it, and the trial's is the next to be overwritten
    }
    cJSON *doc = s->back, *pw = s->back_pw;
    s->back = s->back_pw = NULL;
    swap(s, doc, pw, rev, false, false);
    return r;
}

// ---------------------------------------------------------------- the course of a change

void cfg_steps_begin(cfg_store_t *s, uint32_t number, uint32_t bits, bool fresh) {
    uint32_t steps = bits & (CFG_HOTSPOT | CFG_UPLINKS | CFG_USB | CFG_PORTS) ? CFG_STEP_NET : 0;
    if (bits & (CFG_HOTSPOT | CFG_USB)) steps |= CFG_STEP_BOARDS | CFG_STEP_TAILNET;
    if (bits & CFG_THINGS) steps |= CFG_STEP_RADIO;
    steps &= s->followers;
    if (!s->no_restart && strcmp(port_use(s->doc), s->running)) steps |= CFG_STEP_RESTART;
    else if (!s->restarted) s->open &= ~CFG_STEP_RESTART;       // the port's old job is wanted again
    for (int i = 0; i < CFG_STEPS; i++) if (steps >> i & 1) s->number[i] = number;
    s->open |= steps;
    s->waiting = -1;
    if (!fresh) return;
    s->age = 0;
    s->left = s->trial && s->by == CFG_BY_SERVER ? CFG_SERVER_TRIAL_MS : CFG_PAGE_TRIAL_MS;
    s->confirmed = s->undo = false;
}

void cfg_step_done(cfg_store_t *s, uint32_t step, uint32_t number) {
    if (!s->restarted) step &= ~CFG_STEP_RESTART;       // the port can't have its new job before
    for (int i = 0; i < CFG_STEPS; i++) if (step & s->open & 1u << i && (int32_t)(number - s->number[i]) >= 0) s->open &= ~(1u << i);
    if (!(s->open & CFG_STEP_RESTART)) s->restarted = false;
}

bool cfg_step_failed(cfg_store_t *s, uint32_t step, const char *why) {
    bool back = step & s->open & CFG_STEP_RESTART && s->trial;
    if (step & s->open & CFG_STEP_RESTART && s->restarted) {
        set_running(s, "console");      // what the port does without its job
        s->restarted = false;
    }
    s->open &= ~step;
    if (back) cfg_trial_undo(s, why);
    return back;
}

bool cfg_trial_keep(cfg_store_t *s, cfg_by_t by) {
    if (!s->trial) return true;
    if (s->by != by || s->open || s->undo) return false;
    return s->confirmed = true;         // written by the caller's next tick: this one may be anybody
}

void cfg_trial_undo(cfg_store_t *s, const char *why) {
    if (!s->trial) return;
    s->undo = true;
    snprintf(s->why, sizeof s->why, "%s", why ? why : "");
    sg_utf8_trim(s->why);
}

cfg_do_t cfg_trial_tick(cfg_store_t *s, int64_t now) {
    int64_t dt = s->last ? now - s->last : 0;
    s->last = now;
    if ((!s->trial && !s->open) || s->restarting) return CFG_NOTHING;
    s->age += dt;
    if (s->undo) return CFG_UNDO;
    if (s->confirmed) return CFG_CONFIRM;
    if (s->age >= CFG_TRIAL_MAX_MS) {
        if (!s->trial) { s->open = 0; return CFG_NOTHING; }
        cfg_trial_undo(s, s->open & CFG_STEP_BOARDS ? "the HaLow boards didn't follow the change in time" : s->open & CFG_STEP_RESTART ? "the main USB port didn't take its new job in time" :
                          s->open == CFG_STEP_RADIO ? "ESP-NOW didn't follow the change in time" : "the network didn't follow the change in time");
        return CFG_UNDO;
    }
    if (s->open & CFG_STEP_RESTART && !s->restarted) {
        bool alone = s->open == CFG_STEP_RESTART;
        if (alone && s->waiting < 0) s->waiting = s->age;
        // without a trial nobody waits for the others for long: they may hang on the port's old job
        return (alone && s->age - s->waiting >= 3000) || (!s->trial && s->age >= CFG_LAST_CALL_MS) ? CFG_RESTART : CFG_NOTHING;
    }
    if (s->open || !s->trial) return CFG_NOTHING;
    if (s->by == CFG_BY_CONSOLE) return CFG_CONFIRM;        // the port does its job: that was all
    s->left -= dt;
    if (s->left > 0) return CFG_NOTHING;
    cfg_trial_undo(s, s->by == CFG_BY_SERVER ? "no contact with the management server after its change" : "nobody kept the change in time");
    return CFG_UNDO;
}

cfg_result_t cfg_trial_restart(cfg_store_t *s) {
    char rev[65];
    cfg_result_t r = s->trial ? write_copy(s, s->slot, s->doc, s->pw, s->by, true, rev, NULL) : CFG_OK;
    if (r == CFG_OK) s->restarting = true;
    return r;
}
