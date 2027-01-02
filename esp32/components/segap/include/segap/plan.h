// The configuration, resolved: which network is on which radio or port, with which addresses; what each HaLow board is for; the
// uplinks. Made by the config store at every change. Components read this, not the document. Implemented by segap (plan.c).
#pragma once
#include "esp_netif_ip_addr.h"
#include "segap/core.h"

#ifdef __cplusplus
extern "C" {
#endif

#define SEGAP_NETS    8         // networks (groups)
#define SEGAP_LINKS   4         // USB links
#define SEGAP_SEGS    20        // networks on radios and ports
#define SEGAP_UPLINKS 10
#define SEGAP_NAME    24        // "usb:<link id>", "halow:<link id>", ... with the final 0

typedef enum { SEGAP_ON_RADIO0, SEGAP_ON_BOARD_WIFI, SEGAP_ON_BOARD_HALOW, SEGAP_ON_ETH, SEGAP_ON_USBETH, SEGAP_ON_USBPORT } segap_on_t;

typedef struct {                // an entry of "groups" that is switched on
    char id[17], name[49];
    char password[65];
    bool internet, tailscale, share, isolate;   // isolate: devicesSeeEachOther is false
    uint32_t reach_nets, reach_links;           // bits: index in net[], link[]
    char uplink[SEGAP_NAME];    // "" = auto
    bool strict;
    uint32_t lease_min;
    esp_ip4_addr_t dns1, dns2;
} segap_plan_net_t;

typedef struct {                // a network on one radio or port
    segap_on_t on;
    char name[SEGAP_NAME];      // as in the configuration: "radio0", "wifi:u2", ...
    uint8_t net;                // index in net[]
    int8_t link;                // index in link[], -1 = not on a HaLow board
    bool first;                 // has the network's own subnet; else one this device chose
    esp_ip4_addr_t ip, mask;    // the router's address there: ours, or the HaLow board's own for ON_BOARD_...
    esp_ip4_addr_t dhcp_first, dhcp_last;
    char ssid[33];              // "" on ports
    uint8_t channel;            // 0 = automatic. ON_RADIO0: of the band below
    bool band5;
    uint8_t width;              // MHz, 0 = the default
    uint8_t tx_dbm;             // 0 = full
    bool hidden;
    uint8_t max_clients;
} segap_plan_seg_t;

typedef enum { SEGAP_HALOW_KEEP, SEGAP_HALOW_OFF, SEGAP_HALOW_STA, SEGAP_HALOW_AP, SEGAP_HALOW_MESH_GW, SEGAP_HALOW_MESH_POINT } segap_halow_mode_t;

typedef struct {                // an entry of "usbLinks"
    char id[17], name[49], serial[13];
    bool enabled;
    bool router;                // true: the board is the router ("RC32_ROUTER"); false: this device is
    bool source;                // it gives internet
    esp_ip4_addr_t ip, mask, peer, dns1, dns2;  // only when this device is the router
    bool internet, tailscale;
    bool share;                 // shareBoard: the tailnet may reach the board itself
    uint32_t reach_nets;
    uint8_t n_behind;
    struct { esp_ip4_addr_t ip, mask; } behind[8];
    struct {
        segap_halow_mode_t mode;
        char ssid[33], password[65], region[3];         // as they go to the board: taken from the network where the link names none
        bool open;
        uint8_t channel, bw;                            // 0 = chosen by segap_usb
        uint8_t tx_dbm, max_stations;                   // 0 = as the board has it
        uint8_t n_bases;
        uint8_t bases[4][6];
    } halow;
} segap_plan_link_t;

typedef struct { bool dhcp; esp_ip4_addr_t ip, mask, gateway, dns1, dns2; } segap_plan_addr_t;

typedef struct {
    uint32_t number;            // of this plan: one more with every new one, also when only a segment moved
    char rev[65];               // of the configuration it was made from
    char profile_id[33], country[3];
    uint8_t security;           // 0 WPA2, 1 WPA2 + WPA3, 2 WPA3
    bool fallback;              // esp32.hotspotFallback
    uint8_t n_net, n_seg, n_link, n_uplink, n_wifi, n_blocked, n_fixed;
    segap_plan_net_t net[SEGAP_NETS];
    segap_plan_seg_t seg[SEGAP_SEGS];           // in the order of the networks; within one the `first` carrier first, then by rank (CONFIG.md)
    segap_plan_link_t link[SEGAP_LINKS];
    struct { char name[SEGAP_NAME]; bool gateway_check; } uplink[SEGAP_UPLINKS];   // in order; "usb" is resolved to its boards
    uint16_t failback_s;
    struct { esp_ip4_addr_t host[2]; uint8_t every_s, fail_n, ok_n; } probe;       // filled with the defaults
    struct { char ssid[33], password[65]; } wifi[8];
    uint8_t blocked[64][6];
    struct { uint8_t mac[6]; esp_ip4_addr_t ip; } fixed[64];
    struct { char module[12]; int8_t sclk, mosi, miso, cs, irq, rst; segap_plan_addr_t addr; } eth;    // module "" = the board's own PHY, if any
    struct { uint8_t mac[6]; segap_plan_addr_t addr; } usbeth;
    struct { enum { SEGAP_PORT_CONSOLE, SEGAP_PORT_BOARDS, SEGAP_PORT_NETWORK } use; bool offer_gateway; segap_plan_addr_t addr; } usbport;
    struct { enum { SEGAP_GPS_OFF, SEGAP_GPS_AUTO, SEGAP_GPS_UART } mode; int8_t rx, tx; uint32_t baud;
             bool set_clock, use_boards, give_boards, share, prefer_fixed; uint16_t precision_m; } gps;
    struct { bool enabled, logs, reports, traffic, track, backups; uint16_t log_days; } storage;
    struct {                    // esp32.mqtt; password: the real one
        bool enabled, tls, discovery, location, commands;
        uint16_t port;          // 0 = 1883, with tls 8883
        char host[65], topic[65], prefix[33];
        char username[193], password[193], client_id[193];     // 64 characters, in UTF-8
    } mqtt;
    struct { bool events, undecoded, discovery; uint8_t min_seen, max_devices; } rtl433;     // esp32.rtl433.mqtt
    struct {                    // esp32.update
        enum { SEGAP_AUTO_OFF, SEGAP_AUTO_GITHUB, SEGAP_AUTO_SERVER } by;
        uint8_t check_h;
        int16_t from_min, to_min;   // the window in minutes of the local day; -1 = any time
        bool pre;
    } update;
    bool has_location;
    double lat, lon;
    esp_ip4_addr_t block, block_mask;           // the server's address block for this device, 0 = none
} segap_plan_t;                 // about 9 KB

// The plan in force. Caller owns: segap_plan_free() (it wipes the passwords). NULL: no memory, or before the config store runs. [any]
segap_plan_t *segap_plan_get(void);
void segap_plan_free(segap_plan_t *p);
int segap_plan_net_by_id(const segap_plan_t *p, const char *id);        // index or -1
int segap_plan_seg_by_name(const segap_plan_t *p, const char *on);      // the first one on it, or -1
int segap_plan_link_by_serial(const segap_plan_t *p, const char *serial);

// What this device can do, for the rules of the configuration. Kept in NVS, so it is known while the radio still starts. [any]
typedef struct { uint32_t chip; bool has_radio, band5; uint8_t radio_nets; bool isolate; } segap_ability_t;
void segap_ability_set(const segap_ability_t *a);       // by segap_net, once the radio has answered
void segap_ability_get(segap_ability_t *out);
typedef struct { char serial[13], kind[8]; bool wifi, halow_ap, mesh, client; } segap_ability_board_t;      // kind: "rc32", "xiao", ...
void segap_ability_board_set(const segap_ability_board_t *b);       // by segap_usb, from a board's status; the last eight are kept
bool segap_ability_board_get(const char *serial, segap_ability_board_t *out);

// The channels a hotspot may use, without radar channels; country "" = the safe ones. Returns how many. [any]
size_t segap_channel_list(bool band5, const char *country, uint8_t *out, size_t max);

// An uplink in use has had addresses of a segment of ours for 30 s: the segment moves to another subnet, as a new plan with the same
// rev and a new number (event CONFIG with the flags HOTSPOT | USB, no trial). Called by uplink.c only. [any]
void segap_plan_move(const char *on, const char *net_id);

#ifdef __cplusplus
}
#endif
