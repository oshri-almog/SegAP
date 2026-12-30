// Between the files of the component segap_usb.
//   usb_dev.c     the USB devices: console and network of a board, recovery. Task sg_usb; the library's own task is sg_usbhost
//   usb_nif.c     the network interfaces: esp_netif, DHCP client, queue of frames to send
//   usb_boards.c  the boards by serial number, segap/usb.h. Task sg_board
//   board_http.c  one GET of a board's API
#pragma once
#include "esp_netif.h"
#include "segap_int.h"

uint32_t usb_ms(void);      // milliseconds since the start

// ---------------------------------------------------------------- usb_dev.c

typedef struct {
    bool halow;                     // a HaLowRouter board (or an ESP32 that may be one)
    bool net, console;
    uint16_t vid, pid;
    char serial[13], product[33];   // a foreign network adapter: its MAC as the serial
} usb_dev_info_t;

typedef struct {
    uint32_t rx, tx;                // Ethernet frames
    uint32_t rx_bad, rx_lost;       // damaged blocks; frames without memory or room in lwIP
    uint32_t tx_lost;               // frames that found the queue full or no memory
    uint32_t repairs, port_cycles;
} usb_counters_t;
extern usb_counters_t usb_count;    // for the log only: read without a lock

// A device is named by a number that is never used again; one that is gone is ignored. [any]
esp_err_t usb_dev_start(void);
void usb_dev_net(uint32_t id, int nif);     // network on through that interface, -1 = off
void usb_dev_net_restart(uint32_t id);
esp_err_t usb_dev_say(uint32_t id, char *text, size_t n);   // to the console; takes the text (malloc) in every case
bool usb_dev_problem(char *out, size_t size);   // what is wrong on the port, in words

// Called by usb_dev.c in the task sg_usb, implemented by usb_boards.c: they only note it down.
void board_attached(uint32_t id, const usb_dev_info_t *info);
void board_detached(uint32_t id);
void board_net(uint32_t id, bool up, const char *error);    // error: NULL or why it isn't up
void board_printed(uint32_t id, const uint8_t *data, size_t n);

// ---------------------------------------------------------------- usb_nif.c

#define USB_NIFS SEGAP_USB_BOARDS   // number 0 is the uplink "usb", whichever board carries it
typedef struct { uint16_t len; uint8_t gen; uint8_t data[]; } usb_frame_t;

esp_err_t usb_nif_start(void);
esp_netif_t *usb_nif(int i);                                // makes it at the first call; NULL = no memory. Not from sg_usb
void usb_nif_up(int i, const uint8_t mac[6]);               // sg_usb
void usb_nif_down(int i);                                   // sg_usb
usb_frame_t *usb_nif_take(int i);                           // the next frame to send, NULL = none; free() it. sg_usb
void usb_nif_deliver(int i, const uint8_t *frame, size_t n);    // sg_usb
typedef struct { esp_ip4_addr_t ip, mask, gw, server; } usb_lease_t;    // server: who gave the lease
bool usb_nif_lease(int i, usb_lease_t *out);
// Our own fixed address instead of DHCP, with the board as our client; NULL = DHCP. True: it is another one than before, and
// counts from the next start of the link. sg_board
typedef struct { esp_ip4_addr_t ip, mask, peer; } usb_fixed_t;
bool usb_nif_fixed(int i, const usb_fixed_t *f);
uint32_t usb_nif_peer_ms(int i);                            // since the client's last packet, UINT32_MAX = none yet
void usb_nif_ask_peer(int i);                               // asks for a sign of life (ARP). sg_board
void usb_dev_wake(void);                                    // frames to send are waiting (usb_dev.c)
void usb_boards_wake(void);                                 // an address came or went (usb_boards.c)

// ---------------------------------------------------------------- board_http.c

// GET http://<ip>/<path> through that interface with that login. Returns the HTTP code, 0 = no answer. *body: PSRAM, free()
// it, NULL = none or larger than 256 KB. Waits up to about 10 s.
int board_http_get(esp_netif_t *netif, esp_ip4_addr_t ip, const char *path, const segap_login_t *login, char **body, size_t *n);

void usb_wipe(void *p, size_t n);
