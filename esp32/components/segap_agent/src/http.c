#include "http.h"
#include <ctype.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "text.h"

void ag_http_free(http_t *h) {
    free(h->head);
    free(h->body);
    free(h->location);
    for (int i = 0; i < h->hlr_n; i++) free(h->hlr[i].value);
    memset(h, 0, sizeof *h);
}

static bool printable(const char *s) {
    for (; *s; s++) if (*s < 32 || *s > 126) return false;
    return true;
}

// The X-HLR-* headers of a signed answer; the last of two with the same name counts.
static void keep_hlr(http_t *h, const char *name, const char *value) {
    char low[64];
    size_t n = strlen(name);
    if (n < 7 || n >= sizeof low || strlen(value) > 1024 || !printable(value) || !printable(name)) return;
    for (size_t i = 0; i <= n; i++) low[i] = tolower((unsigned char)name[i]);
    if (strncmp(low, "x-hlr-", 6)) return;
    const char *as = !strcmp(low, "x-hlr-rsig") ? "X-HLR-RSig" : !strcmp(low, "x-hlr-next") ? "X-HLR-Next" : low;
    int at = 0;
    while (at < h->hlr_n && strcmp(h->hlr[at].name, as)) at++;
    if (at == HTTP_HLR_HEADERS) return;
    char *v = strdup(value);
    if (!v) return;
    if (at == h->hlr_n) h->hlr_n++;
    else free(h->hlr[at].value);
    strcpy(h->hlr[at].name, as);
    h->hlr[at].value = v;
}

static bool digits(const char *s, size_t *out) {
    size_t v = 0, n = strlen(s);
    if (!n || n > 9 || strspn(s, "0123456789") != n) return false;
    v = strtoul(s, NULL, 10);
    *out = v;
    return true;
}

static http_result_t header(http_t *h, char *line, bool *chunked, bool *has_length) {
    char *colon = strchr(line, ':');
    if (!colon || colon == line) return HTTP_BROKEN;
    *colon = 0;
    char *v = colon + 1 + strspn(colon + 1, " \t");
    size_t n = strlen(v);
    while (n && (v[n - 1] == ' ' || v[n - 1] == '\t')) v[--n] = 0;
    if (!strcasecmp(line, "Content-Length")) {
        size_t len;
        if (!digits(v, &len) || (*has_length && len != h->left)) return HTTP_BROKEN;
        h->left = len;
        *has_length = true;
    } else if (!strcasecmp(line, "Transfer-Encoding")) {
        if (strcasecmp(v, "chunked")) return HTTP_BROKEN;
        *chunked = true;
    } else if (!strcasecmp(line, "Content-Type")) {
        if (printable(v)) ag_clip(h->content_type, v, sizeof h->content_type - 1);
    } else if (!strcasecmp(line, "Sec-WebSocket-Accept")) {
        ag_clip(h->accept, v, sizeof h->accept - 1);
    } else if (!strcasecmp(line, "Retry-After")) {
        size_t s;
        if (digits(v, &s) && s <= 86400) h->retry_after = s;
    } else if (!strcasecmp(line, "Location")) {
        free(h->location);
        h->location = *v && printable(v) && !strchr(v, ' ') ? strdup(v) : NULL;
    } else keep_hlr(h, line, v);
    return HTTP_MORE;
}

// h->head holds everything up to the empty line.
static http_result_t parse_head(http_t *h) {
    bool chunked = false, has_length = false;
    if (memchr(h->head, 0, h->head_n)) return HTTP_BROKEN;
    char *next, *line = h->head;
    for (int i = 0; line; line = next, i++) {
        next = strchr(line, '\n');
        if (next) *next++ = 0;
        size_t n = strlen(line);
        if (n && line[n - 1] == '\r') line[n - 1] = 0;
        if (i == 0) {
            if (strncmp(line, "HTTP/1.", 7) || !isdigit((unsigned char)line[7]) || line[8] != ' ' ||
                strspn(line + 9, "0123456789") != 3 || (line[12] && line[12] != ' ')) return HTTP_BROKEN;
            h->status = atoi(line + 9);
            if (h->status < 100) return HTTP_BROKEN;
        } else if (*line && header(h, line, &chunked, &has_length) != HTTP_MORE) return HTTP_BROKEN;
    }
    if (h->status == 101 || h->head_only) { h->state = ANSWER_READY; return HTTP_DONE; }
    if (h->status < 200) {      // "100 Continue": the answer follows
        h->head_n = 0;
        h->left = 0;
        return HTTP_MORE;
    }
    if (h->status == 204 || h->status == 304) { h->state = ANSWER_READY; return HTTP_DONE; }
    if (chunked) h->state = ANSWER_CHUNK_SIZE;
    else if (!has_length) h->state = ANSWER_TO_END;
    else if (h->left > h->max_body) return HTTP_TOO_LARGE;
    else h->state = h->left ? ANSWER_LENGTH : ANSWER_READY;
    return h->state == ANSWER_READY ? HTTP_DONE : HTTP_MORE;
}

static http_result_t add_body(http_t *h, const uint8_t *p, size_t n) {
    if (n > h->max_body - h->body_n) return HTTP_TOO_LARGE;
    if (h->body_n + n + 1 > h->cap) {
        size_t cap = h->cap ? h->cap * 2 : 2048;
        while (cap < h->body_n + n + 1) cap *= 2;
        char *b = ag_big_realloc(h->body, cap);
        if (!b) return HTTP_TOO_LARGE;
        h->body = b;
        h->cap = cap;
    }
    memcpy(h->body + h->body_n, p, n);
    h->body_n += n;
    h->body[h->body_n] = 0;
    return HTTP_MORE;
}

static http_result_t feed_head(http_t *h, const uint8_t **in, size_t *n) {
    if (!h->head && !(h->head = ag_big_alloc(HTTP_MAX_HEAD + 1))) return HTTP_TOO_LARGE;
    while (*n) {
        if (h->head_n == HTTP_MAX_HEAD) return HTTP_BROKEN;
        char c = h->head[h->head_n++] = *(*in)++;
        --*n;
        h->head[h->head_n] = 0;
        bool end = c == '\n' && h->head_n >= 2 && (h->head[h->head_n - 2] == '\n' ||
                   (h->head_n >= 3 && h->head[h->head_n - 2] == '\r' && h->head[h->head_n - 3] == '\n'));
        if (!end) continue;
        http_result_t r = parse_head(h);
        if (r != HTTP_MORE || h->state != ANSWER_HEAD) return r;
    }
    return HTTP_MORE;
}

// A short line of the chunked form; true once it is complete.
static bool line_done(http_t *h, const uint8_t **in, size_t *n) {
    while (*n) {
        char c = *(*in)++;
        --*n;
        if (c == '\n') {
            if (h->line_n && h->line[h->line_n - 1] == '\r') h->line_n--;
            h->line[h->line_n] = 0;
            return true;
        }
        if (h->line_n < sizeof h->line - 1) h->line[h->line_n++] = c;   // the rest of a long one doesn't matter
    }
    return false;
}

static http_result_t feed_chunked(http_t *h, const uint8_t **in, size_t *n) {
    if (h->state == ANSWER_CHUNK) {
        size_t k = h->left < *n ? h->left : *n;
        http_result_t r = add_body(h, *in, k);
        if (r != HTTP_MORE) return r;
        *in += k;
        *n -= k;
        h->left -= k;
        if (!h->left) h->state = ANSWER_CHUNK_END;
        return HTTP_MORE;
    }
    if (!line_done(h, in, n)) return HTTP_MORE;
    size_t len = h->line_n;
    h->line_n = 0;
    if (h->state == ANSWER_CHUNK_END) {
        if (len) return HTTP_BROKEN;
        h->state = ANSWER_CHUNK_SIZE;
    } else if (h->state == ANSWER_CHUNK_SIZE) {
        size_t hex = strspn(h->line, "0123456789abcdefABCDEF");
        if (hex < 1 || hex > 7 || (h->line[hex] && h->line[hex] != ';' && h->line[hex] != ' ')) return HTTP_BROKEN;
        h->left = strtoul(h->line, NULL, 16);
        if (h->left > h->max_body - h->body_n) return HTTP_TOO_LARGE;
        h->state = h->left ? ANSWER_CHUNK : ANSWER_TRAILER;
    } else if (!len) {
        h->state = ANSWER_READY;
        return HTTP_DONE;
    }
    return HTTP_MORE;
}

http_result_t ag_http_feed(http_t *h, const uint8_t **in, size_t *n) {
    if (h->state == ANSWER_READY) return HTTP_DONE;
    while (*n) {
        http_result_t r;
        if (h->state == ANSWER_HEAD) r = feed_head(h, in, n);
        else if (h->state == ANSWER_LENGTH || h->state == ANSWER_TO_END) {
            size_t k = h->state == ANSWER_LENGTH && h->left < *n ? h->left : *n;
            r = add_body(h, *in, k);
            *in += k;
            *n -= k;
            if (r == HTTP_MORE && h->state == ANSWER_LENGTH && !(h->left -= k)) {
                h->state = ANSWER_READY;
                r = HTTP_DONE;
            }
        } else r = feed_chunked(h, in, n);
        if (r != HTTP_MORE) return r;
    }
    return HTTP_MORE;
}

http_result_t ag_http_end(http_t *h) {
    if (h->state == ANSWER_TO_END) h->state = ANSWER_READY;
    return h->state == ANSWER_READY ? HTTP_DONE : HTTP_BROKEN;
}
