// Where updates come from: GitHub's releases and the management server, by hand or by itself (segap/update.h, second half). This header is what
// it and the agent need from each other. The agent never calls it with its own lock held.
#pragma once
#include "cJSON.h"
#include "segap/update.h"

// ---------------------------------------------------------------- called by the agent (agent.c, ops_things.c, tel.c)

// After each welcome, and when that connection is over (connected false). features: the server's welcome has the feature "updates". [any]
void updater_session(bool connected, bool features);
// Once a second while the server is connected: the next event to send, "updates.look" or "updates.wanted", with its data (the caller's). False:
// none. [any]
bool updater_event(char kind[32], cJSON **data);
// The server's requests. The answer's data, or NULL with *e and why.
cJSON *updater_offer(const cJSON *args, esp_err_t *e, segap_why_t *why);        // "updates.offer" [any]
cJSON *updater_image(const cJSON *args, esp_err_t *e, segap_why_t *why);        // "updates.image": what it has asked for, as a blob [waits: 60 s]
void updater_forget(void);              // another server, or none: its offer and what was asked of it. The switch goes off. [any]
cJSON *updater_tel(void);               // telemetry, "router.update" [any]
