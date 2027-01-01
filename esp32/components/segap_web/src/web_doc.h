// The setup page's view of the configuration document, and its changes to it. Only cJSON, no ESP-IDF calls: tested on a PC.
// Whether the result is allowed is decided by the config store, not here.
#pragma once
#include <stdbool.h>
#include "cJSON.h"

// What a HaLow board on USB does here. IDLE: it is connected as a router and not used for internet; only shown, never chosen.
typedef enum { WEB_ROLE_GIVES, WEB_ROLE_GETS, WEB_ROLE_OFF, WEB_ROLE_IDLE } web_role_t;
const char *web_doc_role_word(web_role_t role);                 // "gives", "gets", "off", "idle"
bool web_doc_role_parse(const char *word, web_role_t *role);    // not "idle"
// The role of the board with this serial; false: it has no USB link in the document.
bool web_doc_role(const cJSON *doc, const char *serial, web_role_t *role);

// { hotspot: { ssid, gateway }, wifi: [{ ssid, open }], uplinks: [name], boards: [{ serial, name, role }] },
// no passwords. NULL = no memory.
cJSON *web_doc_settings(const cJSON *doc);
// The network that is switched on; NULL = none.
cJSON *web_doc_group(const cJSON *doc);
// Name, password and the board's address (its network becomes x.x.x.0/24, devices get .100 to .199); NULL = as it is. These
// return a text for the user, or NULL when done.
const char *web_doc_hotspot(cJSON *doc, const char *ssid, const char *password, const char *address);
// Gives the board with this serial (as segap_usb gives it) a role: GIVES makes it an uplink beside the others, and takes its radios out of
// the networks.
const char *web_doc_set_role(cJSON *doc, const char *serial, web_role_t role);
// Overwrites every text in the object with zeros, for requests with passwords in them.
void web_doc_wipe(cJSON *j);
