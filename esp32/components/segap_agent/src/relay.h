// node.http: one HTTP call of the server's to a HaLow board on USB, to a device in that link's subnet or behind it, or to another unit
// through such a board's tunnel; also the upload of a firmware image. Plain BSD sockets, so that the same code runs in the PC
// test (test/test_agent.c). From any task.
#pragma once
#include "blob.h"
#include "cJSON.h"
#include "esp_netif_ip_addr.h"
#include "segap/core.h"

#define RELAY_MAX_BODY (256 * 1024)

// A call whose arguments were checked. Holds a login or a signature: relay_free() wipes it.
typedef struct {
    char *text;                 // the request as it is sent, without Host and the kept login, which go in at `head`
    size_t len, head;
    blob_t *blob;               // sent after `text`, then `tail`
    char tail[80];
    char serial[13];            // the board named as the target, "" = the address
    esp_ip4_addr_t ip;
    uint16_t port;
    char via[13], token[33];    // through this board's tunnel, "" = directly
    uint16_t via_port;
    uint32_t timeout_ms;        // how long the call may take
    bool may_login, is_signed;
} relay_request_t;

esp_err_t relay_build(const cJSON *args, relay_request_t *out, segap_why_t *why);
void relay_free(relay_request_t *r);

// Whether the target may be called and is there. *details as below.
esp_err_t relay_check(const relay_request_t *r, segap_why_t *why, cJSON **details);

// Runs the call and returns its answer for the server ({status, contentType, body | bodyB64, headers}), or NULL and *e, why,
// perhaps *details. Waits up to the call's own time, at most budget_ms.
cJSON *relay_send(const relay_request_t *r, uint32_t budget_ms, esp_err_t *e, segap_why_t *why, cJSON **details);
cJSON *relay_run(const cJSON *args, uint32_t budget_ms, esp_err_t *e, segap_why_t *why, cJSON **details);

// The tunnel's answer line, without its end. False: refused, with the code for the server and the reason.
bool relay_tunnel_answer(const char *line, const char *token, char code[17], segap_why_t *why);
