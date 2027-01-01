// The rules for the configuration document (CONFIG.md), without ESP-IDF calls: tested on a PC (test/test_config.c).
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "cJSON.h"

#define CFG_MAX_TEXT  65536     // stored text, bytes
#define CFG_MAX_DEPTH 16

// SEGAP_CFG_... of segap/config.h, which this file can't include on a PC
enum { CFG_HOTSPOT = 1, CFG_UPLINKS = 2, CFG_USB = 4, CFG_OTHER = 8 };

// The private part: passwords that live beside the document, which holds the mask. `pw` is an object { ssid: password } in all calls
// below. Names longer than a Wi-Fi name are other secrets: this one for a link's HaLow network, and what a newer version keeps there.
#define CFG_PW_HALOW "usbLinks[].halow.password of link "      // + the link's id

// Adds one text per problem to the array `problems`: what is wrong. `later` gets what only this version can't do, and a newer one can
// (CONFIG.md 9). Both empty = the document can be stored.
void cfg_rules_check(const cJSON *doc, const cJSON *pw, cJSON *problems, cJSON *later);
// Before anything else touches a document from outside: an object, not too deep, valid UTF-8. False: the problem was added.
bool cfg_rules_readable(const cJSON *doc, cJSON *problems);
// The document as it would be stored (CONFIG.md 1, "what the store changes itself"), and the passwords that go with it. cur
// and cur_pw: what is stored now, may be NULL. Caller owns both results; NULL: no memory (then *pw is NULL too).
cJSON *cfg_rules_prepare(const cJSON *doc, const cJSON *cur, const cJSON *cur_pw, cJSON **pw);
// What differs between two stored documents: CFG_... bits, 0 = the same content (the order of keys doesn't count).
uint32_t cfg_rules_diff(const cJSON *before, const cJSON *after);
uint32_t cfg_rules_diff_pw(const cJSON *before, const cJSON *after);        // the same of the private part
// The text that is stored and hashed: compact, keys sorted in every object, a key named twice only once (the last one).
// cJSON_free() it. NULL: no memory.
char *cfg_rules_text(const cJSON *doc);

cJSON *cfg_rules_default(const char *ssid, const char *password);
void cfg_rules_mask(cJSON *doc);                                // every password that isn't empty becomes the mask
void cfg_rules_wipe(cJSON *item);                               // cJSON_Delete, with every text in it zeroed first

// Changes in place. NULL = done, else the reason for the user.
const char *cfg_rules_select_profile(cJSON *doc, const char *id);
// alone: switching a network on switches the others off (this board carries one)
const char *cfg_rules_enable_network(cJSON *doc, const char *id, bool on, bool alone);
const char *cfg_rules_set_wifi(cJSON *doc, const char *ssid, const char *password);     // password NULL: remove
