// The connection to the management server. Rules: segap_int.h.
#pragma once
#include "segap/core.h"

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t segap_agent_start(void);  // [start]

// Enrolls with a one-time router code. server: "name.tailnet.ts.net", its URL, the public enrollment URL, or a whole link
// "segap://mgmt/enroll?u=...&c=...&p=..." (then code is NULL). Checks the form, copies, returns at once; follow
// segap_agent_status(). An old enrollment stays until the new one succeeded. ESP_ERR_INVALID_STATE: one is under way. [any]
esp_err_t segap_agent_enroll(const char *server, const char *code, segap_why_t *why);

// Forgets the server and its token (Tailscale stays: segap_ts_reset). Returns at once. [any]
void segap_agent_forget(void);

typedef enum {
    SEGAP_AGENT_OFF,            // not enrolled
    SEGAP_AGENT_ENROLLING,
    SEGAP_AGENT_TAILNET,        // enrolled, waits for Tailscale
    SEGAP_AGENT_CONNECTING,
    SEGAP_AGENT_CONNECTED,
    SEGAP_AGENT_WAITING,        // lost or refused, tries again: message, retry_s
    SEGAP_AGENT_REMOVED,        // the server removed this board: enroll it again
} segap_agent_state_t;

typedef struct {
    segap_agent_state_t state;
    bool enrolled;
    char message[160];          // what is wrong or under way, for the user; "" = nothing to say. Also the last enrollment's error
    char server[128];           // its name on the tailnet, "" = none
    char server_name[64];       // what it calls itself
    char device_name[81];       // this board's name there
    char device_id[40];
    uint32_t since_s;           // CONNECTED: for how long
    uint32_t retry_s;           // WAITING: until the next try
} segap_agent_status_t;
void segap_agent_status(segap_agent_status_t *out);     // [any]

// RELEASES of this firmware on GitHub (segap_config_t.release_repo, DESIGN.md 10): by hand from the setup page and the console, and by
// itself with esp32.update.auto "github". The work runs in the task sg_release; follow segap_release_status().
// ESP_ERR_NOT_SUPPORTED: this firmware has no release source. ESP_ERR_INVALID_STATE: something is under way. [any]
esp_err_t segap_release_check(segap_why_t *why);                            // looks for the newest release
esp_err_t segap_release_install(const char *version, segap_why_t *why);     // that one; NULL or "" = the newest, looked up first
// Adds to the object `update` of segap_status_json(): source { repo, tag, asset }|null, auto, checkH, window|null, pre, busy: null|"checking"|"installing",
// checked: { atMs, newest|null, newer, name, url, prerelease, error|null }|null, last: { atMs, version, ok, auto, message }|null, nextCheckS|null,
// refused: [versions that went back on this device, never installed by itself again]. [any]
void segap_release_status(cJSON *update);

#ifdef __cplusplus
}
#endif
