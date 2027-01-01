// What segap_net/src/hosted_fix.c needs of ESP-Hosted's private headers.
#pragma once
#include <stdbool.h>
#include <stdint.h>
#define ESP_FAIL -1
typedef struct { int msg_type, msg_id, resp_event_status; } ctrl_cmd_t;
enum { RPC_TYPE__Resp = 2, RPC_ID__Resp_WifiApGetStaList = 311 };
