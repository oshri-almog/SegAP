// Keeps the configuration in two files, decides what comes back after a power cut or a trial, and when a trial ends (CONFIG.md 1 and 7).
// Without ESP-IDF calls: tested on a PC (test/test_config.c, test_config_api.c). Calls that change it must not overlap; the caller takes
// care of that.
#pragma once
#include <stddef.h>
#include "config_rules.h"

typedef struct {
    bool (*load)(int slot, uint8_t **data, size_t *len);        // data from malloc; false: no such file
    bool (*save)(int slot, const uint8_t *data, size_t len);    // the old content stays until all of the new one is there
    void (*guard)(bool on);                                     // around the moment in which doc, pw, rev and trial change
    void (*sha256_hex)(const void *data, size_t len, char out[65]);
} cfg_io_t;

// Who makes a change: segap_by_t
typedef enum { CFG_BY_SERVER, CFG_BY_PAGE, CFG_BY_CONSOLE, CFG_BY_BOARD, CFG_BY_ROLLBACK, CFG_BY_PAGE_TRIAL } cfg_by_t;
enum { CFG_STEP_NET = 1, CFG_STEP_BOARDS = 2, CFG_STEP_TAILNET = 4, CFG_STEP_RESTART = 8, CFG_STEP_RADIO = 16, CFG_STEPS = 5 };      // segap_step_t
#define CFG_SERVER_TRIAL_MS 120000
#define CFG_PAGE_TRIAL_MS   300000
#define CFG_TRIAL_MAX_MS    900000
#define CFG_LAST_CALL_MS    60000       // how long a restart waits for the other steps when nothing is on trial

typedef struct {
    const cfg_io_t *io;
    const cfg_ability_t *able;      // the caller's; may be NULL
    cJSON *doc, *pw;                // in force; pw: the private part (config_rules.h)
    cJSON *later;                   // texts by kind: what doc asks for and this device can't do
    char rev[65];
    bool trial;                     // in force on trial: back and back_pw return unless it is confirmed
    cfg_by_t by;                    // whose: SERVER, PAGE_TRIAL, or CONSOLE = a new job of the main USB port, which decides by itself
    cJSON *back, *back_pw;
    struct { cJSON *doc, *pw, *later; char rev[65]; } next;     // doc NULL = none. Safe mode 2: what the file holds and everybody changes; it counts
                                                                // from the next start on, while doc is the configuration before it
    int slot;                       // the file with what is in force; on trial the other one holds the way back
    uint32_t count;

    // The course of a change. Everything below changes within the guard only.
    uint32_t followers;             // steps that somebody closes
    uint32_t open, number[CFG_STEPS];       // steps still open, and the plan each one was opened for
    int64_t last, age, left, waiting;       // ms: of the last tick; since the change; of the trial; since only the restart is open, -1 = it isn't
    char running[12];               // the main port's job since the start: esp32.usbPort.use
    bool no_restart;                // safe mode: a new job has to wait
    bool restarted;                 // the planned restart is over, the port has to say how it went
    bool restarting;
    bool confirmed, undo;           // asked for
    char why[160];                  // the last undo's reason, "" = none
} cfg_store_t;

typedef enum { CFG_OK, CFG_SAME, CFG_REFUSED, CFG_NO_MEM, CFG_NOT_WRITTEN, CFG_BUSY } cfg_result_t;
// CFG_STILL_TRIAL: after the one restart that a trial survives.
typedef enum { CFG_EMPTY, CFG_LOADED, CFG_WENT_BACK, CFG_STILL_TRIAL } cfg_loaded_t;

cfg_loaded_t cfg_store_load(cfg_store_t *s, const cfg_io_t *io, const cfg_ability_t *able);
// The first document of a new device. In force even when it can't be written (CFG_NOT_WRITTEN).
cfg_result_t cfg_store_first(cfg_store_t *s, cJSON *doc);
// Puts what the other file holds, the document before the last change, in force; nothing is written. What was in force becomes `next`, and
// changes go there, into its own file and without a trial: the older one stays for as long as it is needed. False: there is no other one,
// or it is the same (so after every trial that was undone).
bool cfg_store_previous(cfg_store_t *s);
void cfg_store_recheck(cfg_store_t *s);             // what the device can do has changed: `later` anew
// Checks and stores. The change goes on trial when it can cut the device off and the server or the page's trial makes it, or when the
// main USB port gets another job. CFG_BUSY: another one's trial is running. CFG_REFUSED: texts in problems. What only this device can't
// do is no reason while the document in force asks for the same kind too. *bits: what changed (CFG_...).
cfg_result_t cfg_store_put(cfg_store_t *s, const cJSON *doc, cfg_by_t by, cJSON *problems, uint32_t *bits);
bool cfg_store_new_job(const cfg_store_t *s, const cJSON *doc);     // doc gives the main USB port another job: the device would restart for it
cfg_result_t cfg_store_confirm(cfg_store_t *s);     // CFG_NOT_WRITTEN: still on trial, call it again
// Back to what was in force before the trial, even when it can't be written.
cfg_result_t cfg_store_undo(cfg_store_t *s, uint32_t *bits);

// ---------------------------------------------------------------- the course of a change: pure state, nothing is written here

// A new plan with this number, before its event. fresh: it is a change (the time begins anew), not only a segment that moved.
void cfg_steps_begin(cfg_store_t *s, uint32_t number, uint32_t bits, bool fresh);
void cfg_step_done(cfg_store_t *s, uint32_t step, uint32_t number);
bool cfg_step_failed(cfg_store_t *s, uint32_t step, const char *why);   // true: the change goes back
bool cfg_trial_keep(cfg_store_t *s, cfg_by_t by);   // by the server or the page; false: not theirs, or steps are open
void cfg_trial_undo(cfg_store_t *s, const char *why);
typedef enum { CFG_NOTHING, CFG_CONFIRM, CFG_UNDO, CFG_RESTART } cfg_do_t;
cfg_do_t cfg_trial_tick(cfg_store_t *s, int64_t now);
cfg_result_t cfg_trial_restart(cfg_store_t *s);     // writes that the trial survives the next restart. Only on CFG_OK restart

// One file: "SGC1", flags, counter, two lengths, CRC-32, the document, the passwords.
// Flags: bit 0 on trial (the only one 0.2 reads), bit 1 it survives the next start, bits 2-4 whose (cfg_by_t).
#define CFG_FILE_HEAD 24
typedef struct { bool trial, planned; cfg_by_t by; uint32_t count; const char *doc, *pw; size_t doc_len, pw_len; } cfg_file_t;
uint8_t *cfg_file_encode(const cfg_file_t *f, size_t *len);             // malloc
bool cfg_file_decode(const uint8_t *data, size_t len, cfg_file_t *f);   // f points into data
