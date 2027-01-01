// The devices on both USB ports: one client of the USB library for the network and the console of HaLow boards, and for USB Ethernet
// adapters (DESIGN.md 5).
//
// Everything about a device happens in the task sg_usb, the transfers' callbacks included (they run inside
// usb_host_client_handle_events), so its state needs no lock. Callbacks only note things down and send the transfer again;
// what has to wait for an answer is done by the main loop, which goes on serving events meanwhile (control(), pump()). It does one such
// job per round and takes the devices in turn, so that one that hangs delays the others by one request at most.
//
// Channels are short (channels.h): only data interfaces are claimed, a console only for a conversation. A claim that finds none waits;
// that is not the device's fault.
//
// What goes wrong is repaired in this order: the endpoint (halt and data toggle cleared), the network function (alternate
// setting 0 and back), the device's place (usb_ext_replug: as if it were pulled out and put in again), its whole root port, when nothing
// else works there (port_cycle.h). A device is closed only after it is gone and all its transfers have come back: the library asserts
// otherwise, and requests have no timeout of their own.
#ifdef ESP_PLATFORM
#include "soc/usb_dwc_struct.h"
#include "esp_timer.h"
#endif
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "channels.h"
#include "ecm.h"
#include "esp_heap_caps.h"
#include "esp_intr_alloc.h"
#include "esp_mac.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/task.h"
#include "board_rules.h"
#include "ncm.h"
#include "nvs.h"
#include "port_cycle.h"
#include "usb/usb_ext.h"
#include "usb/usb_host.h"
#include "usb_desc.h"
#include "usb_int.h"

#define VID_ESPRESSIF 0x303A
#define PID_BOARD     0x4071    // HaLowRouter with USB networking on
#define PID_JTAG      0x1001    // the chip's own port: the board starts, its networking is off, or it isn't a board at all

#define SLOTS        SEGAP_USB_DEVICES
#define ROOTS        2          // the high-speed port, the main port
#define REQUEST_MS   2000       // a request that takes longer hangs
#define SEND_MS      5000       // the same for data to the device
#define SETTLE_MS    300        // after an error: often the device is just going away
#define BLOCK_MAX    4096       // network blocks, either direction
#define CON_BLOCK    512
#define CON_LINGER_MS 5000      // the console stays claimed that long after a conversation: often the next one follows
#define MAX_BAD      20         // damaged blocks in a row before the network starts over
#define ROOM_MS      250        // how often a device asks again for channels
#define ETH_QUEUE    32         // frames to an adapter
#define DESC_MAX     1016       // CONFIG_USB_HOST_CONTROL_TRANSFER_MAX_SIZE without the 8 bytes of the request

typedef struct udev udev_t;
typedef struct {
    udev_t *d;
    uint8_t ep, itf;
    uint16_t mps;
    int n, flying;
    usb_transfer_t *t[4];
    bool busy[4];               // OUT only
    uint32_t sent_ms[4];
    bool on;                    // false: transfers that come back are not sent again
    bool failed;
    int8_t why;                 // usb_transfer_status_t of the transfer that failed, or WHY_...
    uint32_t failed_ms;
} pipe_t;
enum { CON_IN, CON_OUT, NET_IN, NET_OUT, NOTIF, PIPES };
enum { WHY_REFUSED = USB_TRANSFER_STATUS_NO_DEVICE + 1, WHY_BAD, WHY_LATE };

struct udev {
    bool used;
    uint32_t id;
    uint8_t addr;
    usb_ext_place_t at;
    usb_device_handle_t h;
    usb_dev_info_t info;
    usb_board_itf_t itf;
    bool ready;                 // set up as far as it goes
    bool announced;             // usb_boards.c knows it
    bool no_place;              // or has no place for it: asked again every few seconds
    uint32_t place_ms;
    bool gone;                  // unplugged or switched off: to be closed
    bool dead;                  // hangs: only a replug helps
    bool replugged;             // that is under way
    uint32_t replug_ms;
    bool closing;
    uint32_t closing_ms;
    int requests;               // control transfers under way
    int fails;                  // within a minute
    uint32_t first_fail_ms;
    uint32_t claimed;           // interfaces, as bits
    bool waits;                 // for channels
    pipe_t p[PIPES];
    // console
    bool con_open, con_ran;     // con_ran: its endpoints have been used since the device was enumerated
    uint32_t con_idle_ms;       // since when nobody talks, 0 = somebody does
    uint32_t con_told;          // the request that was answered last
    uint32_t con_retry_ms;      // not before. Adapters, which have no console: the same for the cable's notices
    char *say;
    size_t say_len, say_pos;
    // network
    bool net_on, net_ran;
    int nif;                    // its interface; adapters: 0
    uint32_t net_retry_ms;      // not before; 0 = at once
    uint8_t mac[6];
    ncm_params_t np;
    ncm_tx_t tx;
    usb_frame_t *held;          // didn't fit into the last block
    int bad;
    cable_t cable;              // adapters only
    uint32_t cable_ms;          // until then it gets time to say whether its cable is in, 0 = no more
};

static udev_t devs[SLOTS];
static usb_host_client_handle_t client;
static int root_n = 1;
static replugs_t replugs;
static struct { root_cycle_t cycle; bool talked_of, starved; } roots[ROOTS];
static uint8_t new_addr[16];
static int new_n;
static struct { uint8_t addr, root; } hubs[8];
static char other_text[120];
static usb_ext_place_t failed_at[8];
static int failed_n;
static uint32_t failed_ms;      // since when something doesn't come up, 0 = nothing
static int watch = -1, watch_lib = -1;
usb_counters_t usb_count;

// What other tasks ask for, by slot
static struct {
    atomic_uint id;
    atomic_int nif;
    atomic_bool restart, replug, talk;
    atomic_uint talk_n;         // counts the requests for the console
    char *say;
    size_t say_len;
    bool saying;
} ask[SLOTS];
static portMUX_TYPE ask_lock = portMUX_INITIALIZER_UNLOCKED;
static char problem[160];

// The USB Ethernet adapter: one, as the port "usbeth" of segap_net
static struct {
    int port;                   // segap_net's number, -1 = none
    udev_t *dev;
    bool wanted, one_mac;       // by the configuration: a network or an uplink names it; only the one with this MAC
    uint8_t mac[6];
    atomic_bool plan_new;
    usb_frame_t *q[ETH_QUEUE];  // these three under ask_lock
    int q_first, q_n;
    bool q_open;
} eth = { .port = -1, .plan_new = true };

// Adapters whose network is in another configuration than the first, as found out. Written by sg_usb, read by the library's task.
static struct { uint16_t vid, pid; uint8_t config; } configs[8];

uint32_t usb_ms(void) { return (uint32_t)(esp_timer_get_time() / 1000); }
void usb_wipe(void *p, size_t n) { volatile uint8_t *b = p; while (n--) *b++ = 0; }
void usb_dev_wake(void) { if (client) usb_host_client_unblock(client); }

static void w16(uint8_t *p, uint32_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static uint32_t stamp(void) { uint32_t t = usb_ms(); return t ? t : 1; }
static bool over(uint32_t until_ms) { return !until_ms || (int32_t)(usb_ms() - until_ms) >= 0; }
static void pump(uint32_t ms) { usb_host_client_handle_events(client, pdMS_TO_TICKS(ms)); segap_alive(watch); }
static bool adapter(const udev_t *d) { return d->info.kind == USB_IS_ADAPTER; }
static bool alive(const udev_t *d) { return d->used && !d->gone && !d->dead; }
static const char *port_name(int root) { return root ? "main USB port" : "high-speed USB port"; }
// The hub's address changes with each of its starts, so it isn't part of a place that is remembered
static uint32_t key_of(const udev_t *d) { return replug_key(d->at.root, d->at.hub != 0, d->at.hub ? d->at.port : 0); }

static void net_pump(udev_t *d);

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
    for (uint32_t t0 = usb_ms(); !r->done && usb_ms() - t0 < REQUEST_MS;) {
        pump(20);
        for (int s = 0; s < SLOTS; s++) if (devs[s].used) net_pump(&devs[s]);     // the others don't wait for this one
    }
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

static void failed(pipe_t *p, int why) {
    if (p->failed || !p->on) return;
    p->failed = true;
    p->why = (int8_t)why;
    p->failed_ms = usb_ms();
}

static void submit(pipe_t *p, usb_transfer_t *t) {
    if (usb_host_transfer_submit(t) == ESP_OK) p->flying++;
    else failed(p, WHY_REFUSED);
}

static void console_in(udev_t *d, usb_transfer_t *t);
static void net_in(udev_t *d, usb_transfer_t *t);
static void notified(udev_t *d, usb_transfer_t *t);
static void console_pump(udev_t *d);

static void on_transfer(usb_transfer_t *t) {
    pipe_t *p = t->context;
    udev_t *d = p->d;
    int kind = (int)(p - d->p);
    p->flying--;
    for (int i = 0; i < p->n; i++) if (p->t[i] == t) p->busy[i] = false;
    if (kind == CON_OUT) usb_wipe(t->data_buffer, (size_t)t->num_bytes);    // may have held a password
    if (!p->on || d->gone) return;
    if (t->status != USB_TRANSFER_STATUS_COMPLETED) { failed(p, t->status); return; }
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
    if (usb_host_endpoint_halt(p->d->h, p->ep) == ESP_ERR_TIMEOUT && !p->d->gone) p->d->dead = true;       // the channel doesn't stop
    usb_host_endpoint_flush(p->d->h, p->ep);
}

static bool pipe_quiet(pipe_t *p) {     // waits for the stopped transfers to come back
    if (!p->n) return true;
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

// The device's side alone: a channel that was just given out begins with DATA0, and the device's endpoint stands where the last conversation
// left it. Without this about every second conversation would lose its first packet, without an error.
static bool ep_fresh(udev_t *d, uint8_t ep) { return control(d, 0x02, 0x01, 0, ep, NULL, 0) != REQ_GONE; }

static bool claim(udev_t *d, uint8_t itf, uint8_t alt) {
    if (itf < 32 && (d->claimed & (1u << itf))) return true;
    if (itf >= 32 || usb_host_interface_claim(client, d->h, itf, alt) != ESP_OK) return false;
    d->claimed |= 1u << itf;
    return true;
}

// Gives an interface's channels back. Its pipes keep their transfers for the next time.
static void unclaim(udev_t *d, uint8_t itf) {
    if (itf >= 32 || !(d->claimed & (1u << itf))) return;
    for (int k = 0; k < PIPES; k++) if (d->p[k].n && d->p[k].itf == itf) pipe_stop(&d->p[k]);
    for (int k = 0; k < PIPES; k++) if (d->p[k].n && d->p[k].itf == itf && !pipe_quiet(&d->p[k])) return;    // closing does it then
    for (int i = 0; i < 20 && !d->gone; i++) {
        if (usb_host_interface_release(client, d->h, itf) == ESP_OK) { d->claimed &= ~(1u << itf); return; }
        pump(5);        // the last transfers' events
    }
    if (!d->gone) d->dead = true;
}

// The fourth fault within a minute: nothing short of a replug helped.
static void count_fault(udev_t *d) {
    uint32_t now = usb_ms();
    if (!d->fails || now - d->first_fail_ms > 60000) { d->fails = 0; d->first_fail_ms = now; }
    usb_count.repairs++;
    if (++d->fails >= 4) d->dead = true;
}

// ---------------------------------------------------------------- channels

static void console_end(udev_t *d);
static void notice_end(udev_t *d);

static ch_port_t look(const udev_t *d, int root) {
    ch_port_t p = { .free = usb_ext_free_channels((uint8_t)root) };
    for (int s = 0; s < SLOTS; s++) {
        const udev_t *o = &devs[s];
        if (!alive(o) || o == d || o->at.root != root) continue;
        p.notice |= adapter(o) && o->p[NOTIF].on;
        p.console_idle |= o->con_open && o->con_idle_ms;
        p.talk |= o->con_open && !o->con_idle_ms;
    }
    if (d && adapter(d)) p.notice |= d->p[NOTIF].on;
    return p;
}

// Two channels for a device, or one for a newcomer (d NULL). Takes back what others can do without.
static bool make_room(udev_t *d, int root, ch_answer_t (*rule)(const ch_port_t *)) {
    for (int i = 0; i < 3; i++) {
        ch_port_t p = look(d, root);
        ch_answer_t a = rule(&p);
        if (a == CH_TAKE) { if (d) d->waits = false; return true; }
        if (a == CH_WAIT) break;
        for (int s = 0; s < SLOTS; s++) {
            udev_t *o = &devs[s];
            if (!alive(o) || o->at.root != root) continue;
            if (a == CH_BACK_NOTICE && adapter(o)) notice_end(o);
            if (a == CH_BACK_CONSOLE && o != d && o->con_open && o->con_idle_ms) { console_end(o); break; }
        }
    }
    return false;
}

static void wait_for_room(udev_t *d) {
    if (d->waits) return;
    d->waits = true;
    usb_count.no_channel++;
    segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s waits: too many devices on the %s", d->info.serial, port_name(d->at.root));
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
    if (!d->con_open && !d->gone && atomic_load(&ask[d - devs].talk)) return;       // the text waits for the console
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
    if (!claim(d, i->con_data, 0)) return false;        // not the control interface: its notices say nothing
    size_t in = CON_BLOCK / i->con_in_mps * i->con_in_mps;
    if (!in) in = i->con_in_mps;
    if (!pipe_make(d, CON_IN, i->con_data, i->con_in, i->con_in_mps, 2, in) || !pipe_make(d, CON_OUT, i->con_data, i->con_out, i->con_out_mps, 1, CON_BLOCK)) return false;
    if (d->con_ran && (!ep_fresh(d, i->con_in) || !ep_fresh(d, i->con_out))) return false;
    d->con_ran = true;
    if (d->info.pid == PID_BOARD) {
        // Never 1200 baud, and DTR and RTS only together: anything else restarts the board into flashing mode. On the chip's
        // own port (303a:1001) RTS is wired to the reset, so nothing of this is sent there.
        uint8_t coding[7] = { 0x00, 0xC2, 0x01, 0x00, 0, 0, 8 };        // 115200 8N1
        if (control(d, 0x21, 0x20, 0, i->con_ctrl, coding, 7) == REQ_GONE || control(d, 0x21, 0x22, 3, i->con_ctrl, NULL, 0) == REQ_GONE) return false;
    }
    d->p[CON_OUT].busy[0] = false;
    pipe_on(&d->p[CON_IN]);
    pipe_on(&d->p[CON_OUT]);
    d->con_open = true;
    d->con_idle_ms = stamp();
    return true;
}

static void console_end(udev_t *d) {
    d->con_open = false;
    // DTR off: with it on and nobody reading, each output of the board waits up to a second
    if (d->info.pid == PID_BOARD) control(d, 0x21, 0x22, 0, d->itf.con_ctrl, NULL, 0);
    unclaim(d, d->itf.con_data);
    d->p[CON_OUT].busy[0] = false;
    say_end(d);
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

// The console is claimed while somebody wants to talk, and 5 s longer. The chip's own port (303a:1001) is listened to all the time, as long
// as nobody else needs the channels: what a board prints while it starts tells that it is one.
static void console_run(udev_t *d) {
    const int s = (int)(d - devs);
    const bool want = atomic_load(&ask[s].talk), own = d->info.pid == PID_JTAG;
    if (!d->con_open) {
        if (!want) console_pump(d);         // a text that nobody will send any more
        if ((!want && !own) || !over(d->con_retry_ms)) return;
        d->con_retry_ms = 0;
        if (!make_room(d, d->at.root, ch_console)) { d->con_retry_ms = (usb_ms() + ROOM_MS) | 1; return; }
        if (!console_begin(d)) {
            if (d->gone || d->dead) return;
            segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: the console doesn't start", d->info.serial);
            unclaim(d, d->itf.con_data);
            d->con_retry_ms = (usb_ms() + 1000) | 1;
            count_fault(d);
            return;
        }
    }
    if (want) {
        d->con_idle_ms = 0;
        uint32_t n = atomic_load(&ask[s].talk_n);
        if (d->con_told != n) { d->con_told = n; board_console(d->id, true); }
    } else {
        if (!d->con_idle_ms) d->con_idle_ms = stamp();
        if (!own && usb_ms() - d->con_idle_ms >= CON_LINGER_MS) console_end(d);
    }
}

// ---------------------------------------------------------------- network

// Adapters hand their frames to segap_net's port, boards to their own interface (usb_nif.c).
static void got_frame(void *arg, const uint8_t *frame, size_t n) {
    udev_t *d = arg;
    if (!adapter(d)) { usb_nif_deliver(d->nif, frame, n); return; }
    if (eth.dev != d || eth.port < 0) return;
    void *f = malloc(n);
    if (!f) { usb_count.rx_lost++; return; }
    memcpy(f, frame, n);
    usb_count.rx++;
    segap_net_port_input(eth.port, f, n);
}

static usb_frame_t *next_frame(udev_t *d) {
    if (!adapter(d)) return usb_nif_take(d->nif);
    usb_frame_t *f = NULL;
    taskENTER_CRITICAL(&ask_lock);
    if (eth.q_n) {
        f = eth.q[eth.q_first];
        eth.q_first = (eth.q_first + 1) % ETH_QUEUE;
        eth.q_n--;
    }
    taskEXIT_CRITICAL(&ask_lock);
    return f;
}

// Called in lwIP's task
static esp_err_t eth_send(void *arg, const void *frame, size_t n) {
    (void)arg;
    if (!ecm_frame_ok(n)) return ESP_ERR_INVALID_SIZE;
    usb_frame_t *f = malloc(sizeof *f + n);
    if (!f) return ESP_ERR_NO_MEM;
    f->len = (uint16_t)n;
    memcpy(f->data, frame, n);
    taskENTER_CRITICAL(&ask_lock);
    bool room = eth.q_open && eth.q_n < ETH_QUEUE;
    if (room) eth.q[(eth.q_first + eth.q_n++) % ETH_QUEUE] = f;
    taskEXIT_CRITICAL(&ask_lock);
    if (!room) { usb_count.tx_lost++; free(f); return ESP_ERR_NO_MEM; }
    usb_dev_wake();
    return ESP_OK;
}

static void eth_queue(bool open) {
    taskENTER_CRITICAL(&ask_lock);
    eth.q_open = open;
    taskEXIT_CRITICAL(&ask_lock);
    for (usb_frame_t *f; !open && eth.dev && (f = next_frame(eth.dev));) free(f);
}

// up: frames pass. why: for the user, when it isn't; NULL = nothing is wrong
static void net_link(udev_t *d, bool up, const char *why) {
    if (!adapter(d)) {
        if (up) usb_nif_up(d->nif, d->mac);
        else if (d->nif >= 0) usb_nif_down(d->nif);
        board_net(d->id, up, why);
        return;
    }
    if (eth.dev != d) return;
    eth_queue(up);
    segap_net_port_link(eth.port, up, d->cable.mbit);
    segap_net_port_problem(eth.port, why);
}

// An adapter has a real cable. When it reports about it, that counts; else data that comes in shows that there is one.
static void cable_link(udev_t *d) { net_link(d, d->net_on && (d->cable.told ? d->cable.up : !d->cable_ms), NULL); }

static void net_in(udev_t *d, usb_transfer_t *t) {
    size_t n = (size_t)t->actual_num_bytes;
    if (adapter(d) && n && (d->cable.told ? !d->cable.up : d->cable_ms != 0)) { d->cable.up = true; d->cable_ms = 0; cable_link(d); }
    if (d->itf.ecm) {
        if (ecm_frame_ok(n)) got_frame(d, t->data_buffer, n);
        else if (n) usb_count.rx_bad++;
        return;
    }
    if (ncm_parse(t->data_buffer, n, got_frame, d) >= 0) { d->bad = 0; return; }
    usb_count.rx_bad++;             // normal once after a restart of the link: the rest of an old block
    if (++d->bad >= MAX_BAD) failed(&d->p[NET_IN], WHY_BAD);
}

static void notified(udev_t *d, usb_transfer_t *t) {
    if (!cable_packet(&d->cable, t->data_buffer, (size_t)t->actual_num_bytes, d->itf.net_notif_mps)) return;
    segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%s: cable %s, %u Mbit/s", d->info.serial, d->cable.up ? "in" : "out", d->cable.mbit);
    cable_link(d);
}

static void net_pump(udev_t *d) {
    pipe_t *p = &d->p[NET_OUT];
    for (int i = 0; d->net_on && p->on && !p->failed && i < p->n; i++) {
        if (p->busy[i]) continue;
        usb_frame_t *f;
        size_t n = 0;
        int frames = 1;
        if (d->itf.ecm) {           // one frame, ended by a short or an empty packet
            if (!(f = next_frame(d))) return;
            n = f->len;
            memcpy(p->t[i]->data_buffer, f->data, n);
            free(f);
        } else {
            d->tx.buf = p->t[i]->data_buffer;
            ncm_tx_begin(&d->tx);
            while ((f = d->held ? d->held : next_frame(d))) {
                d->held = NULL;
                if (!ncm_tx_add(&d->tx, f->data, f->len) && d->tx.n) { d->held = f; break; }
                free(f);
            }
            frames = d->tx.n;
            n = ncm_tx_finish(&d->tx, p->mps, d->np.out_max);
            if (!n) return;
        }
        p->t[i]->flags = d->itf.ecm ? USB_TRANSFER_FLAG_ZERO_PACK : 0;
        p->t[i]->num_bytes = (int)n;
        p->busy[i] = true;
        p->sent_ms[i] = usb_ms();
        submit(p, p->t[i]);
        if (p->failed) p->busy[i] = false;
        else usb_count.tx += (uint32_t)frames;
    }
}

static void notice_end(udev_t *d) {
    if (d->itf.net_notif) unclaim(d, d->itf.net_ctrl);
}

// What an adapter says about its cable: while a channel is free
static void notice_run(udev_t *d) {
    const usb_board_itf_t *i = &d->itf;
    pipe_t *p = &d->p[NOTIF];
    if (!adapter(d) || !i->net_notif || !d->net_on || p->on || !over(d->con_retry_ms)) return;
    d->con_retry_ms = (usb_ms() + 1000) | 1;
    bool waits = false;
    for (int s = 0; s < SLOTS; s++) waits |= devs[s].used && devs[s].waits;
    ch_port_t c = look(d, d->at.root);
    if (!ch_notice(&c, waits || failed_n)) return;
    bool again = p->n;
    if (!claim(d, i->net_ctrl, 0)) return;
    // One packet at a time: an endpoint of 8 bytes would keep a notice of 8 bytes until the next one comes
    if (!pipe_make(d, NOTIF, i->net_ctrl, i->net_notif, i->net_notif_mps, 1, i->net_notif_mps) || (again && !ep_fresh(d, i->net_notif))) { notice_end(d); return; }
    pipe_on(p);
}

// After net_link(d, false, ...)
static void net_stop(udev_t *d, bool release) {
    if (d->net_on) {
        d->net_on = false;
        for (int k = NET_IN; k <= NOTIF; k++) pipe_stop(&d->p[k]);
        for (int k = NET_IN; k <= NOTIF; k++) pipe_quiet(&d->p[k]);
        memset(d->p[NET_OUT].busy, 0, sizeof d->p[NET_OUT].busy);
        free(d->held);
        d->held = NULL;
        // Left in its active setting, the board would find its frames not taken and leave the bus by itself
        set_interface(d, d->itf.net_data, 0);
    }
    if (release) {              // somebody else may need the channels
        notice_end(d);
        unclaim(d, d->itf.net_data);
        d->net_ran = false;     // new channels begin with DATA0, and so does the device after the change of its setting
    }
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
    // Only the data interface: a board's notices say nothing that its silence doesn't, an adapter's are taken when there is a channel
    if (!claim(d, i->net_data, i->net_alt)) return "The USB port can't take this device's network interface";
    // Sizes may only be set while no data flows: alternate setting 0. An adapter that has no other setting may refuse this.
    if (set_interface(d, i->net_data, 0) == REQ_GONE) return "The device doesn't answer";
    if (!i->ecm && !net_sizes(d)) return "The network adapter doesn't tell its block sizes";
    if (!d->mac[0] && !d->mac[5] && !mac_read(d, d->mac)) segap_mac(SEGAP_MAC_USB, adapter(d) ? 4 : d->nif, d->mac);
    size_t in = i->ecm ? ECM_IN_SIZE : d->np.in_max;
    in = (in + i->net_in_mps - 1) / i->net_in_mps * i->net_in_mps;
    size_t out = i->ecm ? ECM_IN_SIZE : d->np.out_max < BLOCK_MAX ? d->np.out_max : BLOCK_MAX;
    // A block that fills our buffer but not the adapter's must not end on a full packet: the adapter would wait for more
    size_t cap = out < d->np.out_max && out % i->net_out_mps == 0 ? out - 1 : out;
    if (!pipe_make(d, NET_IN, i->net_data, i->net_in, i->net_in_mps, i->ecm ? 4 : in > BLOCK_MAX ? 2 : 3, in) ||
        !pipe_make(d, NET_OUT, i->net_data, i->net_out, i->net_out_mps, i->ecm ? 4 : 2, out)) return "Not enough memory for the USB network";
    if (!i->ecm) {
        uint16_t seq = d->tx.seq;
        if (!ncm_tx_init(&d->tx, d->p[NET_OUT].t[0]->data_buffer, cap, &d->np)) return "The network adapter's blocks are too small";
        d->tx.seq = seq;
    }
    if (control(d, 0x21, 0x43, 0x000E, i->net_ctrl, NULL, 0) == REQ_GONE) return "The device doesn't answer";  // own, broadcast, multicast; optional
    if (d->net_ran) for (int k = NET_IN; k <= NET_OUT; k++) if (!pipe_clear(&d->p[k])) return "The USB transfers can't be cleared";
    if (set_interface(d, i->net_data, i->net_alt) < 0) return "The network adapter can't be switched on";
    return NULL;
}

static void net_begin(udev_t *d, int nif) {
    for (int s = 0; s < SLOTS && !adapter(d); s++)     // the interface goes from one board to another: only after that one let go
        if (&devs[s] != d && devs[s].used && !adapter(&devs[s]) && devs[s].net_on && devs[s].nif == nif) { d->net_retry_ms = (usb_ms() + 200) | 1; return; }
    d->nif = nif;
    d->bad = 0;
    if (!(d->claimed & (1u << (d->itf.net_data & 31))) && !make_room(d, d->at.root, ch_network)) {
        if (!d->waits) net_link(d, false, d->at.root ? "Too many devices on the main USB port: unplug one of them" : "Too many devices on the high-speed USB port: unplug one of them");
        wait_for_room(d);
        d->nif = -1;
        d->net_retry_ms = (usb_ms() + ROOM_MS) | 1;
        return;
    }
    const char *why = net_open(d);
    if (d->gone) return;
    if (why) {
        segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: %s", d->info.serial, why);
        d->net_retry_ms = (usb_ms() + 3000) | 1;
        count_fault(d);
        net_link(d, false, why);
        d->nif = -1;
        return;
    }
    d->net_on = d->net_ran = true;
    pipe_on(&d->p[NET_IN]);
    pipe_on(&d->p[NET_OUT]);
    if (!adapter(d)) { net_link(d, true, NULL); return; }
    d->con_retry_ms = 0;
    notice_run(d);
    d->cable_ms = d->p[NOTIF].on && !d->cable.told ? (usb_ms() + 3000) | 1 : 0;
    cable_link(d);
}

static void net_run(udev_t *d) {
    int s = (int)(d - devs), want = adapter(d) ? (eth.dev == d && eth.wanted ? 0 : -1) : atomic_load(&ask[s].nif);
    uint32_t now = usb_ms();
    bool bad = false;
    for (int k = NET_IN; k <= NET_OUT; k++) bad |= d->p[k].failed && now - d->p[k].failed_ms >= SETTLE_MS;
    if (d->p[NOTIF].failed && now - d->p[NOTIF].failed_ms >= SETTLE_MS) notice_end(d);      // taken again later
    bool again = atomic_exchange(&ask[s].restart, false);
    if (d->net_on && (bad || again || want != d->nif)) {
        if (bad) {
            static const char *const words[] = { "-", "error on the bus", "timed out", "cancelled", "stall", "overflow", "skipped", "no device", "not taken", "damaged data", "not sent in time" };
            const pipe_t *in = &d->p[NET_IN], *out = &d->p[NET_OUT];
#define WHY(q) ((q)->failed ? words[(q)->why] : "-")
            segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: the network's transfers failed (in: %s, out: %s), starting the link over", d->info.serial, WHY(in), WHY(out));
            count_fault(d);
        }
        net_link(d, false, NULL);
        net_stop(d, want < 0);
        d->net_retry_ms = 0;
    } else if (!d->net_on && want < 0 && (d->claimed & (1u << (d->itf.net_data & 31)))) {
        net_stop(d, true);      // it never got that far
    }
    if (want < 0) d->waits = false;
    if (d->net_on) {
        notice_run(d);
        if (d->cable_ms && over(d->cable_ms)) { d->cable_ms = 0; cable_link(d); }
        return;
    }
    if (d->gone || d->dead || want < 0 || !over(d->net_retry_ms)) return;
    d->net_retry_ms = 0;
    net_begin(d, want);
}

// ---------------------------------------------------------------- the adapter's configuration

// Runs in the library's task, in the middle of an enumeration: only looks things up.
static bool pick_config(const usb_device_desc_t *dd, uint8_t *config) {
    *config = usb_config_first(dd->idVendor, dd->idProduct, dd->bcdDevice);
    for (size_t i = 0; i < sizeof configs / sizeof configs[0]; i++)
        if (configs[i].config && configs[i].vid == dd->idVendor && configs[i].pid == dd->idProduct) *config = configs[i].config;
    if (*config > dd->bNumConfigurations) *config = 1;
    return true;
}

static esp_err_t configs_flash(void *arg) {     // arg: NULL writes, else reads
    nvs_handle_t h = 0;
    esp_err_t e = nvs_open("segap_usb", arg ? NVS_READONLY : NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    size_t n = sizeof configs;
    if (arg) { if (nvs_get_blob(h, "configs", configs, &n) != ESP_OK || n != sizeof configs) memset(configs, 0, sizeof configs); }
    else if ((e = nvs_set_blob(h, "configs", configs, sizeof configs)) == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    return e;
}

// A device without a network in its present configuration: another one may have it. Then it is remembered and the device comes again.
static bool other_config(udev_t *d, const usb_device_desc_t *dd) {
    for (size_t i = 0; i < sizeof configs / sizeof configs[0]; i++)
        if (configs[i].config && configs[i].vid == dd->idVendor && configs[i].pid == dd->idProduct) return false;      // found out before
    uint8_t *c = heap_caps_malloc(DESC_MAX, MALLOC_CAP_SPIRAM);
    bool found = false;
    for (int k = 0; c && !found && k < dd->bNumConfigurations && k < 8; k++) {
        if (control(d, 0x80, 0x06, (uint16_t)(0x0200 | k), 0, c, 9) < 9 || c[5] == d->itf.config) continue;
        uint16_t n = (uint16_t)(c[2] | c[3] << 8);
        if (n > DESC_MAX) n = DESC_MAX;
        int got = control(d, 0x80, 0x06, (uint16_t)(0x0200 | k), 0, c, n);
        usb_board_itf_t itf;
        if (got < 9 || !usb_board_find(c, (size_t)got, &itf) || !itf.net) continue;
        static unsigned next;
        size_t i = next++ % (sizeof configs / sizeof configs[0]);
        configs[i].config = 0;
        configs[i].vid = dd->idVendor;
        configs[i].pid = dd->idProduct;
        configs[i].config = itf.config;
        found = true;
    }
    free(c);
    if (!found) return false;
    segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "%04x:%04x has its network in another configuration, switching", d->info.vid, d->info.pid);
    segap_flash_run(configs_flash, NULL);
    return true;
}

// Which adapter, if any, is the port, and whether the configuration uses it
static void eth_plan(void) {
    static uint32_t look_ms;
    if (!atomic_load(&eth.plan_new) || !over(look_ms)) return;
    look_ms = (usb_ms() + 1000) | 1;
    segap_plan_t *p = segap_plan_get();
    if (!p) return;             // not there yet: looked for again
    atomic_store(&eth.plan_new, false);
    eth.wanted = false;
    for (int i = 0; i < p->n_seg; i++) eth.wanted |= p->seg[i].on == SEGAP_ON_USBETH;
    for (int i = 0; i < p->n_uplink; i++) eth.wanted |= !strcmp(p->uplink[i].name, "usbeth");
    eth.wanted = eth.wanted && segap_safe_allows("usbeth");
    static const uint8_t none[6];
    eth.one_mac = memcmp(p->usbeth.mac, none, 6) != 0;
    memcpy(eth.mac, p->usbeth.mac, 6);
    segap_plan_free(p);
}

static bool eth_fits(const udev_t *d) { return d->ready && alive(d) && adapter(d) && (!eth.one_mac || !memcmp(d->mac, eth.mac, 6)); }

static void eth_choose(void) {
    eth_plan();
    if (eth.dev && eth_fits(eth.dev)) return;
    udev_t *old = eth.dev, *d = NULL;
    for (int s = 0; s < SLOTS && !d; s++) if (eth_fits(&devs[s])) d = &devs[s];
    if (old) {
        if (old->net_on && alive(old)) { net_link(old, false, NULL); net_stop(old, true); }
        eth_queue(false);
        segap_net_port_gone(eth.port);
        eth.dev = NULL;
    }
    if (!d) return;
    segap_port_driver_t drv = { .name = "usbeth", .model = d->info.product, .send = eth_send };
    memcpy(drv.mac, d->mac, 6);
    eth.dev = d;
    eth.port = segap_net_port_add(&drv);
    segap_net_port_link(eth.port, false, 0);
    segap_net_port_problem(eth.port, NULL);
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
        if (usb_ext_place(addr, &d->at) != ESP_OK || d->at.root >= ROOTS) d->at = (usb_ext_place_t){ 0, 0, 1 };
        atomic_store(&ask[s].nif, -1);
        atomic_store(&ask[s].restart, false);
        atomic_store(&ask[s].replug, false);
        atomic_store(&ask[s].talk, false);
        d->con_told = atomic_load(&ask[s].talk_n);
        atomic_store(&ask[s].id, d->id);
        return d;
    }
    return NULL;
}

static bool dev_known(uint8_t addr) {
    for (int s = 0; s < SLOTS; s++) if (devs[s].used && !devs[s].gone && devs[s].addr == addr) return true;
    for (size_t i = 0; i < sizeof hubs / sizeof hubs[0]; i++) if (hubs[i].addr == addr) return true;
    return false;
}

// Another ESP32 as a serial port looks like a starting board, so it is only told apart by its silence (usb_boards.c).
static void dev_identify(udev_t *d, const usb_device_desc_t *dd, const usb_config_desc_t *cd, const usb_device_info_t *in) {
    d->info.vid = dd->idVendor;
    d->info.pid = dd->idProduct;
    bool halow = dd->idVendor == VID_ESPRESSIF && (dd->idProduct == PID_BOARD || dd->idProduct == PID_JTAG);
    usb_board_find((const uint8_t *)cd, cd->wTotalLength, &d->itf);
    d->itf.config = cd->bConfigurationValue;
    d->info.net = d->itf.net && (!halow || !d->itf.ecm);
    d->info.console = d->itf.console && halow;
    d->info.kind = halow ? USB_IS_BOARD : d->itf.net ? USB_IS_ADAPTER : USB_IS_OTHER;
    if (d->at.hub) snprintf(d->info.where, sizeof d->info.where, "hub %u", d->at.port);
    else strlcpy(d->info.where, d->at.root ? "main" : "high-speed", sizeof d->info.where);
    char serial[40];
    ascii(in->str_desc_product, d->info.product, sizeof d->info.product);
    const char *model = halow ? NULL : usb_adapter_model(dd->idVendor, dd->idProduct, dd->bcdDevice);
    if (model) strlcpy(d->info.product, model, sizeof d->info.product);
    ascii(in->str_desc_serial_num, serial, sizeof serial);
    if (halow) board_serial(serial, d->info.serial);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "plugged in (%s): %04x:%04x \"%s\" %s, %s speed", d->info.where, d->info.vid, d->info.pid,
              d->info.product, d->info.serial, in->speed == USB_SPEED_HIGH ? "high" : "full");
}

static void not_usable(const udev_t *d, const usb_device_desc_t *dd) {
    if (usb_adapter_model(dd->idVendor, dd->idProduct, dd->bcdDevice) || dd->idVendor == 0x0B95)
        snprintf(other_text, sizeof other_text, "This USB Ethernet adapter (%04x:%04x) is not supported. Adapters with Realtek RTL8153 or RTL8152 work", d->info.vid, d->info.pid);
    else
        snprintf(other_text, sizeof other_text, "The device on USB (%04x:%04x) is neither a HaLow board nor a network adapter", d->info.vid, d->info.pid);
}

static void board_tell(udev_t *d) {
    d->announced = board_attached(d->id, &d->info);
    if (!d->announced && !d->no_place) segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s: at most %d HaLow boards at a time, it waits for a place", d->info.serial, SEGAP_USB_BOARDS);
    d->no_place = !d->announced;
    d->place_ms = usb_ms();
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
        usb_ext_place_t at = { 0 };
        usb_ext_place(addr, &at);
        for (size_t i = 0; i < sizeof hubs / sizeof hubs[0]; i++) if (!hubs[i].addr) { hubs[i].addr = addr; hubs[i].root = at.root & 1; break; }
        return;
    }
    udev_t *d = ok ? dev_new(addr, h) : NULL;
    if (!d) {
        if (ok) segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "too many USB devices: at most %d", SLOTS);
        usb_host_device_close(client, h);
        return;
    }
    dev_identify(d, dd, cd, &in);
    if (d->info.kind == USB_IS_OTHER && dd->bNumConfigurations > 1 && other_config(d, dd)) { d->dead = true; return; }     // comes again
    if (d->info.net && !mac_read(d, d->mac) && adapter(d)) segap_mac(SEGAP_MAC_USB, 4, d->mac);     // the address after those of four boards
    if (d->info.net && !d->info.serial[0])
        snprintf(d->info.serial, sizeof d->info.serial, "%02X%02X%02X%02X%02X%02X", d->mac[0], d->mac[1], d->mac[2], d->mac[3], d->mac[4], d->mac[5]);
    if (d->gone || d->dead) return;
    d->ready = true;
    if (adapter(d)) return;                         // eth_choose() goes on
    if (!d->info.serial[0] || (!d->info.net && !d->info.console)) {     // kept open: that way its end is reported
        d->info.kind = USB_IS_OTHER;
        d->info.net = d->info.console = false;
        not_usable(d, dd);
        return;
    }
    if (!segap_safe_allows("usb")) { d->info.net = d->info.console = false; return; }      // safe mode, for an adapter's sake
    board_tell(d);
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
        if (eth.dev == d) eth_choose();
        else if (d->nif >= 0 && !adapter(d)) usb_nif_down(d->nif);
        d->net_on = d->con_open = false;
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

// A device that hangs gets a new start, the others on its port go on. When that doesn't help, roots_run() is next.
static void dev_replug(udev_t *d, const char *why) {
    d->replugged = true;
    d->replug_ms = usb_ms();
    usb_count.replugs++;
    segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s (%s) %s: taking it off and putting it on again", d->info.serial[0] ? d->info.serial : d->info.product, d->info.where, why);
    if (usb_ext_replug(&d->at) != ESP_OK) d->replug_ms -= 20000;        // asked again in a moment
}

// Returns whether it waited for the device's answer: then the others are next.
static bool dev_run(udev_t *d) {
    const int s = (int)(d - devs);
    const uint32_t t0 = usb_ms();
    if (d->replugged) {
        if (usb_ms() - d->replug_ms > 30000) d->replugged = false;      // the library has lost it
        return false;
    }
    if (atomic_exchange(&ask[s].replug, false)) { dev_replug(d, "is replugged on request"); return false; }
    if (d->dead) { if (replug_due(&replugs, key_of(d), t0)) dev_replug(d, "hangs"); return false; }
    if (!d->ready) return false;
    if (d->no_place && t0 - d->place_ms > 5000) board_tell(d);
    for (int k = CON_OUT; k <= NET_OUT; k += NET_OUT - CON_OUT) {
        pipe_t *p = &d->p[k];
        for (int i = 0; i < p->n; i++) if (p->on && p->busy[i] && t0 - p->sent_ms[i] > SEND_MS) failed(p, WHY_LATE);
    }
    for (int k = CON_IN; k <= CON_OUT; k++) if (d->p[k].failed && t0 - d->p[k].failed_ms >= SETTLE_MS) { console_repair(d); break; }
    if (d->info.net && alive(d)) net_run(d);
    if (d->info.console && alive(d)) console_run(d);
    if (alive(d)) {
        if (d->con_open) console_pump(d);
        net_pump(d);
        if (!d->fails) replug_good(&replugs, key_of(d), usb_ms());
    }
    return usb_ms() - t0 >= 50;
}

// ---------------------------------------------------------------- the ports

static void on_client(const usb_host_client_event_msg_t *m, void *arg) {
    if (m->event == USB_HOST_CLIENT_EVENT_NEW_DEV) {
        if (new_n < (int)sizeof new_addr) new_addr[new_n++] = m->new_dev.address;
    } else if (m->event == USB_HOST_CLIENT_EVENT_DEV_GONE) {
        for (int s = 0; s < SLOTS; s++) if (devs[s].used && devs[s].h == m->dev_gone.dev_hdl) devs[s].gone = true;
    }
}

// Once a second: devices whose message got lost, and hubs that were unplugged.
static void look_around(void) {
    static uint32_t last;
    static uint8_t seen[16];
    static int count;
    uint8_t list[24];
    int n = 0;
    usb_host_device_addr_list_fill(sizeof list, list, &n);
    if (usb_ms() - last < 1000 && n == count) return;
    last = usb_ms();
    count = n;
    for (size_t i = 0; i < sizeof hubs / sizeof hubs[0]; i++) if (hubs[i].addr && !memchr(list, hubs[i].addr, (size_t)n)) hubs[i].addr = 0;
    uint8_t now_seen[sizeof seen] = { 0 };
    int k = 0;
    for (int i = 0; i < n; i++) {
        if (dev_known(list[i])) continue;
        if (memchr(seen, list[i], sizeof seen)) dev_open(list[i]);
        else if (k < (int)sizeof now_seen) now_seen[k++] = list[i];
    }
    memcpy(seen, now_seen, sizeof seen);
}

static void roots_run(void) {
    look_around();
    failed_n = usb_ext_failed(failed_at, (int)(sizeof failed_at / sizeof failed_at[0]));
    if (!failed_n) failed_ms = 0;
    else if (!failed_ms) failed_ms = stamp();
    usb_count.split_errors = usb_ext_split_errors();
    for (int r = 0; r < root_n; r++) {
        // A place that found no channel waits for its next try, up to a minute: it comes at once when there is one again
        const int free_n = usb_ext_free_channels((uint8_t)r);
        for (int i = 0; i < failed_n; i++) {
            if (failed_at[i].root != r || !failed_at[i].hub) continue;
            if (!free_n) roots[r].starved = true;
            else if (roots[r].starved) usb_ext_replug(&failed_at[i]);
        }
        if (free_n) roots[r].starved = false;
        root_input_t in = { .hub_lost = usb_ext_hub_lost((uint8_t)r) };
        for (size_t i = 0; i < sizeof hubs / sizeof hubs[0]; i++) in.hub |= hubs[i].addr && hubs[i].root == r;
        for (int s = 0; s < SLOTS; s++) {
            const udev_t *d = &devs[s];
            if (!d->used || d->gone || d->at.root != r) continue;
            in.behind += d->at.hub != 0;
            in.good += alive(d) && d->ready && !d->fails && !d->replugged && d->info.kind != USB_IS_OTHER;
            in.stubborn |= d->at.hub && d->dead && !d->replugged && replug_tries(&replugs, key_of(d)) >= REPLUG_ROOT;
        }
        // A device that got no channel for its first request is tried again by the library: when nobody needs one more than that, it gets it
        for (int i = 0; i < failed_n; i++) if (failed_at[i].root == r && make_room(NULL, r, ch_newcomer)) break;
        if (!root_cycle_step(&roots[r].cycle, &in, usb_ms())) continue;
        usb_count.port_cycles++;
        segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "switching the %s off and on: %s", port_name(r), in.hub_lost ? "its hub stopped working" : in.stubborn ? "a device hangs" :
                  "nothing is left on its hub. If you unplugged it all, that is fine");
        const usb_ext_place_t whole = { .root = (uint8_t)r };
        usb_ext_replug(&whole);
    }
}

static void tell_problem(void) {
    char t[sizeof problem] = "";
    const uint32_t now = usb_ms();
    bool stuck = false, other = false, board = false, wrong_mac = false, second = false;
    int waits = -1, hangs = -1;
    for (int s = 0; s < SLOTS; s++) {
        const udev_t *d = &devs[s];
        if (!d->used) continue;
        if (d->gone) { stuck |= d->closing && now - d->replug_ms > 10000 && d->replugged; continue; }
        if (d->dead && replug_tries(&replugs, key_of(d)) > 1) hangs = s;
        if (d->waits) waits = d->at.root;
        if (d->info.kind == USB_IS_OTHER) other |= d->ready;
        else if (d->ready) board = true;
        if (adapter(d) && d->ready && d != eth.dev) { if (eth.one_mac && memcmp(d->mac, eth.mac, 6)) wrong_mac = true; else second = true; }
    }
    int lost = -1;
    for (int r = 0; r < root_n; r++) if (usb_ext_hub_lost((uint8_t)r)) lost = r;      // not one that only seems to be: its boards may have been pulled out
    const usb_ext_place_t *f = failed_at;
    if (stuck) snprintf(t, sizeof t, "The USB port hangs: restart this device (SegAP)");
    else if (lost >= 0) {
        unsigned min = (root_cycle_wait(&roots[lost].cycle, now) + 59999) / 60000;
        if (now - roots[lost].cycle.cycled_ms < 15000) snprintf(t, sizeof t, "The hub on the %s stopped working. It is getting a new start", port_name(lost));
        else snprintf(t, sizeof t, "The hub on the %s stopped working. It gets a new start in %u min, or pull its plug for 5 seconds", port_name(lost), min ? min : 1);
    }
    else if (waits >= 0) snprintf(t, sizeof t, "Too many devices on the %s: unplug one of them", port_name(waits));
    else if (hangs >= 0) snprintf(t, sizeof t, "%s (%s) hangs: unplug it for 5 seconds. Until then it is tried again and again", devs[hangs].info.serial[0] ? devs[hangs].info.serial : "A device on USB", devs[hangs].info.where);
    else if (failed_n && now - failed_ms > 5000) {
        if (!usb_ext_free_channels(f->root)) snprintf(t, sizeof t, "Too many devices on the %s: unplug one of them", port_name(f->root));
        else if (f->hub) snprintf(t, sizeof t, "Something on port %u of the hub doesn't answer: unplug it for 5 seconds, or try another cable", f->port);
        else snprintf(t, sizeof t, "Something on the %s doesn't answer: unplug it for 5 seconds, or try another cable", port_name(f->root));
    }
    else if (wrong_mac) snprintf(t, sizeof t, "The USB Ethernet adapter isn't the one in the settings: choose it there, or plug in the other one");
    else if (second) snprintf(t, sizeof t, "Two USB Ethernet adapters are plugged in, only one can be used: unplug the other one");
    else if (other && !board) strlcpy(t, other_text, sizeof t);
    if (!strcmp(t, problem)) return;
    if (t[0]) segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s", t);
    taskENTER_CRITICAL(&ask_lock);
    strcpy(problem, t);
    taskEXIT_CRITICAL(&ask_lock);
    usb_boards_wake();
}

static void usb_round(void) {
    static int turn;
    static uint32_t looked;
    pump(100);
    while (new_n) {
        uint8_t a = new_addr[0];
        memmove(new_addr, new_addr + 1, (size_t)--new_n);
        dev_open(a);
    }
    // First those that are gone: as long as they are open their hub reports nothing
    for (int s = 0; s < SLOTS; s++) if (devs[s].used && devs[s].gone) dev_close(&devs[s]);
    eth_choose();
    for (int i = 0; i < SLOTS; i++) {
        int s = (turn + i) % SLOTS;
        if (!devs[s].used || devs[s].gone || !dev_run(&devs[s])) continue;
        turn = (s + 1) % SLOTS;
        break;
    }
    for (int s = 0; s < SLOTS; s++) {
        udev_t *d = &devs[s];
        if (d->used && d->fails && usb_ms() - d->first_fail_ms > 60000) d->fails = 0;
    }
    if (usb_ms() - looked >= 100) { looked = usb_ms(); roots_run(); tell_problem(); }
}

static void usb_task(void *arg) { (void)arg; for (;;) usb_round(); }

static void host_task(void *arg) {
    (void)arg;
    for (;;) {
        uint32_t flags = 0;
        esp_err_t e = usb_host_lib_handle_events(pdMS_TO_TICKS(5000), &flags);
        if (e != ESP_OK && e != ESP_ERR_TIMEOUT) vTaskDelay(pdMS_TO_TICKS(100));
        segap_alive(watch_lib);
    }
}

static void on_config(const segap_event_info_t *e, void *arg) {
    (void)arg;
    if (e->id != SEGAP_EVENT_CONFIG) return;
    atomic_store(&eth.plan_new, true);
    usb_dev_wake();
}

static bool runs;                       // constant after the start

esp_err_t usb_dev_start(void) {
    if (!segap_safe_allows("usb") && !segap_safe_allows("usbeth")) return ESP_OK;
    segap_flash_run(configs_flash, (void *)1);
    // The main port's controller is installed from the start; while the port is a console it sees two unconnected pins (segap_usbport
    // switches the wires). Everything runs at full speed: the library can't speak to full-speed devices behind a high-speed hub.
    root_n = segap_usbport_takes_boards() ? 2 : 1;
    const usb_host_config_t hc = { .intr_flags = ESP_INTR_FLAG_LEVEL1, .peripheral_map = root_n == 2 ? 3 : 1, .fsls_only = true, .enum_filter_cb = pick_config };
    esp_err_t e = usb_host_install(&hc);
    if (e != ESP_OK) return e;
    const usb_host_client_config_t cc = { .max_num_event_msg = 16, .async = { .client_event_callback = on_client } };
    e = usb_host_client_register(&cc, &client);
    if (e != ESP_OK) return e;
    segap_listen(on_config, NULL);
    watch = segap_watch_add("sg_usb", 60);
    watch_lib = segap_watch_add("sg_usbhost", 60);
    // The library's task may have its stack in PSRAM, the one that moves the data is kept fast. Flash is written by sg_flash alone.
    if (xTaskCreateWithCaps(host_task, "sg_usbhost", 4096, NULL, 11, NULL, MALLOC_CAP_SPIRAM) != pdPASS) return ESP_ERR_NO_MEM;
    if (xTaskCreateWithCaps(usb_task, "sg_usb", 6144, NULL, 10, NULL, MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT) != pdPASS) return ESP_ERR_NO_MEM;
    runs = true;
    return ESP_OK;
}

bool segap_usb_running(void) { return runs; }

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

void usb_dev_replug(uint32_t id) {
    int s = slot_of(id);
    if (s < 0) return;
    atomic_store(&ask[s].replug, true);
    usb_dev_wake();
}

void usb_dev_console(uint32_t id, bool open) {
    int s = slot_of(id);
    if (s < 0) return;
    if (open) atomic_fetch_add(&ask[s].talk_n, 1);
    atomic_store(&ask[s].talk, open);
    usb_dev_wake();
}

int usb_dev_free_channels(int root) { return root >= 0 && root < root_n ? usb_ext_free_channels((uint8_t)root) : 0; }

// The bus's own clock: 1000 frames a second at full speed. A wrong one shows only when the bus is full: a hub then throws everybody off.
static void show_frames(int root) {
#ifdef ESP_PLATFORM
    volatile usb_dwc_dev_t *hw = root ? &USB_DWC_FS : &USB_DWC_HS;
    const int64_t t0 = esp_timer_get_time();
    const uint32_t a = hw->hfnum_reg.frnum;
    vTaskDelay(pdMS_TO_TICKS(200));
    const uint32_t n = (hw->hfnum_reg.frnum - a) & 0x3FFF;
    const int64_t us = esp_timer_get_time() - t0;
    printf(", %lu frames/s, interval %lu, clock %lu, 16 bit %lu", (unsigned long)(n * 1000000LL / us), (unsigned long)hw->hfir_reg.frint, (unsigned long)hw->hcfg_reg.fslspclksel, (unsigned long)hw->gusbcfg_reg.phyif);
#endif
    printf("\n");
}

void segap_usb_show(void) {
    const usb_counters_t *c = &usb_count;
    for (int r = 0; r < root_n; r++) { printf("%s port: %d channels free", r ? "main" : "high-speed", usb_dev_free_channels(r)); show_frames(r); }
    printf("frames in %lu, out %lu; lost in %lu, out %lu; damaged %lu\n", (unsigned long)c->rx, (unsigned long)c->tx, (unsigned long)c->rx_lost, (unsigned long)c->tx_lost, (unsigned long)c->rx_bad);
    printf("repairs %lu, replugs %lu, ports switched off and on %lu, no channel %lu, errors without a halt %lu\n", (unsigned long)c->repairs, (unsigned long)c->replugs,
        (unsigned long)c->port_cycles, (unsigned long)c->no_channel, (unsigned long)c->split_errors);
}

bool usb_dev_problem(char *out, size_t size) {
    char t[sizeof problem];
    taskENTER_CRITICAL(&ask_lock);
    strcpy(t, problem);
    taskEXIT_CRITICAL(&ask_lock);
    strlcpy(out, t, size);
    return t[0] != 0;
}
