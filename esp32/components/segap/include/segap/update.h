// Firmware updates of the board itself (component segap): from an upload (page) or from an address (server). Rules:
// segap_int.h. One update at a time; everything that touches flash runs in sg_flash.
#pragma once
#include "segap/core.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    SEGAP_UPDATE_NONE,
    SEGAP_UPDATE_LOADING,
    SEGAP_UPDATE_READY,         // written and checked: starts with the next restart
    SEGAP_UPDATE_FAILED,        // message says why; the running firmware is untouched
} segap_update_state_t;

typedef struct {
    segap_update_state_t state;
    char version[21];           // the new firmware's, "" until its header was read or when its PROJECT_VER isn't like 1.2.3-4
    uint32_t done, size;        // bytes; size 0 = unknown
    char message[160];
    bool trial;                 // the running firmware is new and not confirmed yet
    uint32_t hold_s;            // on trial: only a word keeps it, at most that long after the start; 0 = the usual rule
    char rolled_back[21];       // the version that was given up at the last start, "" = none
} segap_update_status_t;
void segap_update_status(segap_update_status_t *out);   // [any]

// TRIAL. A restart before a new firmware is confirmed brings the old one back. An enrolled board is confirmed only by the server:
// 60 s connected, whoever installed the image; the internet alone doesn't prove that it can still be managed. One that isn't enrolled, or that
// the server has removed,
// counts after 60 s online, or after 5 minutes of running when it was offline before. Without that it goes back by itself after
// 15 minutes. segap_confirm_update() ends the trial in any case; with SEGAP_FLAG_MANUAL_CONFIRM nothing else does.
// A trial that nobody has ended max(20 min, hold_s) + 2 min after the start ends by a restart, and so with the old firmware: that comes
// from a timer, which goes on when everything else hangs.

// Upload: begin, write in order (any piece size), end. size 0 = unknown. The first piece shows whether it is an image for this
// chip, its revision, this product (the same CMake project name) and this board: ESP_ERR_INVALID_ARG if not. sha256: 64 hex digits of the whole file, NULL = only the
// image's own checksum. After an error or abort the update is over. end doesn't restart: call segap_restart().
// ESP_ERR_INVALID_STATE: another update is under way, or the running firmware isn't confirmed yet. [waits: flash]
esp_err_t segap_update_begin(uint32_t size, segap_why_t *why);
esp_err_t segap_update_write(const void *data, size_t len, segap_why_t *why);
esp_err_t segap_update_end(const char *sha256, segap_why_t *why);
void segap_update_abort(void);

// Loads an image over HTTPS in the background, checks it (sha256 is required), and restarts into it. Returns at once. [any]
esp_err_t segap_update_fetch(const char *url, const char *version, const char *sha256, segap_why_t *why);

// An image that lies in memory: checks, writes and starts it like one from a release, on a trial that the server decides.
// hold_s: only segap_confirm_update() ends the trial, at most that long after the start (0 = the usual rule). In any case a trial ends
// max(20 min, hold_s) + 2 min after the start; hold_s is stored beside the mark "upd.tried". [waits: up to 60 s]
esp_err_t segap_update_image(const void *image, size_t size, const char *sha256, uint32_t hold_s, segap_why_t *why);
// The other slot's firmware again, also after the trial. ESP_ERR_NOT_FOUND: there is none that could run. Restarts. [waits: flash]
esp_err_t segap_update_back(segap_why_t *why);

#ifdef __cplusplus
}
#endif
