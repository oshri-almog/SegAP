// Uplinks, hotspot, routing, DNS, time. All esp_wifi_* calls happen in this component's one task. Rules: segap_int.h.
#pragma once
#include "esp_netif.h"
#include "segap/core.h"

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t segap_net_start(void);    // [start] the radio's check, update and Wi-Fi start happen in the task, not here

// ---------------------------------------------------------------- uplinks

typedef struct {
    char name[8];               // "usb", "wifi", "eth"
    char device[8];             // lwIP's name of the interface
    bool up;                    // link and address
    int8_t internet;            // 1 yes, 0 no, -1 not checked yet
    bool current;               // carries the board's traffic
    int metric;                 // 10, 20, 30: its place in esp32.uplinks
    esp_ip4_addr_t ip, mask, gateway;
    char ssid[33];              // wifi only
    int8_t rssi;                // wifi only, 0 = unknown
    char problem[96];           // why it isn't used, "" = nothing to say (wrong password, subnet clash, no lease, ...)
} segap_uplink_t;

#define SEGAP_UPLINKS 3
size_t segap_net_uplinks(segap_uplink_t *out, size_t max);  // in the order of the config [any]
bool segap_net_current(segap_uplink_t *out);                // false: offline, *out is zeroed. out may be NULL [any]

// An interface made elsewhere (USB). The owner makes the netif (if_key must start with "USB" for Tailscale to use it), runs
// its DHCP client, and never destroys it: a netif lives until the restart, unplugged ones are only stopped. It must not
// set the default route or DNS servers. Call add once per name. [any]
esp_err_t segap_net_uplink_add(const char *name, esp_netif_t *netif);
// After each change of its link or address. usable: link up, has an address, and the config lets it carry traffic. problem:
// shown while it isn't usable, NULL = none. [any]
void segap_net_uplink_update(esp_netif_t *netif, bool usable, const char *problem);

// For tests from a distance: this uplink fails for a while (at most 3600 s). LINK: as if it weren't there; GATEWAY, INTERNET: no answer to
// the checks. ESP_ERR_NOT_FOUND: no such uplink. [any]
typedef enum { SEGAP_FAULT_NONE, SEGAP_FAULT_LINK, SEGAP_FAULT_GATEWAY, SEGAP_FAULT_INTERNET } segap_fault_t;
esp_err_t segap_net_uplink_fault(const char *name, segap_fault_t f, uint32_t seconds, segap_why_t *why);

// Whether a subnet overlaps the hotspot's, an uplink's or Tailscale's range, leaving out `own` (NULL = none). The reason
// names the other one. The hotspot steps aside for an uplink, never the other way round. [any]
bool segap_net_clash(esp_ip4_addr_t ip, esp_ip4_addr_t mask, const esp_netif_t *own, segap_why_t *why);

// Until the network runs with this configuration revision (or a later one), or can't (then false, reason in the hotspot's
// state or an uplink's problem). False also when the time is over. While a change is on trial it also waits until the USB links
// and the default route have followed: only then an answer of the server proves that the change didn't cut the board off.
// [waits: timeout_ms]
bool segap_net_wait_applied(const char *rev, uint32_t timeout_ms);

// ---------------------------------------------------------------- hotspot

typedef enum { SEGAP_AP_STOPPED, SEGAP_AP_STARTING, SEGAP_AP_RUNNING, SEGAP_AP_FAILED } segap_ap_state_t;

typedef struct {
    segap_ap_state_t state;     // the server's words: STOPPED STARTING RUNNING FAILED
    char reason[120];           // why it is stopped or failed, "" = nothing to say
    char ssid[33], group_id[17], profile_id[33];
    uint8_t channel;            // the one on the air: with a Wi-Fi uplink the uplink's
    bool shared;                // the radio also carries the Wi-Fi uplink
    esp_ip4_addr_t ip, mask;
    uint8_t clients;
} segap_hotspot_t;
void segap_net_hotspot(segap_hotspot_t *out);   // [any]

// Switches it on or off until the next restart or change of its configuration, and returns when it settled.
// ESP_ERR_NOT_SUPPORTED: no radio. ESP_FAIL: FAILED, with its reason. [waits: timeout_ms]
esp_err_t segap_net_hotspot_set(bool on, uint32_t timeout_ms, segap_why_t *why);

typedef struct {
    uint8_t mac[6];
    esp_ip4_addr_t ip;          // 0 until it has a lease
    char hostname[33];          // "" = unknown
    int8_t rssi;                // 0 = unknown
    uint32_t connected_s;
} segap_client_t;
#define SEGAP_CLIENTS 10
size_t segap_net_clients(segap_client_t *out, size_t max);  // [any]

// ---------------------------------------------------------------- HaLow boards on USB

// A board on its own interface. client: this board is its router, and gives it and what is behind it the internet of whichever
// uplink is in use. Else the board is the router; it is named here so that no client reaches its network.
typedef struct {
    esp_netif_t *netif;
    esp_ip4_addr_t ip, mask;            // ours on the link
    bool client, internet;
    bool to_hotspot, from_hotspot;      // who may open connections to whom; answers always pass
    uint8_t n_behind;
    struct { esp_ip4_addr_t ip, mask; } behind[8];      // networks that are reached through the board
} segap_halow_side_t;
// All of them at once: one that isn't named any more gets nothing through. Nothing ever comes in from an uplink or the
// tailnet but answers. [waits: lwIP]
void segap_net_halow_sides(const segap_halow_side_t *list, size_t n);
// Address translation for what comes in there. On after its link came up, off before it goes down. [waits: lwIP]
esp_err_t segap_net_halow_nat(esp_netif_t *netif, bool on);

// ---------------------------------------------------------------- radio

typedef enum { SEGAP_RADIO_NONE, SEGAP_RADIO_STARTING, SEGAP_RADIO_UPDATING, SEGAP_RADIO_UP, SEGAP_RADIO_FAILED } segap_radio_state_t;
segap_radio_state_t segap_net_radio(char version[20], segap_why_t *why);    // version: its firmware's, may be NULL [any]

void segap_net_radio_kill(void);    // for tests: holds the radio in reset until the restart [any]

typedef struct {
    char ssid[33];
    int8_t rssi;
    uint8_t channel;
    bool open;
} segap_ap_t;
// The networks around, strongest first, one entry per name, hidden ones left out. *n: size of out, then the number found.
// Callers during a scan share its result. Doesn't disturb the hotspot for more than about 2 s. [waits: up to 15 s]
esp_err_t segap_net_scan(segap_ap_t *out, size_t *n, segap_why_t *why);

// ---------------------------------------------------------------- tools

typedef struct { int sent, received; float min_ms, avg_ms, max_ms; } segap_ping_t;
// target: IPv4 address or name. uplink: through that one ("usb", "wifi", "eth"), NULL = as the board routes. count 1-10,
// timeout_ms per ping. No answer at all is ESP_OK with received 0. [waits: count * timeout_ms, plus 5 s for a name]
esp_err_t segap_net_ping(const char *target, const char *uplink, int count, int timeout_ms, segap_ping_t *out, segap_why_t *why);

void segap_net_dns(esp_ip4_addr_t out[2]);      // the servers in use, 0 = none [any]
// This name leads to this address for every connection of the board, whatever DNS says (exact name, any case). ip 0 removes
// it. At most 4 names. For the management server's Tailscale address. [any]
esp_err_t segap_net_host_set(const char *name, esp_ip4_addr_t ip);

// Epoch in ms, 0 while the clock isn't set. SNTP starts with the first uplink. [any]
int64_t segap_time_ms(void);
bool segap_time_wait(uint32_t timeout_ms);      // [waits: timeout_ms] false: still not set
// The server's clock, used only while SNTP has not answered. [any]
void segap_time_hint(int64_t epoch_ms);

#ifdef __cplusplus
}
#endif
