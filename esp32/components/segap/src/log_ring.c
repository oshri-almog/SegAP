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
    r->total += n;
}

bool sg_log_ok(const log_ring_t *r) {
    if (r->tail >= r->size || r->used > r->size) return false;
    head_t h;
    size_t off = 0;
    for (; off < r->used; off += length(&h)) {
        if (r->used - off < sizeof h) return false;
        copy_out(r, r->tail + off, &h, sizeof h);
        if (h.tag_len > LOG_TAG_MAX || h.text_len > LOG_TEXT_MAX || h.ms < 0 || !h.level || !strchr("EWID", h.level)) return false;
    }
    return off == r->used;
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

// One line, "<when>W tag: text\n". Returns its length; out NULL: only that.
static size_t print(const log_ring_t *r, size_t off, const head_t *h, const char *tag, int64_t clock_ms, char *out) {
    char when[40];
    size_t w = stamp(when, sizeof when, h->ms, clock_ms), n = w + 2 + h->tag_len + 2 + h->text_len + 1;
    if (!out) return n;
    memcpy(out, when, w);
    out += w;
    *out++ = h->level;
    *out++ = ' ';
    memcpy(out, tag, h->tag_len);
    out += h->tag_len;
    *out++ = ':';
    *out++ = ' ';
    copy_out(r, r->tail + off + sizeof *h + h->tag_len, out, h->text_len);
    out[h->text_len] = '\n';
    return n;
}

static void look(const log_ring_t *r, size_t off, head_t *h, char tag[LOG_TAG_MAX + 1]) {
    copy_out(r, r->tail + off, h, sizeof *h);
    copy_out(r, r->tail + off + sizeof *h, tag, h->tag_len);
    tag[h->tag_len] = 0;
}

char *sg_log_since(const log_ring_t *r, uint64_t *cursor, size_t max, int64_t clock_ms, void *(*alloc)(size_t)) {
    uint64_t oldest = r->total - r->used;
    size_t from = *cursor > oldest ? (size_t)(*cursor - oldest) : 0, off = from, size = 0, n;
    head_t h;
    char tag[LOG_TAG_MAX + 1];
    if (from > r->used) { *cursor = r->total; return NULL; }
    for (; off < r->used; off += length(&h), size += n) {
        look(r, off, &h, tag);
        n = print(r, off, &h, tag, clock_ms, NULL);
        if (size + n > max) break;
    }
    char *out = size ? alloc(size + 1) : NULL;
    if (!out) return NULL;
    size_t end = off, len = 0;
    for (off = from; off < end; off += length(&h)) {
        look(r, off, &h, tag);
        len += print(r, off, &h, tag, clock_ms, out + len);
    }
    out[len] = 0;
    *cursor = oldest + end;
    return out;
}

char *sg_log_end(char *text, size_t max) {
    size_t n = strlen(text);
    if (n <= max) return text;
    char *line = strchr(text + n - max - 1, '\n');
    return line ? line + 1 : text + n;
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
            look(r, off, &h, tag);
            if (!wanted(kind, tag) || nr++ < skip) continue;
            if (pass == 0) { found++; continue; }
            if (pass == 1) size += print(r, off, &h, tag, clock_ms, NULL);
            else len += print(r, off, &h, tag, clock_ms, out + len);
        }
        if (pass == 0) skip = found > lines ? found - lines : 0;
        if (pass == 1 && !(out = alloc(size))) return NULL;
    }
    out[len] = 0;
    return out;
}
