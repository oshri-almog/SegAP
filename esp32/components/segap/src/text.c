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
