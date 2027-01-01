// Keeps the configuration in two files and decides what comes back after a power cut or a trial (CONFIG.md 1 and 7). Without
// ESP-IDF calls: tested on a PC (test/test_config.c). Calls that change it must not overlap; the caller takes care of that.
#pragma once
#include <stddef.h>
#include "config_rules.h"

typedef struct {
    bool (*load)(int slot, uint8_t **data, size_t *len);        // data from malloc; false: no such file
    bool (*save)(int slot, const uint8_t *data, size_t len);    // the old content stays until all of the new one is there
    void (*guard)(bool on);                                     // around the moment in which doc, pw, rev and trial change
    void (*sha256_hex)(const void *data, size_t len, char out[65]);
} cfg_io_t;

typedef struct {
    const cfg_io_t *io;
    cJSON *doc, *pw;                // in force; pw: the private part (config_rules.h)
    cJSON *later;                   // texts: what doc asks for and only a newer version can do. Not empty: a newer version wrote it
    char rev[65];
    bool trial;                     // in force on trial: back and back_pw return unless it is confirmed
    cJSON *back, *back_pw;
    struct { cJSON *doc, *pw, *later; char rev[65]; } next;     // doc NULL = none. Safe mode 2: what the file holds and everybody changes; it counts
                                                                // from the next start on, while doc is the configuration before it
    int slot;                       // the file with what is in force; on trial the other one holds the way back
    uint32_t count;
} cfg_store_t;

typedef enum { CFG_OK, CFG_SAME, CFG_REFUSED, CFG_NO_MEM, CFG_NOT_WRITTEN } cfg_result_t;
typedef enum { CFG_EMPTY, CFG_LOADED, CFG_WENT_BACK } cfg_loaded_t;

cfg_loaded_t cfg_store_load(cfg_store_t *s, const cfg_io_t *io);
// The first document of a new board. In force even when it can't be written (CFG_NOT_WRITTEN).
cfg_result_t cfg_store_first(cfg_store_t *s, cJSON *doc);
// Puts what the other file holds, the document before the last change, in force; nothing is written. What was in force becomes `next`, and
// changes go there, into its own file and without a trial: the older one stays for as long as it is needed. False: there is no other one,
// or it is the same (so after every trial that was undone).
bool cfg_store_previous(cfg_store_t *s);
// Checks and stores. server: the change goes on trial when it can cut the board off. CFG_REFUSED: texts in problems. What only a
// newer version can do is no reason while the document in force has such things too.
// *bits: what changed (CFG_...).
cfg_result_t cfg_store_put(cfg_store_t *s, const cJSON *doc, bool server, cJSON *problems, uint32_t *bits);
cfg_result_t cfg_store_confirm(cfg_store_t *s);     // CFG_NOT_WRITTEN: still on trial, call it again
// Back to what was in force before the trial, even when it can't be written.
cfg_result_t cfg_store_undo(cfg_store_t *s, uint32_t *bits);

// One file: "SGC1", flags, counter, two lengths, CRC-32, the document, the passwords.
#define CFG_FILE_HEAD 24
typedef struct { bool trial; uint32_t count; const char *doc, *pw; size_t doc_len, pw_len; } cfg_file_t;
uint8_t *cfg_file_encode(const cfg_file_t *f, size_t *len);             // malloc
bool cfg_file_decode(const uint8_t *data, size_t len, cfg_file_t *f);   // f points into data
