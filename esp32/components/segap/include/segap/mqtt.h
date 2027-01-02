// MQTT and Home Assistant: the board's state, and what a project publishes (components/segap_mqtt/MQTT.md). Nothing runs until
// esp32.mqtt.enabled. Rules: segap_int.h.
#pragma once
#include "segap/core.h"

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t segap_mqtt_start(void);       // [start]

typedef enum {
    SEGAP_MQTT_OFF,             // esp32.mqtt.enabled is false, or the driver stays off (safe mode, three crashes)
    SEGAP_MQTT_WAITING,         // for the clock (TLS) or for the broker's name: error says which
    SEGAP_MQTT_CONNECTING,      // also after a loss; error: why the last try failed
    SEGAP_MQTT_CONNECTED,
} segap_mqtt_state_t;

typedef struct {
    segap_mqtt_state_t state;
    char broker[72];            // "host:port", "" when off
    bool tls;
    char error[160];            // "" = none
    uint32_t since_s;           // in this state
    uint32_t published, dropped;        // since the start: sent, and thrown away (queue full, too large, not connected)
    uint32_t connects;          // connections since the start
    uint16_t queued;
} segap_mqtt_status_t;
void segap_mqtt_status(segap_mqtt_status_t *out);   // [any]
// { enabled, state: OFF|WAITING|CONNECTING|CONNECTED, broker|null, tls, error|null, sinceS, published, dropped, connects, queued, topic|null,
//   discovery } for the setup page, the console and the server's telemetry. Caller owns. [any]
cJSON *segap_mqtt_status_json(void);

// What the topics are made of while MQTT is switched on. false: it is off.
typedef struct {
    char base[65];              // <B>, esp32.mqtt.topic
    char device[33];            // <D>: the device's name (its host name), lower case
    char prefix[33];            // the discovery prefix; "" = no Home Assistant discovery
    char node[20];              // the board's Home Assistant device: "segap_" + its MAC's 12 hex digits
    bool location;              // esp32.mqtt.location, and the position may be shared
    bool commands;              // esp32.mqtt.commands: segap_mqtt_subscribe()'s topics are subscribed
    bool connected;
} segap_mqtt_names_t;
bool segap_mqtt_names(segap_mqtt_names_t *out);     // [any]

// Queues a message and returns at once: topic below <B>/<D>/ ("rtl433/events"). It is copied. A JSON object over 2 KB is cut at the last
// whole field, other text over 2 KB is dropped. A full queue (64) drops its oldest message. ESP_ERR_INVALID_STATE: not connected, the
// message is dropped (nothing is kept for later); ESP_ERR_INVALID_SIZE, ESP_ERR_NO_MEM. All counted in `dropped`. [any]
esp_err_t segap_mqtt_publish(const char *topic, const char *payload, bool retain);
// The same with a whole topic, e.g. a discovery config: "<prefix>/sensor/<node>/<object>/config". payload "" deletes a retained one. [any]
esp_err_t segap_mqtt_publish_to(const char *topic, const char *payload, bool retain);
size_t segap_mqtt_room(void);           // free places in the queue [any]
void segap_mqtt_wake(void);             // the project's tick() runs soon [any]

// A value of the project's own in <B>/<D>/state, and its sensor on the board's Home Assistant device.
typedef struct {
    const char *key;            // in the state's JSON: [a-z0-9_]
    const char *name;           // for Home Assistant
    const char *unit, *device_class, *state_class;      // NULL = none
    bool diagnostic;
} segap_mqtt_field_t;

// What a part of the firmware adds (the rtl433 app, a radio's bridge, ...): at most SEGAP_MQTT_APPS, each with its own subtree below
// <B>/<D>/ (its name: "rtl433" publishes to <B>/<D>/rtl433/...). The callbacks run in the task sg_mqtt (8 KB of PSRAM: no flash, no
// waiting); they only queue messages. Any of them may be NULL.
#define SEGAP_MQTT_APPS 4
typedef struct {
    const char *name;                           // its subtree: 1-24 of a-z 0-9 - _, unique. Not "status", "state" or "location"
    void (*state)(cJSON *state, void *arg);     // adds its keys to <B>/<D>/state, every 60 s and after segap_mqtt_state_now()
    const segap_mqtt_field_t *fields;           // their sensors, discovered with the board's own
    size_t n_fields;
    void (*discovery)(void *arg);               // after each connection, and when Home Assistant comes back (<prefix>/status online): its own
                                                // discovery configs, and whatever it sends once per connection
    void (*tick)(void *arg);                    // every 200 ms while connected, and soon after segap_mqtt_wake()
    void *arg;
} segap_mqtt_app_t;
// Before or after segap_start(); the struct is copied, name and fields must stay. ESP_ERR_INVALID_ARG: the name; ESP_ERR_INVALID_STATE:
// the name is taken; ESP_ERR_NO_MEM: four are there. [any]
esp_err_t segap_mqtt_app(const segap_mqtt_app_t *app);
void segap_mqtt_state_now(void);        // publish <B>/<D>/state soon (a counter changed) [any]

// COMMANDS: messages to <B>/<D>/<topic>. Subscribed after each connection, but only while esp32.mqtt.commands is on (off by default:
// whoever may write to the broker could then act on the device). topic: below <B>/<D>/, MQTT's wildcards allowed ("zigbee/+/set",
// "thread/#"), at most 64 bytes; qos 0 or 1. fn runs in sg_mqtt with the topic below <B>/<D>/ and the payload (ends with a 0; at most 2 KB,
// longer ones are dropped). At most SEGAP_MQTT_SUBS, before or after the start. ESP_ERR_INVALID_ARG, ESP_ERR_NO_MEM. [any]
#define SEGAP_MQTT_SUBS 8
typedef void (*segap_mqtt_command_fn)(const char *topic, const char *payload, size_t len, void *arg);
esp_err_t segap_mqtt_subscribe(const char *topic, int qos, segap_mqtt_command_fn fn, void *arg);

#ifdef __cplusplus
}
#endif
