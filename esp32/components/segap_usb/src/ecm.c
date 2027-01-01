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
