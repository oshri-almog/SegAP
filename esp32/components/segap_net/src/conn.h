// Connections through this device: address translation, answers between LANs, the uplink each one stays on. Plain C; time and random from
// the caller. Addresses and ports in network byte order, as they stand in the packet. Only in lwIP's task.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
    uint8_t proto;
    uint32_t src, dst;
    uint16_t sport, dport;      // ICMP echo: both are its id
    uint8_t tcp_flags;
    bool later_part;            // of a packet in several parts: has no ports, follows the first one (ip_id)
    bool first_part;
    bool echo;                  // ICMP: a question, not an answer
    uint16_t ip_id;
    uint32_t seq, ack, len;     // TCP; host byte order
} conn_key_t;

// What a packet belongs to (n: bytes from the IP header on that can be read). False: nothing this table can follow.
bool conn_key(const uint8_t *ip, size_t n, conn_key_t *k);
// Another sender or receiver, its port (or echo id), checksums. Also for the head of a packet that an ICMP error quotes.
void conn_rewrite(uint8_t *ip, size_t n, bool sender, uint32_t addr, uint16_t port);

// alloc: once, 60 bytes per entry and 14 KB (PSRAM)
bool conn_init(size_t entries, void *(*alloc)(size_t));
// From inside. translate: our address on the way out, 0 = remembered only. *port: the outside port to use. False: no room, or not the
// beginning of a connection: TCP is then refused, the rest dropped.
bool conn_out(const conn_key_t *k, uint8_t ifx, uint32_t translate, uint32_t now, uint32_t random, uint16_t *port);
int conn_uplink(const conn_key_t *k, uint32_t now);                         // the interface this connection began on, -1 = new
bool conn_in(const conn_key_t *k, uint8_t ifx, uint32_t now, uint32_t *ip, uint16_t *port);     // an answer to our address: the device's
bool conn_answer(const conn_key_t *k, uint32_t now);                        // the other direction of a remembered connection
// An ICMP error that came to `ifx`: quoted = the IP header and 8 bytes it carries. Finds the connection and rewrites the quote for the
// device (addresses, ports, checksums). *ip: where the error goes. False: about nothing we know.
bool conn_error(uint8_t *quoted, size_t n, uint8_t ifx, uint32_t now, uint32_t *ip);
// An ICMP error that a device sends about a packet that came to it. *ours: our address on the way out, and *ifx that way; 0 = nothing
// is translated. False: about nothing we know.
bool conn_error_out(uint8_t *quoted, size_t n, uint32_t now, uint8_t *ifx, uint32_t *ours);
// Ends what is translated on an interface, except to the address `but` (0 = all). rst: called for each TCP connection that isn't over
// (k as the device sent it) with what the device must be told.
typedef void (*conn_rst_fn)(const conn_key_t *k, uint32_t seq, uint32_t ack);
void conn_end(uint8_t ifx, uint32_t but, conn_rst_fn rst);
int conn_count(void);
