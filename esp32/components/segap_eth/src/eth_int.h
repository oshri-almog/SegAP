// Between eth.c (what happens, and when) and eth_hw.c (ESP-IDF's drivers, SPI, GPIO).
#pragma once
#include "segap_int.h"
#include "eth_rules.h"

// ---- eth.c
enum { ETH_NOTE_PLAN = 1, ETH_NOTE_LOOK = 2, ETH_NOTE_LINK = 4, ETH_NOTE_TROUBLE = 8, ETH_NOTE_STUCK = 16 };
void eth_note(uint32_t bits);                       // wakes sg_eth [any]
void eth_frame(void *frame, size_t n);              // received, from malloc; takes it. The driver's task

// ---- eth_hw.c: everything but eth_hw_send and eth_hw_frames in the task sg_eth only
#define ETH_OWNER "Ethernet"                        // in the table of GPIOs
esp_err_t eth_hw_init(void);                        // once
void eth_hw_levels(const int8_t *pins, int n, eth_levels_t *out);   // 0.2 s; drives nothing
esp_err_t eth_hw_bus(const eth_pins_t *p);          // SPI2 at ETH_MHZ_LOOK, and the module's reset
void eth_hw_reset(void);                            // by its RST wire, if there is one
esp_err_t eth_hw_rate(int mhz);                     // from now on [after eth_hw_bus]
bool eth_hw_xfer(void *arg, const uint8_t *out, uint8_t *in, size_t n);     // an eth_xfer_t
void eth_hw_bus_end(void);                          // the pins are inputs again
// The driver. poll: without the INT wire. The module's bus must stand at its rate.
esp_err_t eth_hw_start(const eth_want_t *w, int chip, bool poll, const uint8_t mac[6]);
void eth_hw_stop(bool silent);                      // silent: the module doesn't answer, nothing is sent to it any more
esp_err_t eth_hw_send(void *arg, const void *frame, size_t n);      // lwIP's task
bool eth_hw_link(uint16_t *mbit, bool *fell);       // fell: it was down meanwhile, since the last call
void eth_hw_calm(void);                             // sending works again: ends what ETH_NOTE_TROUBLE reported
uint32_t eth_hw_frames(void);                       // received since the driver started
bool eth_hw_irq_idle(void);                         // the INT wire reports nothing
