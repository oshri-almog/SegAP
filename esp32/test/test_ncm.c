// gcc -g -fsanitize=address,undefined -Wall -Wextra -I components/segap_usb/src test/test_ncm.c components/segap_usb/src/ncm.c
#include "ncm.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static uint8_t got[64][1600]; static size_t gl[64]; static int gn;
static void cb(void *a, const uint8_t *f, size_t n) { (void)a; assert(gn < 64 && n <= 1514); memcpy(got[gn], f, n); gl[gn++] = n; }
static void prm(ncm_params_t *p, uint32_t max, int div, int rem, int al, int frames) {
    uint8_t d[28] = { 28, 0, 1, 0 };
    d[4] = d[16] = max & 255; d[5] = d[17] = max >> 8; d[6] = d[18] = max >> 16; d[20] = div; d[22] = rem; d[24] = al; d[26] = frames;
    assert(ncm_params(d, 28, p));
}
int main(void) {
    static uint8_t buf[8192], fr[1514];
    srand(1);
    // round trip with the RC32's parameters and with odd ones
    int cfg[][5] = { { 3200, 4, 0, 4, 6 }, { 2048, 1, 0, 4, 0 }, { 16384, 32, 5, 64, 1 }, { 65536, 4, 2, 8, 40 } };
    for (unsigned c = 0; c < 4; c++) {
        ncm_params_t p; prm(&p, cfg[c][0], cfg[c][1], cfg[c][2], cfg[c][3], cfg[c][4]);
        for (int it = 0; it < 20000; it++) {
            ncm_tx_t t; size_t cap = 3200;
            if (c == 1) cap = 2048;
            assert(ncm_tx_init(&t, buf, cap, &p));
            size_t ln[8]; int n = 0; uint8_t seed[8];
            while (n < 8) {
                size_t l = rand() % 4 ? 14 + rand() % 200 : 14 + rand() % 1501; uint8_t s = rand();
                memset(fr, s, l);
                if (!ncm_tx_add(&t, fr, l)) break;
                assert((t.f[n].off + 14) % cfg[c][1] == cfg[c][2]);
                ln[n] = l; seed[n++] = s;
            }
            assert(n >= 1 && (cfg[c][4] == 0 || n <= cfg[c][4]));
            size_t len = ncm_tx_finish(&t, 64, p.out_max);
            assert(len <= cap && (len % 64 || len == cap));
            gn = 0; assert(ncm_parse(buf, len, cb, NULL) == n && gn == n);
            for (int i = 0; i < n; i++) { assert(gl[i] == ln[i]); for (size_t k = 0; k < gl[i]; k++) assert(got[i][k] == seed[i]); }
        }
    }
    // damaged blocks: never outside the buffer (address sanitizer), exact allocation
    ncm_params_t p; prm(&p, 3200, 4, 0, 4, 6);
    for (int it = 0; it < 300000; it++) {
        ncm_tx_t t; ncm_tx_init(&t, buf, 3200, &p);
        for (int i = 0; i < 1 + rand() % 6; i++) ncm_tx_add(&t, fr, 14 + rand() % 300);
        size_t len = ncm_tx_finish(&t, 64, 3200);
        if (rand() % 3 == 0) len = rand() % (len + 1);
        uint8_t *x = malloc(len ? len : 1); memcpy(x, buf, len);
        for (int k = rand() % 6; k > 0 && len; k--) x[rand() % (rand() % 2 && len > 44 ? 44 : len)] = rand();
        gn = 0; ncm_parse(x, len, cb, NULL); free(x);
    }
    assert(ncm_parse(buf, 0, cb, NULL) == 0);
    // the RC32's configuration: console 0/1, network 2/3 with the endpoints in alternate setting 1
    uint8_t c[] = { 9,2,0,0,4,1,0,0x80,250, 8,0x0B,0,2,2,2,0,0, 9,4,0,0,1,2,2,0,0, 5,0x24,0,0x20,1, 7,5,0x81,3,8,0,1,
        9,4,1,0,2,0x0A,0,0,0, 7,5,2,2,64,0,0, 7,5,0x82,2,64,0,0,
        8,0x0B,2,2,2,0x0D,0,0, 9,4,2,0,1,2,0x0D,0,0, 13,0x24,0x0F,6,0,0,0,0,0xEA,5,0,0,0, 7,5,0x83,3,64,0,50,
        9,4,3,0,0,0x0A,0,1,0, 9,4,3,1,2,0x0A,0,1,0, 7,5,0x84,2,64,0,0, 7,5,4,2,64,0,0 };
    usb_board_itf_t b;
    assert(usb_board_find(c, sizeof c, &b) && b.net && b.console);
    assert(b.net_ctrl == 2 && b.net_data == 3 && b.net_alt == 1 && b.net_in == 0x84 && b.net_out == 4 && b.net_notif == 0x83 && b.mac_string == 6);
    assert(b.con_ctrl == 0 && b.con_data == 1 && b.con_in == 0x82 && b.con_out == 2 && b.net_in_mps == 64);
    for (int it = 0; it < 300000; it++) {
        size_t len = rand() % (sizeof c + 1); uint8_t *x = malloc(len ? len : 1); memcpy(x, c, len);
        for (int k = rand() % 5; k > 0 && len; k--) x[rand() % len] = rand();
        usb_board_find(x, len, &b); free(x);
    }
    puts("ncm: all tests passed");
}
