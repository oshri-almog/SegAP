// Uplinks, hotspot, routing, DNS, time. All esp_wifi_* calls happen in this component's one task. Rules: segap_int.h.
#pragma once
#include "esp_netif.h"
#include "segap/core.h"
#include "segap/plan.h"

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t segap_net_start(void);    // [start] the radio's check, update and Wi-Fi start happen in the task, not here

// ---------------------------------------------------------------- uplinks

typedef enum { SEGAP_UP_DOWN, SEGAP_UP_CHECKING, SEGAP_UP_STANDBY, SEGAP_UP_ACTIVE, SEGAP_UP_FAILED, SEGAP_UP_REFUSED } segap_up_state_t;
typedef enum { SEGAP_FAULT_NONE, SEGAP_FAULT_LINK, SEGAP_FAULT_GATEWAY, SEGAP_FAULT_INTERNET } segap_fault_t;

typedef struct {
    char name[SEGAP_NAME];      // "wifi", "usb:u1", "eth", "usbeth", "usbport"
    char label[49];             // for the user: "Wi-Fi", the link's name, "Ethernet", ...
    char device[8];             // lwIP's name of the interface
    segap_up_state_t state;
    bool up;                    // link and address
    int8_t internet;            // 1 yes, 0 no, -1 not checked yet
    bool current, pinned;
    int metric;                 // 10, 20, ...: its place in the order
    esp_ip4_addr_t ip, mask, gateway;
    char ssid[33];              // wifi only
    int8_t rssi;                // wifi only, 0 = unknown
    uint16_t rtt_ms;            // of the last answer, 0 = none
    uint32_t since_s;           // in this state
    uint32_t back_in_s;         // it takes over again in, 0 = nothing planned
    segap_fault_t fault;
    uint64_t rx, tx;            // bytes since the start
    char problem[96];
} segap_uplink_t;
size_t segap_net_uplinks(segap_uplink_t *out, size_t max);      // in the order of the configuration [any]
bool segap_net_current(segap_uplink_t *out);                    // false: offline [any]
// "Use now": this one as long as it works and until the restart. NULL or "auto" ends it. ESP_ERR_NOT_FOUND, ESP_ERR_INVALID_STATE: it isn't up. [any]
esp_err_t segap_net_uplink_use(const char *name, segap_why_t *why);
// For tests from a distance: this uplink fails for a while (at most 3600 s). LINK: as if it weren't there; GATEWAY, INTERNET: no answer to
// the checks. ESP_ERR_NOT_FOUND: no such uplink. [any]
esp_err_t segap_net_uplink_fault(const char *name, segap_fault_t f, uint32_t seconds, segap_why_t *why);

// An interface made elsewhere (HaLow boards). The owner makes the netif (if_key must start with "USB" for Tailscale to use it), runs its
// DHCP client, and never destroys it. It must not set the default route or DNS servers. The name may change for the same netif (another
// link), and an uplink that is none any more is removed. label: copied. update: after each change of its link or address; problem:
// shown while it isn't usable, NULL = none. [any]
esp_err_t segap_net_uplink_add(const char *name, const char *label, esp_netif_t *netif);
void segap_net_uplink_update(esp_netif_t *netif, bool usable, const char *problem);
void segap_net_uplink_remove(esp_netif_t *netif);

// Whether a subnet overlaps the hotspot's, an uplink's or Tailscale's range, leaving out `own` (NULL = none). The reason
// names the other one. The hotspot steps aside for an uplink, never the other way round. [any]
bool segap_net_clash(esp_ip4_addr_t ip, esp_ip4_addr_t mask, const esp_netif_t *own, segap_why_t *why);

// Until the network runs with this configuration revision (or a later one), or can't (then false, reason in the hotspot's
// state or an uplink's problem). False also when the time is over. True when the steps NET, BOARDS, TAILNET and RADIO (segap/config.h)
// are closed for the newest plan: only then an answer of the server proves that the change didn't cut the device off. RESTART
// doesn't count, so that the server gets its answer before the restart. [waits: timeout_ms]
bool segap_net_wait_applied(const char *rev, uint32_t timeout_ms);

// ---------------------------------------------------------------- hotspot

typedef enum { SEGAP_AP_STOPPED, SEGAP_AP_STARTING, SEGAP_AP_RUNNING, SEGAP_AP_FAILED } segap_ap_state_t;

// Describes "radio0": its first network
typedef struct {
    segap_ap_state_t state;     // the server's words: STOPPED STARTING RUNNING FAILED
    char reason[120];           // why it is stopped or failed, or runs otherwise than set (another band); "" = nothing to say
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

// ---------------------------------------------------------------- ports: Ethernet, USB Ethernet, the main USB port

// A driver delivers Ethernet frames; what the port is (WAN, LAN, off), its addresses and DHCP are segap_net's business, by the plan.
typedef struct {
    const char *name;           // "eth", "usbeth", "usbport": one driver each
    const char *model;          // "W5500", "RTL8153", ...; copied
    uint8_t mac[6];             // ours on it
    // Sends one frame, copies it. ESP_ERR_NO_MEM: no room, the frame is lost (lwIP doesn't wait). Called in lwIP's task.
    esp_err_t (*send)(void *arg, const void *frame, size_t n);
    void *arg;
} segap_port_driver_t;
// Again with the same name: another device (model, MAC) behind the same port. Returns the port's number, -1 = unknown name. add and gone wait
// for lwIP's task for a moment: not from a callback that lwIP waits for. [any]
int segap_net_port_add(const segap_port_driver_t *d);
void segap_net_port_link(int port, bool up, uint16_t mbit);             // [any]
void segap_net_port_input(int port, void *frame, size_t n);             // takes the frame: from malloc, free()d by the network [any, not in an interrupt]
void segap_net_port_problem(int port, const char *text);                // why it doesn't work, NULL = it does [any]
void segap_net_port_gone(int port);                                     // the device is not there any more [any]

typedef enum { SEGAP_ROLE_OFF, SEGAP_ROLE_WAN, SEGAP_ROLE_LAN } segap_role_t;
typedef struct {
    char name[SEGAP_NAME], model[40];
    bool present, up;
    segap_role_t role;
    uint16_t mbit;
    uint8_t mac[6];
    esp_ip4_addr_t ip, mask;    // ours
    char net_id[17];            // LAN: its network
    uint8_t clients;
    uint64_t rx, tx;
    char problem[120];          // "There is a router on this cable: set the port to WAN", ...
} segap_port_t;
size_t segap_net_ports(segap_port_t *out, size_t max);      // at most 3, present or named in the configuration [any]

// ---------------------------------------------------------------- HaLow boards on USB

typedef struct {
    esp_netif_t *netif;
    int8_t link;                        // index in the plan's link[], -1 = a board without a link: everything is dropped
    bool client;                        // this device is its router
    esp_ip4_addr_t ip, mask, peer;      // ours on the link, the board's
    uint32_t segs;                      // bits: the plan's seg[] that work on the board now; they are routed to `peer`
    uint8_t not_behind;                 // bits: the link's behind[] that are also somewhere else, and so not routed
    esp_ip4_addr_t own[6];              // the board's other addresses, as it told them; 0 = none
} segap_side_t;
// All of them at once: one that isn't named any more gets nothing through. number: of the plan they were made from; until they come
// for the newest plan, segments of an older one get nothing through. [waits: lwIP]
void segap_net_sides(const segap_side_t *list, size_t n, uint32_t number);
// Devices on HaLow boards that are blocked (the plan's blocked[]), by the address they have now, all at once: nothing from them goes
// further. Those on our own radio and ports are known here by their MAC. At most 32. [waits: lwIP]
void segap_net_blocked(const esp_ip4_addr_t *list, size_t n);
// What is offered to the tailnet now: the block, or the shared networks and boards one by one. At most max. [any]
typedef struct { esp_ip4_addr_t ip, mask; } segap_cidr_t;
size_t segap_net_shared(segap_cidr_t *out, size_t max);

// ---------------------------------------------------------------- networks

typedef struct {                // one network on one radio or port, as it runs
    char on[SEGAP_NAME], net_id[17], ssid[33];
    bool up;
    uint8_t channel;            // on the air, 0 = none or unknown
    bool band5, shared;         // shared: the radio also carries the Wi-Fi uplink
    esp_ip4_addr_t ip, mask;
    uint8_t clients;
    char problem[120];
} segap_segment_t;
size_t segap_net_segments(segap_segment_t *out, size_t max);    // at most SEGAP_SEGS [any]
// What segap_usb knows about segments on its boards: channel, devices, problem. Its own segments only. [any]
void segap_net_segment_note(const char *on, bool up, uint8_t channel, uint8_t clients, const char *problem);

typedef struct {
    uint8_t mac[6];
    esp_ip4_addr_t ip;
    char hostname[33], on[SEGAP_NAME], net_id[17];      // on: "radio0", "eth", "usbeth", "usbport"
    int8_t rssi;                // 0 = unknown, or a wire
    uint32_t connected_s;
    uint64_t rx, tx;            // bytes from and to it through this device
} segap_client_t;
#define SEGAP_CLIENTS 32        // of this device's own radio and ports; devices on HaLow boards: segap_usb_board_text()
size_t segap_net_clients(segap_client_t *out, size_t max);      // [any]
bool segap_net_hotspot_wanted(void);    // false after "Stop": then segap_usb switches the boards' 2.4 GHz hotspots off too [any]

// Pings for the map: our own devices and the boards on USB, one after the other, as long as somebody looks. [any]
void segap_net_watch_pings(uint32_t seconds);
bool segap_net_rtt(esp_ip4_addr_t ip, uint16_t *rtt_ms, uint8_t *loss_percent);     // false: not measured [any]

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

typedef struct { uint32_t chip; char chip_name[16], version[20]; bool band5; uint8_t nets; } segap_radio_t;
segap_radio_state_t segap_net_radio_info(segap_radio_t *out, segap_why_t *why);     // chip_name "ESP32-C6", "" = unknown yet [any]
// Channels the hotspot may use here: band5 false 1-13, true 36-165 by country. Returns how many. [any]
size_t segap_net_channels(bool band5, uint8_t *out, size_t max);
// The 2.4 GHz channel for a board's hotspot that is set to automatic ("wifi:u2"): spreads the radios of this device over 1, 6 and 11,
// beside its own radio and the last scan. Stays the same until the configuration changes. 0 = not decided yet: ask again after the next event
// HOTSPOT. [any]
uint8_t segap_net_auto_channel(const char *on);
// Measures the channels (devices pause briefly): networks and the strongest one per channel, and the best choice. [waits: 25 s]
typedef struct { uint8_t channel, networks; int8_t strongest; bool best; } segap_channel_t;
esp_err_t segap_net_survey(bool band5, segap_channel_t *out, size_t *n, segap_why_t *why);

// ---------------------------------------------------------------- tools

typedef struct { int sent, received; float min_ms, avg_ms, max_ms; } segap_ping_t;
// target: IPv4 address or name. uplink: through that one ("usb:u1", "usb", "wifi", "eth", ...), NULL = as the board routes. count 1-10,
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
