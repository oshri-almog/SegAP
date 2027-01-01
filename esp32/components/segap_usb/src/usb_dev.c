// The devices on the USB port: one client of the USB library for the console and the network of a board.
//
// Everything about a device happens in the task sg_usb, the transfers' callbacks included (they run inside
// usb_host_client_handle_events), so its state needs no lock. Callbacks only note things down and send the transfer again;
// what has to wait for an answer is done by the main loop, which goes on serving events meanwhile (control(), pump()).
//
// What goes wrong is repaired in this order: the endpoint (halt and data toggle cleared), the network function (alternate
// setting 0 and back), the port (off, all freed, on: port_cycle.h). A device is closed only after it is gone and all its
// transfers have come back: the library asserts otherwise, and requests have no timeout of their own.
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_intr_alloc.h"
#include "esp_mac.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/task.h"
#include "board_rules.h"
#include "ncm.h"
#include "port_cycle.h"
#include "usb/usb_host.h"
#include "usb_desc.h"
#include "usb_int.h"

#define VID_ESPRESSIF 0x303A
#define PID_BOARD     0x4071    // HaLowRouter with USB networking on
#define PID_JTAG      0x1001    // the chip's own port: the board starts, its networking is off, or it isn't a board at all

#define SLOTS        SEGAP_USB_BOARDS
#define REQUEST_MS   5000       // a request that takes longer hangs
#define SEND_MS      5000       // the same for data to the device
#define SETTLE_MS    300        // after an error: often the device is just going away
#define BLOCK_MAX    4096       // network blocks, either direction
#define CON_BLOCK    512
#define MAX_BAD      20         // damaged blocks in a row before the network starts over

typedef struct udev udev_t;
typedef struct {
    udev_t *d;
    uint8_t ep, itf;
    uint16_t mps;
    int n, flying;
    usb_transfer_t *t[3];
    bool busy[3];               // OUT only
    uint32_t sent_ms[3];
    bool on;                    // false: transfers that come back are not sent again
    bool failed;
    uint32_t failed_ms;
} pipe_t;
enum { CON_IN, CON_OUT, NET_IN, NET_OUT, NOTIF, PIPES };

struct udev {
    bool used;
    uint32_t id;
    uint8_t addr;
    usb_device_handle_t h;
    usb_dev_info_t info;
    usb_board_itf_t itf;
    bool ready;                 // set up as far as it goes
    bool announced;             // usb_boards.c knows it
    bool gone;                  // unplugged or switched off: to be closed
    bool dead;                  // hangs: only switching the port off helps
    bool closing;
    uint32_t closing_ms;
    int requests;               // control transfers under way
    int fails;                  // within a minute
    uint32_t first_fail_ms;
    uint32_t claimed;           // interfaces, as bits
    pipe_t p[PIPES];
    // console
    char *say;
    size_t say_len, say_pos;
    // network
    bool net_on, net_ran;
    int nif;
    uint32_t net_retry_ms;      // not before; 0 = at once
    uint8_t mac[6];
    ncm_params_t np;
    ncm_tx_t tx;
    usb_frame_t *held;          // didn't fit into the last block
    int bad;
};

static udev_t devs[SLOTS];
static usb_host_client_handle_t client;
static port_cycle_t port;
static uint8_t new_addr[8];
static int new_n;
static uint8_t hubs[8];
static bool hub_there, other_there;
static char other_text[80];
static atomic_bool all_free;
usb_counters_t usb_count;

// What other tasks ask for, by slot
static struct { atomic_uint id; atomic_int nif; atomic_bool restart; char *say; size_t say_len; bool saying; } ask[SLOTS];
static portMUX_TYPE ask_lock = portMUX_INITIALIZER_UNLOCKED;
static char problem[160];

uint32_t usb_ms(void) { return (uint32_t)(esp_timer_get_time() / 1000); }
void usb_wipe(void *p, size_t n) { volatile uint8_t *b = p; while (n--) *b++ = 0; }
void usb_dev_wake(void) { if (client) usb_host_client_unblock(client); }

static void w16(uint8_t *p, uint32_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static void pump(uint32_t ms) { usb_host_client_handle_events(client, pdMS_TO_TICKS(ms)); }

// ---------------------------------------------------------------- requests on endpoint 0

typedef struct { udev_t *d; bool done, left; } request_t;
enum { REQ_FAILED = -1, REQ_GONE = -2 };

static void on_request(usb_transfer_t *t) {
    request_t *r = t->context;
    r->d->requests--;
    if (!r->left) { r->done = true; return; }
    usb_host_transfer_free(t);      // nobody waits for it any more
    free(r);
}

// The number of data bytes, or REQ_... Only from the main loop, never from a callback.
static int control(udev_t *d, uint8_t type, uint8_t req, uint16_t value, uint16_t index, uint8_t *data, uint16_t len) {
    if (d->gone || d->dead) return REQ_GONE;
    bool in = type & 0x80;
    uint16_t room = in ? (uint16_t)((len + 63) & ~63) : len;    // IN: whole packets, but only len is asked for
    usb_transfer_t *t = NULL;
    request_t *r = calloc(1, sizeof *r);
    if (!r || usb_host_transfer_alloc(8 + room, 0, &t) != ESP_OK) { free(r); return REQ_FAILED; }
    uint8_t *b = t->data_buffer;
    b[0] = type; b[1] = req;
    w16(b + 2, value); w16(b + 4, index); w16(b + 6, len);
    if (!in && len) memcpy(b + 8, data, len);
    r->d = d;
    t->device_handle = d->h;
    t->bEndpointAddress = 0;
    t->callback = on_request;
    t->context = r;
    t->num_bytes = 8 + room;
    d->requests++;
    if (usb_host_transfer_submit_control(client, t) != ESP_OK) {
        d->requests--;
        usb_host_transfer_free(t);
        free(r);
        return REQ_FAILED;
    }
    for (uint32_t t0 = usb_ms(); !r->done && usb_ms() - t0 < REQUEST_MS;) pump(50);
    if (!r->done) {
        segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "a request (%02x %02x) got no answer: the device hangs", type, req);
        r->left = true;             // the callback frees both
        d->dead = true;
        return REQ_GONE;
    }
    int got = t->status == USB_TRANSFER_STATUS_COMPLETED ? t->actual_num_bytes - 8 : REQ_FAILED;
    if (got > len) got = len;
    if (in && got > 0) memcpy(data, b + 8, (size_t)got);
    if (got < REQ_FAILED) got = 0;
    usb_host_transfer_free(t);
    free(r);
    return d->gone ? REQ_GONE : got;
}

static int set_interface(udev_t *d, uint8_t itf, uint8_t alt) { return control(d, 0x01, 0x0B, alt, itf, NULL, 0); }

// ---------------------------------------------------------------- transfers

static void failed(pipe_t *p) {
    if (p->failed || !p->on) return;
    p->failed = true;
    p->failed_ms = usb_ms();
}

static void submit(pipe_t *p, usb_transfer_t *t) {
    if (usb_host_transfer_submit(t) == ESP_OK) p->flying++;
    else failed(p);
}

static void console_in(udev_t *d, usb_transfer_t *t);
static void net_in(udev_t *d, usb_transfer_t *t);
static void notified(udev_t *d, usb_transfer_t *t);
static void console_pump(udev_t *d);
static void net_pump(udev_t *d);

static void on_transfer(usb_transfer_t *t) {
    pipe_t *p = t->context;
    udev_t *d = p->d;
    int kind = (int)(p - d->p);
    p->flying--;
    for (int i = 0; i < p->n; i++) if (p->t[i] == t) p->busy[i] = false;
    if (kind == CON_OUT) usb_wipe(t->data_buffer, (size_t)t->num_bytes);    // may have held a password
    if (!p->on || d->gone) return;
    if (t->status != USB_TRANSFER_STATUS_COMPLETED) { failed(p); return; }
    switch (kind) {
    case CON_IN: console_in(d, t); break;
    case NET_IN: net_in(d, t); break;
    case NOTIF: notified(d, t); break;
    default: break;
    }
    if (kind == CON_OUT) { console_pump(d); return; }
    if (kind != NET_OUT) submit(p, t);
    if (kind != CON_IN) net_pump(d);        // also after receiving: a busy receiver must not hold up sending
}

static bool pipe_make(udev_t *d, int kind, uint8_t itf, uint8_t ep, uint16_t mps, int n, size_t size) {
    pipe_t *p = &d->p[kind];
    if (p->n) return true;          // from the time before; the sizes don't change
    *p = (pipe_t){ .d = d, .ep = ep, .itf = itf, .mps = mps };
    for (int i = 0; i < n; i++) {
        if (usb_host_transfer_alloc(size, 0, &p->t[i]) != ESP_OK) {
            while (i-- > 0) { usb_host_transfer_free(p->t[i]); p->t[i] = NULL; }
            return false;
        }
        usb_transfer_t *t = p->t[i];
        t->device_handle = d->h;
        t->bEndpointAddress = ep;
        t->callback = on_transfer;
        t->context = p;
        t->num_bytes = (int)size;
    }
    p->n = n;
    return true;
}

static void pipe_on(pipe_t *p) {
    if (!p->n) return;
    p->on = true;
    p->failed = false;
    if (p->ep & 0x80) for (int i = 0; i < p->n; i++) submit(p, p->t[i]);
}

static void pipe_stop(pipe_t *p) {
    p->on = false;
    if (!p->n || !p->flying) return;
    usb_host_endpoint_halt(p->d->h, p->ep);
    usb_host_endpoint_flush(p->d->h, p->ep);
}

static bool pipe_quiet(pipe_t *p) {     // waits for the stopped transfers to come back
    for (uint32_t t0 = usb_ms(); p->flying && usb_ms() - t0 < 1000;) pump(20);
    if (p->flying && !p->d->gone) p->d->dead = true;
    return !p->flying && !p->d->gone;
}

// Both sides start with DATA0 again: CLEAR_FEATURE(ENDPOINT_HALT) does it in the device, the rest in our controller. A
// device may refuse the request for an endpoint that isn't halted; that is no reason to stop.
static bool pipe_clear(pipe_t *p) {
    if (!p->ep || !p->n) return true;
    if (control(p->d, 0x02, 0x01, 0, p->ep, NULL, 0) == REQ_GONE) return false;
    return usb_host_endpoint_halt(p->d->h, p->ep) == ESP_OK && usb_host_endpoint_reset_data_toggle(p->d->h, p->ep) == ESP_OK &&
           usb_host_endpoint_clear(p->d->h, p->ep) == ESP_OK;
}

static bool claim(udev_t *d, uint8_t itf, uint8_t alt) {
    if (itf < 32 && (d->claimed & (1u << itf))) return true;
    if (itf >= 32 || usb_host_interface_claim(client, d->h, itf, alt) != ESP_OK) return false;
    d->claimed |= 1u << itf;
    return true;
}

// The fourth fault within a minute: nothing short of switching the port off helped.
static void count_fault(udev_t *d) {
    uint32_t now = usb_ms();
    if (!d->fails || now - d->first_fail_ms > 60000) { d->fails = 0; d->first_fail_ms = now; }
    usb_count.repairs++;
    if (++d->fails >= 4) d->dead = true;
}

// ---------------------------------------------------------------- console

static void console_in(udev_t *d, usb_transfer_t *t) {
    if (t->actual_num_bytes > 0) board_printed(d->id, t->data_buffer, (size_t)t->actual_num_bytes);
}

static void say_end(udev_t *d) {
    if (!d->say) return;        // one that was not taken over yet stays, and so does its mark
    usb_wipe(d->say, d->say_len);
    free(d->say);
    d->say = NULL;
    taskENTER_CRITICAL(&ask_lock);
    ask[d - devs].saying = false;
    taskEXIT_CRITICAL(&ask_lock);
}

static void console_pump(udev_t *d) {
    pipe_t *p = &d->p[CON_OUT];
    if (d->say && d->say_pos == d->say_len && !p->flying) say_end(d);
    if (!d->say) {
        int s = (int)(d - devs);
        taskENTER_CRITICAL(&ask_lock);
        d->say = ask[s].say;
        d->say_len = ask[s].say_len;
        ask[s].say = NULL;
        taskEXIT_CRITICAL(&ask_lock);
        d->say_pos = 0;
    }
    if (!d->say || p->busy[0] || p->failed) return;
    if (!p->on) { say_end(d); return; }
    size_t n = d->say_len - d->say_pos;
    if (n == 0) return;
    if (n > CON_BLOCK) n = CON_BLOCK;
    memcpy(p->t[0]->data_buffer, d->say + d->say_pos, n);
    d->say_pos += n;
    p->t[0]->num_bytes = (int)n;
    p->busy[0] = true;
    p->sent_ms[0] = usb_ms();
    submit(p, p->t[0]);
    if (p->failed) p->busy[0] = false;
}

static bool console_begin(udev_t *d) {
    const usb_board_itf_t *i = &d->itf;
    if (!claim(d, i->con_ctrl, 0) || !claim(d, i->con_data, 0)) return false;
    size_t in = CON_BLOCK / i->con_in_mps * i->con_in_mps;
    if (!in) in = i->con_in_mps;
    if (!pipe_make(d, CON_IN, i->con_data, i->con_in, i->con_in_mps, 2, in) || !pipe_make(d, CON_OUT, i->con_data, i->con_out, i->con_out_mps, 1, CON_BLOCK)) return false;
    if (d->info.pid == PID_BOARD) {
        // Never 1200 baud, and DTR and RTS only together: anything else restarts the board into flashing mode. On the chip's
        // own port (303a:1001) RTS is wired to the reset, so nothing of this is sent there.
        uint8_t coding[7] = { 0x00, 0xC2, 0x01, 0x00, 0, 0, 8 };        // 115200 8N1
        if (control(d, 0x21, 0x20, 0, i->con_ctrl, coding, 7) == REQ_GONE || control(d, 0x21, 0x22, 3, i->con_ctrl, NULL, 0) == REQ_GONE) return false;
    }
    pipe_on(&d->p[CON_IN]);
    pipe_on(&d->p[CON_OUT]);
    return true;
}

static void console_repair(udev_t *d) {
    segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: the console's transfers failed, clearing them", d->info.serial);
    count_fault(d);
    for (int k = CON_IN; k <= CON_OUT && !d->dead; k++) {
        pipe_t *p = &d->p[k];
        if (!p->failed) continue;
        if (k == CON_OUT) say_end(d);
        pipe_stop(p);
        if (!pipe_quiet(p)) return;
        p->busy[0] = false;
        if (pipe_clear(p)) pipe_on(p);
        else if (!d->gone) d->dead = true;
    }
}

// ---------------------------------------------------------------- network

static void got_frame(void *arg, const uint8_t *frame, size_t n) { usb_nif_deliver(((udev_t *)arg)->nif, frame, n); }

static void net_in(udev_t *d, usb_transfer_t *t) {
    if (ncm_parse(t->data_buffer, (size_t)t->actual_num_bytes, got_frame, d) >= 0) { d->bad = 0; return; }
    usb_count.rx_bad++;             // normal once after a restart of the link: the rest of an old block
    if (++d->bad >= MAX_BAD) failed(&d->p[NET_IN]);
}

static void net_link(udev_t *d, bool up) {
    if (up) usb_nif_up(d->nif, d->mac);
    else usb_nif_down(d->nif);
    board_net(d->id, up, up ? NULL : "The board says its USB network is down");
}

static void notified(udev_t *d, usb_transfer_t *t) {
    const uint8_t *b = t->data_buffer;
    if (t->actual_num_bytes >= 8 && b[0] == 0xA1 && b[1] == 0x00) net_link(d, b[2] | b[3]);     // NETWORK_CONNECTION
}

static void net_pump(udev_t *d) {
    pipe_t *p = &d->p[NET_OUT];
    for (int i = 0; d->net_on && p->on && !p->failed && i < p->n; i++) {
        if (p->busy[i]) continue;
        usb_frame_t *f;
        d->tx.buf = p->t[i]->data_buffer;
        ncm_tx_begin(&d->tx);
        while ((f = d->held ? d->held : usb_nif_take(d->nif))) {
            d->held = NULL;
            if (!ncm_tx_add(&d->tx, f->data, f->len) && d->tx.n) { d->held = f; break; }
            free(f);
        }
        int frames = d->tx.n;
        size_t n = ncm_tx_finish(&d->tx, p->mps, d->np.out_max);
        if (!n) return;
        p->t[i]->num_bytes = (int)n;
        p->busy[i] = true;
        p->sent_ms[i] = usb_ms();
        submit(p, p->t[i]);
        if (p->failed) p->busy[i] = false;
        else usb_count.tx += (uint32_t)frames;
    }
}

static void net_stop(udev_t *d) {
    if (!d->net_on) return;
    d->net_on = false;
    usb_nif_down(d->nif);
    for (int k = NET_IN; k <= NOTIF; k++) pipe_stop(&d->p[k]);
    for (int k = NET_IN; k <= NOTIF; k++) pipe_quiet(&d->p[k]);
    memset(d->p[NET_OUT].busy, 0, sizeof d->p[NET_OUT].busy);
    free(d->held);
    d->held = NULL;
    // Left in its active setting, the board would find its frames not taken and leave the bus by itself
    set_interface(d, d->itf.net_data, 0);
    d->nif = -1;
}

static bool mac_read(udev_t *d, uint8_t mac[6]) {
    uint8_t s[64];
    int n = d->itf.mac_string ? control(d, 0x80, 0x06, (uint16_t)(0x0300 | d->itf.mac_string), 0x0409, s, sizeof s) : -1;
    if (n < 26 || s[0] < 26) return false;
    char text[13], serial[13];
    for (int i = 0; i < 12; i++) text[i] = s[3 + 2 * i] ? '?' : (char)s[2 + 2 * i];
    text[12] = 0;
    if (!board_serial(text, serial)) return false;
    for (int i = 0; i < 6; i++) {
        char two[3] = { serial[2 * i], serial[2 * i + 1], 0 };
        mac[i] = (uint8_t)strtoul(two, NULL, 16);
    }
    return !(mac[0] & 1) && strcmp(serial, "000000000000") != 0;
}

static bool net_sizes(udev_t *d) {       // what the adapter sends and takes
    uint8_t c = d->itf.net_ctrl, b[28];
    if (control(d, 0xA1, 0x80, 0, c, b, 28) < 28 || !ncm_params(b, 28, &d->np)) return false;
    if (d->np.in_max > BLOCK_MAX) {
        uint8_t size[4] = { BLOCK_MAX & 255, BLOCK_MAX >> 8, 0, 0 };
        if (control(d, 0x21, 0x86, 0, c, size, 4) >= 0) d->np.in_max = BLOCK_MAX;
    }
    return d->np.in_max <= 16384;       // more doesn't fit into our internal memory
}

static const char *net_open(udev_t *d) {     // NULL = done, else the reason
    const usb_board_itf_t *i = &d->itf;
    if (!claim(d, i->net_ctrl, 0) || !claim(d, i->net_data, i->net_alt)) return "The USB port can't take this device's network interface";
    // Sizes may only be set while no data flows: alternate setting 0. An adapter that has no other setting may refuse this.
    if (set_interface(d, i->net_data, 0) == REQ_GONE) return "The device doesn't answer";
    if (!net_sizes(d)) return "The network adapter doesn't tell its block sizes";
    if (!d->mac[0] && !d->mac[5] && !mac_read(d, d->mac)) { esp_read_mac(d->mac, ESP_MAC_ETH); d->mac[0] |= 2; }
    size_t in = (d->np.in_max + i->net_in_mps - 1) / i->net_in_mps * i->net_in_mps;
    size_t out = d->np.out_max < BLOCK_MAX ? d->np.out_max : BLOCK_MAX;
    // A block that fills our buffer but not the adapter's must not end on a full packet: the adapter would wait for more
    size_t cap = out < d->np.out_max && out % i->net_out_mps == 0 ? out - 1 : out;
    if (!pipe_make(d, NET_IN, i->net_data, i->net_in, i->net_in_mps, in > BLOCK_MAX ? 2 : 3, in) ||
        !pipe_make(d, NET_OUT, i->net_data, i->net_out, i->net_out_mps, 2, out) ||
        (i->net_notif && !pipe_make(d, NOTIF, i->net_ctrl, i->net_notif, i->net_notif_mps, 1, i->net_notif_mps))) return "Not enough memory for the USB network";
    uint16_t seq = d->tx.seq;
    if (!ncm_tx_init(&d->tx, d->p[NET_OUT].t[0]->data_buffer, cap, &d->np)) return "The network adapter's blocks are too small";
    d->tx.seq = seq;
    if (control(d, 0x21, 0x43, 0x000E, i->net_ctrl, NULL, 0) == REQ_GONE) return "The device doesn't answer";  // own, broadcast, multicast; optional
    if (d->net_ran) for (int k = NET_IN; k <= NOTIF; k++) if (!pipe_clear(&d->p[k])) return "The USB transfers can't be cleared";
    if (set_interface(d, i->net_data, i->net_alt) < 0) return "The network adapter can't be switched on";
    return NULL;
}

static void net_begin(udev_t *d, int nif) {
    for (int s = 0; s < SLOTS; s++)     // the interface goes from one board to another: only after that one let go
        if (&devs[s] != d && devs[s].used && devs[s].net_on && devs[s].nif == nif) { d->net_retry_ms = (usb_ms() + 200) | 1; return; }
    d->nif = nif;
    d->bad = 0;
    const char *why = net_open(d);
    if (d->gone) return;
    if (why) {
        segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: %s", d->info.serial, why);
        d->nif = -1;
        d->net_retry_ms = (usb_ms() + 3000) | 1;
        count_fault(d);
        board_net(d->id, false, why);
        return;
    }
    d->net_on = d->net_ran = true;
    for (int k = NET_IN; k <= NOTIF; k++) pipe_on(&d->p[k]);
    net_link(d, true);      // not every adapter reports its link; one that is down says so
}

static void net_run(udev_t *d) {
    int s = (int)(d - devs), want = atomic_load(&ask[s].nif);
    uint32_t now = usb_ms();
    bool bad = false;
    for (int k = NET_IN; k <= NOTIF; k++) bad |= d->p[k].failed && now - d->p[k].failed_ms >= SETTLE_MS;
    bool again = atomic_exchange(&ask[s].restart, false);
    if (d->net_on && (bad || again || want != d->nif)) {
        if (bad) {
            segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: the network's transfers failed, starting the link over", d->info.serial);
            count_fault(d);
        }
        net_stop(d);
        board_net(d->id, false, NULL);
        d->net_retry_ms = 0;
    }
    if (d->net_on || d->gone || d->dead || want < 0) return;
    if (d->net_retry_ms && (int32_t)(now - d->net_retry_ms) < 0) return;
    d->net_retry_ms = 0;
    net_begin(d, want);
}

// ---------------------------------------------------------------- devices

static void ascii(const usb_str_desc_t *s, char *out, size_t size) {
    size_t n = 0;
    for (int i = 0; s && i < (s->bLength - 2) / 2 && n + 1 < size; i++) out[n++] = s->wData[i] >= 0x20 && s->wData[i] < 0x7F ? (char)s->wData[i] : '?';
    out[n] = 0;
}

static udev_t *dev_new(uint8_t addr, usb_device_handle_t h) {
    static uint32_t count;
    for (int s = 0; s < SLOTS; s++) {
        udev_t *d = &devs[s];
        if (d->used) continue;
        memset(d, 0, sizeof *d);
        d->used = true;
        d->addr = addr;
        d->h = h;
        d->nif = -1;
        d->id = ++count * SLOTS + (uint32_t)s;
        atomic_store(&ask[s].nif, -1);
        atomic_store(&ask[s].restart, false);
        atomic_store(&ask[s].id, d->id);
        return d;
    }
    return NULL;
}

static bool dev_known(uint8_t addr) {
    for (int s = 0; s < SLOTS; s++) if (devs[s].used && !devs[s].gone && devs[s].addr == addr) return true;
    for (size_t i = 0; i < sizeof hubs; i++) if (hubs[i] == addr) return true;
    return false;
}

// Another ESP32 as a serial port looks like a starting board, so it is only told apart by its silence (usb_boards.c).
static void dev_identify(udev_t *d, const usb_device_desc_t *dd, const usb_config_desc_t *cd, const usb_device_info_t *in) {
    d->info.vid = dd->idVendor;
    d->info.pid = dd->idProduct;
    bool halow = dd->idVendor == VID_ESPRESSIF && (dd->idProduct == PID_BOARD || dd->idProduct == PID_JTAG);
    d->info.kind = halow ? USB_IS_BOARD : d->itf.net ? USB_IS_ADAPTER : USB_IS_OTHER;
    usb_board_find((const uint8_t *)cd, cd->wTotalLength, &d->itf);
    d->info.net = d->itf.net;
    d->info.console = d->itf.console && halow;
    char serial[40];
    ascii(in->str_desc_product, d->info.product, sizeof d->info.product);
    ascii(in->str_desc_serial_num, serial, sizeof serial);
    if (halow) board_serial(serial, d->info.serial);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "plugged in: %04x:%04x \"%s\" %s, %s speed", d->info.vid, d->info.pid, d->info.product, d->info.serial,
              in->speed == USB_SPEED_HIGH ? "high" : "full");
}

static void dev_open(uint8_t addr) {
    if (!addr || dev_known(addr)) return;
    usb_device_handle_t h;
    if (usb_host_device_open(client, addr, &h) != ESP_OK) return;     // looked at again in a second
    const usb_device_desc_t *dd = NULL;
    const usb_config_desc_t *cd = NULL;
    usb_device_info_t in;
    usb_host_get_device_descriptor(h, &dd);
    usb_host_get_active_config_descriptor(h, &cd);
    bool ok = dd && cd && usb_host_device_info(h, &in) == ESP_OK;
    if (ok && dd->bDeviceClass == 9) {              // the library runs hubs by itself
        usb_host_device_close(client, h);
        for (size_t i = 0; i < sizeof hubs; i++) if (!hubs[i]) { hubs[i] = addr; break; }
        return;
    }
    udev_t *d = ok ? dev_new(addr, h) : NULL;
    if (!d) {
        if (ok) segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "too many USB devices: at most %d", SLOTS);
        usb_host_device_close(client, h);
        return;
    }
    dev_identify(d, dd, cd, &in);
    if (d->info.net && !d->info.serial[0] && mac_read(d, d->mac))
        snprintf(d->info.serial, sizeof d->info.serial, "%02X%02X%02X%02X%02X%02X", d->mac[0], d->mac[1], d->mac[2], d->mac[3], d->mac[4], d->mac[5]);
    if (d->gone || d->dead) return;
    if (!d->info.serial[0] || (!d->info.net && !d->info.console)) {     // kept open: that way its end is reported
        snprintf(other_text, sizeof other_text, "%04x:%04x", d->info.vid, d->info.pid);
        return;
    }
    d->announced = true;
    board_attached(d->id, &d->info);
    if (d->info.console && !console_begin(d) && !d->gone) {
        segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: the console doesn't start", d->info.serial);
        d->dead = true;     // tried again after a port cycle, at growing intervals
    }
    d->ready = true;
}

// One step of closing a device that is gone. It stays until every transfer has come back.
static void dev_close(udev_t *d) {
    int s = (int)(d - devs);
    if (!d->closing) {
        d->closing = true;
        d->closing_ms = usb_ms();
        taskENTER_CRITICAL(&ask_lock);
        atomic_store(&ask[s].id, 0);        // from here on usb_dev_say() refuses
        taskEXIT_CRITICAL(&ask_lock);
        d->net_on = false;
        if (d->nif >= 0) usb_nif_down(d->nif);
        for (int k = 0; k < PIPES; k++) pipe_stop(&d->p[k]);
        if (d->announced) board_detached(d->id);
        segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "gone: %04x:%04x %s", d->info.vid, d->info.pid, d->info.serial);
    }
    int left = d->requests;
    for (int k = 0; k < PIPES; k++) left += d->p[k].flying;
    if (left) {
        if (usb_ms() - d->closing_ms > 5000) {
            d->closing_ms = usb_ms();
            segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "still waiting for %d transfers of a device that is gone", left);
        }
        return;
    }
    for (uint8_t i = 0; i < 32; i++)
        if ((d->claimed & (1u << i)) && usb_host_interface_release(client, d->h, i) == ESP_OK) d->claimed &= ~(1u << i);
    if (d->claimed || usb_host_device_close(client, d->h) != ESP_OK) return;    // again in the next round
    for (int k = 0; k < PIPES; k++) for (int i = 0; i < d->p[k].n; i++) usb_host_transfer_free(d->p[k].t[i]);
    free(d->held);
    console_pump(d);        // takes over a text that waits, so that it is wiped
    say_end(d);
    d->used = false;
}

static void dev_run(udev_t *d) {
    if (d->gone) { dev_close(d); return; }
    if (d->dead || !d->ready) return;
    uint32_t now = usb_ms();
    for (int k = CON_OUT; k <= NET_OUT; k += NET_OUT - CON_OUT) {
        pipe_t *p = &d->p[k];
        for (int i = 0; i < p->n; i++) if (p->busy[i] && now - p->sent_ms[i] > SEND_MS) failed(p);
    }
    for (int k = CON_IN; k <= CON_OUT; k++) if (d->p[k].failed && now - d->p[k].failed_ms >= SETTLE_MS) { console_repair(d); break; }
    if (d->info.net && !d->dead && !d->gone) net_run(d);
    if (d->dead || d->gone) return;
    if (d->info.console) console_pump(d);
    net_pump(d);
}

// ---------------------------------------------------------------- the port

static void on_client(const usb_host_client_event_msg_t *m, void *arg) {
    if (m->event == USB_HOST_CLIENT_EVENT_NEW_DEV) {
        if (new_n < (int)sizeof new_addr) new_addr[new_n++] = m->new_dev.address;
    } else if (m->event == USB_HOST_CLIENT_EVENT_DEV_GONE) {
        for (int s = 0; s < SLOTS; s++) if (devs[s].used && devs[s].h == m->dev_gone.dev_hdl) devs[s].gone = true;
    }
}

// Once a second: devices whose message got lost, and hubs that were unplugged. Returns the number of working devices.
static int look_around(void) {
    static uint32_t last;
    static uint8_t seen[8];
    static int count;
    uint8_t list[16];
    int n = 0;
    usb_host_device_addr_list_fill(sizeof list, list, &n);
    if (usb_ms() - last < 1000 && n == count) return n;
    last = usb_ms();
    count = n;
    hub_there = false;
    for (size_t i = 0; i < sizeof hubs; i++) {
        if (hubs[i] && !memchr(list, hubs[i], (size_t)n)) hubs[i] = 0;
        hub_there |= hubs[i] != 0;
    }
    uint8_t now_seen[sizeof seen] = { 0 };
    int k = 0;
    for (int i = 0; i < n; i++) {
        if (dev_known(list[i])) continue;
        if (memchr(seen, list[i], sizeof seen)) dev_open(list[i]);
        else if (k < (int)sizeof now_seen) now_seen[k++] = list[i];
    }
    memcpy(seen, now_seen, sizeof seen);
    return n;
}

static void tell_problem(void) {
    char t[sizeof problem] = "";
    bool board = false;
    other_there = false;
    for (int s = 0; s < SLOTS; s++) {
        if (!devs[s].used || devs[s].gone) continue;
        if (devs[s].announced) board = true;
        else other_there = true;
    }
    if (port.stuck) snprintf(t, sizeof t, "The USB port hangs: restart this board (SegAP)");
    else if (port.silent) snprintf(t, sizeof t, "A device on USB doesn't answer: unplug it for 5 seconds, or try another cable");
    else if (hub_there && !board) snprintf(t, sizeof t, "A USB hub is plugged in: a HaLow board doesn't work behind it, plug it in directly");
    else if (other_there && !board) snprintf(t, sizeof t, "The device on USB (%s) is neither a HaLow board nor a network adapter (CDC-NCM)", other_text);
    if (!strcmp(t, problem)) return;
    if (t[0]) segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s", t);
    taskENTER_CRITICAL(&ask_lock);
    strcpy(problem, t);
    taskEXIT_CRITICAL(&ask_lock);
    usb_boards_wake();
}

static void port_run(void) {
    usb_host_lib_info_t li = { 0 };
    usb_host_lib_info(&li);
    port_input_t in = { .devices = li.num_devices, .ready = look_around(), .all_free = atomic_exchange(&all_free, false) };
    for (int s = 0; s < SLOTS; s++) {
        const udev_t *d = &devs[s];
        if (!d->used) continue;
        in.opened++;
        in.wanted |= d->dead && !d->gone;
        in.good += !d->dead && !d->gone && (d->ready || !d->announced) && !d->fails;
    }
    switch (port_cycle_step(&port, &in, usb_ms())) {
    case PORT_SWITCH_OFF:
        usb_count.port_cycles++;
        segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "switching the USB port off and on (%d): %s", port.tries, in.wanted ? "a device hangs" : "a device doesn't answer");
        usb_host_lib_set_root_port_power(false);
        break;
    case PORT_SWITCH_ON:
        if (usb_host_lib_set_root_port_power(true) != ESP_OK) {
            usb_host_lib_set_root_port_power(false);
            port_cycle_failed(&port, usb_ms());
        }
        break;
    default: break;
    }
}

static void usb_task(void *arg) {
    int watch = segap_watch_add("sg_usb", SEGAP_WATCH_S);
    for (;;) {
        segap_alive(watch);
        pump(100);
        while (new_n) {
            uint8_t a = new_addr[0];
            memmove(new_addr, new_addr + 1, (size_t)--new_n);
            dev_open(a);
        }
        for (int s = 0; s < SLOTS; s++) if (devs[s].used) dev_run(&devs[s]);
        for (int s = 0; s < SLOTS; s++) {
            udev_t *d = &devs[s];
            if (d->used && d->fails && usb_ms() - d->first_fail_ms > 60000) d->fails = 0;
        }
        static uint32_t looked;
        if (usb_ms() - looked >= 100) { looked = usb_ms(); port_run(); tell_problem(); }
    }
}

static void host_task(void *arg) {
    for (;;) {
        uint32_t flags = 0;
        if (usb_host_lib_handle_events(portMAX_DELAY, &flags) != ESP_OK) vTaskDelay(pdMS_TO_TICKS(100));
        if (flags & USB_HOST_LIB_EVENT_FLAGS_ALL_FREE) { atomic_store(&all_free, true); usb_dev_wake(); }
    }
}

esp_err_t usb_dev_start(void) {
    const usb_host_config_t hc = { .intr_flags = ESP_INTR_FLAG_LEVEL1 };
    esp_err_t e = usb_host_install(&hc);
    if (e != ESP_OK) return e;
    const usb_host_client_config_t cc = { .max_num_event_msg = 8, .async = { .client_event_callback = on_client } };
    e = usb_host_client_register(&cc, &client);
    if (e != ESP_OK) return e;
    // Neither writes flash. The library's task may have its stack in PSRAM, the one that moves the data is kept fast.
    if (xTaskCreateWithCaps(host_task, "sg_usbhost", 4096, NULL, 11, NULL, MALLOC_CAP_SPIRAM) != pdPASS) return ESP_ERR_NO_MEM;
    return xTaskCreateWithCaps(usb_task, "sg_usb", 6144, NULL, 10, NULL, MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}

// ---------------------------------------------------------------- for other tasks

static int slot_of(uint32_t id) {
    int s = (int)(id % SLOTS);
    return id && atomic_load(&ask[s].id) == id ? s : -1;
}

void usb_dev_net(uint32_t id, int nif) {
    int s = slot_of(id);
    if (s >= 0 && atomic_exchange(&ask[s].nif, nif) != nif) usb_dev_wake();
}

void usb_dev_net_restart(uint32_t id) {
    int s = slot_of(id);
    if (s < 0) return;
    atomic_store(&ask[s].restart, true);
    usb_dev_wake();
}

esp_err_t usb_dev_say(uint32_t id, char *text, size_t n) {
    int s = slot_of(id);
    esp_err_t e = s < 0 ? ESP_ERR_NOT_FOUND : ESP_OK;
    if (e == ESP_OK) {
        taskENTER_CRITICAL(&ask_lock);
        if (atomic_load(&ask[s].id) != id) e = ESP_ERR_NOT_FOUND;
        else if (ask[s].saying) e = ESP_ERR_INVALID_STATE;
        else { ask[s].saying = true; ask[s].say = text; ask[s].say_len = n; }
        taskEXIT_CRITICAL(&ask_lock);
    }
    if (e == ESP_OK) { usb_dev_wake(); return ESP_OK; }
    usb_wipe(text, n);
    free(text);
    return e;
}

// stub: USBD
void usb_dev_replug(uint32_t id) { }

// stub: USBD. The console is always claimed
void usb_dev_console(uint32_t id, bool open) { if (open) board_console(id, true); }

// stub: USBD
int usb_dev_free_channels(int root) { return 0; }

bool usb_dev_problem(char *out, size_t size) {
    char t[sizeof problem];
    taskENTER_CRITICAL(&ask_lock);
    strcpy(t, problem);
    taskEXIT_CRITICAL(&ask_lock);
    strlcpy(out, t, size);
    return t[0] != 0;
}
