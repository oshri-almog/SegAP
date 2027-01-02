// SegAP for ESP32-P4: everything a project needs. Uplinks with failover, a hotspot, Tailscale, a setup page, updates and
// management by the SegAP management server run in the background after segap_start().
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "cJSON.h"
#include "esp_err.h"
#include "esp_http_server.h"
#include "freertos/FreeRTOS.h"

#ifdef __cplusplus
extern "C" {
#endif

// ---------------------------------------------------------------- start

#define SEGAP_FLAG_MANUAL_CONFIRM  (1u << 0)    // the project calls segap_confirm_update() itself (default: after 60 s online)
#define SEGAP_FLAG_NO_CONSOLE      (1u << 1)    // the project uses the serial console itself
#define SEGAP_FLAG_NO_LED          (1u << 2)    // the project uses the board's LED itself
#define SEGAP_FLAG_NO_BUTTON       (1u << 3)    // the project uses the board's button itself (default: held 10 s = reset)

typedef struct {
    const char *product;        // name on the network, the setup page and the server: 1-24 characters a-z 0-9 -
    const char *version;        // "1.2.3-4": three numbers, a dash, a number (the server compares versions)
    const char *hotspot_name;   // name of a new board's hotspot; NULL = "SegAP-" and the last 4 hex digits of its MAC
    const char *board;          // id of the board's profile (segap/board.h); NULL = the one chosen in menuconfig
    uint32_t flags;             // SEGAP_FLAG_...
    // Where this firmware's releases are (DESIGN.md 10): GitHub "owner/name", the tags' beginning ("esp32-v" + version) and the images'
    // ("segap" + "_<version>_<board>-rev1.bin"). NULL = none: the server, the page and the console can't install releases, only images.
    const char *release_repo, *release_tag, *release_asset;
} segap_config_t;

#define SEGAP_CONFIG_DEFAULT() { .product = "segap", .version = "0.1.0-1", .hotspot_name = NULL, .board = NULL, .flags = 0, \
                                 .release_repo = NULL, .release_tag = NULL, .release_asset = NULL }

// Starts everything and returns at once. The strings are copied. Call it once, from app_main.
// ESP_ERR_INVALID_ARG: product or version doesn't have the form above, the board is unknown, or the release source is incomplete
// (all three or none; repo at most 47, tag 15, asset 23 characters of a-z A-Z 0-9 . _ - and the repo's one /).
// ESP_ERR_INVALID_STATE: already started. ESP_ERR_NO_MEM.
esp_err_t segap_start(const segap_config_t *config);

// Waits until an uplink reaches the internet. False when the time is over. Not from an event callback.
bool segap_wait_online(TickType_t ticks);

// ---------------------------------------------------------------- events

typedef enum {
    SEGAP_EVENT_ONLINE,             // an uplink reaches the internet; text: its name ("usb", "wifi", "eth")
    SEGAP_EVENT_OFFLINE,            // none does any more
    SEGAP_EVENT_UPLINK_CHANGED,     // another uplink carries the traffic, or it has a new address; text: its name
    SEGAP_EVENT_HOTSPOT,            // the hotspot started, stopped or failed
    SEGAP_EVENT_TAILNET_UP,         // text: the board's own Tailscale address
    SEGAP_EVENT_TAILNET_DOWN,
    SEGAP_EVENT_SERVER_CONNECTED,   // text: the management server's name
    SEGAP_EVENT_SERVER_DISCONNECTED,
    SEGAP_EVENT_CONFIG,             // the configuration changed; text: the new revision; flags: SEGAP_CFG_... (segap/config.h)
    SEGAP_EVENT_BOARD_ATTACHED,     // a HaLow board on USB; text: its serial number
    SEGAP_EVENT_BOARD_DETACHED,
    SEGAP_EVENT_UPDATE,             // a firmware update moved on or ended; text: the version
    SEGAP_EVENT_LOCATION,           // a live position came or went
    SEGAP_EVENT_STORAGE,            // the state of the SD card changed
    SEGAP_EVENT_PORT,               // a port (Ethernet, USB Ethernet, the main USB port) came, went or changed; text: its name
} segap_event_t;

typedef struct {
    segap_event_t id;
    char text[72];
    uint32_t flags;
    bool local;                     // SEGAP_EVENT_CONFIG: not made by the server
} segap_event_info_t;

// The callback runs in a task of SegAP's that serves only the project's callbacks: it may wait, but later events wait too,
// and events are dropped when 32 are waiting. An event says that something changed; read the state again if you need it.
// At most 8 callbacks. Before or after segap_start().
typedef void (*segap_event_fn)(const segap_event_info_t *event, void *arg);
esp_err_t segap_on_event(segap_event_fn fn, void *arg);

// ---------------------------------------------------------------- the management server

// Why something failed, in words for the user. Functions that take one also take NULL. Untouched on success.
typedef struct { char text[200]; } segap_why_t;

// Adds the project's own values to the telemetry: fn puts them into `values`, sent as "project" (at most 8 KB of JSON,
// left out when larger). Runs in the agent's task every 5 to 60 s: it must return within 100 ms. NULL = none.
typedef void (*segap_telemetry_fn)(cJSON *values, void *arg);
void segap_set_telemetry(segap_telemetry_fn fn, void *arg);

// A request of the project's own from the server. The name must start with "app." (at most 32 characters). args: the
// request's object, only valid during the call. Fill `answer` and return ESP_OK, or return an error and say why. Runs in
// the agent's worker (stack 8 KB, internal memory: flash may be written); the server waits at most 60 s.
// At most 16 ops. ESP_ERR_INVALID_STATE: the name is taken.
typedef esp_err_t (*segap_op_fn)(const cJSON *args, cJSON *answer, segap_why_t *why, void *arg);
esp_err_t segap_register_op(const char *name, segap_op_fn fn, void *arg);

// A capability of the project's own, for the server ("rtl433": it knows the settings esp32.rtl433). 1-24 characters a-z 0-9 . -,
// at most 4, before segap_start(). ESP_ERR_INVALID_ARG, ESP_ERR_NO_MEM: no room, ESP_ERR_INVALID_STATE: too late.
esp_err_t segap_announce(const char *capability);

// ---------------------------------------------------------------- web, updates, state

// The board's web server, for the project's own pages (httpd_register_uri_handler). "/" and "/api/" belong to SegAP. Pages
// added this way are open to everyone who reaches the board. NULL until the server runs (a moment after segap_start).
httpd_handle_t segap_httpd(void);

// The running firmware is good: keep it. Without this (or 60 s online) a new firmware is given up at the next restart.
// From any task except an event callback of another library. ESP_OK also when there was nothing to confirm.
esp_err_t segap_confirm_update(void);

// The whole state as JSON, without any password or key. The caller frees it with cJSON_Delete(). NULL: no memory.
//   { product, version, model, caps: [the project's segap_announce()], name, uptimeS, timeMs|null, safeMode: 0|1|2, lastStart, remote: bool,
//     crash: { task, version, elfSha, pc: "0x...", reason, size }|null, online, uplink|null,
//     uplinks: [{ name, label, state, up, internet|null, current, pinned, ip, gateway, metric, rttMs|null, sinceS, backInS, rx, tx, problem|null }],
//     radio: { state, chip|null, version|null, bands: ["2g", "5g"], nets },
//     hotspot: { state, reason|null, ssid, channel, ip, clients: [{ mac, ip, hostname, rssi, connectedS, on, net, rx, tx }] },
//     segments: [{ on, net, ssid, up, channel, band?, ip, prefix, clients, problem|null }]: each network on each radio and port,
//     ports: [{ name, model|null, present, up, role: OFF|WAN|LAN, mbit, ip, net|null, clients, rx, tx, problem|null }],
//     usbPort: { state, why|null }: the main USB port's job, ethernet: { state, model|null, why|null }: the module or PHY behind the port "eth",
//     boards: [{ serial, name, linkId|null, state, mode, fw, ip, up, error|null, where|null, board|null, can: ["wifi", "client", "ap", "mesh",
//       "isolate", "position"], halow: { mode, up, khz, rssi }|null, login, loginWhy|null, factoryLogin, pending, failed|null, owns: [text] }],
//     notOn: ["usbPort", "eth", "gps", "storage"]: what this device has and the configuration leaves off,
//     location: { lat, lon, accM, ageS, source, serial|null }|null (exact), gps: segap_gps_status(), card: { state, name, totalMB, freeMB, error|null },
//     tailscale: { state, ip, name, hostname, error|null }, server: { state, message, name, url, enrolled },
//     config: { rev, trialS, trialBy: SERVER|PAGE|PORT|null (PORT: the main USB port decides whether its new job stays), steps: ["NET", "BOARDS", "TAILNET", "RESTART"] (still open) },
//     update: { state, version, done, size, message, trial, and the releases' part: segap_release_status() (segap/agent.h) }, mqtt: segap_mqtt_status_json() (segap/mqtt.h),
//     memory: { internalFree, internalMin, psramFree }, warnings: [text] }
// uplinks may also have ssid, rssi and fault (a test makes it fail). "clients" has the devices of this device's own radio and ports. States are the names of the enums in segap/net.h, usb.h, usbport.h, eth.h, store.h, agent.h, update.h without their
// prefix ("RUNNING", "NO_LEASE", "CONNECTED"); tailscale.state has the server's words (segap/ts.h).
cJSON *segap_status_json(void);

#ifdef __cplusplus
}
#endif
