// Hubs, HaLow boards and USB Ethernet adapters as the bus sees them.
#include <stdio.h>
#include "model.h"

#define DEVS 16
static mdev_t *all[DEVS];

mdev_t *md_on_root(int root) { for (int i = 0; i < DEVS; i++) if (all[i] && all[i]->plugged && !all[i]->hub && all[i]->root == root) return all[i]; return NULL; }

// ---------------------------------------------------------------- descriptors

static const uint8_t board_cfg[] = { 9,2,0,0,4,1,0,0x80,250, 8,0x0B,0,2,2,2,0,0, 9,4,0,0,1,2,2,0,0, 5,0x24,0,0x20,1, 7,5,0x81,3,8,0,1,
    9,4,1,0,2,0x0A,0,0,0, 7,5,2,2,64,0,0, 7,5,0x82,2,64,0,0,
    8,0x0B,2,2,2,0x0D,0,0, 9,4,2,0,1,2,0x0D,0,0, 13,0x24,0x0F,6,0,0,0,0,0xEA,5,0,0,0, 7,5,0x83,3,64,0,50,
    9,4,3,0,0,0x0A,0,1,0, 9,4,3,1,2,0x0A,0,1,0, 7,5,0x84,2,64,0,0, 7,5,4,2,64,0,0 };
static const uint8_t jtag_cfg[] = { 9,2,0,0,2,1,0,0x80,250, 9,4,0,0,1,2,2,0,0, 7,5,0x83,3,64,0,1, 9,4,1,0,2,0x0A,0,0,0, 7,5,2,2,64,0,0, 7,5,0x82,2,64,0,0 };
static const uint8_t vendor_cfg[] = { 9,2,0,0,1,1,0,0x80,250, 9,4,0,0,2,0xFF,0xFF,0,0, 7,5,0x81,2,64,0,0, 7,5,2,2,64,0,0 };
static const uint8_t ecm_cfg[] = { 9,2,0,0,2,2,0,0x80,250, 9,4,0,0,1,2,6,0,0, 5,0x24,0,0x10,1, 5,0x24,6,0,1, 13,0x24,0x0F,6,0,0,0,0,0xEA,5,0,0,0,
    7,5,0x83,3,16,0,8, 9,4,1,0,0,0x0A,0,0,0, 9,4,1,1,2,0x0A,0,0,0, 7,5,0x84,2,64,0,0, 7,5,4,2,64,0,0 };
static const uint8_t hub_cfg[] = { 9,2,0,0,1,1,0,0xE0,50, 9,4,0,0,1,9,0,0,0, 7,5,0x81,3,1,0,12 };
static const uint8_t other_cfg[] = { 9,2,0,0,1,1,0,0x80,50, 9,4,0,0,1,3,0,0,0, 7,5,0x81,3,8,0,10 };

static int config_of(const mdev_t *d, int k, uint8_t *out) {
    const uint8_t *c = NULL; size_t n = 0;
#define C(x) (c = x, n = sizeof x)
    switch (d->kind) {
    case M_BOARD: if (!k) C(board_cfg); break;
    case M_JTAG: if (!k) C(jtag_cfg); break;
    case M_ADAPTER: if (!k) C(vendor_cfg); else if (k == 1) C(ecm_cfg); break;
    case M_HUB: if (!k) C(hub_cfg); break;
    case M_OTHER: if (!k) C(other_cfg); break;
    }
    if (!c) return -1;
    memcpy(out, c, n);
    out[2] = (uint8_t)n;
    return (int)n;
}

// ---------------------------------------------------------------- plugging

static void quiet(mdev_t *d, int from) {
    for (int i = from; i < 16; i++) { d->in[i].n = d->out[i].n = 0; d->in[i].pos = d->out[i].pos = 0; d->in[i].toggle = d->out[i].toggle = d->in[i].stall = d->out[i].stall = d->in[i].stuck = false; }
}

void md_off(mdev_t *d) { int f = d->fail_enum; d->fail_enum = 0; md_reset(d, false); d->fail_enum = f; }

void md_reset(mdev_t *d, bool high) {
    d->is_high = high && d->high;
    d->addr = d->new_addr = d->config = d->alt = 0;
    d->reply_n = d->reply_pos = d->got_n = 0;
    d->stalled = d->dtr = false;
    d->resets++;
    if (d->resets && d->failing) d->failing = 0;
    if (d->fail_enum > 0) { d->fail_enum--; d->failing = 1; }
    quiet(d, 0);
    if (d->kind != M_HUB) return;
    for (int i = 1; i <= d->ports; i++) {
        mdev_t *c = d->p[i].d;
        memset(&d->p[i], 0, sizeof d->p[i]);
        d->p[i].d = c;
        if (c) md_off(c);
    }
}

// Too much current: the hub says so, and may switch the port off
void md_over_current(mdev_t *hub, int i, bool off) {
    hub->p[i].c_over = true;
    if (!off) return;
    hub->p[i].power = hub->p[i].enable = false;
    if (hub->p[i].conn) { hub->p[i].conn = false; hub->p[i].c_conn = true; }
}

static void see(mdev_t *hub, int i) { if (hub->p[i].power && hub->p[i].d && !hub->p[i].conn) hub->p[i].conn = hub->p[i].c_conn = true; }

void md_plug(mdev_t *d, int root, mdev_t *hub, int port) {
    assert(!d->plugged);
    int i = 0;
    while (i < DEVS && all[i] && all[i] != d) i++;
    assert(i < DEVS);
    all[i] = d;
    for (int k = 0; k < 16; k++) { if (!d->in[k].msg) d->in[k].msg = calloc(8, sizeof *d->in[k].msg); }
    d->plugged = true; d->root = hub ? hub->root : root; d->hub = hub; d->port = port;
    d->addr = d->config = 0;
    quiet(d, 0);
    if (!hub) { assert(md_on_root(root) == d); dwc_connect(root, true); return; }
    assert(!hub->p[port].d && port <= hub->ports);
    hub->p[port].d = d;
    see(hub, port);
}

void md_unplug(mdev_t *d) {
    if (!d->plugged) return;
    if (!d->hub) { dwc_connect(d->root, false); d->plugged = false; return; }
    d->plugged = false;
    mdev_t *h = d->hub;
    int i = d->port;
    h->p[i].d = NULL;
    if (h->p[i].conn) { h->p[i].conn = h->p[i].enable = false; h->p[i].c_conn = true; if (!h->stubborn_reset) h->p[i].reset_until = 0; }
}

static bool reaches(const mdev_t *d) {
    for (; d->hub; d = d->hub) if (!d->hub->config || !d->hub->p[d->port].enable || d->hub->mute) return false;
    return true;
}
mdev_t *md_find(int root, uint8_t addr) {
    mdev_t *found = NULL;
    for (int i = 0; i < DEVS; i++) {
        mdev_t *d = all[i];
        if (!d || !d->plugged || d->root != root || d->addr != addr || !reaches(d)) continue;
        assert(!found && "two devices answer to one address");
        found = d;
    }
    return found;
}

// ---------------------------------------------------------------- requests

static void reply(mdev_t *d, const void *p, int n) { memcpy(d->reply, p, (size_t)n); d->reply_n = n; }
static void text(mdev_t *d, const char *s) {
    int n = (int)strlen(s);
    d->reply[0] = (uint8_t)(2 + 2 * n); d->reply[1] = 3;
    for (int i = 0; i < n; i++) { d->reply[2 + 2 * i] = (uint8_t)s[i]; d->reply[3 + 2 * i] = 0; }
    d->reply_n = 2 + 2 * n;
}

static void hub_request(mdev_t *d, const uint8_t *s) {
    int i = s[4], f = s[2];
    if (s[0] == 0xA0 && s[1] == 6) { const uint8_t h[9] = { 9, 0x29, (uint8_t)d->ports, 0xE0, 0, 50, 100, 0, 0xFF }; reply(d, h, 9); return; }
    if (s[0] == 0xA0 && s[1] == 0) { reply(d, "\0\0\0\0", 4); return; }
    if (s[0] == 0x20 && s[1] == 1) { if (f == 0) d->change = false; return; }
    if (i < 1 || i > d->ports) { d->stalled = true; return; }
    if (s[0] == 0xA3 && s[1] == 0) {
        mdev_t *c = d->p[i].d;
        uint16_t st = (uint16_t)(d->p[i].conn | d->p[i].enable << 1 | (d->p[i].reset_until != 0) << 4 | d->p[i].power << 8 | (c && c->is_high) << 10);
        uint16_t ch = (uint16_t)(d->p[i].c_conn | d->p[i].c_enable << 1 | d->p[i].c_over << 3 | d->p[i].c_reset << 4);
        const uint8_t r[4] = { (uint8_t)st, (uint8_t)(st >> 8), (uint8_t)ch, (uint8_t)(ch >> 8) };
        reply(d, r, 4);
    } else if (s[0] == 0x23 && s[1] == 3) {
        if (f == 8) { d->p[i].power = true; see(d, i); if (d->p[i].shorted) md_over_current(d, i, true); }
        else if (f == 4) { if (d->p[i].conn) { d->p[i].enable = false; d->p[i].reset_until = fake_now() + 12; } }
        else d->stalled = true;
    } else if (s[0] == 0x23 && s[1] == 1) {
        if (f == 1) d->p[i].enable = false;
        else if (f == 16) d->p[i].c_conn = false;
        else if (f == 17) d->p[i].c_enable = false;
        else if (f == 19) d->p[i].c_over = false;
        else if (f == 20) d->p[i].c_reset = false;
        else d->stalled = true;
    } else d->stalled = true;
}

void md_setup(mdev_t *d, const uint8_t s[8]) {
    memcpy(d->setup, s, 8);
    d->reply_n = d->reply_pos = d->got_n = 0;
    d->stalled = false;
    const int want = s[6] | s[7] << 8;
    if (s[0] == 0x80 && s[1] == 6 && s[3] == 1) {
        if (!d->addr) d->enumerations++;
        const uint8_t dd[18] = { 18, 1, 0, 2, d->kind == M_HUB ? 9 : 0, 0, 0, 64, (uint8_t)d->vid, (uint8_t)(d->vid >> 8), (uint8_t)d->pid, (uint8_t)(d->pid >> 8),
                                 (uint8_t)d->bcd, (uint8_t)(d->bcd >> 8), 0, 2, d->serial[0] ? 3 : 0, d->kind == M_ADAPTER ? 2 : 1 };
        reply(d, dd, 18);
    } else if (s[0] == 0x80 && s[1] == 6 && s[3] == 2) {
        int n = config_of(d, s[2], d->reply);
        if (n < 0) d->stalled = true; else d->reply_n = n;
    } else if (s[0] == 0x80 && s[1] == 6 && s[3] == 3) {
        static const uint8_t lang[4] = { 4, 3, 9, 4 };
        char mac[13];
        snprintf(mac, sizeof mac, "%.11s%c", d->serial, 'A');
        if (s[2] == 0) reply(d, lang, 4);
        else if (s[2] == 2) text(d, d->kind == M_ADAPTER ? "LAN adapter" : "HaLowRouter");
        else if (s[2] == 3) text(d, d->serial);
        else if (s[2] == 6) text(d, mac);
        else d->stalled = true;
    } else if (s[0] == 0 && s[1] == 5) d->new_addr = s[2];
    else if (s[0] == 0 && s[1] == 9) { d->config = s[2]; d->alt = 0; quiet(d, 0); }
    else if (s[0] == 1 && s[1] == 0x0B) { d->alt = s[2]; quiet(d, 3); }    // the network's endpoints: the console has no settings
    else if (s[0] == 2 && s[1] == 1) { mep_t *e = s[4] & 0x80 ? &d->in[s[4] & 15] : &d->out[s[4] & 15]; e->stall = e->toggle = false; e->stuck |= d->sticks && e->n; }
    else if (d->kind == M_HUB) hub_request(d, s);
    else if (s[0] == 0xA1 && s[1] == 0x80) {
        const uint8_t p[28] = { 28,0,1,0, 0x80,0x0C,0,0, 4,0,0,0,4,0,0,0, 0x80,0x0C,0,0, 4,0,0,0,4,0,6,0 };
        assert(d->alt == 0);
        reply(d, p, 28);
    } else if (s[0] == 0x21 && s[1] == 0x22) { assert(d->kind == M_BOARD && (s[2] == 0 || s[2] == 3)); d->dtr = s[2]; }
    else if (s[0] == 0x21 && s[1] == 0x20) assert(d->kind == M_BOARD);
    else if (s[0] == 0x21 && s[1] == 0x43) d->filter = s[2];
    else d->stalled = true;
    if (d->reply_n > want) d->reply_n = want;
}

static bool hangs(const mdev_t *d) { return d->hang || d->hang_req == d->setup[1]; }

// ---------------------------------------------------------------- packets

int md_in(mdev_t *d, int ep, uint8_t *buf, int mps, bool *toggle) {
    if (!ep) {
        if (hangs(d)) return M_NAK;
        if (d->stalled) return M_STALL;
        if (!(d->setup[0] & 0x80)) return 0;        // the status of a request without an answer
        int n = d->reply_n - d->reply_pos;
        if (n > mps) n = mps;
        memcpy(buf, d->reply + d->reply_pos, (size_t)n);
        return n;
    }
    mep_t *e = &d->in[ep];
    if (e->errors > 0) { e->errors--; return M_ERROR; }
    if (e->stall) return M_STALL;
    if (e->mute || e->stuck || !d->config) return M_NAK;
    *toggle = e->toggle;
    if (d->kind == M_HUB) {
        uint8_t b = d->change;
        for (int i = 1; i <= d->ports; i++) if (d->p[i].c_conn || d->p[i].c_enable || d->p[i].c_reset || d->p[i].c_over) b |= (uint8_t)(1 << i);
        if (!b) return M_NAK;
        buf[0] = b;
        return 1;
    }
    if (!e->n || (ep == 4 && d->alt != 1)) return M_NAK;
    size_t n = e->len[0] - e->pos;
    if (n > (size_t)mps) n = (size_t)mps;
    memcpy(buf, e->msg[0] + e->pos, n);
    return (int)n;
}

void md_ack(mdev_t *d, int ep) {
    if (!ep) {
        if (d->setup[0] & 0x80) { int n = d->reply_n - d->reply_pos; d->reply_pos += n > 64 ? 64 : n; }
        else if (d->new_addr) { d->addr = d->new_addr; d->new_addr = 0; }
        return;
    }
    mep_t *e = &d->in[ep];
    e->toggle = !e->toggle;
    if (d->kind == M_HUB) return;
    size_t left = e->len[0] - e->pos;
    e->pos += left > 64 ? 64 : left;
    if (left >= 64 && e->pos == e->len[0]) return;      // an empty packet follows
    if (e->pos < e->len[0]) return;
    e->pos = 0;
    e->n--;
    for (int i = 0; i < e->n; i++) { memcpy(e->msg[i], e->msg[i + 1], e->len[i + 1]); e->len[i] = e->len[i + 1]; }
}

void md_queue(mdev_t *d, int ep, const void *data, size_t n) {
    mep_t *e = &d->in[ep];
    if (e->n == 8 || !d->config) return;
    assert(n <= sizeof *e->msg);
    memcpy(e->msg[e->n], data, n);
    e->len[e->n++] = n;
}

extern void test_block(mdev_t *d, const uint8_t *data, size_t n);       // a transfer to the network is complete
int md_out(mdev_t *d, int ep, bool toggle, const uint8_t *buf, int n) {
    if (!ep) {
        if (hangs(d)) return M_NAK;
        if (d->stalled) return M_STALL;
        return n;
    }
    mep_t *e = &d->out[ep];
    if (e->errors > 0) { e->errors--; return M_ERROR; }
    if (e->stall) return M_STALL;
    if (e->mute || !d->config) return M_NAK;
    if (toggle != e->toggle) { model.lost_tokens++; return n; }     // acknowledged and thrown away: it looks like one that came twice
    e->toggle = !e->toggle;
    if (ep == 2) {
        assert(d->con_n + (size_t)n < sizeof d->con);
        memcpy(d->con + d->con_n, buf, (size_t)n);
        d->con_n += (size_t)n;
        return n;
    }
    assert(ep == 4 && d->alt == 1);
    static uint8_t whole[DEVS][8192];
    int s = 0;
    while (all[s] != d) s++;
    if (!e->pos && !n) return n;
    if (n) memcpy(whole[s] + e->pos, buf, (size_t)n);
    e->pos += (size_t)n;
    if (n == 64 && !(d->kind == M_BOARD && e->pos == 3200)) return n;
    test_block(d, whole[s], e->pos);
    e->pos = 0;
    return n;
}

void md_ms(void) {
    for (int k = 0; k < DEVS; k++) {
        mdev_t *d = all[k];
        if (!d || d->kind != M_HUB || !d->plugged) continue;
        for (int i = 1; i <= d->ports; i++) {
            if (!d->p[i].reset_until || (int32_t)(fake_now() - d->p[i].reset_until) < 0) continue;
            d->p[i].reset_until = 0;
            d->p[i].c_reset = true;
            if (!d->p[i].d) continue;
            d->p[i].enable = true;
            md_reset(d->p[i].d, d->is_high);
        }
    }
}
