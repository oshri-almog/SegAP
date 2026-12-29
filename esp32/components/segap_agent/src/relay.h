// node.http: one HTTP call of the server's to a HaLow board on USB, or to a device in that link's subnet. Plain BSD sockets, so
// that the same code runs in the PC test (test/test_agent.c).
#pragma once
#include "cJSON.h"
#include "esp_netif_ip_addr.h"
#include "segap/core.h"

#define RELAY_MAX_BODY (256 * 1024)

// Runs the call and returns its answer for the server ({status, contentType, body | bodyB64, headers}), or NULL and *e, why.
// Waits up to the call's own time, at most budget_ms. args must stay valid.
cJSON *relay_run(const cJSON *args, uint32_t budget_ms, esp_err_t *e, segap_why_t *why);

// For the tests: the request as it is sent; NULL and why when the arguments are refused. host: for the Host header.
// *board: the serial named as the target ("" = an address). *timeout_ms: how long the call may take.
typedef struct { char *text; size_t len; char serial[13]; esp_ip4_addr_t ip; uint16_t port; uint32_t timeout_ms; bool may_login; size_t head; } relay_request_t;
esp_err_t relay_build(const cJSON *args, relay_request_t *out, segap_why_t *why);
void relay_free(relay_request_t *r);
