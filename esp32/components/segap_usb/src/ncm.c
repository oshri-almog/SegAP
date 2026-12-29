#include "ncm.h"
#include <string.h>

static uint16_t r16(const uint8_t *p) { return (uint16_t)(p[0] | p[1] << 8); }
static uint32_t r32(const uint8_t *p) { return (uint32_t)r16(p) | (uint32_t)r16(p + 2) << 16; }
static void w16(uint8_t *p, uint16_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static void w32(uint8_t *p, uint32_t v) { w16(p, (uint16_t)v); w16(p + 2, (uint16_t)(v >> 16)); }

#define NTH16 0x484D434Eu   // "NCMH"
#define NDP16 0x304D434Eu   // "NCM0": without CRC
#define NDP16C 0x314D434Eu  // "NCM1": each frame ends with a CRC-32

int ncm_parse(const uint8_t *b, size_t len, void (*cb)(void *, const uint8_t *, size_t), void *arg) {
    if (len == 0) return 0;
    if (len < 12 || r32(b) != NTH16 || r16(b + 4) != 12) return -1;
    size_t end = r16(b + 8);                    // the block's own length; 0 = up to the end of the transfer
    if (end == 0 || end > len) end = len;
    size_t ndp = r16(b + 10);
    int frames = 0;
    for (int hop = 0; ndp != 0; hop++) {
        if (hop == 8 || ndp < 12 || ndp + 16 > end) return -1;
        uint32_t sig = r32(b + ndp);
        size_t nl = r16(b + ndp + 4);
        if ((sig != NDP16 && sig != NDP16C) || nl < 16 || ndp + nl > end) return -1;
        for (size_t e = ndp + 8; e + 4 <= ndp + nl; e += 4) {
            size_t off = r16(b + e), n = r16(b + e + 2);
            if (off == 0 || n == 0) break;      // end of the table
            if (off < 12 || off + n > end) return -1;
            if (sig == NDP16C) { if (n < 4) return -1; n -= 4; }
            if (n < 14 || n > NCM_MAX_FRAME) continue;  // not a frame lwIP could take
            cb(arg, b + off, n);
            frames++;
        }
        ndp = r16(b + ndp + 6);
    }
    return frames;
}

bool ncm_params(const uint8_t *d, size_t len, ncm_params_t *p) {
    if (len < 28 || r16(d) < 28 || !(r16(d + 2) & 1)) return false;     // 16-bit blocks are mandatory
    p->in_max = r32(d + 4);
    p->out_max = r32(d + 16);
    p->out_divisor = r16(d + 20);
    p->out_remainder = r16(d + 22);
    p->out_ndp_align = r16(d + 24);
    p->out_frames = r16(d + 26);
    if (p->out_divisor == 0) p->out_divisor = 4;
    if (p->out_ndp_align < 4 || (p->out_ndp_align & (p->out_ndp_align - 1))) p->out_ndp_align = 4;
    if (p->out_remainder >= p->out_divisor) p->out_remainder = 0;
    return p->in_max >= 2048 && p->out_max >= 2048;
}

bool ncm_tx_init(ncm_tx_t *t, uint8_t *buf, size_t cap, const ncm_params_t *p) {
    memset(t, 0, sizeof *t);
    t->buf = buf;
    t->cap = cap < p->out_max ? cap : p->out_max;
    if (t->cap > 0xFFFF) t->cap = 0xFFFF;
    t->div = p->out_divisor;
    t->rem = p->out_remainder;
    t->max_n = p->out_frames && p->out_frames < NCM_TX_FRAMES ? p->out_frames : NCM_TX_FRAMES;
    t->ndp = (uint16_t)((12 + p->out_ndp_align - 1) & ~(size_t)(p->out_ndp_align - 1));
    t->data0 = t->ndp + 8 + 4 * (size_t)(t->max_n + 1);
    ncm_tx_begin(t);
    return t->cap >= t->data0 + t->div + NCM_MAX_FRAME;
}

void ncm_tx_begin(ncm_tx_t *t) { t->pos = t->data0; t->n = 0; }

bool ncm_tx_add(ncm_tx_t *t, const uint8_t *frame, size_t len) {
    if (t->n == t->max_n || len == 0 || len > NCM_MAX_FRAME) return false;
    // the divisor and remainder speak of the payload behind the 14-byte Ethernet header
    size_t off = t->pos;
    while ((off + 14) % t->div != t->rem) off++;
    if (off + len > t->cap) return false;
    memset(t->buf + t->pos, 0, off - t->pos);
    memcpy(t->buf + off, frame, len);
    t->f[t->n].off = (uint16_t)off;
    t->f[t->n].len = (uint16_t)len;
    t->n++;
    t->pos = off + len;
    return true;
}

size_t ncm_tx_finish(ncm_tx_t *t, uint16_t mps, uint32_t adapter_max) {
    if (t->n == 0) return 0;
    uint8_t *b = t->buf;
    memset(b, 0, t->data0);
    if (mps && t->pos % mps == 0 && t->pos < adapter_max && t->pos < t->cap) b[t->pos++] = 0;
    w32(b, NTH16); w16(b + 4, 12); w16(b + 6, t->seq++); w16(b + 8, (uint16_t)t->pos); w16(b + 10, t->ndp);
    uint8_t *n = b + t->ndp;
    w32(n, NDP16); w16(n + 4, (uint16_t)(8 + 4 * (t->n + 1)));
    for (int i = 0; i < t->n; i++) { w16(n + 8 + 4 * i, t->f[i].off); w16(n + 10 + 4 * i, t->f[i].len); }
    return t->pos;
}

bool usb_board_find(const uint8_t *c, size_t len, usb_board_itf_t *o) {
    memset(o, 0, sizeof *o);
    int ctrl = 0;                   // 1: in the network's control interface, 2: in the console's
    bool net_data = false, con_data = false, have_net = false, have_con = false;
    for (size_t i = 0; i + 2 <= len && c[i] >= 2 && i + c[i] <= len; i += c[i]) {
        const uint8_t *d = c + i;
        if (d[1] == 4 && d[0] >= 9) {                       // interface
            ctrl = 0; net_data = con_data = false;
            if (d[5] == 2 && d[6] == 0x0D && !have_net) { ctrl = 1; have_net = true; o->net_ctrl = d[2]; }
            else if (d[5] == 2 && d[6] == 2 && !have_con) { ctrl = 2; have_con = true; o->con_ctrl = d[2]; }
            else if (d[5] == 0x0A) {
                if (have_net && d[4] >= 2 && !o->net && d[2] > o->net_ctrl) { net_data = true; o->net_data = d[2]; o->net_alt = d[3]; }
                else if (have_con && d[4] >= 2 && !o->console && d[2] > o->con_ctrl) { con_data = true; o->con_data = d[2]; }
            }
        } else if (d[1] == 0x24 && ctrl == 1 && d[0] >= 13 && d[2] == 0x0F) {
            o->mac_string = d[3];
        } else if (d[1] == 5 && d[0] >= 7) {                // endpoint
            uint16_t mps = (uint16_t)(r16(d + 4) & 0x7FF);
            bool in = d[2] & 0x80, bulk = (d[3] & 3) == 2;
            if (ctrl == 1 && in && !bulk) { o->net_notif = d[2]; o->net_notif_mps = mps; }
            if (net_data && bulk) { if (in) { o->net_in = d[2]; o->net_in_mps = mps; } else { o->net_out = d[2]; o->net_out_mps = mps; } o->net = o->net_in && o->net_out; }
            if (con_data && bulk) { if (in) { o->con_in = d[2]; o->con_in_mps = mps; } else { o->con_out = d[2]; o->con_out_mps = mps; } o->console = o->con_in && o->con_out; }
        }
    }
    return o->net || o->console;
}
