// WebSocket frames (RFC 6455, the client's side), without any network: tested on a PC (test/test_agent.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define WS_MAX_MESSAGE (1024 * 1024)

enum { WS_OP_CONT = 0, WS_OP_TEXT = 1, WS_OP_BINARY = 2, WS_OP_CLOSE = 8, WS_OP_PING = 9, WS_OP_PONG = 10 };

typedef enum {
    WS_MORE,        // everything was read, nothing complete yet
    WS_TEXT, WS_BINARY, WS_PING, WS_PONG, WS_CLOSE,     // data, len
    WS_BAD,         // broken: the connection has to be closed with `code`
} ws_event_t;

typedef struct {
    // the result of the last ws_feed, valid until the next one; data ends with a 0 that len doesn't count
    char *data;
    size_t len;
    uint16_t code;          // WS_CLOSE: the server's (1005 = none given); WS_BAD: ours
    // inside
    uint8_t head[10];
    size_t head_n, left;
    uint8_t *msg;
    size_t msg_n;
    int msg_op;             // 0 = no message under way
    uint8_t ctl[126];
    size_t ctl_n;
    bool in_body, done;
} ws_rx_t;

// Reads from *in (moves it on) up to the next complete message.
ws_event_t ag_ws_feed(ws_rx_t *w, const uint8_t **in, size_t *n);
void ag_ws_free(ws_rx_t *w);

// The head of one complete masked frame: returns its length (at most 14).
size_t ag_ws_head(uint8_t out[14], int op, size_t len, const uint8_t mask[4]);
// Masks n bytes that lie at `offset` of the frame's content.
void ag_ws_mask(uint8_t *p, size_t n, size_t offset, const uint8_t mask[4]);

void ag_ws_accept(const char *key, char out[29]);  // the Sec-WebSocket-Accept the server must answer with
