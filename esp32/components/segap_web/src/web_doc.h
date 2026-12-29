// The setup page's view of the configuration document, and its changes to it. Only cJSON, no ESP-IDF calls: tested on a PC.
// Whether the result is allowed is decided by the config store, not here.
#pragma once
#include <stdbool.h>
#include "cJSON.h"

// { hotspot: { ssid, gateway }, wifi: [{ ssid, open }], uplinks: [name], boards: [{ serial, name, enabled, uplink }] },
// no passwords. NULL = no memory.
cJSON *web_doc_settings(const cJSON *doc);
// The network that is switched on; NULL = none.
cJSON *web_doc_group(const cJSON *doc);
// Name, password and the board's address (its network becomes x.x.x.0/24, devices get .100 to .199); NULL = as it is. These
// return a text for the user, or NULL when done.
const char *web_doc_hotspot(cJSON *doc, const char *ssid, const char *password, const char *address);
// The board with this serial (as segap_usb gives it) becomes the uplink "usb", or stops being it.
const char *web_doc_uplink(cJSON *doc, const char *serial, bool on);
// Overwrites every text in the object with zeros, for requests with passwords in them.
void web_doc_wipe(cJSON *j);
