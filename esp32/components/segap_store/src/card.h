// The card itself: supply, SPI3, FatFs's disk. Only the task sg_store calls this. The PC test has a pretended one.
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "segap/core.h"

typedef enum { CARD_NONE, CARD_BAD, CARD_OK } card_found_t;     // BAD: there is one, but it can't be used

esp_err_t card_start(segap_why_t *why);     // pins, supply of the lines
void card_stop(void);                       // and the card off
// Switches the card off and on and looks for it. OK: FatFs's drive is card_drive(). [0.3 to 2 s]
card_found_t card_on(void);
void card_off(void);
bool card_is_on(void);
bool card_alive(void);                      // it still answers
bool card_readable(void);                   // a sector can be read, straight from the card
bool card_sector(uint32_t at, uint8_t out[512]);
void card_write_protect(bool on);           // FatFs then refuses to write
int card_drive(void);
uint64_t card_bytes(void);
const char *card_maker_name(void);          // from the card's own register, "SD32G"
int card_khz(void);
