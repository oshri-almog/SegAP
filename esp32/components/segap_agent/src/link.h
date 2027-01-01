// A TLS connection to a named server, checked against the built-in root certificates (the management server's is from
// Let's Encrypt). For tasks with a PSRAM stack too: nothing in here touches flash.
#pragma once
#include "esp_netif_ip_addr.h"
#include "esp_tls.h"
#include "http.h"

typedef struct { esp_tls_t *tls; int fd; } link_t;

// ip: connect there, whatever DNS says; the certificate and SNI are the name's in any case. 0 = look the name up.
// false: `why` (160 bytes) says it for the user.
bool ag_link_open(link_t *l, const char *name, esp_ip4_addr_t ip, uint16_t port, uint32_t timeout_ms, char *why);
bool ag_link_wait(link_t *l, uint32_t ms);                     // something to read, at most that long
int ag_link_read(link_t *l, void *buf, size_t size);           // bytes, 0 = nothing right now, -1 = the connection is over
bool ag_link_write(link_t *l, const void *data, size_t n);     // all of it, at most 30 s
void ag_link_close(link_t *l);

// Reads one answer. left/left_n: the bytes that came after it (only with h->head_only). NULL = done, else what went wrong.
const char *ag_link_answer(link_t *l, http_t *h, uint8_t *buf, size_t size, uint32_t timeout_ms, const uint8_t **left, size_t *left_n);
