#include "ws.h"
#include <stdlib.h>
#include <string.h>
#include "text.h"

void ag_ws_free(ws_rx_t *w) {
    free(w->msg);
    memset(w, 0, sizeof *w);
}

static ws_event_t bad(ws_rx_t *w, uint16_t code) {
    w->code = code;
    return WS_BAD;
}

static size_t head_size(const ws_rx_t *w) {
    if (w->head_n < 2) return 2;
    int l = w->head[1] & 0x7F;
    return l == 126 ? 4 : l == 127 ? 10 : 2;
}

// The head is complete: checks it and makes room for the content.
static ws_event_t begin_body(ws_rx_t *w) {
    int op = w->head[0] & 0x0F;
    bool fin = w->head[0] & 0x80;
    uint64_t len = w->head[1] & 0x7F;
    if (len >= 126) {
        int bytes = len == 126 ? 2 : 8;
        len = 0;
        for (int i = 0; i < bytes; i++) len = len << 8 | w->head[2 + i];
    }
    if (w->head[0] & 0x70 || w->head[1] & 0x80) return bad(w, 1002);    // an extension, or a masked frame from a server
    if (op >= 8) {
        if (op > WS_OP_PONG || !fin || len > 125) return bad(w, 1002);
        w->ctl_n = 0;
    } else {
        if (op > WS_OP_BINARY || (op == WS_OP_CONT) != (w->msg_op != 0)) return bad(w, 1002);
        if (len > WS_MAX_MESSAGE - w->msg_n) return bad(w, 1009);
        if (op) w->msg_op = op;
        uint8_t *m = ag_big_realloc(w->msg, w->msg_n + len + 1);
        if (!m) return bad(w, 1011);
        w->msg = m;
    }
    w->left = len;
    w->in_body = true;
    return WS_MORE;
}

static ws_event_t end_body(ws_rx_t *w) {
    int op = w->head[0] & 0x0F;
    bool fin = w->head[0] & 0x80;
    w->in_body = false;
    w->head_n = 0;
    if (op < 8) {
        if (!fin) return WS_MORE;
        op = w->msg_op;
        w->msg[w->msg_n] = 0;
        w->data = (char *)w->msg;
        w->len = w->msg_n;
        w->msg_op = 0;
        w->done = true;
        return op == WS_OP_TEXT ? WS_TEXT : WS_BINARY;
    }
    w->ctl[w->ctl_n] = 0;
    w->data = (char *)w->ctl;
    w->len = w->ctl_n;
    if (op == WS_OP_PING) return WS_PING;
    if (op == WS_OP_PONG) return WS_PONG;
    w->code = 1005;
    if (w->ctl_n >= 2) {
        w->code = w->ctl[0] << 8 | w->ctl[1];
        w->data += 2;
        w->len -= 2;
    }
    return WS_CLOSE;
}

ws_event_t ag_ws_feed(ws_rx_t *w, const uint8_t **in, size_t *n) {
    if (w->done) {              // the message handed out last time
        free(w->msg);
        w->msg = NULL;
        w->msg_n = 0;
        w->done = false;
    }
    while (*n) {
        if (!w->in_body) {
            w->head[w->head_n++] = *(*in)++;
            --*n;
            if (w->head_n < head_size(w)) continue;
            if (begin_body(w) == WS_BAD) return WS_BAD;
        }
        size_t k = w->left < *n ? w->left : *n;
        if (k) {
            bool control = (w->head[0] & 0x0F) >= 8;
            memcpy(control ? w->ctl + w->ctl_n : w->msg + w->msg_n, *in, k);
            if (control) w->ctl_n += k; else w->msg_n += k;
            *in += k;
            *n -= k;
            w->left -= k;
        }
        if (!w->left) {
            ws_event_t e = end_body(w);
            if (e != WS_MORE) return e;
        }
    }
    return WS_MORE;
}

size_t ag_ws_head(uint8_t out[14], int op, size_t len, const uint8_t mask[4]) {
    size_t n = 2;
    out[0] = 0x80 | op;
    if (len < 126) out[1] = 0x80 | len;
    else if (len < 65536) {
        out[1] = 0x80 | 126;
        out[n++] = len >> 8;
        out[n++] = len;
    } else {
        out[1] = 0x80 | 127;
        for (int i = 7; i >= 0; i--) out[n++] = (uint64_t)len >> (8 * i);
    }
    memcpy(out + n, mask, 4);
    return n + 4;
}

void ag_ws_mask(uint8_t *p, size_t n, size_t offset, const uint8_t mask[4]) {
    for (size_t i = 0; i < n; i++) p[i] ^= mask[(offset + i) & 3];
}

void ag_ws_accept(const char *key, char out[29]) {
    char t[128];
    uint8_t h[20];
    size_t n = strnlen(key, 60);
    memcpy(t, key, n);
    memcpy(t + n, "258EAFA5-E914-47DA-95CA-C5AB0DC85B11", 36);
    ag_sha1((uint8_t *)t, n + 36, h);
    ag_b64_encode(h, sizeof h, out);
}
