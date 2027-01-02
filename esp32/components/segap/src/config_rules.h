// The rules for the configuration document (CONFIG.md), without ESP-IDF calls: tested on a PC (test/test_config.c).
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "cJSON.h"

#define CFG_MAX_TEXT  65536     // stored text, bytes
#define CFG_MAX_DEPTH 16

// SEGAP_CFG_... of segap/config.h, which this file can't include on a PC
enum { CFG_HOTSPOT = 1, CFG_UPLINKS = 2, CFG_USB = 4, CFG_OTHER = 8, CFG_PORTS = 16, CFG_GPS = 32, CFG_STORAGE = 64, CFG_MQTT = 128 };
#define CFG_TRIAL (CFG_HOTSPOT | CFG_UPLINKS | CFG_USB | CFG_PORTS | CFG_GPS | CFG_STORAGE | CFG_MQTT)

// What the rules need to know about the device, as far as it is known. NULL instead of it: nothing.
typedef struct { char serial[13], kind[8]; bool halow_client; } cfg_board_t;    // halow_client: its HaLow can't be an access point
typedef struct {
    char chip[16];                      // the radio's, "ESP32-C6"; "" = unknown yet
    bool band5, isolate;
    uint8_t radio_nets;                 // networks at once on the own radio
    bool usb_main;                      // the main USB port can do more than the console
    bool no_routes;                     // built without a way to share networks with the tailnet
    bool no_releases;                   // a firmware without a source of releases (segap_config_t.release_repo)
    const char *(*pin)(int gpio, bool output);      // why a pin can't be used, NULL = it can. May be NULL
    struct { int8_t sclk, mosi, miso, cs, irq, rst; } eth;      // the pins meant for an Ethernet module, -1 = none
    int8_t card[8];                     // the card's, -1 = none
    cfg_board_t board[8];               // the last HaLow boards; serial "" = unused
} cfg_ability_t;

// The private part: passwords that live beside the document, which holds the mask. `pw` is an object { ssid: password } in all calls
// below. Names longer than a Wi-Fi name are other secrets: this one for a link's HaLow network, and what a newer version keeps there.
#define CFG_PW_HALOW "usbLinks[].halow.password of link "      // + the link's id
#define CFG_PW_MQTT  "esp32.mqtt.password of the broker"      // the MQTT broker's password

// Adds one text per problem to the array `problems`: what is wrong. The object `later` gets what only this device can't do, under a word
// for the kind of it: no reason against a change while the document in force asks for the same kind (CONFIG.md 9). Both empty = the
// document can be stored.
void cfg_rules_check(const cJSON *doc, const cJSON *pw, const cfg_ability_t *a, cJSON *problems, cJSON *later);
// What is allowed, but not what somebody would want: one text each.
void cfg_rules_warn(const cJSON *doc, cJSON *warnings);
// Before anything else touches a document from outside: an object, not too deep, valid UTF-8. False: the problem was added.
bool cfg_rules_readable(const cJSON *doc, cJSON *problems);
// The document as it would be stored (CONFIG.md 1, "what the store changes itself"), and the passwords that go with it. cur
// and cur_pw: what is stored now, may be NULL. Caller owns both results; NULL: no memory (then *pw is NULL too).
cJSON *cfg_rules_prepare(const cJSON *doc, const cJSON *cur, const cJSON *cur_pw, cJSON **pw);
// For a document from the flash: HaLow passwords that an older version left in it move into pw, those of links that are gone leave it.
// False: no memory.
bool cfg_rules_hide(cJSON *doc, cJSON *pw);
// What differs between two stored documents: CFG_... bits, 0 = the same content (the order of keys doesn't count).
uint32_t cfg_rules_diff(const cJSON *before, const cJSON *after);
uint32_t cfg_rules_diff_pw(const cJSON *before, const cJSON *after);        // the same of the private part
// The text that is stored and hashed: compact, keys sorted in every object, a key named twice only once (the last one).
// cJSON_free() it. NULL: no memory.
char *cfg_rules_text(const cJSON *doc);

cJSON *cfg_rules_default(const char *ssid, const char *password);
int cfg_rules_clock(const char *hh_mm);                         // "02:30": minutes since midnight; -1 = not such a time
void cfg_rules_mask(cJSON *doc);                                // every password that isn't empty becomes the mask
void cfg_rules_wipe(cJSON *item);                               // cJSON_Delete, with every text in it zeroed first

// Changes in place. NULL = done, else the reason for the user.
const char *cfg_rules_select_profile(cJSON *doc, const char *id);
// alone: switching a network on switches those off that hold a radio or port of it, as far as it can't carry both
const char *cfg_rules_enable_network(cJSON *doc, const char *id, bool on, bool alone, const cfg_ability_t *a);
const char *cfg_rules_set_wifi(cJSON *doc, const char *ssid, const char *password);     // password NULL: remove
