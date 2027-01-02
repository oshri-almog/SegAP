// The server's requests. Only the contract's functions and cJSON: tested on a PC (test/test_agent.c).
#pragma once
#include "proto.h"

// Where a request runs. NOW: in the connection's task, it never waits. CHANGE: one at a time in the worker for changes.
// RELAY: in one of the workers for calls to boards and to the internet, which may take a minute. UPLOAD: firmware images to
// units and for this device, one at a time, up to 5 minutes.
typedef enum { OP_NOW, OP_CHANGE, OP_RELAY, OP_UPLOAD } op_lane_t;
op_lane_t ops_lane(const request_t *r);

typedef struct {
    char *text;                     // the answer to send; free()
    bool changed;                   // the server's change was accepted: rev is what it has once the answer reached it
    char rev[SEGAP_REV_SIZE];
    int watch_s;                    // watch.set: seconds, -1 = not that request
} op_result_t;
// now_ms: as in proto_request. watched: for status.get.
void ops_run(const request_t *r, int64_t now_ms, bool watched, op_result_t *out);
// An answer without running the request.
char *ops_refuse(const request_t *r, esp_err_t e, const char *message);
