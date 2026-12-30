#include "enroll.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "text.h"

static const char need_name[] = "Enter the server's full name, like segap-mgmt.your-tailnet.ts.net";
static const char need_code[] = "Enter the enrollment code the server shows";
static const char bad_link[] = "That is not a SegAP enrollment link (segap://mgmt/enroll?u=...&c=...)";

static void trim_copy(char *dst, const char *src, size_t size) {
    src += strspn(src, " \t\r\n");
    size_t n = strlen(src);
    while (n && strchr(" \t\r\n", src[n - 1])) n--;
    if (n >= size) n = size - 1;
    memmove(dst, src, n);
    dst[n] = 0;
}

static int hex_digit(char c) { return c >= '0' && c <= '9' ? c - '0' : (c | 32) >= 'a' && (c | 32) <= 'f' ? (c | 32) - 'a' + 10 : -1; }

// Decodes one value of the link up to '&' or the end; false when it doesn't fit or isn't printable.
static bool link_value(const char *s, size_t n, char *out, size_t size) {
    size_t k = 0;
    for (size_t i = 0; i < n; i++) {
        int c = (unsigned char)s[i];
        if (c == '+') c = ' ';
        else if (c == '%') {
            if (i + 2 >= n || hex_digit(s[i + 1]) < 0 || hex_digit(s[i + 2]) < 0) return false;
            c = hex_digit(s[i + 1]) << 4 | hex_digit(s[i + 2]);
            i += 2;
        }
        if (c < 32 || c > 126 || k + 1 >= size) return false;
        out[k++] = c;
    }
    out[k] = 0;
    return true;
}

// "https://name[:port][/path]", the scheme may be missing. Lower-case host.
static bool url_parse(const char *s, char host[128], uint16_t *port, char *path, size_t path_size) {
    const char *scheme = strstr(s, "://");
    if (scheme) {
        if (scheme - s != 5 || strncasecmp(s, "https", 5)) return false;
        s = scheme + 3;
    }
    size_t n = strcspn(s, ":/?#");
    if (n < 1 || n > 127) return false;
    for (size_t i = 0; i < n; i++) host[i] = s[i] >= 'A' && s[i] <= 'Z' ? s[i] + 32 : s[i];
    host[n] = 0;
    s += n;
    *port = 443;
    if (*s == ':') {
        size_t d = strspn(++s, "0123456789");
        int p = d >= 1 && d <= 5 ? atoi(s) : 0;
        if (p < 1 || p > 65535) return false;
        *port = p;
        s += d;
        if (*s && !strchr("/?#", *s)) return false;
    }
    n = strcspn(s, "?#");
    if (s[n] || n >= path_size) return false;
    for (size_t i = 0; i < n; i++) if (s[i] <= 32 || s[i] > 126) return false;
    while (n && s[n - 1] == '/') n--;
    memcpy(path, s, n);
    path[n] = 0;
    return ag_host_ok(host);
}

static bool link_parse(const char *link, char *u, char *c, char *p, size_t size) {
    static const char head[] = "segap://mgmt/enroll";
    if (strncasecmp(link, head, sizeof head - 1)) return false;
    link += sizeof head - 1;
    if (*link == '/') link++;
    if (*link++ != '?') return false;
    while (*link) {
        size_t n = strcspn(link, "&#");
        char *to = !strncmp(link, "u=", 2) ? u : !strncmp(link, "c=", 2) ? c : !strncmp(link, "p=", 2) ? p : NULL;
        if (to && !link_value(link + 2, n - 2, to, size)) return false;
        link += n;
        if (*link != '&') break;
        link++;
    }
    return true;
}

static bool code_ok(const char *s) {
    size_t n = strlen(s), letters = 0;
    for (size_t i = 0; i < n; i++) {
        bool alnum = (s[i] >= '0' && s[i] <= '9') || ((s[i] | 32) >= 'a' && (s[i] | 32) <= 'z');
        if (!alnum && s[i] != '-' && s[i] != ' ') return false;
        letters += alnum;
    }
    return n <= 64 && letters >= 4;
}

esp_err_t enroll_parse(const char *server, const char *code, enroll_target_t *out, segap_why_t *why) {
    char in[512], u[256] = "", c[256] = "", p[256] = "", path[96];
    uint16_t port;
    memset(out, 0, sizeof *out);
    if (!server || strlen(server) >= sizeof in) return segap_fail(why, ESP_ERR_INVALID_ARG, "%s", need_name);
    trim_copy(in, server, sizeof in);
    if (!strncasecmp(in, "segap:", 6)) {
        if (!link_parse(in, u, c, p, sizeof u) || !u[0] || !c[0]) {
            ag_wipe(in, sizeof in);
            ag_wipe(c, sizeof c);
            return segap_fail(why, ESP_ERR_INVALID_ARG, "%s", bad_link);
        }
    } else {
        if (strlen(in) >= sizeof u) return segap_fail(why, ESP_ERR_INVALID_ARG, "%s", need_name);
        strcpy(u, in);
        if (code && strlen(code) < sizeof c) strcpy(c, code);
    }
    ag_wipe(in, sizeof in);
    trim_copy(c, c, sizeof c);
    bool good_code = code_ok(c);
    if (good_code) strcpy(out->code, c);
    ag_wipe(c, sizeof c);
    esp_err_t e = ESP_OK;
    if (!url_parse(u, out->host, &port, path, sizeof path)) e = segap_fail(why, ESP_ERR_INVALID_ARG, "%s", need_name);
    else if (!good_code) e = segap_fail(why, ESP_ERR_INVALID_ARG, "%s", need_code);
    else if (p[0] && !url_parse(p, out->pub_host, &out->pub_port, out->pub_path, sizeof out->pub_path)) e = segap_fail(why, ESP_ERR_INVALID_ARG, "%s", bad_link);
    else if (!p[0]) {
        bool is_public = !strcmp(path, PUBLIC_ENROLL_PATH);     // the public URL was typed
        strcpy(out->pub_host, out->host);
        strcpy(out->pub_path, PUBLIC_ENROLL_PATH);
        out->pub_port = is_public ? port : PUBLIC_ENROLL_PORT;
    }
    if (e != ESP_OK) ag_wipe(out, sizeof *out);
    return e;
}

char *enroll_body(const enroll_target_t *t, const segap_ident_t *id, const char *model, bool needs_tailnet) {
    cJSON *o = cJSON_CreateObject();
    cJSON *code = cJSON_AddStringToObject(o, "code", t->code);
    if (needs_tailnet) cJSON_AddTrueToObject(o, "needsTailnet");
    cJSON *d = cJSON_AddObjectToObject(o, "device");
    cJSON_AddStringToObject(d, "platform", "openwrt");
    ag_add_text_opt(d, "name", id->hostname, 80);
    ag_add_text_opt(d, "model", model, 80);
    ag_add_text_opt(d, "os", id->os, 120);
    cJSON_AddStringToObject(d, "arch", "esp32p4");
    cJSON_AddStringToObject(d, "mac", id->mac_text);
    ag_add_text_opt(d, "appVersion", id->version, 20);
    cJSON_AddNumberToObject(d, "appCode", 0);
    char *s = cJSON_PrintUnformatted(o);
    if (code) ag_wipe(code->valuestring, strlen(code->valuestring));
    cJSON_Delete(o);
    return s;
}

// Copies a secret or an id: visible ASCII only, whole or not at all.
static bool plain(char *dst, const char *src, size_t size) {
    size_t n = strlen(src);
    if (n < 1 || n >= size) return false;
    for (size_t i = 0; i < n; i++) if (src[i] <= 32 || src[i] > 126) return false;
    memcpy(dst, src, n + 1);
    return true;
}

static void read_tailscale(const cJSON *ts, enroll_answer_t *a) {
    if (!plain(a->key, ag_json_str(ts, "authKey"), sizeof a->key) || strncmp(a->key, "tskey-", 6)) ag_wipe(a->key, sizeof a->key);
    plain(a->hostname, ag_json_str(ts, "hostname"), sizeof a->hostname);
    const cJSON *server = cJSON_GetObjectItemCaseSensitive(ts, "server"), *ip;
    if (ag_host_ok(ag_json_str(server, "name"))) strcpy(a->host, ag_json_str(server, "name"));
    cJSON_ArrayForEach(ip, cJSON_GetObjectItemCaseSensitive(server, "ips")) {
        if (cJSON_IsString(ip) && ag_ipv4_parse(ip->valuestring, a->ip)) break;
        memset(a->ip, 0, 4);
    }
}

static void wipe_strings(cJSON *o) {
    for (; o; o = o->next) {
        if (cJSON_IsString(o)) ag_wipe(o->valuestring, strlen(o->valuestring));
        else if (o->child) wipe_strings(o->child);
    }
}

static enroll_result_t accepted(const char *body, size_t n, enroll_answer_t *a, char text[160]) {
    cJSON *o = ag_json_parse(body, n);
    bool good = plain(a->device_id, ag_json_str(o, "deviceId"), sizeof a->device_id) && plain(a->token, ag_json_str(o, "token"), sizeof a->token);
    ag_clip(a->server_name, ag_json_str(o, "serverName"), sizeof a->server_name - 1);
    const cJSON *ts = cJSON_GetObjectItemCaseSensitive(o, "tailscale");
    if (cJSON_IsObject(ts)) read_tailscale(ts, a);
    ag_clip(a->no_key, ag_json_str(o, "tailscaleReason"), sizeof a->no_key - 1);
    wipe_strings(o);
    cJSON_Delete(o);
    if (good) return ENROLL_OK;
    ag_wipe(a, sizeof *a);
    strcpy(text, "The server's answer isn't a SegAP enrollment");
    return ENROLL_REFUSED;
}

enroll_result_t enroll_answer(int status, const char *body, size_t n, enroll_answer_t *a, char text[160]) {
    memset(a, 0, sizeof *a);
    text[0] = 0;
    if (status == 200) return accepted(body, n, a, text);
    char msg[100] = "";
    cJSON *o = n ? ag_json_parse(body, n) : NULL;
    const cJSON *err = cJSON_GetObjectItemCaseSensitive(o, "error");
    ag_clip(msg, ag_json_str(cJSON_IsObject(err) ? err : o, "message"), sizeof msg - 1);
    cJSON_Delete(o);
    enroll_result_t r = ENROLL_REFUSED;
    if (status == 403) strcpy(text, "The server doesn't accept this code. Create a new one of the kind Router there: a phone's code, a used or an expired one is refused");
    else if (status == 429) {
        strcpy(text, "Too many attempts: the server wants a pause");
        r = ENROLL_AGAIN;
    } else if (status == 404 || status == 502 || status == 503) {
        snprintf(text, 160, "The server doesn't answer enrollments yet (HTTP %d)", status);
        r = ENROLL_AGAIN;       // the public address opens with the code, but not at once
    } else snprintf(text, 160, "The server refused the request (HTTP %d)%s%s", status, msg[0] ? ": " : "", msg);
    return r;
}

bool enroll_ip_public(const uint8_t p[4]) {
    return p[0] != 0 && p[0] != 10 && p[0] != 127 && p[0] < 224 && !(p[0] == 100 && (p[1] & 0xC0) == 64) && !(p[0] == 169 && p[1] == 254) &&
           !(p[0] == 172 && (p[1] & 0xF0) == 16) && !(p[0] == 192 && p[1] == 168) && !(p[0] == 198 && (p[1] & 0xFE) == 18);
}

int enroll_resolver_answer(const char *body, size_t n, uint8_t out[][4], int max) {
    cJSON *o = n ? ag_json_parse(body, n) : NULL;
    const cJSON *a = cJSON_GetObjectItemCaseSensitive(o, "Answer"), *e;
    int found = 0;
    if (cJSON_IsArray(a)) cJSON_ArrayForEach(e, a) {
        const cJSON *type = cJSON_GetObjectItemCaseSensitive(e, "type");
        const char *data = ag_json_str(e, "data");
        unsigned v[4];
        int end = 0;
        if (found == max || !cJSON_IsNumber(type) || type->valueint != 1 || !data) continue;
        if (sscanf(data, "%3u.%3u.%3u.%3u%n", v, v + 1, v + 2, v + 3, &end) != 4 || data[end] || (v[0] | v[1] | v[2] | v[3]) > 255) continue;
        uint8_t ip[4] = { (uint8_t)v[0], (uint8_t)v[1], (uint8_t)v[2], (uint8_t)v[3] };
        if (enroll_ip_public(ip)) memcpy(out[found++], ip, 4);
    }
    cJSON_Delete(o);
    return found;
}
