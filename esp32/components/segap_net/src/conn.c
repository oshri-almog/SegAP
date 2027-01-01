#include "conn.h"

// stub: FWD
bool conn_init(size_t entries, void *(*alloc)(size_t)) { return true; }
bool conn_out(const conn_key_t *k, uint8_t ifx, uint32_t translate, uint32_t now, uint32_t random, uint16_t *port) { return false; }
int conn_uplink(const conn_key_t *k) { return -1; }
bool conn_in(const conn_key_t *k, uint8_t ifx, uint32_t now, uint32_t *ip, uint16_t *port) { return false; }
bool conn_answer(const conn_key_t *k, uint32_t now) { return false; }
bool conn_error(uint8_t *quoted, size_t n, uint8_t ifx, uint32_t now, uint32_t *ip) { return false; }
void conn_end(uint8_t ifx, conn_rst_fn rst) { }
void conn_seen_tcp(const conn_key_t *k, bool from_inside, uint32_t seq, uint32_t ack, size_t len) { }
int conn_count(void) { return 0; }
