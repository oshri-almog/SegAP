#include "web_rules.h"
#include <ctype.h>
#include <inttypes.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

size_t web_path_len(const char *uri) { return strcspn(uri, "?#"); }

bool web_json_ok(const char *s, size_t len, int max_depth) {
    int depth = 0;
    bool text = false, whole = false;       // whole: the outermost { } or [ ] is closed
    for (size_t i = 0; i < len; i++) {
        char c = s[i];
        if (c == 0) return false;
        if (text) {
            if (c == '"') text = false;
            if (c == '\\') {
                if (len - i > 5 && !strncmp(s + i + 1, "u0000", 5)) return false;
                i++;
            }
        } else if (whole && !strchr(" \t\r\n", c)) return false;
        else if (c == '"') text = true;
        else if (c == '{' || c == '[') { if (++depth > max_depth) return false; }
        else if (c == '}' || c == ']') { if (--depth < 0) return false; whole = !depth; }
    }
    return !text && depth == 0;
}

static bool is_ip4(const char *s, size_t n) {
    int parts = 0;
    for (size_t i = 0; i < n; ) {
        int value = 0, digits = 0;
        while (i < n && isdigit((unsigned char)s[i]) && digits < 4) { value = value * 10 + s[i++] - '0'; digits++; }
        if (digits < 1 || digits > 3 || value > 255) return false;
        parts++;
        if (i == n) break;
        if (s[i++] != '.' || i == n) return false;
    }
    return parts == 4;
}

static bool is_name(const char *host, size_t n, const char *name) {
    // Endings that nobody outside can register
    static const char *const endings[] = { "", ".local", ".lan", ".home", ".home.arpa", ".internal", ".localdomain" };
    size_t l = strlen(name);
    if (!l || n < l || strncasecmp(host, name, l)) return false;
    if (strchr(name, '.')) return n == l;
    for (size_t i = 0; i < sizeof endings / sizeof *endings; i++) {
        if (n - l == strlen(endings[i]) && !strncasecmp(host + l, endings[i], n - l)) return true;
    }
    return false;
}

bool web_host_ok(const char *host, const char *const *names, size_t count) {
    if (host[0] == '[') {
        size_t in = strspn(host + 1, "0123456789abcdefABCDEF:.");
        const char *rest = host + 1 + in;
        return in >= 2 && *rest == ']' && (rest[1] == 0 || rest[1] == ':');
    }
    size_t n = strcspn(host, ":");
    if (host[n] == ':' && strspn(host + n + 1, "0123456789") != strlen(host + n + 1)) return false;
    if (is_ip4(host, n)) return true;
    if (n && host[n - 1] == '.') n--;
    for (size_t i = 0; i < count; i++) if (names[i] && is_name(host, n, names[i])) return true;
    return false;
}

bool web_origin_ok(const char *origin, const char *host) {
    if (strncasecmp(origin, "http://", 7)) return false;
    origin += 7;
    size_t o = strlen(origin), h = strlen(host);
    if (o > 3 && !strcmp(origin + o - 3, ":80")) o -= 3;
    if (h > 3 && !strcmp(host + h - 3, ":80")) h -= 3;
    return o && o == h && !strncasecmp(origin, host, o);
}

bool web_cookie(const char *header, const char *name, char *out, size_t size) {
    size_t l = strlen(name);
    for (const char *p = header; *p; ) {
        p += strspn(p, "; \t");
        size_t n = strcspn(p, ";");
        if (n > l && !strncmp(p, name, l) && p[l] == '=') {
            size_t v = n - l - 1;
            while (v && (p[l + v] == ' ' || p[l + v] == '\t')) v--;
            if (v >= size) return false;
            memcpy(out, p + l + 1, v);
            out[v] = 0;
            return true;
        }
        p += n;
    }
    return false;
}

bool web_url_decode(char *t) {
    char *to = t;
    for (; *t; t++) {
        unsigned v = (unsigned char)*t;
        if (v == '+') v = ' ';
        if (v == '%') {
            if (!isxdigit((unsigned char)t[1]) || !isxdigit((unsigned char)t[2]) || sscanf(t + 1, "%2x", &v) != 1 || !v) return false;
            t += 2;
        }
        *to++ = (char)v;
    }
    *to = 0;
    return true;
}

bool web_hex(const char *t, size_t digits) { return strlen(t) == digits && strspn(t, "0123456789abcdefABCDEF") == digits; }

bool web_in_subnet(uint32_t peer, uint32_t ip, uint32_t mask) { return peer && ip && mask && peer != ip && ((peer ^ ip) & mask) == 0; }
bool web_on_hotspot(uint32_t peer, uint32_t local, uint32_t ip, uint32_t mask) { return local == ip && web_in_subnet(peer, ip, mask); }

bool web_on_tailnet(uint32_t peer, uint32_t local, uint32_t own) {
    const uint8_t *p = (const uint8_t *)&peer;
    return own && local == own && peer != own && p[0] == 100 && (p[1] & 0xc0) == 64;    // 100.64.0.0/10
}

const char *web_pass_problem(const char *p) {
    size_t n = strlen(p);
    if (n < WEB_PASS_MIN) return "The password must have at least 8 characters";
    if (n > WEB_PASS_MAX) return "The password can have at most 64 characters";
    bool same = true;
    for (size_t i = 0; i < n; i++) {
        if ((unsigned char)p[i] < 32 || p[i] == 127) return "The password can't contain control characters";
        if (p[i] != p[0]) same = false;
    }
    return same ? "Choose a password that isn't one character repeated" : NULL;
}

const char *web_board_pass_problem(const char *p) {
    size_t n = strlen(p);
    if (n < 8 || n > 63) return "The HaLow board's password must have 8 to 63 characters";
    for (size_t i = 0; i < n; i++) if (p[i] < 33 || p[i] > 126) return "Use only plain letters, digits and signs for the HaLow board's password, no spaces";
    return NULL;
}

bool web_target_ok(const char *t) {
    size_t n = strlen(t);
    if (n < 1 || n > 100 || !isalnum((unsigned char)t[0]) || strstr(t, "..")) return false;
    for (size_t i = 0; i < n; i++) if (!isascii((unsigned char)t[i]) || (!isalnum((unsigned char)t[i]) && !strchr(".-_", t[i]))) return false;
    return true;
}

bool web_uplink_ok(const char *n) {
    static const char *const names[] = { "wifi", "eth", "usbeth", "usbport", "usb" };
    for (size_t i = 0; i < sizeof names / sizeof *names; i++) if (!strcmp(n, names[i])) return true;
    if (strncmp(n, "usb:", 4) || !n[4] || strlen(n) > 20) return false;
    for (n += 4; *n; n++) if (!isascii((unsigned char)*n) || (!isalnum((unsigned char)*n) && !strchr("-_", *n))) return false;
    return true;
}

// How long the part of a path is, 0 = not one of ours
static size_t path_part(const char *p) {
    size_t n = strspn(p, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-");
    return p[0] == '.' ? 0 : n;
}

bool web_folder_ok(const char *n) { return strlen(n) < 64 && (!n[0] || (path_part(n) && !n[path_part(n)])); }

bool web_file_ok(const char *p) {
    size_t n = path_part(p);
    return strlen(p) < 128 && n && p[n] == '/' && path_part(p + n + 1) && !p[n + 1 + path_part(p + n + 1)];
}

static bool gpx_time(const char *t, size_t n, char out[32]) {
    out[0] = 0;
    if (!n) return true;
    if (strspn(t, "0123456789") == n && n >= 9 && n <= 13) {
        long long v = atoll(t);
        time_t s = (time_t)(n > 10 ? v / 1000 : v);
        struct tm tm;
        return gmtime_r(&s, &tm) && strftime(out, 32, "%Y-%m-%dT%H:%M:%SZ", &tm);
    }
    if (n < 19 || n > 30 || strspn(t, "0123456789-:.TZ ") != n || (t[10] != 'T' && t[10] != ' ')) return false;
    bool zone = t[n - 1] == 'Z';
    snprintf(out, 32, "%.*s%s", (int)n, t, zone ? "" : "Z");
    out[10] = 'T';
    return true;
}

bool web_gpx_point(const char *line, char out[WEB_GPX_POINT]) {
    const char *f[8];
    size_t l[8];
    int n = 0;
    for (const char *p = line; n < 8; p++) {
        p += strspn(p, " ");
        f[n] = p;
        p += l[n] = strcspn(p, ",\r\n");
        n++;
        if (*p != ',') break;
    }
    char time[32], *end;
    if (n < 3 || !gpx_time(f[0], l[0], time)) return false;
    double lat = strtod(f[1], &end);
    if (!l[1] || *end != ',') return false;
    double lon = strtod(f[2], &end);
    if (!l[2] || (size_t)(end - f[2]) != l[2] || !(fabs(lat) <= 90) || !(fabs(lon) <= 180)) return false;
    int at = snprintf(out, WEB_GPX_POINT, "<trkpt lat=\"%.7f\" lon=\"%.7f\">", lat, lon);
    double alt = n > 3 && l[3] ? strtod(f[3], NULL) : NAN;
    if (fabs(alt) < 100000) at += snprintf(out + at, WEB_GPX_POINT - (size_t)at, "<ele>%.1f</ele>", alt);
    if (time[0]) at += snprintf(out + at, WEB_GPX_POINT - (size_t)at, "<time>%s</time>", time);
    int sats = n > 7 ? atoi(f[7]) : 0;
    if (sats > 0 && sats < 100) at += snprintf(out + at, WEB_GPX_POINT - (size_t)at, "<sat>%d</sat>", sats);
    snprintf(out + at, WEB_GPX_POINT - (size_t)at, "</trkpt>\n");
    return true;
}

static void to_hex(const uint8_t *b, size_t n, char *out) {
    for (size_t i = 0; i < n; i++) sprintf(out + 2 * i, "%02x", b[i]);
}

static bool from_hex(const char *t, uint8_t *out, size_t n) {
    for (size_t i = 0; i < 2 * n; i++) {
        const char *d = "0123456789abcdef", *at = t[i] ? strchr(d, tolower((unsigned char)t[i])) : NULL;
        if (!at) return false;
        out[i / 2] = (uint8_t)(out[i / 2] << 4 | (at - d));
    }
    return true;
}

#define HASH_KIND "pbkdf2-sha256$"

void web_hash_text(const web_hash_t *h, char out[WEB_HASH_SIZE]) {
    int n = snprintf(out, WEB_HASH_SIZE, HASH_KIND "%" PRIu32 "$", h->rounds);
    to_hex(h->salt, WEB_SALT, out + n);
    n += 2 * WEB_SALT;
    out[n++] = '$';
    to_hex(h->key, WEB_KEY, out + n);
}

bool web_hash_parse(const char *t, web_hash_t *h) {
    memset(h, 0, sizeof *h);
    if (strncmp(t, HASH_KIND, strlen(HASH_KIND))) return false;
    t += strlen(HASH_KIND);
    size_t digits = strspn(t, "0123456789");
    if (digits < 1 || digits > 7 || t[digits] != '$') return false;
    for (size_t i = 0; i < digits; i++) h->rounds = h->rounds * 10 + (uint32_t)(t[i] - '0');
    if (h->rounds < WEB_ROUNDS_MIN || h->rounds > WEB_ROUNDS_MAX) return false;
    t += digits + 1;
    if (strlen(t) != 2 * WEB_SALT + 1 + 2 * WEB_KEY || t[2 * WEB_SALT] != '$') return false;
    return from_hex(t, h->salt, WEB_SALT) && from_hex(t + 2 * WEB_SALT + 1, h->key, WEB_KEY);
}

bool web_equal(const void *a, const void *b, size_t n) {
    const volatile uint8_t *x = a, *y = b;
    uint8_t d = 0;
    while (n--) d |= *x++ ^ *y++;
    return d == 0;
}

static bool session_alive(const web_session_t *s, int64_t now) {
    return s->used && now - s->seen_ms < WEB_SESSION_IDLE_MS && now - s->made_ms < WEB_SESSION_MAX_MS;
}

void web_session_add(web_session_t s[WEB_SESSIONS], const uint8_t token[WEB_TOKEN], int64_t now, char text[2 * WEB_TOKEN + 1]) {
    web_session_t *to = &s[0];
    for (int i = 0; i < WEB_SESSIONS; i++) {
        if (!session_alive(&s[i], now)) { to = &s[i]; break; }
        if (s[i].seen_ms < to->seen_ms) to = &s[i];
    }
    *to = (web_session_t){ .used = true, .made_ms = now, .seen_ms = now };
    memcpy(to->token, token, WEB_TOKEN);
    to_hex(token, WEB_TOKEN, text);
}

web_session_t *web_session_find(web_session_t s[WEB_SESSIONS], const char *text, int64_t now) {
    uint8_t token[WEB_TOKEN] = { 0 };
    web_session_t *found = NULL;
    if (!web_hex(text, 2 * WEB_TOKEN) || !from_hex(text, token, WEB_TOKEN)) return NULL;
    for (int i = 0; i < WEB_SESSIONS; i++) {
        if (session_alive(&s[i], now) && web_equal(s[i].token, token, WEB_TOKEN)) found = &s[i];
    }
    if (found) found->seen_ms = now;
    return found;
}

#define FORGET_MS (3600 * 1000LL)
#define MINUTE_MS (60 * 1000LL)

static uint32_t seconds_until(int64_t until, int64_t now) { return until > now ? (uint32_t)((until - now + 999) / 1000) : 0; }

uint32_t web_limit_wait(const web_limit_t *l, uint32_t ip, int64_t now) {
    uint32_t wait = 0;
    if (l->all >= WEB_LIMIT_ALL) wait = seconds_until(l->all_from_ms + MINUTE_MS, now);
    for (size_t i = 0; i < sizeof l->e / sizeof *l->e; i++) {
        const web_limit_entry_t *e = &l->e[i];
        uint32_t own = e->fails && e->ip == ip ? seconds_until(e->until_ms, now) : 0;
        if (own > wait) wait = own;
    }
    return wait;
}

void web_limit_result(web_limit_t *l, uint32_t ip, bool good, int64_t now) {
    web_limit_entry_t *e = NULL, *oldest = &l->e[0];
    for (size_t i = 0; i < sizeof l->e / sizeof *l->e; i++) {
        web_limit_entry_t *x = &l->e[i];
        if (x->fails && now - x->last_ms > FORGET_MS) memset(x, 0, sizeof *x);
        if (x->fails && x->ip == ip) e = x;
        if (!x->fails) { if (oldest->fails) oldest = x; }
        else if (oldest->fails && x->last_ms < oldest->last_ms) oldest = x;
    }
    if (good) {
        if (e) memset(e, 0, sizeof *e);
        return;
    }
    if (now - l->all_from_ms >= MINUTE_MS) { l->all = 0; l->all_from_ms = now; }
    l->all++;
    if (!e) { e = oldest; *e = (web_limit_entry_t){ .ip = ip }; }
    e->last_ms = now;
    if (++e->fails < WEB_LIMIT_FREE) return;
    int doublings = e->fails - WEB_LIMIT_FREE;
    int64_t wait = doublings > 6 ? 600 : 10LL << doublings;     // 10 s, 20 s, ... 10 minutes
    e->until_ms = now + (wait > 600 ? 600 : wait) * 1000;
}
