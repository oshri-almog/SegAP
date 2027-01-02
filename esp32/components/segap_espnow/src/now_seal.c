#include "now_seal.h"
#include <string.h>
#include "mbedtls/ccm.h"
#include "mbedtls/platform_util.h"

#define NONCE 13

uint32_t seal_u32(const uint8_t *p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }
static void put_u32(uint8_t *p, uint32_t v) { for (int i = 0; i < 4; i++) p[i] = v >> (8 * i); }
void seal_wipe(void *p, size_t n) { mbedtls_platform_zeroize(p, n); }

bool seal_head(const uint8_t *m, size_t n, seal_head_t *h) {
    if (n < SEAL_HEAD + SEAL_TAG || n > SEAL_MAX || m[0] != 'S' || m[1] != 'G' || m[2] != 1) return false;
    h->type = m[3];
    memcpy(h->mac, m + 4, 6);
    h->counter = seal_u32(m + 10);
    return true;
}

// Sender, type and counter: no two messages with one key have the same
static void make_nonce(const uint8_t *m, uint8_t nonce[NONCE]) {
    memset(nonce, 0, NONCE);
    memcpy(nonce, m + 4, 6);
    nonce[6] = m[3];
    memcpy(nonce + 7, m + 10, 4);
}

size_t seal_close(const uint8_t key[16], const seal_head_t *h, const uint8_t *inside, size_t n, uint8_t out[SEAL_MAX]) {
    if (n > SEAL_INSIDE) return 0;
    uint8_t nonce[NONCE];
    memcpy(out, (uint8_t[4]){ 'S', 'G', 1, h->type }, 4);
    memcpy(out + 4, h->mac, 6);
    put_u32(out + 10, h->counter);
    make_nonce(out, nonce);
    mbedtls_ccm_context c;
    mbedtls_ccm_init(&c);
    bool ok = !mbedtls_ccm_setkey(&c, MBEDTLS_CIPHER_ID_AES, key, 128) &&
        !mbedtls_ccm_encrypt_and_tag(&c, n, nonce, NONCE, out, SEAL_HEAD, inside, out + SEAL_HEAD, out + SEAL_HEAD + n, SEAL_TAG);
    mbedtls_ccm_free(&c);
    return ok ? SEAL_HEAD + n + SEAL_TAG : 0;
}

int seal_open(const uint8_t key[16], const uint8_t *m, size_t n, uint8_t inside[SEAL_INSIDE]) {
    seal_head_t h;
    if (!seal_head(m, n, &h)) return -1;
    uint8_t nonce[NONCE];
    make_nonce(m, nonce);
    n -= SEAL_HEAD + SEAL_TAG;
    mbedtls_ccm_context c;
    mbedtls_ccm_init(&c);
    bool ok = !mbedtls_ccm_setkey(&c, MBEDTLS_CIPHER_ID_AES, key, 128) &&
        !mbedtls_ccm_auth_decrypt(&c, n, nonce, NONCE, m, SEAL_HEAD, m + SEAL_HEAD, inside, m + SEAL_HEAD + n, SEAL_TAG);
    mbedtls_ccm_free(&c);
    return ok ? (int)n : -1;
}

// ---------------------------------------------------------------- values

static size_t put_text(uint8_t *out, size_t room, const char *s) {
    size_t n = strlen(s);
    if (room < n + 1) return 0;
    out[0] = n;
    memcpy(out + 1, s, n);
    return n + 1;
}

static size_t get_text(const uint8_t *in, size_t n, char *s, size_t size) {
    if (!n || in[0] >= size || in[0] >= n) return 0;
    memcpy(s, in + 1, in[0]);
    s[in[0]] = 0;
    return in[0] + 1u;
}

size_t seal_put(uint8_t *out, size_t room, const seal_value_t *v) {
    size_t n = 1, k;
    if (!room) return 0;
    out[0] = v->kind;
    if (!(k = put_text(out + n, room - n, v->name))) return 0;
    n += k;
    if (!(k = put_text(out + n, room - n, v->unit))) return 0;
    n += k;
    if (v->kind == SEAL_TEXT) return (k = put_text(out + n, room - n, v->text)) ? n + k : 0;
    if (room - n < (v->kind == SEAL_BOOL ? 1 : 4)) return 0;
    if (v->kind == SEAL_BOOL) { out[n] = v->yes; return n + 1; }
    uint32_t w;
    memcpy(&w, v->kind == SEAL_I32 ? (const void *)&v->i32 : &v->f32, 4);
    put_u32(out + n, w);
    return n + 4;
}

size_t seal_get(const uint8_t *in, size_t n, seal_value_t *v) {
    size_t at = 1, k;
    memset(v, 0, sizeof *v);
    if (n < 1 || in[0] > SEAL_I32) return 0;
    v->kind = in[0];
    if (!(k = get_text(in + at, n - at, v->name, sizeof v->name))) return 0;
    at += k;
    if (!(k = get_text(in + at, n - at, v->unit, sizeof v->unit))) return 0;
    at += k;
    if (v->kind == SEAL_TEXT) return (k = get_text(in + at, n - at, v->text, sizeof v->text)) ? at + k : 0;
    if (n - at < (v->kind == SEAL_BOOL ? 1 : 4)) return 0;
    if (v->kind == SEAL_BOOL) { v->yes = in[at]; return at + 1; }
    uint32_t w = seal_u32(in + at);
    memcpy(v->kind == SEAL_I32 ? (void *)&v->i32 : &v->f32, &w, 4);
    return at + 4;
}
