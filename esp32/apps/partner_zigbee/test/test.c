#include <assert.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
static char out[400];
static void say(const char *f, ...) { va_list a; va_start(a, f); vsnprintf(out, sizeof out, f, a); va_end(a); }
#include "print.inc"
#include "value.inc"

static void frame(const char *hex, const char *want) {
    frame_t x = { .rssi = -50, .lqi = 200, .channel = 15 };
    unsigned b;
    int n = 0;
    for (const char *p = hex; sscanf(p, "%2x", &b) == 1; p += 3) { if (n < 48) x.data[n] = b; n++; if (!p[2]) break; }
    x.len = n;
    print(&x);
    puts(out);
    if (!strstr(out, want)) { printf("  WANTED: %s\n", want); exit(1); }
}
static void value(int type, const void *v, const char *want) {
    char b[48];
    zb_value(type, v, b, sizeof b);
    printf("type 0x%02x: %s\n", type, b);
    if (strcmp(b, want)) { printf("  WANTED: %s\n", want); exit(1); }
}
int main(void) {
    frame("03 08 05 ff ff ff ff 07 00 00", "command pan 0xffff - -> 0xffff seq 5, beacon request");
    frame("00 80 0a 34 12 00 00 ff cf 00 00 00 22 84 00 00", "beacon pan 0x1234 0x0000 -> - seq 10, Zigbee, OPEN for joining");
    frame("00 80 0a 34 12 00 00 ff 4f 00 00 00 22 84 00 00", "Zigbee, closed for joining");
    frame("61 88 07 34 12 00 00 cd ab 48 02 00 00 00 00", "data pan 0x1234 0xabcd -> 0x0000 seq 7");
    frame("69 98 07 34 12 00 00 cd ab 0d 01 00 00 00 00", "encrypted by the MAC");
    frame("02 00 09 00 00", "ack pan - - -> - seq 9");
    frame("23 c8 01 34 12 00 00 ff ff 08 07 06 05 04 03 02 01 01 8e 00 00", "command pan 0x1234 0102030405060708 -> 0x0000 seq 1, association request");
    srand(1);
    for (int i = 0; i < 300000; i++) {
        frame_t x = { .len = rand() };
        for (int k = 0; k < 48; k++) x.data[k] = rand();
        print(&x);
    }
    int16_t t = -1250; value(0x29, &t, "-1250");
    uint16_t h = 4500; value(0x21, &h, "4500");
    uint8_t one = 1; value(0x10, &one, "1");
    float f = 2.5f; value(0x39, &f, "2.500");
    value(0x42, "\x05SegAPxx", "\"SegAP\"");
    uint64_t e = 0x0102030405060708; value(0xF0, &e, "0x102030405060708");
    uint8_t s24[] = { 0xFF, 0xFF, 0xFF }; value(0x2A, s24, "-1");
    uint16_t m = 0x21; value(0x19, &m, "0x21");
    value(0x48, &m, "(type 0x48)");
    puts("ok");
}
