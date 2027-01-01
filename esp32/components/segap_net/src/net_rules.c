#include "net_rules.h"

bool net_ip_parse(const char *s, uint32_t *ip) {
    uint32_t v = 0;
    for (int part = 0; s && part < 4; part++) {
        int n = 0, x = 0;
        while (*s >= '0' && *s <= '9' && n < 4) { x = x * 10 + (*s++ - '0'); n++; }
        if (n < 1 || n > 3 || x > 255 || *s != (part < 3 ? '.' : 0)) return false;
        v = v << 8 | (uint32_t)x;
        if (part < 3) s++;
        else { *ip = v; return true; }
    }
    return false;
}

static int hex(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    c |= 32;
    return c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1;
}

bool net_mac_parse(const char *s, uint8_t mac[6]) {
    if (!s) return false;
    for (int i = 0; i < 6; i++) {
        if (i && (*s == ':' || *s == '-')) s++;
        int a = hex(s[0]), b = a < 0 ? -1 : hex(s[1]);
        if (b < 0) return false;
        mac[i] = (uint8_t)(a << 4 | b);
        s += 2;
    }
    return !*s;
}

int net_prefix(uint32_t mask) {
    int n = 0;
    while (mask & 0x80000000u) { n++; mask <<= 1; }
    return n;
}

bool net_overlap(uint32_t ip1, uint32_t m1, uint32_t ip2, uint32_t m2) {
    if (!ip1 || !ip2) return false;
    return ((ip1 ^ ip2) & m1 & m2) == 0;
}

const net_subnet_t *net_clash(uint32_t ip, uint32_t mask, const void *own, const net_subnet_t *list, int n) {
    for (int i = 0; i < n; i++) {
        if (own && list[i].own == own) continue;
        if (net_overlap(ip, mask, list[i].ip, list[i].mask)) return &list[i];
    }
    return NULL;
}
