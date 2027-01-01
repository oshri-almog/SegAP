#include "text.h"
#include <stdlib.h>
#include <string.h>

#define PSRAM_RESERVE (3u << 20)

#ifdef ESP_PLATFORM
#include "esp_heap_caps.h"
void *ag_big_alloc(size_t n) { return heap_caps_malloc_prefer(n, 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT, MALLOC_CAP_DEFAULT); }
void *ag_big_realloc(void *p, size_t n) { return heap_caps_realloc_prefer(p, n, 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT, MALLOC_CAP_DEFAULT); }
void *ag_psram_alloc(size_t n) {
    return heap_caps_get_free_size(MALLOC_CAP_SPIRAM) < n + PSRAM_RESERVE ? NULL : heap_caps_malloc(n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
}
size_t ag_psram_total(void) { return heap_caps_get_total_size(MALLOC_CAP_SPIRAM); }
#else
size_t ag_pc_psram = 32u << 20;         // for the tests: how much is left
void *ag_psram_alloc(size_t n) { return ag_pc_psram < n + PSRAM_RESERVE ? NULL : malloc(n); }
size_t ag_psram_total(void) { return 32u << 20; }
void *ag_big_alloc(size_t n) { return malloc(n); }
void *ag_big_realloc(void *p, size_t n) { return realloc(p, n); }
#endif

void ag_wipe(void *p, size_t n) {
    volatile uint8_t *b = p;
    while (n--) *b++ = 0;
}

// Length of the valid UTF-8 character at s, 0 = invalid. At most n bytes are read.
static size_t utf8_char(const uint8_t *s, size_t n) {
    uint8_t c = s[0];
    if (c < 0x80) return 1;
    size_t len = c >= 0xC2 && c <= 0xDF ? 2 : (c & 0xF0) == 0xE0 ? 3 : c >= 0xF0 && c <= 0xF4 ? 4 : 0;
    if (!len || len > n) return 0;
    for (size_t i = 1; i < len; i++) if ((s[i] & 0xC0) != 0x80) return 0;
    if (c == 0xE0 && s[1] < 0xA0) return 0;     // longer than needed
    if (c == 0xED && s[1] > 0x9F) return 0;     // surrogates
    if (c == 0xF0 && s[1] < 0x90) return 0;
    if (c == 0xF4 && s[1] > 0x8F) return 0;
    return len;
}

bool ag_utf8_ok(const char *s, size_t n) {
    for (size_t i = 0, k; i < n; i += k) if (!(k = utf8_char((const uint8_t *)s + i, n - i))) return false;
    return true;
}

void ag_utf8_clean(char *s) {
    for (size_t n = strlen(s), k; n; s += k, n -= k) {
        k = utf8_char((uint8_t *)s, n);
        if (!k) { *s = '?'; k = 1; }
    }
}

void ag_clip(char *dst, const char *src, size_t max) {
    size_t n = strlen(src), i = 0, k;
    while (i < n && (k = utf8_char((const uint8_t *)src + i, n - i), i + (k ? k : 1) <= max)) i += k ? k : 1;
    memcpy(dst, src, i);
    dst[i] = 0;
    ag_utf8_clean(dst);
}

void ag_add_text_opt(cJSON *o, const char *key, const char *s, size_t max) {
    if (!s || !*s) return;
    char *t = ag_big_alloc(max + 1);
    if (!t) return;
    ag_clip(t, s, max);
    cJSON_AddStringToObject(o, key, t);
    free(t);
}

void ag_add_text(cJSON *o, const char *key, const char *s, size_t max) {
    if (s && *s) ag_add_text_opt(o, key, s, max);
    else cJSON_AddNullToObject(o, key);
}

void ag_add_int(cJSON *o, const char *key, double v, bool known) {
    if (known) cJSON_AddNumberToObject(o, key, v);
    else cJSON_AddNullToObject(o, key);
}

bool ag_json_depth_ok(const char *s, size_t n, int max) {
    int depth = 0;
    bool text = false;
    for (size_t i = 0; i < n; i++) {
        if (text) {
            if (s[i] == '\\') i++;
            else if (s[i] == '"') text = false;
        } else if (s[i] == '"') text = true;
        else if (s[i] == '{' || s[i] == '[') { if (++depth > max) return false; }
        else if (s[i] == '}' || s[i] == ']') depth--;
    }
    return true;
}

cJSON *ag_json_parse(const char *s, size_t n) {
    if (!ag_json_depth_ok(s, n, 32)) return NULL;
    cJSON *o = cJSON_ParseWithLength(s, n);
    if (cJSON_IsObject(o)) return o;
    cJSON_Delete(o);
    return NULL;
}

const char *ag_json_str(const cJSON *o, const char *key) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    return cJSON_IsString(v) && v->valuestring ? v->valuestring : "";
}

size_t ag_b64_encode(const uint8_t *in, size_t n, char *out) {
    static const char a[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    char *o = out;
    for (size_t i = 0; i < n; i += 3) {
        uint32_t v = in[i] << 16 | (i + 1 < n ? in[i + 1] << 8 : 0) | (i + 2 < n ? in[i + 2] : 0);
        *o++ = a[v >> 18];
        *o++ = a[v >> 12 & 63];
        *o++ = i + 1 < n ? a[v >> 6 & 63] : '=';
        *o++ = i + 2 < n ? a[v & 63] : '=';
    }
    *o = 0;
    return o - out;
}

static int b64_digit(char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    return c == '+' ? 62 : c == '/' ? 63 : -1;
}

long ag_b64_size(const char *s) {
    size_t n = strlen(s), pad = 0;
    if (n % 4) return -1;
    while (pad < 2 && pad < n && s[n - 1 - pad] == '=') pad++;
    for (size_t i = 0; i < n - pad; i++) if (b64_digit(s[i]) < 0) return -1;
    if (pad && b64_digit(s[n - 1 - pad]) & (pad == 1 ? 3 : 15)) return -1;      // bits that belong to no byte
    return n / 4 * 3 - pad;
}

void ag_b64_decode(const char *s, uint8_t *out) {
    for (; *s; s += 4) {
        uint32_t v = b64_digit(s[0]) << 18 | b64_digit(s[1]) << 12;
        *out++ = v >> 16;
        if (s[2] == '=') return;
        v |= b64_digit(s[2]) << 6;
        *out++ = v >> 8;
        if (s[3] == '=') return;
        *out++ = v | b64_digit(s[3]);
    }
}

static void sha256_block(uint32_t h[8], const uint8_t *p) {
    static const uint32_t k[64] = {
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
        0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
        0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
        0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2 };
#define ROR(x, n) ((x) >> (n) | (x) << (32 - (n)))
    uint32_t w[64], v[8];
    for (int i = 0; i < 16; i++) w[i] = (uint32_t)p[4 * i] << 24 | p[4 * i + 1] << 16 | p[4 * i + 2] << 8 | p[4 * i + 3];
    for (int i = 16; i < 64; i++) {
        uint32_t a = w[i - 15], b = w[i - 2];
        w[i] = w[i - 16] + (ROR(a, 7) ^ ROR(a, 18) ^ a >> 3) + w[i - 7] + (ROR(b, 17) ^ ROR(b, 19) ^ b >> 10);
    }
    memcpy(v, h, sizeof v);
    for (int i = 0; i < 64; i++) {
        uint32_t a = v[0], e = v[4];
        uint32_t t1 = v[7] + (ROR(e, 6) ^ ROR(e, 11) ^ ROR(e, 25)) + ((e & v[5]) ^ (~e & v[6])) + k[i] + w[i];
        uint32_t t2 = (ROR(a, 2) ^ ROR(a, 13) ^ ROR(a, 22)) + ((a & v[1]) ^ (a & v[2]) ^ (v[1] & v[2]));
        memmove(v + 1, v, 7 * sizeof *v);
        v[4] += t1;
        v[0] = t1 + t2;
    }
    for (int i = 0; i < 8; i++) h[i] += v[i];
}

void ag_sha256_begin(ag_sha256_t *s) {
    static const uint32_t h[8] = { 0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19 };
    memcpy(s->h, h, sizeof h);
    s->n = 0;
}

void ag_sha256_add(ag_sha256_t *s, const void *data, size_t n) {
    const uint8_t *p = data;
    size_t at = s->n % 64;
    s->n += n;
    if (at) {
        size_t k = 64 - at < n ? 64 - at : n;
        memcpy(s->rest + at, p, k);
        p += k;
        n -= k;
        if (at + k < 64) return;
        sha256_block(s->h, s->rest);
    }
    for (; n >= 64; p += 64, n -= 64) sha256_block(s->h, p);
    memcpy(s->rest, p, n);
}

void ag_sha256_end(ag_sha256_t *s, char hex[65]) {
    static const uint8_t pad[64] = { 0x80 };
    uint64_t bits = s->n * 8;
    uint8_t len[8];
    ag_sha256_add(s, pad, 1 + (119 - s->n % 64) % 64);
    for (int i = 0; i < 8; i++) len[i] = bits >> (56 - 8 * i);
    ag_sha256_add(s, len, 8);
    for (int i = 0; i < 64; i++) hex[i] = "0123456789abcdef"[s->h[i / 8] >> (28 - 4 * (i % 8)) & 15];
    hex[64] = 0;
}

bool ag_hex_ok(const char *s, size_t n) { return strlen(s) == n && strspn(s, "0123456789abcdef") == n; }

bool ag_id_ok(const char *s, size_t max, const char *more) {
    size_t n = strlen(s);
    if (n < 1 || n > max) return false;
    for (; *s; s++) {
        bool plain = (*s >= '0' && *s <= '9') || (*s >= 'a' && *s <= 'z') || (*s >= 'A' && *s <= 'Z');
        if (!plain && !strchr(more, *s)) return false;
    }
    return true;
}

bool ag_serial_ok(const char *s, char out[13]) {
    size_t n = 0;
    for (; *s; s++) {
        if (*s == ':' || *s == '-' || *s == ' ') continue;
        bool hex = (*s >= '0' && *s <= '9') || ((*s | 32) >= 'a' && (*s | 32) <= 'f');
        if (!hex || n == 12) return false;
        out[n++] = *s >= 'a' ? *s - 32 : *s;
    }
    out[n] = 0;
    return n == 12;
}

static void sha1_block(uint32_t h[5], const uint8_t *p) {
    uint32_t w[80], a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
#define ROL(x, n) ((x) << (n) | (x) >> (32 - (n)))
    for (int i = 0; i < 16; i++) w[i] = (uint32_t)p[4 * i] << 24 | p[4 * i + 1] << 16 | p[4 * i + 2] << 8 | p[4 * i + 3];
    for (int i = 16; i < 80; i++) w[i] = ROL(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    for (int i = 0; i < 80; i++) {
        uint32_t f = i < 20 ? ((b & c) | (~b & d)) + 0x5A827999 : i < 40 ? (b ^ c ^ d) + 0x6ED9EBA1 :
                     i < 60 ? ((b & c) | (b & d) | (c & d)) + 0x8F1BBCDC : (b ^ c ^ d) + 0xCA62C1D6;
        uint32_t t = ROL(a, 5) + f + e + w[i];
        e = d; d = c; c = ROL(b, 30); b = a; a = t;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
}

void ag_sha1(const uint8_t *in, size_t n, uint8_t out[20]) {
    uint32_t h[5] = { 0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0 };
    uint8_t last[128] = { 0 };
    size_t i = 0;
    for (; i + 64 <= n; i += 64) sha1_block(h, in + i);
    size_t rest = n - i, len = rest < 56 ? 64 : 128;
    memcpy(last, in + i, rest);
    last[rest] = 0x80;
    for (int k = 0; k < 8; k++) last[len - 1 - k] = (uint64_t)n * 8 >> (8 * k);
    for (size_t k = 0; k < len; k += 64) sha1_block(h, last + k);
    for (int k = 0; k < 20; k++) out[k] = h[k / 4] >> (24 - 8 * (k % 4));
}

bool ag_ipv4_parse(const char *s, uint8_t out[4]) {
    for (int part = 0; part < 4; part++) {
        size_t n = strspn(s, "0123456789");
        if (n < 1 || n > 3 || (n > 1 && *s == '0')) return false;
        int v = atoi(s);
        if (v > 255) return false;
        out[part] = v;
        s += n;
        if (*s != (part < 3 ? '.' : 0)) return false;
        s++;
    }
    return true;
}

bool ag_host_ok(const char *s) {
    size_t total = strlen(s);
    uint8_t ip[4];
    int labels = 0;
    if (total < 3 || total > 127 || ag_ipv4_parse(s, ip)) return false;
    while (true) {
        size_t n = strcspn(s, ".");
        if (n < 1 || n > 63 || s[0] == '-' || s[n - 1] == '-') return false;
        if (strspn(s, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-") < n) return false;
        labels++;
        if (!s[n]) return labels >= 2;
        s += n + 1;
    }
}
