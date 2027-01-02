// Firmware updates: of the device itself, and the file for its radio. The first half writes what somebody brings (component segap), the second
// half finds it: releases on GitHub, the management server, by hand or by itself (segap_agent/src/updater.c). Rules: segap_int.h. One update at
// a time; everything that touches flash runs in sg_flash.
#pragma once
#include "segap/core.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum { SEGAP_FW_DEVICE, SEGAP_FW_RADIO } segap_fw_t;     // RADIO: a file that begins with "SGRADIO1" (esp32/radio/radio_image.h)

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
    char crashed[21];           // one that was confirmed, then crashed again and again, and was given up; "" = none. Until another one is confirmed
    segap_fw_t what;            // what is being written or was written last
    uint32_t build;             // RADIO: the file's build, 0 until its head was read. version is ESP-Hosted's then
} segap_update_status_t;
void segap_update_status(segap_update_status_t *out);   // [any]

// TRIAL. A restart before a new firmware is confirmed brings the old one back. An enrolled board is confirmed only by the server:
// 60 s connected, whoever installed the image; the internet alone doesn't prove that it can still be managed. One that isn't enrolled, or that
// the server has removed,
// counts after 60 s online, or after 5 minutes of running when it was offline before. Without that it goes back by itself after
// 15 minutes. segap_confirm_update() ends the trial in any case; with SEGAP_FLAG_MANUAL_CONFIRM nothing else does.
// A trial that nobody has ended max(20 min, hold_s) + 2 min after the start ends by a restart, and so with the old firmware: that comes
// from a timer, which goes on when everything else hangs.

// A FILE FOR THE RADIO goes through the same functions: its first bytes show what it is. It is checked against the radio's chip and its own
// SHA-256, and written into the partition "radiofw", its head last, so that half a file is none. No trial, no other slot, no "upd.tried"; READY
// means: the radio gets it with the next restart (segap/lane.h). Refused like the other while a firmware is on trial: that one may go back.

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

// The same for a file for the radio. build: what the file must have.
esp_err_t segap_update_fetch_radio(const char *url, uint32_t build, const char *sha256, segap_why_t *why);
// One that lies in memory, then restarts. [waits: up to 60 s]
esp_err_t segap_update_radio(const void *file, size_t size, const char *sha256, segap_why_t *why);

// An image that lies in memory: checks, writes and starts it like one from a release, on a trial that the server decides.
// hold_s: only segap_confirm_update() ends the trial, at most that long after the start (0 = the usual rule). In any case a trial ends
// max(20 min, hold_s) + 2 min after the start; hold_s is stored beside the mark "upd.tried". [waits: up to 60 s]
esp_err_t segap_update_image(const void *image, size_t size, const char *sha256, uint32_t hold_s, segap_why_t *why);
// The other slot's firmware again, also after the trial. ESP_ERR_NOT_FOUND: there is none that could run. Restarts. [waits: flash]
esp_err_t segap_update_back(segap_why_t *why);

// ---------------------------------------------------------------- where updates come from

typedef enum { SEGAP_FROM_FILE, SEGAP_FROM_GITHUB, SEGAP_FROM_SERVER } segap_from_t;

// Starts the task that looks for updates. Everything below answers before that too, with what is known. [start]
esp_err_t segap_updates_start(void);

// Looks now what GITHUB or SERVER has. Returns at once; "now" and the source's part of segap_updates_json() tell the rest. At most once in 10 s
// for each source: ESP_ERR_INVALID_STATE. ESP_ERR_NOT_SUPPORTED: a server that can't, or a firmware without releases (segap_config_t.release_repo). [any]
esp_err_t segap_updates_check(segap_from_t from, segap_why_t *why);

// Loads and starts it, then the device restarts. Returns at once. version: DEVICE only, "" = the newest that `test` allows; an older one than the
// running one is allowed, it was asked for. From GITHUB a firmware without releases gets only the RADIO's file, from SegAP's: else ESP_ERR_NOT_SUPPORTED. by_server: the management server wants it, not somebody at the device; then SERVER needs
// segap_updates_server_allowed(): ESP_ERR_NOT_ALLOWED. ESP_ERR_INVALID_STATE: a firmware is on trial, or something is under way. [any]
typedef struct { segap_from_t from; segap_fw_t what; char version[21]; bool by_server; } segap_updates_pick_t;
esp_err_t segap_updates_install(const segap_updates_pick_t *p, segap_why_t *why);

// Whether firmware that only the management server vouches for may come without somebody at the device: the switch "Firmware from the management
// server" or the one for remote access for tests (segap/core.h). esp32.update.auto = "server" alone isn't enough, because the server itself can
// write that. Only page and console change the switch; off on a new device. [any]; [waits: flash]
bool segap_updates_server_allowed(void);
esp_err_t segap_updates_allow_server(bool on);

// all: the whole object of "GET updates" (segap_web/API.md), else the short one of `updates` in segap_status_json(). Caller owns. [any]
cJSON *segap_updates_json(bool all);

#ifdef __cplusplus
}
#endif
