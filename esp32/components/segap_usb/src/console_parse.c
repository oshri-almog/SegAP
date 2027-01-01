#include "console_parse.h"
#include <stdlib.h>
#include <string.h>
#include "cJSON.h"

#define UNKNOWN_COMMAND "unknown command (try: help)"

bool con_json_depth_ok(const char *t, size_t n, int max) {
    int depth = 0;
    bool str = false;
    for (size_t i = 0; i < n; i++) {
        char c = t[i];
        if (str) {
            if (c == '\\') i++;
            else if (c == '"') str = false;
        } else if (c == '"') {
            str = true;
        } else if (c == '{' || c == '[') {
            if (++depth > max) return false;
        } else if (c == '}' || c == ']') {
            depth--;
        }
    }
    return true;
}

bool con_line_ok(const char *s) {
    size_t n = s ? strlen(s) : 0;
    if (n < 1 || n > CON_SEND_MAX) return false;
    for (size_t i = 0; i < n; i++) if ((unsigned char)s[i] < 0x20 || s[i] == 0x7F) return false;
    return true;
}

void con_begin(con_parser_t *p, con_kind_t kind, const char *sent) {
    memset(p, 0, sizeof *p);
    p->kind = kind;
    p->sent = sent ? sent : "";
}

void con_free(con_parser_t *p) {
    free(p->buf);
    free(p->answer);
    p->buf = p->answer = NULL;
    p->len = p->cap = 0;
}

static bool room(con_parser_t *p, size_t more) {
    if (p->len + more + 1 <= p->cap) return true;
    size_t cap = p->cap ? p->cap * 2 : 4096;
    while (cap < p->len + more + 1) cap *= 2;
    char *b = realloc(p->buf, cap);
    if (!b) return false;
    p->buf = b;
    p->cap = cap;
    return true;
}

// Keeps the text as the answer; what a terminal would obey becomes '?'.
static con_result_t answer(con_parser_t *p, con_result_t r, const char *s, size_t n) {
    p->answer = malloc(n + 1);
    if (!p->answer) return p->result = CON_NO_MEMORY;
    memcpy(p->answer, s, n);
    p->answer[n] = 0;
    if (p->kind != CON_TEXT) for (char *c = p->answer; *c; c++) if ((unsigned char)*c < 0x20 || *c == 0x7F) *c = '?';
    return p->result = r;
}

static bool json_object(const char *s, size_t n) {
    if (!con_json_depth_ok(s, n, JSON_DEPTH_MAX)) return false;
    const char *end = NULL;
    cJSON *j = cJSON_ParseWithLengthOpts(s, n, &end, false);
    bool ok = cJSON_IsObject(j) && end == s + n;
    cJSON_Delete(j);
    return ok;
}

static const char *after(const char *s, size_t n, const char *word, size_t *rest) {
    size_t w = strlen(word);
    if (n < w || memcmp(s, word, w) != 0 || (n > w && s[w] != ' ')) return NULL;
    for (s += w, n -= w; n && *s == ' '; s++) n--;
    *rest = n;
    return s;
}

static con_result_t line(con_parser_t *p, const char *s, size_t n) {
    while (n && (unsigned char)s[0] <= ' ') { s++; n--; }
    while (n && (unsigned char)s[n - 1] <= ' ') n--;
    size_t sent = strlen(p->sent), rest;
    if (n == 0 || (sent && n >= sent && memcmp(s + n - sent, p->sent, sent) == 0)) return CON_WAIT;
    const char *t = after(s, n, "ERR", &rest);
    if (t) {
        if (rest == strlen(UNKNOWN_COMMAND) && memcmp(t, UNKNOWN_COMMAND, rest) == 0)
            return ++p->unknown < 2 ? CON_WAIT : (p->result = CON_UNKNOWN);
        return rest ? answer(p, CON_REFUSED, t, rest) : answer(p, CON_REFUSED, "no reason given", 15);
    }
    if (p->kind == CON_OK) {
        t = after(s, n, "OK", &rest);
        if (t && !strncmp(p->sent, "config set ", 11) && (rest < 5 || memcmp(t, "saved", 5))) return CON_WAIT;
        return t ? answer(p, CON_DONE, t, rest) : CON_WAIT;
    }
    if (s[n - 1] != '}') return CON_WAIT;
    t = memchr(s, '{', n);
    if (!t || !json_object(t, n - (size_t)(t - s))) return CON_WAIT;
    return answer(p, CON_DONE, t, n - (size_t)(t - s));
}

// Whether a whole line of the text is what a command ends with
static bool ends_command(con_parser_t *p, const char *s, size_t n) {
    size_t sent = strlen(p->sent), rest;
    while (n && (unsigned char)s[0] <= ' ') { s++; n--; }
    while (n && (unsigned char)s[n - 1] <= ' ') n--;
    if (!n || (sent && n >= sent && !memcmp(s + n - sent, p->sent, sent))) return false;
    return after(s, n, "ERR", &rest) || after(s, n, "OK", &rest) || (s[0] == '{' && s[n - 1] == '}' && json_object(s, n));
}

static con_result_t text(con_parser_t *p, const char *d, size_t n) {
    if (!room(p, n)) return p->result = CON_NO_MEMORY;
    for (size_t i = 0; i < n && p->len < CON_TEXT_MAX; i++) {
        if (d[i] == '\r' || d[i] == 0) continue;
        p->buf[p->len++] = d[i];
        if (d[i] != '\n') continue;
        p->answered |= ends_command(p, p->buf + p->line_at, p->len - p->line_at);
        p->line_at = p->len;
    }
    return p->len < CON_TEXT_MAX ? CON_WAIT : answer(p, CON_DONE, p->buf, p->len);
}

con_result_t con_feed(con_parser_t *p, const char *d, size_t n) {
    if (p->result != CON_WAIT) return p->result;
    if (p->kind == CON_TEXT) return text(p, d, n);
    while (n) {
        const char *e = memchr(d, '\n', n);
        size_t part = e ? (size_t)(e - d) : n;
        if (p->len + part > CON_LINE_MAX) { p->skip = true; p->len = 0; }
        if (!p->skip) {
            if (!room(p, part)) return p->result = CON_NO_MEMORY;
            memcpy(p->buf + p->len, d, part);
            p->len += part;
        }
        if (!e) return CON_WAIT;
        d += part + 1;
        n -= part + 1;
        size_t len = p->len;
        bool skip = p->skip;
        p->len = 0;
        p->skip = false;
        if (!skip && len && line(p, p->buf, len) != CON_WAIT) return p->result;
    }
    return CON_WAIT;
}

con_result_t con_end(con_parser_t *p) {
    if (p->result != CON_WAIT) return p->result;
    if (p->kind == CON_TEXT) return answer(p, CON_DONE, p->buf ? p->buf : "", p->len);
    if (!p->skip && p->len && line(p, p->buf, p->len) != CON_WAIT) return p->result;
    return p->unknown ? (p->result = CON_UNKNOWN) : CON_WAIT;
}
