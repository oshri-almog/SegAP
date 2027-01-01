#include "ecm.h"

static uint32_t r32(const uint8_t *p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }

bool cable_notice(cable_t *c, const uint8_t *d, size_t n) {
    if (n < 8 || d[0] != 0xA1) return false;
    const cable_t old = *c;
    if (d[1] == 0x00) {
        c->told = true;
        c->up = d[2] | d[3];
    } else if (d[1] == 0x2A && n >= 16) {       // bits/s down, up. Some send it a second later, or only its first 8 bytes
        uint32_t m = r32(d + 8) / 1000000;
        c->mbit = m > 65535 ? 65535 : (uint16_t)m;
    }
    return old.told != c->told || old.up != c->up || old.mbit != c->mbit;
}

bool cable_packet(cable_t *c, const uint8_t *d, size_t n, size_t mps) {
    if (c->part_n == 8 && n >= 8 && d[0] == 0xA1 && (d[1] == 0x00 || d[1] == 0x2A)) c->part_n = 0;     // the next one: its data never came
    if (n > sizeof c->part - c->part_n) n = sizeof c->part - c->part_n;
    for (size_t i = 0; i < n; i++) c->part[c->part_n++] = d[i];
    if (n && n == mps && c->part_n < sizeof c->part && !(c->part_n == 8 && !c->part[6] && !c->part[7])) return false;    // more follows
    n = c->part_n;
    c->part_n = 0;
    return cable_notice(c, c->part, n);
}
