// The messages of the management protocol (server/PROTOCOL.md), built and read. Only cJSON and the contract's plain types:
// tested on a PC against the server's own schemas (test/test_agent.c, test/agent/schemas.mjs).
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "cJSON.h"
#include "segap_int.h"

#define PROTO_VERSION 1

typedef struct {
    char name[81];
    int64_t time_ms;            // 0 = not told
    int interval_s, watch_interval_s;
    bool live_places;           // the server wants live positions (a set one it gets in any case)
    bool answers_logins;        // it has the feature "login.ask"
    bool has_updates;           // "updates": it can hand out firmware
} welcome_t;
bool proto_welcome(const cJSON *m, welcome_t *out);

typedef struct {
    char id[65], op[65];
    cJSON *msg;                 // the whole message, owned
    const cJSON *args;          // in msg; never NULL (an empty object when the server sent none)
    uint32_t timeout_ms;
    int64_t came_ms;            // the board's own clock
} request_t;
// Takes the message. NULL: no usable id, it can't even be refused.
request_t *proto_request(cJSON *m, int64_t now_ms);
void request_free(request_t *r);

// Each returns a text to send, checked for UTF-8; free() it. NULL: no memory.
// can: capabilities that depend on the board and its firmware.
// REMOTE: the switch "Remote access for tests" is on. NETS: several networks on the own radio. ROUTES: subnets for the tailnet.
// ESPNOW: the radio's firmware has it; so far the only service for "things".
enum { PROTO_CAN_HOLD_IMAGES = 1, PROTO_CAN_UPGRADE = 2, PROTO_CAN_REMOTE = 4, PROTO_CAN_5G = 8, PROTO_CAN_NETS = 16, PROTO_CAN_ROUTES = 32, PROTO_CAN_CARD = 64,
       PROTO_CAN_ESPNOW = 128 };
char *proto_hello(const segap_ident_t *id, const char *model, const char *rev, int64_t time_ms, unsigned can);
char *proto_result(const char *id, cJSON *data);                // takes data; NULL = {}
char *proto_error(const char *id, const char *code, const char *message, cJSON *details);   // takes details
char *proto_event(const char *kind, int64_t time_ms, cJSON *data);  // takes data
char *proto_print(cJSON *o);                                    // takes o

// The board's state as `tel` has it (without t and seq): the answer to status.get.
cJSON *tel_body(bool watched);
char *tel_message(uint32_t seq, bool watched);
char *tel_message_kept(uint32_t seq);       // for later: without the sensors, whose values are old by then
// welcome.telemetry.location: false = no live position in the reports, this device's or a board's.
void tel_live_places(bool wanted);
cJSON *tel_things(size_t max, bool values);     // segap_things_json() for the server: no frames, positions only as far as they may leave
cJSON *tel_gps(void);           // the receiver's state: also the answer to gps.look
const char *ag_hotspot_word(segap_ap_state_t s);

// How long to wait after the n-th failure in a row (0 = the first): 2 s, doubling, at most 300 s, 20 % more or less.
// random: any number.
uint32_t proto_backoff_ms(int failures, uint32_t random);

// Arguments. false: *why says what is wrong.
bool ag_arg_int(const cJSON *args, const char *key, int min, int max, int fallback, int *out, segap_why_t *why);     // fallback < min: required
bool ag_arg_text(const cJSON *args, const char *key, size_t max, const char **out, segap_why_t *why);
