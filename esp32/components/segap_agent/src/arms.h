// Confirms the server signed in advance (node.confirm.arm, node.confirm.cancel): the board delivers them itself when it loses the
// server in the middle of a group of changes. In memory only. From any task. Tested on a PC (test/test_agent.c).
#pragma once
#include "cJSON.h"
#include "segap/core.h"

#define ARMS          8
#define ARM_CONFIRMS  16
#define ARM_EVENTS    8

// The answers' data; NULL: *e and why. now_ms: the board's own clock, everywhere the same.
cJSON *arms_arm(const cJSON *args, int64_t now_ms, esp_err_t *e, segap_why_t *why);
cJSON *arms_cancel(const cJSON *args, int64_t now_ms, esp_err_t *e, segap_why_t *why);

void arms_heard(int64_t now_ms);        // something came from the server on a connection it welcomed
uint32_t arms_ping_ms(void);            // how often the server must be asked for a sign of life; 0 = nothing is held
bool arms_silent(int64_t now_ms);       // drops what is over; true: the server is silent, arms_deliver() has work
void arms_deliver(int64_t (*now_ms)(void));     // sends the confirms, one after the other. Waits; in one task only
void arms_forget(void);                 // drops all without sending anything: the server removed this board

// The oldest event node.confirm.delivered that waits, NULL = none. free() it, or give it back when it could not be sent.
char *arms_event(void);
void arms_event_back(char *text);
