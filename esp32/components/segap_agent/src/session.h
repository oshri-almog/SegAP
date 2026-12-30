// One connection to the management server after the WebSocket handshake: hello, welcome, frames, timeouts, what the server
// knows. No ESP-IDF calls and no network of its own (bytes go in and out through callbacks): tested on a PC.
#pragma once
#include "proto.h"
#include "ws.h"

typedef enum { END_NONE, END_LOST, END_REMOVED, END_REPLACED, END_SOON } session_end_t;   // SOON: connect again without a long wait

typedef struct {
    bool (*send)(void *arg, const void *data, size_t n);    // all of it, or false: the connection is dead
    uint32_t (*random)(void);
    void (*on_welcome)(void *arg, const welcome_t *w);
    void (*on_request)(void *arg, request_t *r);            // owns r
    void (*on_confirmed)(void *arg);                        // the server was heard after session_confirm()
    void *arg;
} session_io_t;

typedef struct {
    session_io_t io;
    ws_rx_t rx;
    uint8_t *out;                   // one piece of an outgoing frame
    bool welcomed, watched;
    welcome_t welcome;
    int64_t opened, heard;          // ms
    int64_t probe_until;            // an answer to our ping must have come by then, 0 = none out
    int64_t next_tel, watch_until;
    uint32_t pings, confirm;        // number of the ping that confirms, 0 = none out
    char known_rev[SEGAP_REV_SIZE]; // the configuration the server has
    session_end_t end;
    char end_text[160];
} session_t;

bool session_begin(session_t *s, const session_io_t *io, const char *hello, const char *rev, int64_t now);
void session_free(session_t *s);
// Each returns false once the connection is over: end, end_text.
bool session_input(session_t *s, const uint8_t *data, size_t n, int64_t now);
bool session_tick(session_t *s, int64_t now);           // often
bool session_send(session_t *s, char *text);            // takes text (NULL: nothing is sent, true)
bool session_confirm(session_t *s);                     // asks for a sign of life from now on
bool session_probe(session_t *s, int64_t now);          // the uplink changed: is the server still there?
bool session_ping(session_t *s);                        // any answer will do
void session_lost(session_t *s);                        // the network said so
void session_close(session_t *s, uint16_t code);        // a polite goodbye
// Telemetry: true when a report is due (and counts the next one from now).
bool session_tel_due(session_t *s, int64_t now);
void session_watch(session_t *s, int seconds, int64_t now);
