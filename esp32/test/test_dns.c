// test/run.sh dns
#include "dns_rules.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define IP(a, b, c, d) ((uint32_t)(a) << 24 | (b) << 16 | (c) << 8 | (d))

static bool dhcp(const uint8_t *opt, size_t n, char name[33]) {
    uint8_t *m = calloc(1, 240 + n), mac[6];
    m[0] = 1; m[1] = 1; m[2] = 6;
    memcpy(m + 28, "\x0e\x5e\xa1\0\0\x07", 6);
    memcpy(m + 236, "\x63\x82\x53\x63", 4);
    memcpy(m + 240, opt, n);
    bool ok = net_dhcp_name(m, 240 + n, mac, name);
    if (ok) assert(mac[5] == 7);
    uint8_t mac2[6]; char x[33];
    for (size_t k = 0; k < 240; k += 7) assert(!net_dhcp_name(m, k, mac2, x));
    m[236] = 0;
    assert(!net_dhcp_name(m, 240 + n, mac2, x));
    free(m);
    return ok;
}

static void test_dhcp_name(void) {
    char n[33];
    assert(dhcp((const uint8_t *)"\x35\x01\x03\x0c\x05phone\xff", 11, n) && !strcmp(n, "phone"));
    assert(dhcp((const uint8_t *)"\0\0\x0c\x06phone\0\xff", 11, n) && !strcmp(n, "phone"));
    assert(dhcp((const uint8_t *)"\x0c\x05phone", 7, n) && !strcmp(n, "phone"));        // no end mark
    assert(dhcp((const uint8_t *)"\x0c\x06" "a<b\"\x01\xc3", 8, n) && !strcmp(n, "a?b???"));
    assert(!dhcp((const uint8_t *)"\x0c\x06phone", 7, n) && !dhcp((const uint8_t *)"\x0c", 1, n) && !dhcp((const uint8_t *)"\x0c\0\xff", 3, n));
    assert(!dhcp((const uint8_t *)"\xff\x0c\x05phone", 8, n) && !dhcp((const uint8_t *)"\x0c\x02\0\0", 4, n) && !dhcp((const uint8_t *)"\x35\xff\x03", 3, n));
    uint8_t o[70] = { 12, 60 };
    memset(o + 2, 'x', 60);
    assert(dhcp(o, 62, n) && strlen(n) == 32);
    srand(2);
    for (int i = 0; i < 200000; i++) {
        size_t k = (size_t)rand() % 70;
        for (size_t j = 0; j < k; j++) o[j] = (uint8_t)(rand() % 3 ? rand() % 20 : rand());
        dhcp(o, k, n);
    }
}

// ---------------------------------------------------------------- DNS on the hotspot

// Runs in an allocation of exactly `size` bytes. Returns the length; out (if given) gets the answer.
static size_t dns(const uint8_t *q, size_t n, size_t size, uint32_t ip, uint8_t *out) {
    uint8_t *p = malloc(size ? size : 1);
    memcpy(p, q, n);
    size_t k = net_dns_answer(p, n, size, ip);
    assert(k <= size);
    if (out) memcpy(out, p, k);
    free(p);
    return k;
}

static void test_dns(void) {
    // "a.example", type A, with recursion wanted, and an EDNS record behind it that is left out of the answer
    static const uint8_t q[] = { 0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 1, 'a', 7, 'e', 'x', 'a', 'm', 'p', 'l', 'e', 0, 0, 1, 0, 1,
        0, 0, 41, 4, 208, 0, 0, 0, 0, 0, 0 };
    const size_t name_end = 27;
    uint8_t a[600];
    assert(dns(q, sizeof q, 512, IP(192, 168, 4, 1), a) == name_end + 16);
    static const uint8_t head[12] = { 0x12, 0x34, 0x85, 0x80, 0, 1, 0, 1, 0, 0, 0, 0 };
    static const uint8_t tail[16] = { 0xC0, 12, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4, 192, 168, 4, 1 };
    assert(!memcmp(a, head, 12) && !memcmp(a + 12, q + 12, name_end - 12) && !memcmp(a + name_end, tail, 16));
    // no address now: server failure; another type: an empty answer; no room for the record: an empty answer
    assert(dns(q, sizeof q, 512, 0, a) == name_end && a[3] == 0x82 && !a[7] && !a[11]);
    uint8_t w[600];
    memcpy(w, q, sizeof q); w[24] = 28;
    assert(dns(w, sizeof q, 512, IP(192, 168, 4, 1), a) == name_end && a[3] == 0x80 && !a[7]);
    assert(dns(q, name_end, name_end, IP(192, 168, 4, 1), a) == name_end && !a[7]);
    // refused: an answer, another kind of request, two questions, a compressed name, a name without an end
    memcpy(w, q, sizeof q); w[2] = 0x81; assert(!dns(w, sizeof q, 512, 1, NULL));
    memcpy(w, q, sizeof q); w[2] = 0x28; assert(!dns(w, sizeof q, 512, 1, NULL));
    memcpy(w, q, sizeof q); w[5] = 2; assert(!dns(w, sizeof q, 512, 1, NULL));
    memcpy(w, q, sizeof q); w[12] = 0xC0; assert(!dns(w, sizeof q, 512, 1, NULL));
    memcpy(w, q, sizeof q); w[14] = 63; assert(!dns(w, sizeof q, 512, 1, NULL));
    for (size_t n = 0; n < name_end; n++) assert(!dns(q, n, n, 1, NULL));
    for (int i = 0; i < 300000; i++) {
        size_t n = (size_t)rand() % 80;
        for (size_t k = 0; k < n; k++) w[k] = (uint8_t)(rand() % 3 ? rand() % 6 : rand());
        if (n > 5) { w[2] &= 1; w[4] = 0; w[5] = 1; }
        dns(w, n, n + (size_t)rand() % 20, 0xC0A80401, NULL);
    }
}

int main(void) {
    test_dhcp_name();
    test_dns();
    puts("dns: all tests passed");
}
