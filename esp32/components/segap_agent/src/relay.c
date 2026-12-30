#include "relay.h"
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <unistd.h>
#include "http.h"
#include "segap_int.h"
#include "text.h"

#ifdef ESP_PLATFORM
#include <net/if.h>
#include "esp_timer.h"
static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }
#else
#include <time.h>
static int64_t now_ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000LL + t.tv_nsec / 1000000; }
#endif

#define TUNNEL_MS       5000        // for the connection to the board that opens the tunnel, and again for its answer
#define UPLOAD_MS       300000
#define UPLOAD_PIECE    16384

#define REFUSE(...) return segap_fail(why, ESP_ERR_INVALID_ARG, __VA_ARGS__)

// ---------------------------------------------------------------- arguments

static bool has(const cJSON *a, const char *key, const cJSON **v) {
    *v = cJSON_GetObjectItemCaseSensitive(a, key);
    return *v && !cJSON_IsNull(*v);
}

static bool printable(const char *s) {
    for (; *s; s++) if (*s < 32 || *s > 126) return false;
    return true;
}

static bool path_ok(const char *p) {
    size_t n = strlen(p);
    if (strncmp(p, "/api/", 5) || n > 200 ||
        strspn(p, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~-/") != n) return false;
    for (const char *s = p; *s; ) {     // no empty, "." or ".." parts; a slash at the end is fine
        const char *part = s + 1;
        size_t k = strcspn(part, "/");
        if ((k == 0 && part[0]) || (k == 1 && part[0] == '.') || (k == 2 && part[0] == '.' && part[1] == '.')) return false;
        s = part + k;
    }
    return true;
}

// These wipe a unit or cut it off.
static bool path_dangerous(const char *p) {
    static const char *const list[] = { "/api/factory", "/api/usb/flashmode", "/api/mgmt/unpair" };
    size_t n = strlen(p);
    while (n && p[n - 1] == '/') n--;
    for (size_t i = 0; i < sizeof list / sizeof *list; i++) if (strlen(list[i]) == n && !strncasecmp(p, list[i], n)) return true;
    return false;
}

static bool port_ok(const cJSON *v) { return cJSON_IsNumber(v) && v->valuedouble == floor(v->valuedouble) && v->valuedouble >= 1 && v->valuedouble <= 65535; }

static bool is_private(esp_ip4_addr_t ip) {
    const uint8_t *p = (const uint8_t *)&ip.addr;
    return p[0] == 10 || (p[0] == 172 && (p[1] & 0xF0) == 16) || (p[0] == 192 && p[1] == 168);
}

// The board that opens the tunnel, and its lease. What the tunnel may reach is that board's decision.
static esp_err_t tunnel(const cJSON *t, const cJSON *via, relay_request_t *r, segap_why_t *why) {
    const cJSON *port = cJSON_GetObjectItemCaseSensitive(via, "port"), *v;
    if (!cJSON_IsObject(via)) REFUSE("target.via must be an object");
    if (!ag_serial_ok(ag_json_str(via, "serial"), r->via)) REFUSE("target.via.serial is not an RC32 serial number");
    if (!port_ok(port)) REFUSE("target.via.port must be 1-65535");
    if (!ag_hex_ok(ag_json_str(via, "token"), 32)) REFUSE("target.via.token must be 32 lowercase hex digits");
    r->via_port = (uint16_t)port->valuedouble;
    strcpy(r->token, ag_json_str(via, "token"));
    if (!ag_ipv4_parse(ag_json_str(t, "ip"), (uint8_t *)&r->ip.addr) || !is_private(r->ip)) REFUSE("target.ip must be a private IPv4 address");
    if (has(t, "port", &v) && !(cJSON_IsNumber(v) && v->valuedouble == 80)) REFUSE("target.port must be 80 through a tunnel");
    return ESP_OK;
}

static esp_err_t target(const cJSON *a, relay_request_t *r, segap_why_t *why) {
    const cJSON *t, *v;
    r->port = 80;
    if (!has(a, "target", &t) || !cJSON_IsObject(t)) REFUSE("target is missing");
    if (has(t, "via", &v)) return tunnel(t, v, r, why);
    if (has(t, "serial", &v)) {
        if (!ag_serial_ok(ag_json_str(t, "serial"), r->serial)) REFUSE("target.serial is not an RC32 serial number");
        return ESP_OK;
    }
    if (!has(t, "ip", &v)) REFUSE("target needs serial or ip");
    if (!ag_ipv4_parse(ag_json_str(t, "ip"), (uint8_t *)&r->ip.addr)) REFUSE("target.ip must be an IPv4 address");
    if (has(t, "port", &v)) {
        if (!port_ok(v)) REFUSE("target.port must be 1-65535");
        r->port = (uint16_t)v->valuedouble;
    }
    return ESP_OK;
}

typedef struct { char *p; size_t n, cap; bool failed; } buf_t;
static void put(buf_t *b, const char *s, size_t n) {
    if (b->failed) return;
    if (b->n + n + 1 > b->cap) {
        size_t cap = (b->n + n + 1) * 2;
        char *p = ag_big_alloc(cap);           // not realloc: it would leave a copy of the login behind
        if (p && b->n) memcpy(p, b->p, b->n);
        if (b->p) ag_wipe(b->p, b->n);
        free(b->p);
        b->p = p;
        b->cap = p ? cap : 0;
        if (!p) { b->n = 0; b->failed = true; return; }
    }
    memcpy(b->p + b->n, s, n);
    b->n += n;
    b->p[b->n] = 0;
}
static void puts_(buf_t *b, const char *s) { put(b, s, strlen(s)); }

static void put_escaped(buf_t *b, const char *s) {
    for (; *s; s++) {
        char t[4];
        bool plain = (*s >= '0' && *s <= '9') || ((*s | 32) >= 'a' && (*s | 32) <= 'z') || strchr("-._~", *s);
        if (plain) put(b, s, 1);
        else put(b, t, snprintf(t, sizeof t, "%%%02X", (unsigned char)*s));
    }
}

static int by_key(const void *a, const void *b) { return strcmp((*(const cJSON *const *)a)->string, (*(const cJSON *const *)b)->string); }

// The keys in ascending order of their bytes: the server's signature counts on it.
static esp_err_t query(const cJSON *a, buf_t *b, segap_why_t *why) {
    const cJSON *q, *e, *sorted[32];
    int n = 0;
    if (!has(a, "query", &q)) return ESP_OK;
    if (!cJSON_IsObject(q)) REFUSE("query must be an object");
    cJSON_ArrayForEach(e, q) {
        if (n == 32) REFUSE("at most 32 query parameters");
        sorted[n++] = e;
    }
    qsort(sorted, n, sizeof *sorted, by_key);
    for (int i = 0; i < n; i++) {
        char number[32];
        const char *v = number;
        e = sorted[i];
        if (i && !strcmp(e->string, sorted[i - 1]->string)) REFUSE("a query parameter is given twice");
        if (cJSON_IsString(e)) v = e->valuestring;
        else if (cJSON_IsBool(e)) v = cJSON_IsTrue(e) ? "true" : "false";
        else if (cJSON_IsNumber(e)) snprintf(number, sizeof number, "%.15g", e->valuedouble);
        else REFUSE("query.%.60s must be a text", e->string);
        if (!e->string[0] || strlen(e->string) > 64 || strlen(v) > 1024) REFUSE("query parameter too long");
        puts_(b, i ? "&" : "?");
        put_escaped(b, e->string);
        puts_(b, "=");
        put_escaped(b, v);
    }
    return ESP_OK;
}

static esp_err_t signature(const cJSON *a, const char **out, segap_why_t *why) {
    const cJSON *h, *e;
    if (!has(a, "headers", &h)) return ESP_OK;
    if (!cJSON_IsObject(h)) REFUSE("headers must be an object");
    cJSON_ArrayForEach(e, h) {
        if (strcasecmp(e->string, "X-HLR-Auth")) REFUSE("headers.%.60s isn't passed on (only X-HLR-Auth)", e->string);
        if (*out) REFUSE("headers.X-HLR-Auth is given twice");
        if (!cJSON_IsString(e) || !e->valuestring[0] || strlen(e->valuestring) > 512 || !printable(e->valuestring)) REFUSE("headers.X-HLR-Auth is not valid");
        *out = e->valuestring;
    }
    return ESP_OK;
}

static void put_basic(buf_t *b, const char *user, const char *pass) {
    char plain[65 + 1 + 129], coded[4 * ((sizeof plain + 2) / 3) + 1];
    size_t n = snprintf(plain, sizeof plain, "%s:%s", user, pass);
    ag_b64_encode((uint8_t *)plain, n, coded);
    puts_(b, "Authorization: Basic ");
    puts_(b, coded);
    puts_(b, "\r\n");
    ag_wipe(plain, sizeof plain);
    ag_wipe(coded, sizeof coded);
}

static esp_err_t auth(const cJSON *a, buf_t *b, bool *given, segap_why_t *why) {
    const cJSON *v;
    if (!has(a, "auth", &v)) return ESP_OK;
    const char *user = ag_json_str(v, "user"), *pass = ag_json_str(v, "pass");
    if (!cJSON_IsObject(v) || strchr(user, ':') || strlen(user) > 64 || strlen(pass) > 128) REFUSE("auth is not valid");
    for (const char *s = user; *s; s++) if ((unsigned char)*s < 32) REFUSE("auth is not valid");
    for (const char *s = pass; *s; s++) if ((unsigned char)*s < 32) REFUSE("auth is not valid");
    put_basic(b, user, pass);
    *given = true;
    return ESP_OK;
}

// The image goes out as the file of a form. Its own hash makes a boundary that can't be in it.
static esp_err_t upload(const cJSON *a, const cJSON *ref, bool post, relay_request_t *r, buf_t *b, segap_why_t *why) {
    const cJSON *v;
    const char *field = ag_json_str(ref, "field"), *file = ag_json_str(ref, "filename"), *sum;
    char form[400], line[160];
    size_t size;
    if (!cJSON_IsObject(ref)) REFUSE("bodyBlob must be an object");
    if (!ag_id_ok(field, 64, "._-") || !ag_id_ok(file, 128, "._-")) REFUSE("bodyBlob.field or bodyBlob.filename is not valid");
    if (!post || strcmp(ag_json_str(a, "path"), "/api/ota")) REFUSE("bodyBlob goes only with POST /api/ota");
    if (has(a, "body", &v)) REFUSE("bodyBlob goes instead of body");
    if (!r->is_signed) REFUSE("an upload with bodyBlob must carry X-HLR-Auth");
    if (!(r->blob = blob_take(ag_json_str(ref, "blobId"), why))) return ESP_ERR_INVALID_ARG;
    blob_data(r->blob, &size, &sum);
    int n = snprintf(form, sizeof form, "--segap-%.32s\r\nContent-Disposition: form-data; name=\"%s\"; filename=\"%s\"\r\n"
        "Content-Type: application/octet-stream\r\n\r\n", sum, field, file);
    int end = snprintf(r->tail, sizeof r->tail, "\r\n--segap-%.32s--\r\n", sum);
    snprintf(line, sizeof line, "Content-Type: multipart/form-data; boundary=segap-%.32s\r\nContent-Length: %zu\r\n\r\n", sum, n + size + end);
    puts_(b, line);
    puts_(b, form);
    return ESP_OK;
}

static esp_err_t build(const cJSON *a, relay_request_t *r, buf_t *b, segap_why_t *why) {
    const cJSON *v, *image;
    const char *method = "GET", *sign = NULL, *path = ag_json_str(a, "path"), *body = "", *type = "application/json";
    esp_err_t e = target(a, r, why);
    if (e != ESP_OK) return e;
    if (has(a, "method", &v)) method = ag_json_str(a, "method");
    bool post = !strcmp(method, "POST");
    if (!post && strcmp(method, "GET")) REFUSE("method must be GET or POST");
    if (!path_ok(path)) REFUSE("path must be an /api/ path");
    bool with_image = has(a, "bodyBlob", &image);
    if (has(a, "dangerous", &v) && !cJSON_IsBool(v)) REFUSE("dangerous must be true or false");
    if (path_dangerous(path) && !cJSON_IsTrue(v)) return segap_fail(why, ESP_ERR_NOT_ALLOWED, "%.60s is refused unless the server marks the call dangerous", path);
    if (has(a, "body", &v)) {
        if (!cJSON_IsString(v)) REFUSE("body must be a text");
        body = v->valuestring;
        if (strlen(body) > RELAY_MAX_BODY) REFUSE("body is larger than 256 KB");
    }
    if (has(a, "contentType", &v)) {
        const char *t = ag_json_str(a, "contentType");
        if (!cJSON_IsString(v) || strlen(t) > 100 || !printable(t)) REFUSE("contentType is not valid");
        if (*t) type = t;
    }
    r->timeout_ms = 10000;
    if (has(a, "timeoutMs", &v)) {
        if (!cJSON_IsNumber(v) || !(v->valuedouble > 0)) REFUSE("timeoutMs must be positive");
        uint32_t most = with_image ? UPLOAD_MS : 60000;
        r->timeout_ms = v->valuedouble < 1000 ? 1000 : v->valuedouble > most ? most : (uint32_t)v->valuedouble;
    }
    if ((e = signature(a, &sign, why)) != ESP_OK) return e;
    if (sign && has(a, "auth", &v)) REFUSE("auth (Basic) can't go with a signed request (X-HLR-Auth)");
    if (r->via[0] && !sign) REFUSE("a request through a tunnel must carry X-HLR-Auth");
    r->is_signed = sign != NULL;
    puts_(b, method);
    puts_(b, " ");
    puts_(b, path);
    if ((e = query(a, b, why)) != ESP_OK) return e;
    puts_(b, " HTTP/1.1\r\n");
    r->head = b->n;                     // Host, and the kept login, go in here
    puts_(b, "Connection: close\r\nX-Requested-With: SegAP\r\nCache-Control: no-cache\r\nAccept-Encoding: identity\r\n");
    bool given = false;
    if (sign) {
        puts_(b, "X-HLR-Auth: ");
        puts_(b, sign);
        puts_(b, "\r\n");
    } else if ((e = auth(a, b, &given, why)) != ESP_OK) return e;
    r->may_login = !sign && !given;
    if (with_image) {
        if ((e = upload(a, image, post, r, b, why)) != ESP_OK) return e;
        return !b->failed ? ESP_OK : segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
    }
    if (post) {
        char len[40];
        puts_(b, "Content-Type: ");
        puts_(b, type);
        snprintf(len, sizeof len, "\r\nContent-Length: %zu\r\n", strlen(body));
        puts_(b, len);
    }
    puts_(b, "\r\n");
    if (post) puts_(b, body);
    return !b->failed ? ESP_OK : segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
}

void relay_free(relay_request_t *r) {
    if (r->text) ag_wipe(r->text, r->len);
    free(r->text);
    blob_release(r->blob);
    ag_wipe(r, sizeof *r);
}

esp_err_t relay_build(const cJSON *args, relay_request_t *r, segap_why_t *why) {
    buf_t b = { 0 };
    memset(r, 0, sizeof *r);
    esp_err_t e = build(args, r, &b, why);
    r->text = b.p;
    r->len = b.n;
    if (e != ESP_OK) relay_free(r);
    return e;
}

// ---------------------------------------------------------------- where it goes

typedef struct { esp_ip4_addr_t ip; uint16_t port; esp_netif_t *netif; char login[13]; } place_t;

// Why a call through a tunnel didn't reach its destination: the board's own code, or "via" for the way to that board.
static void tunnel_details(cJSON **details, const char *code) {
    *details = cJSON_CreateObject();
    cJSON_AddStringToObject(*details, "tunnel", code);
}

static esp_err_t find(const relay_request_t *r, place_t *p, segap_why_t *why) {
    const char *serial = r->via[0] ? r->via : r->serial;
    segap_usb_board_t b;
    if (serial[0]) {
        if (segap_usb_board(serial, &b) != ESP_OK) return segap_fail(why, ESP_ERR_NOT_FOUND, "No HaLow board %s on this board's USB", serial);
        p->netif = segap_usb_netif(serial);
        if (!p->netif || !b.ip.addr || b.state != SEGAP_BOARD_READY) return segap_fail(why, ESP_ERR_NOT_FOUND, "The board %s isn't up on its USB link", serial);
    } else if (!segap_usb_way(r->ip, &b, &p->netif) || !p->netif || r->ip.addr == b.own_ip.addr)
        return segap_fail(why, ESP_ERR_NOT_ALLOWED, "The address isn't on one of this board's USB links, nor behind one");
    p->ip = serial[0] ? b.ip : r->ip;
    p->port = r->via[0] ? r->via_port : r->port;
    if (!r->via[0] && p->ip.addr == b.ip.addr && p->port == 80) strcpy(p->login, b.serial);     // its login goes nowhere else
    return ESP_OK;
}

esp_err_t relay_check(const relay_request_t *r, segap_why_t *why, cJSON **details) {
    place_t p = { 0 };
    esp_err_t e = find(r, &p, why);
    if (e != ESP_OK && r->via[0]) tunnel_details(details, "via");
    return e;
}

// ---------------------------------------------------------------- the exchange

static bool wait_fd(int fd, bool write, int64_t until) {
    int64_t left = until - now_ms();
    if (left <= 0) return false;
    fd_set s;
    FD_ZERO(&s);
    FD_SET(fd, &s);
    struct timeval t = { .tv_sec = left / 1000, .tv_usec = left % 1000 * 1000 };
    return select(fd + 1, write ? NULL : &s, write ? &s : NULL, NULL, &t) > 0;
}

static esp_err_t connect_to(const place_t *p, int64_t until, int *out, segap_why_t *why) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return segap_fail(why, ESP_ERR_NO_MEM, "No free connection on this board");
#ifdef ESP_PLATFORM
    // Only through the board's link: over another uplink the address is somebody else's, who would get the login
    struct ifreq i = { 0 };
    if (esp_netif_get_netif_impl_name(p->netif, i.ifr_name) != ESP_OK || !i.ifr_name[0] || setsockopt(fd, SOL_SOCKET, SO_BINDTODEVICE, &i, sizeof i)) {
        close(fd);
        return segap_fail(why, ESP_ERR_NOT_FOUND, "The board's USB link is not ready");
    }
#endif
    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL, 0) | O_NONBLOCK);
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons(p->port), .sin_addr.s_addr = p->ip.addr };
    int err = 0;
    socklen_t n = sizeof err;
    if (connect(fd, (struct sockaddr *)&a, sizeof a) < 0) {
        if (errno != EINPROGRESS) err = errno;
        else if (!wait_fd(fd, true, until)) err = ETIMEDOUT;
        else getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &n);
    }
    *out = fd;
    if (!err) return ESP_OK;
    close(fd);
    *out = -1;
    return segap_fail(why, ESP_ERR_NOT_FOUND, "Can't reach the board: %s", err == ETIMEDOUT ? "no answer" : err == ECONNREFUSED ? "it refused the connection" : "no connection");
}

// False: the time is over, the connection is, or the other side answers before it has read everything (it refuses an upload).
static bool send_all(int fd, const void *data, size_t n, int64_t until) {
    const char *p = data;
    while (n) {
        ssize_t k = send(fd, p, n < UPLOAD_PIECE ? n : UPLOAD_PIECE, MSG_NOSIGNAL);
        if (k > 0) { p += k; n -= k; continue; }
        if (k < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) return false;
        int64_t left = until - now_ms();
        if (left <= 0) return false;
        fd_set in, out;
        FD_ZERO(&in);
        FD_SET(fd, &in);
        out = in;
        struct timeval t = { .tv_sec = left / 1000, .tv_usec = left % 1000 * 1000 };
        if (select(fd + 1, &in, &out, NULL, &t) <= 0 || !FD_ISSET(fd, &out)) return false;
    }
    return true;
}

static http_result_t receive(int fd, http_t *h, int64_t until, bool *late) {
    enum { SIZE = 4096 };
    uint8_t *buf = ag_big_alloc(SIZE);
    http_result_t r = buf ? HTTP_MORE : HTTP_TOO_LARGE;
    while (r == HTTP_MORE) {
        ssize_t k = recv(fd, buf, SIZE, 0);
        if (k > 0) {
            const uint8_t *in = buf;
            size_t n = k;
            r = ag_http_feed(h, &in, &n);
        } else if (k == 0) r = ag_http_end(h);
        else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) r = HTTP_BROKEN;
        else if (!wait_fd(fd, false, until)) {
            *late = true;
            r = HTTP_BROKEN;
        }
    }
    free(buf);
    return r;
}

static bool is_text(const http_t *h) {
    char t[64];
    size_t n = strcspn(h->content_type, "; ");
    if (n >= sizeof t) return false;
    memcpy(t, h->content_type, n);
    t[n] = 0;
    bool text = !n || !strncasecmp(t, "text/", 5) || !strcasecmp(t, "application/json") || !strcasecmp(t, "application/xml") ||
        !strcasecmp(t, "application/javascript") || !strcasecmp(t, "application/x-www-form-urlencoded") ||
        (n > 5 && (!strcasecmp(t + n - 5, "+json") || !strcasecmp(t + n - 4, "+xml")));
    return text && !(h->body_n && memchr(h->body, 0, h->body_n)) && ag_utf8_ok(h->body, h->body_n);
}

static cJSON *answer(const http_t *h) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "status", h->status);
    ag_add_text(o, "contentType", h->content_type, 128);
    if (is_text(h)) cJSON_AddStringToObject(o, "body", h->body ? h->body : "");
    else {
        char *t = ag_big_alloc(4 * ((h->body_n + 2) / 3) + 1);
        if (t) {
            ag_b64_encode((uint8_t *)h->body, h->body_n, t);
            cJSON_AddStringToObject(o, "bodyB64", t);
        }
        free(t);
    }
    cJSON *list = cJSON_AddObjectToObject(o, "headers");
    for (int i = 0; i < h->hlr_n; i++) cJSON_AddStringToObject(list, h->hlr[i].name, h->hlr[i].value);
    return o;
}

bool relay_tunnel_answer(const char *line, const char *token, char code[17], segap_why_t *why) {
    static const char refused[] = "HLRT1 ERR ";
    strcpy(code, "via");
    if (!strcmp(line, "HLRT1 OK")) return true;
    if (strncmp(line, refused, sizeof refused - 1)) {
        segap_fail(why, ESP_FAIL, "The board's answer isn't a tunnel's");
        return false;
    }
    line += sizeof refused - 1;
    size_t n = strcspn(line, " ");
    if (n < 1 || n > 16 || strspn(line, "abcdefghijklmnopqrstuvwxyz_") != n) {
        segap_fail(why, ESP_FAIL, "The board's answer isn't a tunnel's");
        return false;
    }
    memcpy(code, line, n);
    code[n] = 0;
    char text[150];
    size_t k = 0;
    for (const char *s = line + n + strspn(line + n, " "); *s && k < sizeof text - 1; s++) if (*s >= 32 && *s <= 126) text[k++] = *s;
    text[k] = 0;
    for (char *s; *token && (s = strstr(text, token)); ) memset(s, '*', strlen(token));     // it never repeats it, but if it did
    if (k) segap_fail(why, ESP_FAIL, "%s", text);
    else segap_fail(why, ESP_FAIL, "The tunnel was refused (%s)", code);
    return false;
}

// Asks the connected board for the way on; afterwards the stream is the destination's.
static bool open_tunnel(int fd, const relay_request_t *r, int64_t until, char code[17], segap_why_t *why) {
    char line[128];
    size_t n = snprintf(line, sizeof line, "HLRT1 %s " IPSTR " %u\r\n", r->token, IP2STR(&r->ip), r->port);
    bool sent = send_all(fd, line, n, until);
    ag_wipe(line, sizeof line);
    strcpy(code, "via");
    for (n = 0; sent && n < sizeof line - 1; ) {        // byte by byte: what follows the line is the destination's
        ssize_t k = recv(fd, line + n, 1, 0);
        if (k == 1) {
            if (line[n++] != '\n') continue;
            n--;
            if (n && line[n - 1] == '\r') n--;
            line[n] = 0;
            return relay_tunnel_answer(line, r->token, code, why);
        }
        if (k == 0 || (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) || !wait_fd(fd, false, until)) break;
    }
    segap_fail(why, ESP_FAIL, "The board %s doesn't answer for its tunnel", r->via);
    return false;
}

// The first line, then Host and the kept login, then the rest.
static bool send_request(int fd, const relay_request_t *r, const place_t *p, int64_t until) {
    const esp_ip4_addr_t *ip = r->via[0] ? &r->ip : &p->ip;
    uint16_t port = r->via[0] ? r->port : p->port;
    buf_t b = { 0 };
    char host[40];
    put(&b, r->text, r->head);
    snprintf(host, sizeof host, port == 80 ? "Host: " IPSTR "\r\n" : "Host: " IPSTR ":%u\r\n", IP2STR(ip), port);
    puts_(&b, host);
    if (r->may_login && p->login[0]) {
        segap_login_t l;
        if (segap_usb_login_get(p->login, &l) == ESP_OK) put_basic(&b, l.user, l.pass);
        ag_wipe(&l, sizeof l);
    }
    bool ok = !b.failed && send_all(fd, b.p, b.n, until) && send_all(fd, r->text + r->head, r->len - r->head, until);
    if (ok && r->blob) {
        size_t size;
        const char *sum;
        const uint8_t *image = blob_data(r->blob, &size, &sum);
        ok = send_all(fd, image, size, until) && send_all(fd, r->tail, strlen(r->tail), until);
    }
    if (b.p) ag_wipe(b.p, b.n);
    free(b.p);
    return ok;
}

static int64_t earlier(int64_t a, int64_t b) { return a < b ? a : b; }

static cJSON *exchange(const relay_request_t *r, const place_t *p, uint32_t ms, esp_err_t *e, segap_why_t *why, cJSON **details) {
    int fd;
    char code[17] = "via";
    int64_t until = now_ms() + ms;
    cJSON *out = NULL;
    *e = connect_to(p, r->via[0] ? earlier(until, now_ms() + TUNNEL_MS) : until, &fd, why);
    if (*e == ESP_OK && r->via[0] && !open_tunnel(fd, r, earlier(until, now_ms() + TUNNEL_MS), code, why)) {
        close(fd);
        *e = ESP_ERR_NOT_FOUND;
    }
    if (*e != ESP_OK) {
        if (r->via[0]) tunnel_details(details, code);
        return NULL;
    }
    http_t *h = calloc(1, sizeof *h);
    bool late = false;
    if (!h) *e = segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
    else {
        h->max_body = RELAY_MAX_BODY;
        // A board that refuses a request may answer before it has read all of it: the answer counts.
        bool sent = send_request(fd, r, p, until);
        http_result_t res = receive(fd, h, until, &late);
        if (res == HTTP_DONE) out = answer(h);
        else if (res == HTTP_TOO_LARGE) *e = segap_fail(why, ESP_FAIL, "The board's answer is larger than 256 KB");
        else if (late) *e = segap_fail(why, ESP_ERR_TIMEOUT, "The board didn't answer within %u ms", (unsigned)ms);
        else *e = segap_fail(why, ESP_ERR_NOT_FOUND, sent ? "The board broke off its answer" : "The connection to the board was lost");
        ag_http_free(h);
        free(h);
    }
    close(fd);
    return out;
}

cJSON *relay_send(const relay_request_t *r, uint32_t budget_ms, esp_err_t *e, segap_why_t *why, cJSON **details) {
    place_t p = { 0 };
    *e = find(r, &p, why);
    if (*e == ESP_OK) return exchange(r, &p, r->timeout_ms < budget_ms ? r->timeout_ms : budget_ms, e, why, details);
    if (r->via[0]) tunnel_details(details, "via");
    return NULL;
}

cJSON *relay_run(const cJSON *args, uint32_t budget_ms, esp_err_t *e, segap_why_t *why, cJSON **details) {
    relay_request_t r;
    if ((*e = relay_build(args, &r, why)) != ESP_OK) return NULL;
    cJSON *out = relay_send(&r, budget_ms, e, why, details);
    relay_free(&r);
    return out;
}
