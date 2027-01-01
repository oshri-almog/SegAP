// Inside segap_gps:
//   gps.c             segap/gps.h, the task sg_gps
//   gps_uart.c        pins and UART
//   nmea.c            sentences to fixes                    plain C, test/test_gps.c
//   gps_find.c        finding the receiver, reading it      plain C
//   gps_filter.c      what makes a fix good, the clock      plain C
//   location_rules.c  which position counts, who is told    plain C
//   gps_play.c        a receiver that isn't there           plain C
#pragma once
#include "gps_find.h"
#include "segap_int.h"

typedef struct {
    bool on;
    int8_t rx, tx;              // rx -1 = look for it on the board's pins
    uint32_t baud;              // 0 = find it
    int8_t avoid[6];            // pins that the configuration gives to somebody else, who may not have claimed them yet; -1 = none
} gps_want_t;
void gps_hw_set(const gps_want_t *w);
const char *gps_hw_problem(void);   // why there is no pin or no port, for the user
