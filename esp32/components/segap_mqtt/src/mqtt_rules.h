// What goes over MQTT, without ESP-IDF: names and topics, the board's state, Home Assistant's discovery of the board, messages cut to
// their size. Plain C with cJSON, tested on a PC (test/test_mqtt.c). The topics and payloads: ../MQTT.md.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "cJSON.h"

#define MQTT_MAX 2048           // bytes of a message's payload
#define MQTT_TOPIC_MAX 200      // bytes of a topic

// <D>: the device's name in lower case; what isn't a-z 0-9 - _ becomes _. Never empty ("segap").
void mqtt_device_name(const char *name, char out[33]);
// The board's Home Assistant id: kind + "_" + the MAC's 12 hex digits, "segap_0e5ea1000001"
void mqtt_node(const char *kind, const uint8_t mac[6], char out[20]);
// "<B>/<D>/<sub>". false: longer than size.
bool mqtt_topic(char *out, size_t size, const char *base, const char *device, const char *sub);
// One level of a topic or a part of an id made from outside text: what isn't a-z A-Z 0-9 - _ becomes _, at most size - 1 bytes, "" stays "".
void mqtt_level(char *out, size_t size, const char *text);

// Cuts the compact text of a JSON object in place so that it fits in max bytes: at the end of its last whole field of the top level,
// closed with "}". Returns the length, 0 = not an object, or not even its first field fits. Text that fits is left alone.
size_t mqtt_cut(char *json, size_t max);

// What <B>/<D>/state says; unknown values are left out.
typedef struct {
    uint32_t uptime_s;
    const char *version, *uplink;   // NULL = unknown
    const char *ip;                 // NULL or "" = unknown
    int wifi_rssi;                  // dBm, 0 = unknown
    int64_t heap_free;              // bytes, -1 = unknown
    int32_t card_free_mb;           // -1 = no card
    const char *gps_state;          // NULL = unknown
    int gps_sats;                   // -1 = unknown
} mqtt_facts_t;
// { uptime_s, version, uplink, ip, wifi_rssi, heap_free, card_free_mb, gps_state, gps_sats }. Caller owns.
cJSON *mqtt_state(const mqtt_facts_t *f);
// { latitude, longitude, gps_accuracy } for Home Assistant's device_tracker. acc_m <= 0: without gps_accuracy.
cJSON *mqtt_location(double lat, double lon, double acc_m);

// The board as a device of Home Assistant
typedef struct {
    const char *base, *device, *prefix, *node;      // <B>, <D>, the discovery prefix, segap_<mac12>
    const char *model, *hw, *version, *url;         // product, board, firmware, its page (NULL = none)
    const char *manufacturer;                       // "SegAP"
} mqtt_board_t;
typedef struct { const char *key, *name, *unit, *device_class, *state_class; bool diagnostic; } mqtt_field_t;
extern const mqtt_field_t mqtt_board_fields[];      // uptime, uplink, Wi-Fi RSSI, free memory, SD card free, GPS satellites
extern const size_t mqtt_board_n;

// Discovery config of one sensor of the board's state; topic: where it goes ("<prefix>/sensor/<node>/<key>/config"). Caller owns.
cJSON *mqtt_board_sensor(const mqtt_board_t *b, const mqtt_field_t *f, char topic[MQTT_TOPIC_MAX]);
// The device_tracker of <B>/<D>/location
cJSON *mqtt_board_tracker(const mqtt_board_t *b, char topic[MQTT_TOPIC_MAX]);
// {"identifiers":[node],"name",...}: the device block of every entity of the board
cJSON *mqtt_board_device(const mqtt_board_t *b);

// A topic to subscribe below <B>/<D>/: 1-64 bytes, levels of A-Z a-z 0-9 - _ or a whole "+", "#" only as the last level, no empty level.
bool mqtt_sub_ok(const char *topic);
// Whether a topic matches a filter with MQTT's wildcards ("a/+/c", "a/#"); both below <B>/<D>/
bool mqtt_match(const char *filter, const char *topic);
// An app's name, its subtree: 1-24 of a-z 0-9 - _, not one of the device's own (status, state, location)
bool mqtt_app_name_ok(const char *name);

// The name to look up among the tailnet's peers for a broker's host name: the name itself when it is one of the tailnet ("x" or
// "x.<tailnet>.ts.net"); NULL for an address, or a name of elsewhere ("broker.example.com").
const char *mqtt_tailnet_name(const char *host, const char *own_ts_name);
// What to ask the peers, in this order: the name as it is, with and without the root's dot, and its first label (a peer may keep its
// full name with a trailing dot, which only the short one finds). Returns how many (0-3).
int mqtt_tailnet_names(const char *host, const char *own_ts_name, char out[3][72]);

// How to find the broker. ts: 0 = no tailnet (never logged in, refused, failed), 1 = Tailscale is starting, 2 = it runs.
typedef enum {
    MQTT_FIND_ADDRESS,          // an address: as it is
    MQTT_FIND_TAILNET,          // a tailnet's name while Tailscale runs: the peers first (as MagicDNS would), then DNS. A LAN's DNS may still
                                // know the name from an old lease, and lead elsewhere
    MQTT_FIND_WAIT,             // a tailnet's name while Tailscale starts: wait for it (5 s), at most until 120 s after the start
    MQTT_FIND_DNS,              // DNS only
} mqtt_find_t;
#define MQTT_TS_WAIT_S 120
mqtt_find_t mqtt_find(const char *host, const char *own_ts_name, int ts, uint32_t uptime_s);
bool mqtt_tailnet_address(const char *host);        // 100.64.0.0/10: the tunnel to it is warmed up before the first connection
#define MQTT_AGAIN_AFTER 3      // failed connections in a row, then the name is looked up again (not for an address)
