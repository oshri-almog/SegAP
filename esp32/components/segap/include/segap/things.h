// Sensors, buttons and switches around this device: one list for every service that hears them (ESP-NOW; later Zigbee and Thread).
// Implemented by segap_things. Rules: segap_int.h. Names and settings of devices lie in /sg/things.json, not in the configuration: config sets
// and backups don't have them. Keys lie in the NVS of their service and are never given out.
#pragma once
#include "segap/core.h"

#ifdef __cplusplus
extern "C" {
#endif

#define SEGAP_THINGS        128     // known at a time, in PSRAM; the one that was silent longest and isn't listed makes room
#define SEGAP_THINGS_LISTED 64      // stored
#define SEGAP_THING_VALUES  16

esp_err_t segap_things_start(void);     // [start], before the services

// ---------------------------------------------------------------- for the services

typedef enum { SEGAP_VALUE_NUMBER, SEGAP_VALUE_BOOL, SEGAP_VALUE_TEXT } segap_value_kind_t;
typedef struct {
    char name[24];              // "temp": letters, digits, _ - .
    char unit[8];               // "°C", "" = none
    segap_value_kind_t kind;
    double number;              // finite; BOOL: 0 or 1
    char text[32];
} segap_value_t;

typedef struct {
    char id[20];                // "n:0e5ea1000051": the service's letter and the address, lower case
    const char *via;            // "espnow"
    const char *format;         // "raw", "json", "segap", ...
    int8_t rssi;                // 0 = unknown
    int8_t battery;             // percent, -1 = unknown
    bool secure;                // encrypted and not a repetition: nobody else can have sent it
    uint32_t lost;              // frames missing since the last report, by its counter
    const uint8_t *raw;         // the frame as it came, may be NULL; the first 64 bytes are kept, to find out what the fields are
    size_t raw_n;
    uint8_t n;
    segap_value_t v[SEGAP_THING_VALUES];        // values it doesn't name keep what they had
    const char *why;            // what is wrong with it, for the user: "No key". NULL = nothing
    bool doubtful;              // perhaps not from this device (wrong key, a repetition): only `why` is kept, and only for a listed one
} segap_thing_report_t;
// Copies. Cleans what came over the air, for every service: names to letters, digits, _ - . ; a text that isn't valid UTF-8 or has control
// characters, and a number that isn't finite, are left out. [any]
void segap_things_seen(const segap_thing_report_t *r);

// What the user has set about a listed device
typedef struct {
    char id[20], name[33], format[12];
    char fields[161];           // format "raw": "temp:f32,hum:f32,bat:u16/1000"
    bool send;                  // may be switched from the server and by others than the page; false until the user allows it
    uint16_t every_min;         // expected at least that often, 0 = no matter
} segap_thing_t;
bool segap_things_find(const char *id, segap_thing_t *out);     // false: not listed [any]
size_t segap_things_listed(const char *via, segap_thing_t *out, size_t max);    // [any]

typedef struct {
    const char *via, *title;    // "espnow", "ESP-NOW". The texts must stay valid
    char letter;                // of its ids: 'n'
    // All of them may be NULL: the service can't do that. [waits]: called in the task that serves the page or the server, for 5 s at most
    esp_err_t (*pair)(uint32_t seconds, segap_why_t *why);      // unknown devices appear for that long, 0 = ends it [any]
    esp_err_t (*send)(const segap_thing_t *t, const segap_value_t *v, segap_why_t *why);        // ESP_OK: it has arrived [waits]
    esp_err_t (*key)(const char *id, const uint8_t key[16], segap_why_t *why);  // key NULL: removes it. id "client": its own one [waits: flash]
    bool (*has_key)(const char *id);                            // [any]
    bool (*check)(const segap_thing_t *t, segap_why_t *why);    // format, fields and address are right [any]
    void (*changed)(void);      // the list has changed: read it again [any]
    cJSON *(*status)(void);     // its entry in "services" below [any]
} segap_things_service_t;
esp_err_t segap_things_register(const segap_things_service_t *s);       // at most 4; s must stay valid [start]

// ---------------------------------------------------------------- for the page, the server, the console

// { services, devices, more }: segap_web/API.md, "Devices and sensors". max: devices, listed ones first. values false: without `values` and `raw`.
// Caller owns. [any]
cJSON *segap_things_json(size_t max, bool values);

// pair { via, seconds } | add { id, name, format?, fields? } | set { id, name?, format?, fields?, send?, everyMin? } | forget { id } |
// send { id, name, value } | key { id, via?, key }. by_server: ESP_ERR_NOT_ALLOWED for "key", for set with send true, and for send to a device whose
// `send` is false.
// Checks args. ESP_ERR_NOT_FOUND: no such service or device. ESP_ERR_NOT_SUPPORTED: the service can't, or doesn't run. [waits: 5 s]
esp_err_t segap_things_do(const char *what, const cJSON *args, bool by_server, segap_why_t *why);

#ifdef __cplusplus
}
#endif
