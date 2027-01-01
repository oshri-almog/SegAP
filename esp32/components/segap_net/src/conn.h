// Connections through the board: address translation, answers between LANs, the uplink each one stays on. Plain C; time and random from
// the caller. Addresses and ports in network byte order, as they stand in the packet. Only in lwIP's task.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct { uint8_t proto; uint32_t src, dst; uint16_t sport, dport; uint8_t tcp_flags; bool later_part; uint16_t ip_id; } conn_key_t;   // ICMP echo: both ports are its id
bool conn_init(size_t entries, void *(*alloc)(size_t));
// From inside. translate: our address on the way out, 0 = remembered only. *port: the outside port to use. False: no room or not allowed.
bool conn_out(const conn_key_t *k, uint8_t ifx, uint32_t translate, uint32_t now, uint32_t random, uint16_t *port);
int conn_uplink(const conn_key_t *k);                                        // the interface this connection began on, -1 = new
bool conn_in(const conn_key_t *k, uint8_t ifx, uint32_t now, uint32_t *ip, uint16_t *port);     // an answer to our address: the device's
bool conn_answer(const conn_key_t *k, uint32_t now);                        // the other direction of a remembered connection
// An ICMP error that came to `ifx`: quoted = the IP header and 8 bytes it carries. Finds the connection and rewrites the quote for the
// device (addresses, ports, checksums). *ip: where the error goes. False: about nothing we know.
bool conn_error(uint8_t *quoted, size_t n, uint8_t ifx, uint32_t now, uint32_t *ip);
// Ends all of an interface. rst: called for each TCP connection with what the device must be told.
typedef void (*conn_rst_fn)(const conn_key_t *k, uint32_t seq, uint32_t ack);
void conn_end(uint8_t ifx, conn_rst_fn rst);
void conn_seen_tcp(const conn_key_t *k, bool from_inside, uint32_t seq, uint32_t ack, size_t len);
int conn_count(void);
