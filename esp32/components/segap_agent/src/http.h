// One HTTP/1.1 answer, read piece by piece, without any network: tested on a PC (test/test_agent.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define HTTP_MAX_HEAD    8192
#define HTTP_HLR_HEADERS 16

typedef enum { HTTP_MORE, HTTP_DONE, HTTP_BROKEN, HTTP_TOO_LARGE } http_result_t;

typedef struct { char name[64]; char *value; } http_header_t;

typedef struct {
    size_t max_body;            // set before the first http_feed
    bool head_only;             // stop after the head (101): what follows isn't touched
    int status;
    char content_type[128], accept[64];     // Content-Type, Sec-WebSocket-Accept
    int retry_after;            // seconds, 0 = none
    char *location;             // of a redirect; NULL = none, or not usable
    http_header_t hlr[HTTP_HLR_HEADERS];    // X-HLR-*: names in lower case, except X-HLR-RSig and X-HLR-Next
    int hlr_n;
    char *body;                 // ends with a 0 that body_n doesn't count; NULL when empty
    size_t body_n;
    // inside
    char *head;
    size_t head_n, left, cap;
    enum { ANSWER_HEAD, ANSWER_LENGTH, ANSWER_CHUNK_SIZE, ANSWER_CHUNK, ANSWER_CHUNK_END, ANSWER_TRAILER, ANSWER_TO_END, ANSWER_READY } state;
    char line[32];
    size_t line_n;
} http_t;

// Reads from *in (moves it on). HTTP_MORE: everything was read and more is needed.
http_result_t ag_http_feed(http_t *h, const uint8_t **in, size_t *n);
// The other side closed the connection.
http_result_t ag_http_end(http_t *h);
void ag_http_free(http_t *h);
