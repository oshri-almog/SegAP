// DNS questions and the names in DHCP messages (package FWD): plain C, tested on a PC (test/test_dns.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// Makes the answer to a DNS question in place: one address for every name, ip 0 = "can't tell now". Its length, 0 = no
// answer. size: of the buffer.
size_t net_dns_answer(uint8_t *p, size_t len, size_t size, uint32_t ip);
// The device's MAC and name (option 12, unprintable characters replaced) in a DHCP message. false: not one, or no name.
bool net_dhcp_name(const uint8_t *msg, size_t len, uint8_t mac[6], char name[33]);
