#include "session.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "text.h"

#define PIECE       4096
#define WELCOME_MS  30000
#define SILENCE_MS  90000       // the server pings every 30 s
#define PROBE_MS    20000

static bool over(session_t *s, session_end_t end, const char *text) {
    if (s->end == END_NONE) {
        s->end = end;
        ag_clip(s->end_text, text, sizeof s->end_text - 1);
    }
    return false;
}

void session_lost(session_t *s) { over(s, END_LOST, "The connection to the server was lost"); }

static bool send_frame(session_t *s, int op, const char *data, size_t n) {
    if (s->end != END_NONE) return false;
    uint8_t mask[4];
    uint32_t r = s->io.random();
    memcpy(mask, &r, 4);
    size_t head = ag_ws_head(s->out, op, n, mask), at = 0;
    do {                        // the head goes with the first piece: one TLS record
        size_t k = n - at < PIECE - head ? n - at : PIECE - head;
        memcpy(s->out + head, data + at, k);
        ag_ws_mask(s->out + head, k, at, mask);
        if (!s->io.send(s->io.arg, s->out, head + k)) {
            session_lost(s);
            return false;
        }
        at += k;
        head = 0;
    } while (at < n);
    return true;
}

bool session_send(session_t *s, char *text) {
    if (!text) return s->end == END_NONE;
    bool ok = send_frame(s, WS_OP_TEXT, text, strlen(text));
    free(text);
    return ok;
}

bool session_begin(session_t *s, const session_io_t *io, const char *hello, const char *rev, int64_t now) {
    memset(s, 0, sizeof *s);
    s->io = *io;
    s->opened = s->heard = now;
    snprintf(s->known_rev, sizeof s->known_rev, "%s", rev);
    s->out = ag_big_alloc(PIECE);
    if (!s->out || !hello) return over(s, END_LOST, "Not enough memory");
    return send_frame(s, WS_OP_TEXT, hello, strlen(hello));
}

void session_free(session_t *s) {
    ag_ws_free(&s->rx);
    free(s->out);
    s->out = NULL;
}

void session_close(session_t *s, uint16_t code) {
    char p[2] = { code >> 8, code };
    send_frame(s, WS_OP_CLOSE, p, sizeof p);
}

static bool ping(session_t *s, uint32_t *number) {
    char t[24];
    *number = ++s->pings;
    return send_frame(s, WS_OP_PING, t, snprintf(t, sizeof t, "segap-%u", (unsigned)*number));
}

bool session_confirm(session_t *s) { return s->welcomed ? ping(s, &s->confirm) : s->end == END_NONE; }

bool session_ping(session_t *s) {
    uint32_t n;
    return ping(s, &n);
}

bool session_probe(session_t *s, int64_t now) {
    uint32_t n;
    s->probe_until = now + PROBE_MS;
    return ping(s, &n);
}

static bool closed(session_t *s) {
    char text[160], why[100];
    uint16_t code = s->rx.code;
    ag_clip(why, s->rx.data, sizeof why - 1);
    for (char *c = why; *c; c++) if ((unsigned char)*c < 32) *c = ' ';
    char echo[2] = { code >> 8, code };
    if (code != 1005) send_frame(s, WS_OP_CLOSE, echo, 2);
    switch (code) {
    case 4000: return over(s, END_REPLACED, "Another connection with this board's login replaced this one");
    case 4001: return over(s, END_REMOVED, "The server removed this board: enroll it again");
    case 4002: return over(s, END_LOST, "The server didn't accept the board's sign-in");
    case 4003: return over(s, END_LOST, "The server speaks another version of the protocol: update the board's firmware or the server");
    case 4004: return over(s, END_SOON, "The server's settings changed, connecting again");
    default:
        snprintf(text, sizeof text, "The server closed the connection (%u)%s%s", code, *why ? ": " : "", why);
        return over(s, END_LOST, text);
    }
}

static void on_text(session_t *s) {
    cJSON *m = ag_json_parse(s->rx.data, s->rx.len);
    const char *t = ag_json_str(m, "t");
    if (!s->welcomed && !strcmp(t, "welcome")) {
        proto_welcome(m, &s->welcome);
        s->welcomed = true;
        s->next_tel = 0;
        s->io.on_welcome(s->io.arg, &s->welcome);
    } else if (s->welcomed && !strcmp(t, "req")) {
        request_t *r = proto_request(m, s->heard);
        if (r) s->io.on_request(s->io.arg, r);
        return;                 // the request owns the message
    }
    cJSON_Delete(m);
}

static void on_pong(session_t *s) {
    char t[24];
    if (!s->confirm) return;
    int n = snprintf(t, sizeof t, "segap-%u", (unsigned)s->confirm);
    if (s->rx.len != (size_t)n || memcmp(s->rx.data, t, n)) return;
    s->confirm = 0;
    s->io.on_confirmed(s->io.arg);
}

bool session_input(session_t *s, const uint8_t *data, size_t n, int64_t now) {
    if (n) {
        s->heard = now;
        s->probe_until = 0;
    }
    while (n && s->end == END_NONE) {
        switch (ag_ws_feed(&s->rx, &data, &n)) {
        case WS_TEXT: on_text(s); break;
        case WS_PING: send_frame(s, WS_OP_PONG, s->rx.data, s->rx.len); break;
        case WS_PONG: on_pong(s); break;
        case WS_CLOSE: closed(s); break;
        case WS_BAD:
            session_close(s, s->rx.code);
            over(s, END_LOST, s->rx.code == 1009 ? "The server sent more than the board can take" : "The server sent something that isn't the protocol");
            break;
        case WS_BINARY: case WS_MORE: break;
        }
    }
    return s->end == END_NONE;
}

bool session_tick(session_t *s, int64_t now) {
    if (s->end != END_NONE) return false;
    if (!s->welcomed && now - s->opened >= WELCOME_MS) return over(s, END_LOST, "The server didn't answer the sign-in");
    if (now - s->heard >= SILENCE_MS || (s->probe_until && now >= s->probe_until)) return over(s, END_LOST, "The connection went silent");
    return true;
}

bool session_tel_due(session_t *s, int64_t now) {
    if (!s->welcomed || s->end != END_NONE || now < s->next_tel) return false;
    s->watched = now < s->watch_until;
    s->next_tel = now + 1000LL * (s->watched ? s->welcome.watch_interval_s : s->welcome.interval_s);
    return true;
}

void session_watch(session_t *s, int seconds, int64_t now) {
    s->watch_until = seconds > 0 ? now + 1000LL * seconds : 0;
    s->next_tel = now;          // the page that looks gets a fresh one
}
