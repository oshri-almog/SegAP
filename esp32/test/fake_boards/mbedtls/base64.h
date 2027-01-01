#pragma once
#include <string.h>
// "Encodes" to the same text: the pretended boards read it as it is.
static inline int mbedtls_base64_encode(unsigned char *out, size_t size, size_t *n, const unsigned char *in, size_t len) { if (len + 1 > size) return 1; memcpy(out, in, len); out[len] = 0; *n = len; return 0; }
