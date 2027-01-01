#include "dns_rules.h"
#include <string.h>

static void put16(uint8_t *p, uint16_t v) { p[0] = (uint8_t)(v >> 8); p[1] = (uint8_t)v; }
static uint16_t get16(const uint8_t *p) { return (uint16_t)(p[0] << 8 | p[1]); }

size_t net_dns_answer(uint8_t *p, size_t len, size_t size, uint32_t ip) {
    if (len < 12 || (p[2] & 0xF8) || get16(p + 4) != 1) return 0;       // not a plain question, or not exactly one
    size_t at = 12;
    while (at < len && p[at]) {
        if (p[at] > 63) return 0;
        at += (size_t)p[at] + 1;
    }
    if (at + 5 > len) return 0;
    uint16_t type = get16(p + at + 1), class = get16(p + at + 3);
    size_t end = at + 5;
    p[2] = (uint8_t)(0x84 | (p[2] & 1));                                // an answer, from the one who knows
    p[3] = ip ? 0x80 : 0x82;                                            // 2: server failure
    memset(p + 6, 0, 6);
    if (!ip || type != 1 || class != 1 || end + 16 > size) return end;  // an empty answer: no such record
    static const uint8_t head[12] = { 0xC0, 12, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4 };     // the question's name, A, IN, to be kept 0 s
    p[7] = 1;
    memcpy(p + end, head, 12);
    put16(p + end + 12, (uint16_t)(ip >> 16));
    put16(p + end + 14, (uint16_t)ip);
    return end + 16;
}

bool net_dhcp_name(const uint8_t *m, size_t len, uint8_t mac[6], char name[33]) {
    static const uint8_t cookie[4] = { 0x63, 0x82, 0x53, 0x63 };
    if (len < 240 || m[0] != 1 || m[1] != 1 || m[2] != 6 || memcmp(m + 236, cookie, 4)) return false;
    memcpy(mac, m + 28, 6);
    for (size_t at = 240; at < len && m[at] != 255;) {
        if (m[at] == 0) { at++; continue; }
        if (at + 2 > len || at + 2 + m[at + 1] > len) return false;
        size_t n = m[at + 1];
        if (m[at] == 12) {
            const uint8_t *s = m + at + 2;
            while (n && !s[n - 1]) n--;         // some devices send the final 0 too
            if (n > 32) n = 32;
            for (size_t i = 0; i < n; i++) name[i] = s[i] >= 32 && s[i] < 127 && s[i] != '"' && s[i] != '\\' && s[i] != '<' ? (char)s[i] : '?';
            name[n] = 0;
            return n > 0;
        }
        at += 2 + n;
    }
    return false;
}
