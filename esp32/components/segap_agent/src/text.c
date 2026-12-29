#include "text.h"
#include <stdlib.h>
#include <string.h>
#ifdef ESP_PLATFORM
#include "esp_heap_caps.h"
void *ag_big_alloc(size_t n) { return heap_caps_malloc_prefer(n, 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT, MALLOC_CAP_DEFAULT); }
void *ag_big_realloc(void *p, size_t n) { return heap_caps_realloc_prefer(p, n, 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT, MALLOC_CAP_DEFAULT); }
#else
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
