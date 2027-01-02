// The configuration: one JSON document (keys, limits, refusals: components/segap/CONFIG.md). Rules: segap_int.h.
#pragma once
#include "segap/core.h"

#ifdef __cplusplus
extern "C" {
#endif

#define SEGAP_REV_SIZE 65       // lower-case hex SHA-256 of the stored text, with the final 0

// What an accepted change touches (SEGAP_EVENT_CONFIG flags)
#define SEGAP_CFG_HOTSPOT  (1u << 0)    // what is in force of: name, password, addresses, channel, blocked devices, activeProfile, esp32.hotspotFallback, esp32.security
#define SEGAP_CFG_UPLINKS  (1u << 1)    // esp32.uplinks, esp32.wifi (also when only a password changed), esp32.country
#define SEGAP_CFG_USB      (1u << 2)    // usbLinks
#define SEGAP_CFG_OTHER    (1u << 3)    // anything else: names, other profiles, networks that are off, location, esp32.update, unknown keys, defaults written out
#define SEGAP_CFG_PORTS    (1u << 4)    // esp32.eth, usbeth, usbPort
#define SEGAP_CFG_GPS      (1u << 5)
#define SEGAP_CFG_STORAGE  (1u << 6)
#define SEGAP_CFG_THINGS   (1u << 7)    // esp32.espnow
#define SEGAP_CFG_TRIAL    (SEGAP_CFG_HOTSPOT | SEGAP_CFG_UPLINKS | SEGAP_CFG_USB | SEGAP_CFG_PORTS | SEGAP_CFG_GPS | SEGAP_CFG_STORAGE | SEGAP_CFG_THINGS)

// Who makes the change. Only SEGAP_BY_SERVER is not "local": after every local one the agent sends config.changed.
typedef enum { SEGAP_BY_SERVER, SEGAP_BY_PAGE, SEGAP_BY_CONSOLE, SEGAP_BY_BOARD, SEGAP_BY_ROLLBACK, SEGAP_BY_PAGE_TRIAL } segap_by_t;

// The passwords of the Wi-Fi networks the board joins never leave it: in every document it gives out they are this text (six
// dots, the server's own mask). In a document put, the mask means "as it is"; that holds for groups[].password too.
#define SEGAP_MASK "\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2"

typedef struct {
    char rev[SEGAP_REV_SIZE];   // the revision now stored (after a refusal: the unchanged one)
    bool changed;               // false: the content was the same; nothing was written, no event
    bool later;                 // it is stored, but counts from the next start on (safe mode 2)
    cJSON *problems;            // an array of texts: always with ESP_ERR_INVALID_ARG, sometimes with ESP_ERR_INVALID_STATE; else NULL. Caller owns
} segap_cfg_result_t;

// A copy of the document in force, and its revision (rev may be NULL): for what runs by it. Caller owns. NULL: no memory. [any]
cJSON *segap_cfg_get(char rev[SEGAP_REV_SIZE]);
// The stored one, for the server, the page and the console: what they show and change. Another one than that in force only in safe mode 2,
// where the board runs with the configuration before the last change; changes are stored then, without a trial, and count after it.
cJSON *segap_cfg_stored(char rev[SEGAP_REV_SIZE]);      // [any]
void segap_cfg_rev(char rev[SEGAP_REV_SIZE]);           // the stored one's [any]

// Checks and stores a whole document; doc stays the caller's. base_rev: the revision it was made from, NULL = don't check.
// Returns when it is stored; the components follow after the event (see segap_net_wait_applied). res may not be NULL.
// ESP_ERR_INVALID_STATE: not now: somebody else's trial, or a new job for the main USB port while a new firmware is on trial.
// ESP_ERR_INVALID_VERSION: base_rev is not the current one. ESP_ERR_INVALID_ARG: res->problems. ESP_FAIL: not written.
// [waits: flash]
esp_err_t segap_cfg_put(const cJSON *doc, const char *base_rev, segap_by_t by, segap_cfg_result_t *res);

// Read, change, store in one step, one at a time: fn changes the copy in place, in the calling task, and returns ESP_OK or an
// error with its reason (becomes the only problem). fn must not call segap_cfg_put or segap_cfg_edit. Errors as above.
typedef esp_err_t (*segap_cfg_edit_fn)(cJSON *doc, void *arg, segap_why_t *why);
esp_err_t segap_cfg_edit(segap_cfg_edit_fn fn, void *arg, segap_by_t by, segap_cfg_result_t *res);   // [waits: flash]

// Edits that the server, the page and the console share. [waits: flash]
// enable_network: the board carries one network. By the server a second one is refused; by anybody else the other goes off.
esp_err_t segap_cfg_select_profile(const char *id, segap_by_t by, segap_cfg_result_t *res);
esp_err_t segap_cfg_enable_network(const char *group_id, bool on, segap_by_t by, segap_cfg_result_t *res);
// Adds a Wi-Fi network to join, or changes its password ("" = open network). password NULL removes it.
esp_err_t segap_cfg_set_wifi(const char *ssid, const char *password, segap_by_t by, segap_cfg_result_t *res);

// The real password of a network in esp32.wifi, for segap_net only. ESP_ERR_NOT_FOUND. Wipe after use. [any]
esp_err_t segap_cfg_wifi_password(const char *ssid, char password[65]);

// Replaces every password in a copy by SEGAP_MASK (the hotspot's too): for the setup page. [any]
void segap_cfg_mask(cJSON *doc);

// COMMIT-CONFIRM. A change by SEGAP_BY_SERVER that touches HOTSPOT, UPLINKS or USB is on trial for 120 s: without
// segap_cfg_confirm() the configuration before it (Wi-Fi passwords included) comes back, as a change by SEGAP_BY_ROLLBACK; so
// also after a restart during the trial. Another change by the server during a trial starts the time again and keeps the
// same way back; a local change ends the trial and keeps what is there. SEGAP_BY_BOARD is nobody's decision: during a trial and in
// safe mode 2 it gets ESP_ERR_INVALID_STATE, try again after it.
// The agent confirms once it heard from the server after segap_net_wait_applied(), and while an uplink reaches the internet.
#define SEGAP_CFG_TRIAL_S 120
void segap_cfg_confirm(void);           // [any] nothing on trial: does nothing
uint32_t segap_cfg_trial_left(void);    // [any] seconds, 0 = nothing on trial

// TRIALS. The whole rule is in esp32/DESIGN.md ("When a change counts"). SEGAP_BY_PAGE_TRIAL: as
// SEGAP_BY_PAGE, but on trial: the page asks "Keep these settings?". Only segap_cfg_keep() confirms it; segap_cfg_confirm() (the
// agent's) confirms only the server's. While the page's change is on trial the server's put gets ESP_ERR_INVALID_STATE, and the other
// way round; a change by SEGAP_BY_CONSOLE ends any trial and keeps what is there.
#define SEGAP_CFG_PAGE_TRIAL_S 300
#define SEGAP_CFG_TRIAL_MAX_S  900
// [any] whose change is on trial; only valid while segap_cfg_trial_left() > 0. SEGAP_BY_CONSOLE: a new job for the main USB port; the port
// decides by itself, page and server only show it.
segap_by_t segap_cfg_trial_by(void);
esp_err_t segap_cfg_keep(void);         // [any] the user says: keep it. ESP_ERR_INVALID_STATE: steps are still open
void segap_cfg_undo(const char *why);   // [any] back now, whoever's trial it is

// STEPS of a change (which flags open which: CONFIG.md 7). A component that needs time to follow calls segap_cfg_follower() once in its start. With every new plan whose flags
// concern it the store opens its step, before the event; the component closes it when it has followed, or can't and has said so in its
// own status. While a step is open the time of a trial doesn't run and nothing confirms it, at most SEGAP_CFG_TRIAL_MAX_S in all;
// then it goes back.
typedef enum { SEGAP_STEP_NET = 1, SEGAP_STEP_BOARDS = 2, SEGAP_STEP_TAILNET = 4, SEGAP_STEP_RESTART = 8, SEGAP_STEP_RADIO = 16 } segap_step_t;
void segap_cfg_follower(segap_step_t step);                     // [start]
void segap_cfg_step_done(segap_step_t step, uint32_t number);   // number: the plan's; an older one is ignored [any]
uint32_t segap_cfg_steps(void);                                 // those still open [any]
// RADIO: segap_espnow, once ESP-NOW runs as the plan says, is off, or has said why it doesn't run; within 60 s.
// RESTART is the store's own: a change of esp32.usbPort.use against the running one opens it, whoever made the change; 3 s after the
// others are closed the store restarts the device, and the trial survives this one restart. segap_usbport closes it when the port runs
// its job, or says why not: then the configuration goes back.
void segap_cfg_step_failed(segap_step_t step, const char *why); // [any] takes the change back for RESTART only; the others it closes, and logs why

// A NEWER VERSION'S DOCUMENT. What is wrong is refused as ever. What only says "this firmware can't" (CONFIG.md 9) refuses a change only
// while the document in force has nothing of that kind: else a newer version wrote it, and these points become lines in the log. So a
// board that went back to this firmware can still be changed, and the newer one finds its settings again.
bool segap_cfg_newer(void);             // the document in force asks for something this device can't do: another radio, a newer version's [any]
esp_err_t segap_cfg_previous(void);     // [start] safe mode 2: puts the configuration before the last change in force, in RAM only. ESP_ERR_NOT_FOUND:
                                        // there is none, or it is the same as the last one

// The Wi-Fi network over which the server was last reached for 10 minutes: a device whose configuration is lost joins it. Wipe after
// use. False: none. [waits: flash]
bool segap_cfg_last_wifi(char ssid[33], char password[65]);
void segap_cfg_note_wifi(const char *ssid);     // by the supervisor: that is the one in use now [waits: flash]

#ifdef __cplusplus
}
#endif
