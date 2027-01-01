// test/run.sh net: addresses and subnets (net_rules)
#include "net_rules.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define IP(a, b, c, d) ((uint32_t)(a) << 24 | (b) << 16 | (c) << 8 | (d))

static void test_parse(void) {
    uint32_t ip = 7;
    uint8_t m[6];
    assert(net_ip_parse("192.168.4.1", &ip) && ip == IP(192, 168, 4, 1));
    assert(net_ip_parse("0.0.0.0", &ip) && ip == 0);
    const char *bad[] = { "", "1.2.3", "1.2.3.4.5", "256.1.1.1", "1.2.3.4 ", " 1.2.3.4", "1..2.3", "1.2.3.", "0001.2.3.4", "a.b.c.d", "1,2,3,4", "-1.2.3.4" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) assert(!net_ip_parse(bad[i], &ip));
    assert(!net_ip_parse(NULL, &ip) && ip == 0);
    assert(net_mac_parse("0e-5E-a1-00-00-0f", m) && m[0] == 14 && m[5] == 15);
    const char *badmac[] = { "", "0e", "0e:5e:a1:00:00", "0e:5e:a1:00:00:1", "0e:5e:a1:00:00:01:", "0e:5e:a1:00:00:0g", "0e::5ea1000001" };
    for (size_t i = 0; i < sizeof badmac / sizeof *badmac; i++) assert(!net_mac_parse(badmac[i], m));
    assert(!net_mac_parse(NULL, m));
    assert(net_mask(24) == 0xFFFFFF00u && net_mask(0) == 0 && net_mask(32) == 0xFFFFFFFFu && net_mask(99) == 0xFFFFFFFFu);
    for (int i = 0; i <= 32; i++) assert(net_prefix(net_mask(i)) == i);
}

static void test_subnets(void) {
    assert(net_overlap(IP(192,168,4,1), net_mask(24), IP(192,168,4,77), net_mask(24)));
    assert(net_overlap(IP(192,168,0,1), net_mask(16), IP(192,168,4,77), net_mask(24)));
    assert(net_overlap(IP(192,168,4,77), net_mask(24), IP(192,168,0,1), net_mask(16)));
    assert(!net_overlap(IP(192,168,4,1), net_mask(24), IP(192,168,5,1), net_mask(24)));
    assert(!net_overlap(0, net_mask(24), 0, net_mask(24)));
    int a, b;
    net_subnet_t s[] = { { IP(192,168,4,9), net_mask(24), &a, "A" }, { IP(192,168,4,3), net_mask(24), &b, "B" }, { NET_TAILNET, NET_TAILNET_MASK, NULL, "T" } };
    assert(net_clash(IP(192,168,4,1), net_mask(24), NULL, s, 3) == &s[0]);
    assert(net_clash(IP(192,168,4,1), net_mask(24), &a, s, 3) == &s[1]);
    assert(net_clash(IP(100,100,1,1), net_mask(24), &a, s, 3) == &s[2]);
    assert(!net_clash(IP(10,0,0,1), net_mask(24), NULL, s, 3) && !net_clash(IP(192,168,4,1), net_mask(24), NULL, s, 0));
}

int main(void) {
    test_parse();
    test_subnets();
    puts("net: all tests passed");
}
