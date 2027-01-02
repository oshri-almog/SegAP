// The contract between SegAP's components. A project uses only segap.h.
//
// WHO IMPLEMENTS WHAT
//   segap/core.h board.h log.h config.h update.h plan.h   component segap; the second half of update.h (segap_updates_*): segap_agent
//   segap/lane.h     segap_lane    our own messages to the radio's firmware (esp32/radio), and which firmware it has
//   segap/things.h   segap_things  the list of sensors and switches around this device
//   segap/espnow.h   segap_espnow  ESP-NOW, a service of segap/things.h
//   segap/net.h      segap_net     uplinks, hotspot, ports, routing, DNS, time; the only caller of esp_wifi_* and segap_radio
//   segap/usb.h      segap_usb     the USB host, HaLow boards: network, console, API polling, logins; USB Ethernet adapters
//   segap/eth.h      segap_eth     Ethernet: a PHY on the board or a module on the header
//   segap/usbport.h  segap_usbport the main USB-C port: its job, and the port as a network adapter
//   segap/gps.h      segap_gps     the GPS receiver, and which position counts
//   segap/store.h    segap_store   the SD card
//   segap/ts.h       segap_ts      Tailscale; the only caller of microlink_*
//   segap/agent.h    segap_agent   the management server
//   segap/web.h      segap_web     the web server and the setup page
// Everybody but the config rules, the pages and the server takes the configuration from segap_plan_get(), not from the document.
// A component calls another one only through these headers. Something missing? Add it here first.
//
// THREADS. Every function says one of:
//   [any]    from any task, also from event callbacks; returns at once (takes at most a short lock). Never from an interrupt.
//   [waits]  blocks the calling task, up to the time it names. Not from segap_listen callbacks, not from lwIP's or
//            esp_event's task, and not from the task of the component that implements it.
//   [start]  called once by the task "segap" at start; creates the component's tasks and returns within 1 s.
// No lock is ever held while calling into another component.
//
// FLASH. A task whose stack is in PSRAM (or in the SPM, as app_main's) must not touch flash or NVS, reading included. All
// flash work therefore goes through segap_flash_run() or a function that says so; [any]/[waits] functions here are safe
// for callers with any stack.
//
// MEMORY. "Caller owns" = the caller frees: cJSON with cJSON_Delete(), text with free(). Structs are copied out, never
// pointed to. cJSON allocates in PSRAM (hooks set before anything else runs). Buffers over 2 KB go to PSRAM.
//
// ERRORS. esp_err_t, with the reason for the user in segap_why_t. The codes mean the same everywhere, and segap_err_code()
// (core.h) turns them into the server's words:
//   ESP_ERR_INVALID_ARG      invalid       the caller's data is wrong
//   ESP_ERR_INVALID_VERSION  conflict      the configuration changed meanwhile
//   ESP_ERR_INVALID_STATE    busy          something else is under way, try again
//   ESP_ERR_NOT_FOUND, ESP_ERR_NOT_SUPPORTED, ESP_ERR_NO_MEM   unavailable
//   ESP_ERR_TIMEOUT          timeout
//   ESP_ERR_NOT_ALLOWED      forbidden
//   anything else            failed
// segap_why_t never holds a password, token, key or enrollment code.
//
// ADDRESSES are esp_ip4_addr_t (network byte order); 0 = none. MicroLink's are in host order: segap_ts converts.
//
// EVENTS go through segap_emit() (core.h). Emitted by: segap_net ONLINE OFFLINE UPLINK_CHANGED HOTSPOT PORT; segap_ts
// TAILNET_*; segap_agent SERVER_*; the config store CONFIG; segap_usb BOARD_*; update.h UPDATE; segap_gps LOCATION; segap_store STORAGE.
//
// START. segap_start() starts the supervisor, copies the config and creates the task "segap" (internal stack), which in this order: judges
// the last start, sets cJSON's hooks, the log, sg_flash and NVS, LittleFS at /sg, a wanted reset, the firmware's trial, the config store,
// the event task, esp_netif and the default event loop, then segap_net_start, segap_lane_start, segap_usbport_start, segap_usb_start, segap_eth_start,
// segap_ts_start, segap_agent_start, segap_updates_start, segap_web_start, the console, segap_gps_start, segap_store_start, segap_things_start,
// segap_espnow_start. A component that fails to start is
// logged and the others go on; one that never returns restarts the board after 120 s. Afterwards the task looks after the trial times,
// LED and button. Each start function asks segap_safe_allows() for its own name, each optional driver (eth, usbport, gps, card, lane, espnow) calls
// segap_starting() first.
//
// TASKS (stack KB, memory, priority). Internal memory is short: about 236 KB are free with Wi-Fi started.
//   segap 8 int 5 | sg_flash 6 int 6 | sg_event 4 PSRAM 6 | sg_project 6 int 4 (the project's event callbacks)
//   sg_net 8 int 8 | sg_check 6 PSRAM 5 (pings) | sg_dns 4 PSRAM 4 (only when the board started without a page password)
//   sg_usb 6 int 10 (USB data) | sg_usbhost 4 PSRAM 11 (the USB library) | sg_board 10 PSRAM 5 (the boards' links and turns; never waits for one)
//   sg_console 6 PSRAM 3 | sg_fetch 10 PSRAM 4 (only while a firmware is loaded)
//   sg_ts 8 int 5 | sg_agent 12 PSRAM 5 | sg_ops 8 int 4 (changes) | sg_relay, sg_relay2 12 PSRAM 4 (calls to boards, pings, releases)
//   sg_upload 8 PSRAM 4 (images to units) | sg_arms 8 PSRAM 5 (delivers confirms when the server is silent)
//   sg_poll0..3 10 PSRAM 4 (one per HaLow board, from the first one in that place on: polls it, compares, writes and confirms its settings) | sg_eth 5 PSRAM 4 (finds and watches the Ethernet module)
//   the SPI module's own (w5500_tsk ...) 4 int 15 | sg_port 4 int 10 (the main port as a network adapter)
//   sg_card 8 PSRAM 3 (the agent's reports and images on the SD card: it may wait for seconds)
//   sg_gps 6 PSRAM 4 (always: also reads the boards' positions, tells a change, writes the track) | sg_store 6 int 2 (while esp32.storage.enabled)
//   sg_lane 4 PSRAM 9 (sends to the radio; only once it has announced the lane) | sg_espnow 8 PSRAM 5 (only while esp32.espnow.mode isn't off)
//   sg_things 4 PSRAM 3 (writes the list of devices; only after its first change)
//   sg_updates 12 PSRAM 3 (looks for updates; TLS)
//   the supervisor is a callback of esp_timer: it only looks, notes, and restarts without handlers
//   sg_enroll 12 PSRAM 4 (only while enrolling) | httpd 10 PSRAM 5 | sg_web 8 PSRAM 4 (scan, upload)
//   supervisor: a callback of esp_timer, once a second. sg_test 4 PSRAM 3 only for the console's crash tests.
//   None is bound to a core. Internal stacks are asked for with MALLOC_CAP_DMA: plain xTaskCreate may take the slow LP memory.
//   MicroLink's, while Tailscale runs: net_io 8 PSRAM 7, derp_tx 14 PSRAM 5 (core 0); coord 12 PSRAM 5, wg_mgr 8 int 7 (core 1).
//
// STORAGE. LittleFS /sg: config.a, config.b, config.new (config store only), log.prev, things.json (segap_things). NVS namespaces: segap (secrets), segap_guard,
// segap_radio, segap_net (addresses of devices, channels), segap_usb, segap_ts, segap_agent, segap_web, segap_plan, segap_now (ESP-NOW's keys and counters); the library's: microlink, ml_peers, ml_wg.
#pragma once
#include "segap/agent.h"
#include "segap/board.h"
#include "segap/config.h"
#include "segap/core.h"
#include "segap/espnow.h"
#include "segap/eth.h"
#include "segap/gps.h"
#include "segap/lane.h"
#include "segap/log.h"
#include "segap/net.h"
#include "segap/plan.h"
#include "segap/store.h"
#include "segap/things.h"
#include "segap/ts.h"
#include "segap/update.h"
#include "segap/usb.h"
#include "segap/usbport.h"
#include "segap/web.h"
