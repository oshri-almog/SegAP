// Enrollment: what the user types, the request, the server's answer. Without ESP-IDF calls: tested on a PC.
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "cJSON.h"
#include "segap/core.h"

#define PUBLIC_ENROLL_PORT  8443
#define PUBLIC_ENROLL_PATH  "/api/v1/agent/enroll"
#define TAILNET_ENROLL_PATH "/agent/v1/enroll"

typedef struct {
    char host[128];             // the server's name on the tailnet
    char pub_host[128], pub_path[96];   // where a board without Tailscale enrolls
    uint16_t pub_port;
    char code[65];
} enroll_target_t;

// server: a name, a URL, the public enrollment URL, or a whole link (then code may be NULL).
esp_err_t enroll_parse(const char *server, const char *code, enroll_target_t *out, segap_why_t *why);

// The request's body. free() it, wiped: it holds the code.
char *enroll_body(const enroll_target_t *t, const segap_ident_t *id, const char *model, bool needs_tailnet);

typedef struct {
    char device_id[40], token[256], server_name[64];
    char key[201], hostname[64];        // "" = no Tailscale key
    char no_key[160];                   // why there is none, in the server's words
    char host[128];                     // the server's name as it says itself, "" = not said
    uint8_t ip[4];                      // its Tailscale address, 0 = not said
} enroll_answer_t;                      // holds secrets: wipe it

typedef enum { ENROLL_OK, ENROLL_AGAIN, ENROLL_REFUSED } enroll_result_t;   // AGAIN: worth another try later
// Not a private address, nor one of a tailnet (100.64.0.0/10), nor one that is no host's.
bool enroll_ip_public(const uint8_t ip[4]);
// The answer of a public resolver (JSON over HTTPS): its public IPv4 addresses, at most max. Returns how many.
int enroll_resolver_answer(const char *body, size_t n, uint8_t out[][4], int max);

// An HTTP answer. text: what to tell the user unless ENROLL_OK.
enroll_result_t enroll_answer(int status, const char *body, size_t n, enroll_answer_t *out, char text[160]);
