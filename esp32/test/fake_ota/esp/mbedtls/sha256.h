// mbedTLS's calls on the agent's own SHA-256.
#pragma once
#include <string.h>
#include "ag_text.h"
typedef ag_sha256_t mbedtls_sha256_context;
static inline void mbedtls_sha256_init(mbedtls_sha256_context *c) { memset(c, 0, sizeof *c); }
static inline int mbedtls_sha256_starts(mbedtls_sha256_context *c, int is224) { (void)is224; ag_sha256_begin(c); return 0; }
static inline int mbedtls_sha256_update(mbedtls_sha256_context *c, const unsigned char *p, size_t n) { ag_sha256_add(c, p, n); return 0; }
static inline int mbedtls_sha256_finish(mbedtls_sha256_context *c, unsigned char out[32]) {
    char hex[65];
    ag_sha256_end(c, hex);
    for (int i = 0; i < 32; i++) {
        int a = hex[2 * i], b = hex[2 * i + 1];
        out[i] = (unsigned char)((a <= '9' ? a - '0' : a - 'a' + 10) << 4 | (b <= '9' ? b - '0' : b - 'a' + 10));
    }
    return 0;
}
static inline void mbedtls_sha256_free(mbedtls_sha256_context *c) { (void)c; }
