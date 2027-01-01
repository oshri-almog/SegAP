//   usb_dev.c     devices on both ports: channels, claims, transfers, recovery, USB Ethernet. Task sg_usb          (package USBD)
//   usb_nif.c     the interfaces of HaLow boards                                                                  (package BRD)
//   usb_boards.c  the boards by serial number, segap/usb.h; tasks sg_board, sg_poll0..3                           (package BRD)
//   board_http.c  requests to a board's API                                                                       (package BRD)
#pragma once
#include "esp_netif.h"
#include "segap_int.h"

uint32_t usb_ms(void);
void usb_wipe(void *p, size_t n);

// ---- usb_dev.c
typedef enum { USB_IS_BOARD, USB_IS_ADAPTER, USB_IS_OTHER } usb_kind_t;     // adapters never reach usb_boards.c
typedef struct {
    usb_kind_t kind;
    bool net, console;
    uint16_t vid, pid;
    char serial[13], product[33], where[12];
} usb_dev_info_t;
typedef struct { uint32_t rx, tx, rx_bad, rx_lost, tx_lost, repairs, replugs, port_cycles, no_channel, split_errors; } usb_counters_t;
extern usb_counters_t usb_count;
esp_err_t usb_dev_start(void);
void usb_dev_net(uint32_t id, int nif);             // network on through that interface, -1 = off [any]
void usb_dev_net_restart(uint32_t id);              // [any]
void usb_dev_replug(uint32_t id);                   // as if it were pulled out and put in again, without touching the others [any]
// The console is claimed for a conversation. open: done when board_console(id, true) came, or not within 3 s: others are using the
// port's last channels. close: 5 s later it is released.
void usb_dev_console(uint32_t id, bool open);       // [any]
esp_err_t usb_dev_say(uint32_t id, char *text, size_t n);   // takes the text [any]
bool usb_dev_problem(char *out, size_t size);       // [any]
int usb_dev_free_channels(int root);                // 0 high-speed port, 1 main port [any]
// Called in sg_usb, implemented by usb_boards.c: they only note it down
void board_attached(uint32_t id, const usb_dev_info_t *info);
void board_detached(uint32_t id);
void board_net(uint32_t id, bool up, const char *error);
void board_console(uint32_t id, bool open);
void board_printed(uint32_t id, const uint8_t *data, size_t n);

// ---- usb_nif.c: as in 0.2 (usb_nif, _up, _down, _take, _deliver, _lease, _fixed, _peer_ms, _ask_peer); number = the board's slot for good
#define USB_NIFS SEGAP_USB_BOARDS
typedef struct { uint16_t len; uint8_t gen; uint8_t data[]; } usb_frame_t;
esp_err_t usb_nif_start(void);
esp_netif_t *usb_nif(int i);
void usb_nif_up(int i, const uint8_t mac[6]);
void usb_nif_down(int i);
usb_frame_t *usb_nif_take(int i);
void usb_nif_deliver(int i, const uint8_t *frame, size_t n);
typedef struct { esp_ip4_addr_t ip, mask, gw, server; } usb_lease_t;
bool usb_nif_lease(int i, usb_lease_t *out);
typedef struct { esp_ip4_addr_t ip, mask, peer; } usb_fixed_t;
bool usb_nif_fixed(int i, const usb_fixed_t *f);
uint32_t usb_nif_peer_ms(int i);
void usb_nif_ask_peer(int i);
void usb_dev_wake(void);
void usb_boards_wake(void);

// ---- board_http.c: body NULL = GET, else POST of JSON with X-Requested-With. Returns the HTTP code, 0 = no answer.
int board_http(esp_netif_t *netif, esp_ip4_addr_t ip, const char *path, const char *body, const segap_login_t *login, uint32_t timeout_ms, char **answer, size_t *n);
