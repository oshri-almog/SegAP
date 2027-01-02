// A model of the P4's two USB controllers (dwc.c), of hubs, HaLow boards and USB Ethernet adapters (devices.c), for the real USB library and
// the real usb_dev.c: test_usb_dev.c. The library works on the registers' memory and on its descriptor lists as on the chip; the model
// moves the packets, with the data toggle of each endpoint on both sides, and reports the end of a transfer as the chip does, or, for
// tests, an error and "channel halted" apart.
#pragma once
#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

// ---- rtos.c
extern bool fake_races;         // interrupts also inside of tasks
uint32_t fake_now(void);
void rtos_ms(void);

// ---- dwc.c
enum { M_NAK = -1, M_STALL = -2, M_ERROR = -3 };
typedef struct mdev mdev_t;
void model_ms(void);            // a millisecond of both buses
void model_step(void);          // what is under way moves a little
void model_interrupts(void);
bool model_in_isr(void);
int model_channels(int root);   // given out
extern struct {
    int split;                  // that many errors more come without "channel halted", which follows split_ms later
    int split_ms;
    int split_how;              // 0: the channel runs until then, 1: it is off already, 2: "buffer not available", which has no "halted"
    int stuck;                  // that many halts more are never answered
    int halt_error;             // that many end with an error that came in at that moment
    int lost_tokens;            // data of the host or a device that the other side threw away, since its toggle was wrong
    int chan_max[2];            // the most channels given out at a time
    int resets[2], offs[2];
} model;
extern void (*model_script)(void);

// ---- devices.c
typedef struct { uint8_t (*msg)[4200]; size_t len[8]; int n; size_t pos; bool toggle, stall, mute, stuck; int errors; } mep_t;
struct mdev {
    enum { M_BOARD, M_JTAG, M_ADAPTER, M_HUB, M_OTHER } kind;
    char serial[13];
    uint16_t vid, pid, bcd;
    bool high;                  // can do high speed
    int root;                   // where it is: a root port, or
    mdev_t *hub; int port;      // a hub's port, 1..
    bool plugged;
    // on the bus
    bool is_high;
    uint8_t addr, new_addr, config, alt;
    uint8_t setup[8], reply[1100], got[64];
    int reply_n, reply_pos, got_n;
    bool stalled;
    mep_t in[16], out[16];
    // what is wrong with it
    bool mute;                  // answers nothing
    bool hang;                  // "not now" to every request, for ever
    int hang_req;               // to this one, -1 = none
    bool sticks;                // an IN endpoint whose halt is cleared while data waits in it gives nothing more until the next reset
    int fail_enum, failing;     // so many more enumerations fail
    int resets, enumerations;
    // board, adapter
    bool dtr;
    char con[20000]; size_t con_n;
    unsigned frames, blocks;    // from the host
    int filter;
    // hub
    int ports;
    bool change;                // its own status
    bool stubborn_reset;        // a reset of a port goes to its end, also when its device goes meanwhile
    struct { mdev_t *d; bool power, conn, enable, c_conn, c_enable, c_reset, c_over, shorted; uint32_t reset_until; } p[8];
};
void md_plug(mdev_t *d, int root, mdev_t *hub, int port);
void md_unplug(mdev_t *d);
void md_over_current(mdev_t *hub, int port, bool off);
mdev_t *md_on_root(int root);
void md_reset(mdev_t *d, bool high_allowed);
void md_off(mdev_t *d);         // no bus any more
mdev_t *md_find(int root, uint8_t addr);        // whom a packet with this address reaches
void md_setup(mdev_t *d, const uint8_t s[8]);
int md_in(mdev_t *d, int ep, uint8_t *buf, int mps, bool *toggle);      // one packet; md_ack() when the host took it
void md_ack(mdev_t *d, int ep);
int md_out(mdev_t *d, int ep, bool toggle, const uint8_t *buf, int n);
void md_ms(void);
void md_queue(mdev_t *d, int ep, const void *data, size_t n);           // the device wants to send this
// wired by dwc.c
void dwc_connect(int root, bool on);
