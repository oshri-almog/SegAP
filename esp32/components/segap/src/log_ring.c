#include "log_ring.h"
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include "text.h"

typedef struct { uint16_t text_len; uint8_t tag_len; char level; int64_t ms; } head_t;

static void copy_in(log_ring_t *r, size_t at, const void *from, size_t n) {
    at %= r->size;
    size_t first = r->size - at < n ? r->size - at : n;
    memcpy(r->buf + at, from, first);
    memcpy(r->buf, (const char *)from + first, n - first);
}
static void copy_out(const log_ring_t *r, size_t at, void *to, size_t n) {
    at %= r->size;
    size_t first = r->size - at < n ? r->size - at : n;
    memcpy(to, r->buf + at, first);
    memcpy((char *)to + first, r->buf, n - first);
}
static size_t length(const head_t *h) { return sizeof *h + h->tag_len + h->text_len; }

// The length of s, at most max, ending between two characters
static size_t cut(const char *s, size_t max) {
    size_t n = strnlen(s, max + 1);
    if (n <= max) return n;
    for (n = max; n && (s[n] & 0xC0) == 0x80; n--) { }
    return n;
}

void sg_log_put(log_ring_t *r, char level, const char *tag, int64_t uptime_ms, const char *text) {
    head_t h = { .text_len = cut(text, LOG_TEXT_MAX), .tag_len = cut(tag, LOG_TAG_MAX), .level = level, .ms = uptime_ms };
    size_t n = length(&h);
    if (n > r->size) return;
    while (r->used + n > r->size) {
        head_t old;
        copy_out(r, r->tail, &old, sizeof old);
        r->tail = (r->tail + length(&old)) % r->size;
        r->used -= length(&old);
    }
    size_t at = r->tail + r->used;
    copy_in(r, at, &h, sizeof h);
    copy_in(r, at + sizeof h, tag, h.tag_len);
    copy_in(r, at + sizeof h + h.tag_len, text, h.text_len);
    r->used += n;
}

static bool wanted(const char *kind, const char *tag) {
    if (!strcmp(kind, "app")) return true;
    if (!strcmp(kind, "usb")) return !strcmp(tag, "usb");
    return !strcmp(tag, "net") || !strcmp(tag, "radio");
}

static int stamp(char *out, size_t size, int64_t ms, int64_t clock_ms) {
    if (!clock_ms) {
        unsigned long s = ms / 1000;
        return snprintf(out, size, "up %lu:%02lu:%02lu ", s / 3600, s / 60 % 60, s % 60);
    }
    time_t t = (ms + clock_ms) / 1000;
    struct tm d;
    gmtime_r(&t, &d);
    return strftime(out, size, "%Y-%m-%d %H:%M:%S ", &d);
}

char *sg_log_text(const log_ring_t *r, const char *kind, int lines, int64_t clock_ms, void *(*alloc)(size_t)) {
    if (strcmp(kind, "app") && strcmp(kind, "usb") && strcmp(kind, "radio")) return NULL;
    char *out = NULL, tag[LOG_TAG_MAX + 1];
    size_t size = 1, len = 0;
    int found = 0, skip = 0;
    for (int pass = 0; pass < 3; pass++) {      // count, measure, write
        int nr = 0;
        head_t h;
        for (size_t off = 0; off < r->used; off += length(&h)) {
            copy_out(r, r->tail + off, &h, sizeof h);
            copy_out(r, r->tail + off + sizeof h, tag, h.tag_len);
            tag[h.tag_len] = 0;
            if (!wanted(kind, tag) || nr++ < skip) continue;
            if (pass == 0) { found++; continue; }
            char when[40];
            int w = stamp(when, sizeof when, h.ms, clock_ms);
            size_t n = w + 2 + h.tag_len + 2 + h.text_len + 1;      // "<when>W tag: text\n"
            if (pass == 1) { size += n; continue; }
            memcpy(out + len, when, w);
            len += w;
            out[len++] = h.level;
            out[len++] = ' ';
            memcpy(out + len, tag, h.tag_len);
            len += h.tag_len;
            out[len++] = ':';
            out[len++] = ' ';
            copy_out(r, r->tail + off + sizeof h + h.tag_len, out + len, h.text_len);
            len += h.text_len;
            out[len++] = '\n';
        }
        if (pass == 0) skip = found > lines ? found - lines : 0;
        if (pass == 1 && !(out = alloc(size))) return NULL;
    }
    out[len] = 0;
    return out;
}
