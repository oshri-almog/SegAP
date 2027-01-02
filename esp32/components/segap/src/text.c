#include "text.h"
#include <stdint.h>
#include <string.h>

// Bytes of the character at s, 0 = not valid UTF-8 (too long forms, surrogates and cut characters included).
static size_t utf8_at(const unsigned char *s) {
    if (s[0] < 0x80) return 1;
    size_t n = s[0] >= 0xC2 && s[0] < 0xE0 ? 2 : (s[0] & 0xF0) == 0xE0 ? 3 : s[0] >= 0xF0 && s[0] < 0xF5 ? 4 : 0;
    for (size_t i = 1; i < n; i++) if ((s[i] & 0xC0) != 0x80) return 0;
    if ((s[0] == 0xE0 && s[1] < 0xA0) || (s[0] == 0xED && s[1] > 0x9F) || (s[0] == 0xF0 && s[1] < 0x90) || (s[0] == 0xF4 && s[1] > 0x8F)) return 0;
    return n;
}

bool sg_utf8_ok(const char *s) {
    const unsigned char *p = (const unsigned char *)s;
    while (*p) {
        size_t n = utf8_at(p);
        if (!n) return false;
        p += n;
    }
    return true;
}

size_t sg_runes(const char *s) {
    const unsigned char *p = (const unsigned char *)s;
    size_t count = 0;
    for (; *p; count++) {
        size_t n = utf8_at(p);
        p += n ? n : 1;
    }
    return count;
}

void sg_utf8_trim(char *s) {
    const unsigned char *from = (const unsigned char *)s;
    char *to = s;
    while (*from) {
        size_t n = utf8_at(from);
        if (!n) { from++; continue; }
        memmove(to, from, n);
        to += n;
        from += n;
    }
    *to = 0;
}

void sg_one_line(char *s) {
    char *to = s;
    for (const char *p = s; *p; p++) {
        if (*p == 27 && p[1] == '[') {      // a colour code: ESC [ digits ; letter
            const char *q = p + 2;
            while ((*q >= '0' && *q <= '9') || *q == ';') q++;
            if (!*q) break;
            p = q;
            continue;
        }
        unsigned char c = *p;
        *to++ = c < 32 || c == 127 ? ' ' : *p;
    }
    while (to > s && to[-1] == ' ') to--;
    *to = 0;
}

bool sg_blank(const char *s) { return s[strspn(s, " \t\r\n")] == 0; }

void sg_wipe(void *p, size_t n) {
    volatile unsigned char *b = p;
    while (n--) *b++ = 0;
}

uint32_t sg_crc32(uint32_t c, const void *data, size_t n) {
    static const uint32_t half[16] = { 0, 0x1DB71064, 0x3B6E20C8, 0x26D930AC, 0x76DC4190, 0x6B6B51F4, 0x4DB26158, 0x5005713C,
        0xEDB88320, 0xF00F9344, 0xD6D6A3E8, 0xCB61B38C, 0x9B64C2B0, 0x86D3D2D4, 0xA00AE278, 0xBDBDF21C };
    c = ~c;
    for (const uint8_t *p = data; n--; ) {
        c ^= *p++;
        c = c >> 4 ^ half[c & 15];
        c = c >> 4 ^ half[c & 15];
    }
    return ~c;
}

static char lower(char c) { return c >= 'A' && c <= 'Z' ? c + 32 : c; }
static bool starts(const char *s, const char *word) {
    for (; *word; s++, word++) if (lower(*s) != *word) return false;
    return true;
}
static bool secret_char(char c) {
    return (c >= '0' && c <= '9') || (lower(c) >= 'a' && lower(c) <= 'z') || (c && strchr("-_.~+/=%", c));
}

// Turns the run of secret characters at p into at most three stars and returns what follows them.
static char *hide(char *p) {
    size_t n = 0;
    while (secret_char(p[n])) n++;
    size_t stars = n < 3 ? n : 3;
    memset(p, '*', stars);
    memmove(p + stars, p + n, strlen(p + n) + 1);
    return p + stars;
}

void sg_scrub(char *line) {
    bool link = false;                      // after "enroll?": c= is an enrollment code
    char *p = line;
    while (*p) {
        if (starts(p, "tskey-")) p = hide(p + 6);
        else if (starts(p, "bearer ")) {
            p += 7;
            p = hide(p + strspn(p, " "));
        } else if (link && (p[-1] == '?' || p[-1] == '&') && starts(p, "c=")) p = hide(p + 2);
        else {
            if (starts(p, "enroll?")) { link = true; p += 6; }
            else if (*p == ' ') link = false;
            p++;
        }
    }
}

void sg_scrub_text(char *text) {
    for (char *l = text, *end; *l; l = end + 1) {
        end = l + strcspn(l, "\n");
        bool last = !*end;
        *end = 0;
        sg_scrub(l);
        if (last) return;
        size_t n = strlen(l);
        if (l + n < end) memmove(l + n + 1, end + 1, strlen(end + 1) + 1);
        end = l + n;
        *end = '\n';
    }
}

int sg_split(char *line, char **words, int max) {
    int n = 0;
    char *p = line;
    for (;;) {
        while (*p == ' ' || *p == '\t') p++;
        if (!*p) return n;
        if (n == max) return -2;
        char *to = p;
        words[n++] = p;
        bool quoted = false;
        for (; *p && (quoted || (*p != ' ' && *p != '\t')); p++) {
            if (*p == '"') { quoted = !quoted; continue; }
            if (quoted && *p == '\\' && (p[1] == '"' || p[1] == '\\')) p++;
            *to++ = *p;
        }
        if (quoted) return -1;
        bool end = !*p;
        *to = 0;
        if (end) return n;
        p++;
    }
}

bool sg_version_ok(const char *s) {
    if (!s) return false;
    for (int part = 0; part < 4; part++) {
        size_t n = strspn(s, "0123456789");
        if (n < 1 || n > 3) return false;
        s += n;
        if (*s != "..-"[part]) return false;    // part 3: the final 0
        if (part < 3) s++;
    }
    return true;
}

static bool word_ok(const char *s, size_t max, int slashes) {
    size_t n = s ? strlen(s) : 0;
    if (n < 1 || n > max || strspn(s, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-/") != n) return false;
    for (const char *p = s; *p; p++) slashes -= *p == '/';
    return !slashes && s[0] != '/' && s[n - 1] != '/';
}

bool sg_release_ok(const char *repo, const char *tag, const char *asset) {
    if (!repo && !tag && !asset) return true;
    return word_ok(repo, 47, 1) && word_ok(tag, 15, 0) && word_ok(asset, 23, 0);       // segap_ident_t has the room
}
