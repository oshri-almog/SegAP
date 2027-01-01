#include "net_rules.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

const char *const net_uplink_name[NET_UPLINKS] = { "usb", "wifi", "eth" };

static void copy(char *out, size_t size, const char *s) {
    size_t n = s ? strlen(s) : 0;
    if (n >= size) n = size - 1;
    if (n) memcpy(out, s, n);
    out[n] = 0;
}

// ---------------------------------------------------------------- configuration

static const cJSON *item(const cJSON *o, const char *k) { return cJSON_GetObjectItemCaseSensitive(o, k); }
static const char *text(const cJSON *o, const char *k) { const char *s = cJSON_GetStringValue(item(o, k)); return s ? s : ""; }
static bool flag(const cJSON *o, const char *k, bool d) { const cJSON *i = item(o, k); return cJSON_IsBool(i) ? cJSON_IsTrue(i) : d; }
static int number(const cJSON *o, const char *k, int d, int min, int max) {
    const cJSON *i = item(o, k);
    if (!cJSON_IsNumber(i) || !(i->valuedouble >= min && i->valuedouble <= max)) return d;
    return (int)i->valuedouble;
}

bool net_ip_parse(const char *s, uint32_t *ip) {
    uint32_t v = 0;
    for (int part = 0; s && part < 4; part++) {
        int n = 0, x = 0;
        while (*s >= '0' && *s <= '9' && n < 4) { x = x * 10 + (*s++ - '0'); n++; }
        if (n < 1 || n > 3 || x > 255 || *s != (part < 3 ? '.' : 0)) return false;
        v = v << 8 | (uint32_t)x;
        if (part < 3) s++;
        else { *ip = v; return true; }
    }
    return false;
}

static int hex(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    c |= 32;
    return c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1;
}

bool net_mac_parse(const char *s, uint8_t mac[6]) {
    if (!s) return false;
    for (int i = 0; i < 6; i++) {
        if (i && (*s == ':' || *s == '-')) s++;
        int a = hex(s[0]), b = a < 0 ? -1 : hex(s[1]);
        if (b < 0) return false;
        mac[i] = (uint8_t)(a << 4 | b);
        s += 2;
    }
    return !*s;
}

int net_prefix(uint32_t mask) {
    int n = 0;
    while (mask & 0x80000000u) { n++; mask <<= 1; }
    return n;
}

static uint32_t address(const cJSON *o, const char *k, uint32_t d) {
    uint32_t v;
    return net_ip_parse(text(o, k), &v) ? v : d;
}

static void parse_group(const cJSON *g, net_hotspot_cfg_t *a) {
    a->enabled = true;
    copy(a->group_id, sizeof a->group_id, text(g, "id"));
    copy(a->password, sizeof a->password, text(g, "password"));
    a->mask = net_mask(number(g, "prefix", 24, 16, 30));
    a->ip = address(g, "gateway", 0xC0A80401);                 // 192.168.4.1
    a->dhcp_start = address(g, "dhcpStart", 0);
    a->dhcp_end = address(g, "dhcpEnd", 0);
    a->dns1 = address(g, "dns1", 0x01010101);
    a->dns2 = address(g, "dns2", 0);
    a->lease_min = (uint32_t)number(g, "leaseHours", 12, 1, 168) * 60;
    a->internet = flag(g, "internet", true);
    a->tailscale = flag(g, "tailscale", false);
    const cJSON *i;
    cJSON_ArrayForEach(i, item(g, "canReach")) {
        if (cJSON_IsString(i) && a->n_reach < NET_REACH_MAX) copy(a->reach[a->n_reach++], sizeof a->reach[0], i->valuestring);
    }
}

static net_security_t parse_security(const char *s) {
    return !strcmp(s, "wpa3") ? NET_WPA3 : !strcmp(s, "wpa2wpa3") ? NET_WPA2_WPA3 : NET_WPA2;
}

static void parse_uplinks(const cJSON *e, net_uplink_cfg_t *u) {
    const cJSON *i, *list = item(e, "uplinks");
    cJSON_ArrayForEach(i, list) for (uint8_t k = 0; k < NET_UPLINKS; k++) {
        const char *s = cJSON_IsString(i) ? i->valuestring : "";
        if (!strncmp(s, "usb", 3) && (s[3] == ':' || s[3] == '.')) s = "usb";        // a newer version names the board: this one has one
        if (!strcmp(s, net_uplink_name[k]) && !memchr(u->order, k, u->n_order)) u->order[u->n_order++] = k;
    }
    if (!u->n_order) for (; u->n_order < NET_UPLINKS; u->n_order++) u->order[u->n_order] = u->n_order;
    cJSON_ArrayForEach(i, item(e, "wifi")) {
        const char *s = text(i, "ssid");
        if (!*s || strlen(s) > 32 || u->n_wifi == NET_WIFI_MAX) continue;
        copy(u->wifi[u->n_wifi].ssid, 33, s);
        copy(u->wifi[u->n_wifi++].password, 65, text(i, "password"));
    }
    u->fallback = flag(e, "hotspotFallback", false);
    const char *cc = text(e, "country");
    if (strlen(cc) == 2) copy(u->country, sizeof u->country, cc);
}

bool net_cfg_parse(const cJSON *doc, net_cfg_t *c) {
    memset(c, 0, sizeof *c);
    if (!cJSON_IsObject(doc)) return false;
    net_hotspot_cfg_t *a = &c->ap;
    copy(a->ssid, sizeof a->ssid, text(doc, "ssid"));
    copy(a->profile_id, sizeof a->profile_id, text(doc, "activeProfile"));
    a->channel = (uint8_t)number(doc, "channel", 6, 0, 13);
    a->hidden = flag(doc, "hidden", false);
    a->ht40 = flag(doc, "bandwidth40", false) && !flag(doc, "keepWidth24", false);
    a->max_clients = (uint8_t)number(doc, "maxClients", 10, 1, 10);
    a->tx_dbm = (uint8_t)number(doc, "txPower", 0, 0, 20);
    const cJSON *i;
    cJSON_ArrayForEach(i, item(doc, "groups")) {
        if (cJSON_IsObject(i) && flag(i, "enabled", true)) { parse_group(i, a); break; }
    }
    if (!a->ssid[0]) a->enabled = false;
    cJSON_ArrayForEach(i, item(doc, "blockedMacs")) {
        if (cJSON_IsString(i) && a->n_blocked < NET_BLOCK_MAX && net_mac_parse(i->valuestring, a->blocked[a->n_blocked])) a->n_blocked++;
    }
    const cJSON *e = item(doc, "esp32");
    a->security = parse_security(text(e, "security"));
    parse_uplinks(e, &c->up);
    return true;
}

unsigned net_ap_changes(const net_hotspot_cfg_t *a, const net_hotspot_cfg_t *b) {
    unsigned d = 0;
    if (strcmp(a->ssid, b->ssid) || strcmp(a->password, b->password) || a->channel != b->channel || a->hidden != b->hidden
        || a->ht40 != b->ht40 || a->max_clients != b->max_clients || a->security != b->security) d |= NET_AP_AIR;
    if (a->ip != b->ip || a->mask != b->mask || a->dhcp_start != b->dhcp_start || a->dhcp_end != b->dhcp_end || a->dns1 != b->dns1
        || a->dns2 != b->dns2 || a->lease_min != b->lease_min) d |= NET_AP_ADDRESSES;
    if (a->internet != b->internet || a->tailscale != b->tailscale || a->n_reach != b->n_reach || memcmp(a->reach, b->reach, sizeof a->reach)
        || a->n_blocked != b->n_blocked || memcmp(a->blocked, b->blocked, sizeof a->blocked)) d |= NET_AP_RULES;
    return d;
}

static bool usable_host(uint32_t a, uint32_t ip, uint32_t mask) {
    return ((a ^ ip) & mask) == 0 && a != ip && (a & ~mask) != 0 && (a | mask) != 0xFFFFFFFFu;
}

// The part of start..end with the first three numbers of `at`, without .0 and .255
static uint32_t in_block(uint32_t at, uint32_t start, uint32_t end, uint32_t *first, uint32_t *last) {
    uint32_t lo = at & 0xFFFFFF00u, a = lo + 1, b = lo + 254;
    if (a < start) a = start;
    if (b > end) b = end;
    if (b < a) return 0;
    if (b - a >= 100) b = a + 99;
    *first = a;
    *last = b;
    return b - a + 1;
}

bool net_dhcp_range(uint32_t ip, uint32_t mask, uint32_t start, uint32_t end, uint32_t *first, uint32_t *last) {
    if (!usable_host(start, ip, mask) || !usable_host(end, ip, mask) || end < start || (ip >= start && ip <= end)) return false;
    uint32_t a, b, n = in_block(start, start, end, &a, &b);
    if (n < 20 && (start | 255) < end) {        // the range goes on in the next block: take that one if it holds more
        uint32_t a2, b2;
        if (in_block((start | 255) + 1, start, end, &a2, &b2) > n) { a = a2; b = b2; n = b2 - a2 + 1; }
    }
    if (!n) return false;
    if (n == 1) {
        if ((b & 255) < 254 && usable_host(b + 1, ip, mask)) b++;
        else if ((a & 255) > 1 && usable_host(a - 1, ip, mask)) a--;
        else return false;
    }
    *first = a;
    *last = b;
    return true;
}

// ---------------------------------------------------------------- which uplink

#define RELAPSE_MS 300000

void net_link_up(net_link_t *l, bool up) {
    if (!l->need) l->need = 2;
    if (l->up == up) return;
    l->up = up;
    l->internet = -1;
    l->good = l->bad = 0;
}

void net_link_result(net_link_t *l, bool ok, int64_t now) {
    if (!l->need) l->need = 2;
    if (!l->up) return;
    if (ok) {
        l->bad = 0;
        if (l->good < 255) l->good++;
        if (l->internet == 1) { if (now - l->since > RELAPSE_MS) l->need = 2; return; }
        if (l->internet < 0 || l->good >= l->need) { l->internet = 1; l->since = now; }
        return;
    }
    l->good = 0;
    if (l->bad < 255) l->bad++;
    if (l->bad < 2 || l->internet == 0) return;
    if (l->internet == 1 && now - l->since < RELAPSE_MS && l->need < 16) l->need *= 2;
    l->internet = 0;
}

int64_t net_check_delay(const net_link_t *l) { return l->bad == 1 || l->internet < 0 ? 3000 : 10000; }

int net_pick_uplink(const net_link_t *l, int n, int cur) {
    if (cur >= n || (cur >= 0 && !l[cur].up)) cur = -1;
    int best = -1;
    for (int i = 0; i < n && best < 0; i++) if (l[i].up && l[i].internet == 1) best = i;
    if (best >= 0) {
        // back to a better one only after two answers in a row; away from a dead one at once
        if (cur >= 0 && l[cur].internet == 1 && best < cur && l[best].good < 2) return cur;
        return best;
    }
    if (cur >= 0) return cur;
    for (int i = 0; i < n; i++) if (l[i].up && l[i].internet < 0) return i;
    for (int i = 0; i < n; i++) if (l[i].up) return i;
    return -1;
}

// ---------------------------------------------------------------- subnets

bool net_overlap(uint32_t ip1, uint32_t m1, uint32_t ip2, uint32_t m2) {
    if (!ip1 || !ip2) return false;
    return ((ip1 ^ ip2) & m1 & m2) == 0;
}

const net_subnet_t *net_clash(uint32_t ip, uint32_t mask, const void *own, const net_subnet_t *list, int n) {
    for (int i = 0; i < n; i++) {
        if (own && list[i].own == own) continue;
        if (net_overlap(ip, mask, list[i].ip, list[i].mask)) return &list[i];
    }
    return NULL;
}

static bool inside(uint32_t a, uint32_t ip, uint32_t mask) { return ((a ^ ip) & mask) == 0; }

bool net_filter_forward(const net_filter_t *f, uint8_t in_if, uint32_t dst) {
    if (!f->on) return false;
    if (in_if != f->hotspot_if) return inside(dst, f->ip, f->mask);
    if (inside(dst, NET_TAILNET, NET_TAILNET_MASK)) return f->tailscale;
    for (int i = 0; i < f->n; i++) if (inside(dst, f->board[i].ip, f->board[i].mask)) return f->board[i].allow;
    return f->internet;
}

bool net_filter_drop_in(const net_filter_t *f, uint8_t in_if, uint32_t in_ip, uint32_t dst) {
    return f->on && in_if != f->hotspot_if && dst != in_ip && dst != f->ip && inside(dst, f->ip, f->mask);
}

// ---------------------------------------------------------------- hotspot

bool net_hotspot_wanted(const net_ap_in_t *in, const char **why) {
    *why = "";
    if (!in->enabled) { *why = "No network is switched on"; return false; }
    if (in->clash) { *why = NULL; return false; }           // the caller knows with whom
    if (in->forced == 0) { *why = "Switched off until the next restart"; return false; }
    if (in->forced == 1 || !in->fallback) return true;
    bool on = in->was_on ? !(in->online_ms >= 300000 && in->clients == 0) : in->offline_ms >= 120000;
    if (!on) *why = "It starts when the board has been offline for 2 minutes";
    return on;
}

// ---------------------------------------------------------------- Wi-Fi

size_t net_scan_add(net_ap_t *list, size_t n, size_t max, const net_ap_t *ap) {
    if (!ap->ssid[0]) return n;
    size_t at = n;
    for (size_t i = 0; i < n; i++) if (!strcmp(list[i].ssid, ap->ssid)) at = i;
    if (at < n) {
        if (ap->rssi > list[at].rssi) list[at] = *ap;
        return n;
    }
    if (n < max) { list[n] = *ap; return n + 1; }
    for (size_t i = at = 0; i < n; i++) if (list[i].rssi < list[at].rssi) at = i;
    if (n && ap->rssi > list[at].rssi) list[at] = *ap;
    return n;
}

static int stronger(const void *a, const void *b) { return ((const net_ap_t *)b)->rssi - ((const net_ap_t *)a)->rssi; }
void net_scan_sort(net_ap_t *list, size_t n) { if (n) qsort(list, n, sizeof *list, stronger); }

uint8_t net_auto_channel(const net_ap_t *list, size_t n) {
    static const uint8_t choice[] = { 1, 6, 11 };
    uint32_t load[3] = { 0 };
    for (size_t i = 0; i < n; i++) for (int k = 0; k < 3; k++) {
        int d = abs((int)list[i].channel - choice[k]);
        if (d < 4 && list[i].rssi > -95) load[k] += (uint32_t)(list[i].rssi + 95) * (uint32_t)(4 - d);
    }
    int best = 1;                               // 6 when all are equal
    for (int k = 0; k < 3; k++) if (load[k] < load[best]) best = k;
    return choice[best];
}

#define WEAK_RSSI -85

int net_pick_wifi(const net_uplink_cfg_t *c, const net_try_t *t, const net_ap_t *found, size_t n, int64_t now, unsigned blind, int *ap) {
    int weak = -1, weak_ap = -1, unseen[NET_WIFI_MAX], n_unseen = 0;
    *ap = -1;
    for (int i = 0; i < c->n_wifi; i++) {
        bool seen = false;
        for (size_t k = 0; k < n; k++) {
            if (strcmp(found[k].ssid, c->wifi[i].ssid)) continue;
            seen = true;                        // an open network with the name of a protected one is somebody else's
            if (now < t[i].not_before || found[k].open != !c->wifi[i].password[0]) break;
            if (found[k].rssi >= WEAK_RSSI) { *ap = (int)k; return i; }
            if (weak < 0) { weak = i; weak_ap = (int)k; }
            break;
        }
        if (!seen && now >= t[i].blind_before) unseen[n_unseen++] = i;
    }
    if (weak >= 0) { *ap = weak_ap; return weak; }
    return n_unseen ? unseen[blind % (unsigned)n_unseen] : -1;
}

void net_try_failed(net_try_t *t, bool seen, int64_t now) {
    uint8_t *n = seen ? &t->fails : &t->missed;
    if (*n < 255) ++*n;
    int64_t wait = 10000;
    for (int i = 1; i < *n && wait < 300000; i++) wait *= 2;
    *(seen ? &t->not_before : &t->blind_before) = now + (wait > 300000 ? 300000 : wait);
}

int64_t net_search_delay(unsigned round, bool gentle) {
    static const int s[] = { 1, 3, 5, 10, 20, 30, 60, 120 };
    int64_t w = s[round < 8 ? round : 7];
    return (gentle && w < 60 ? 60 : w) * 1000;
}

void net_join_problem(int reason, const char *ssid, char *out, size_t size) {
    const char *f;
    switch (reason) {
    case 15: case 202: case 204: f = "The password for \"%s\" is probably wrong"; break;
    case 201: f = "\"%s\" is not in range"; break;
    case 210: case 211: f = "\"%s\" uses a protection this board refuses"; break;
    case 5: f = "\"%s\" is full"; break;
    case 200: f = "The signal of \"%s\" was lost"; break;
    default: snprintf(out, size, "\"%.32s\" ended the connection (reason %d)", ssid, reason); return;
    }
    char name[33];
    copy(name, sizeof name, ssid);
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wformat-nonliteral"
    snprintf(out, size, f, name);
#pragma GCC diagnostic pop
}

// ---------------------------------------------------------------- load

#define LOAD_FRAMES 250     // a second

bool net_load_step(net_load_t *l, int64_t now, uint32_t frames, uint32_t lowest) {
    int64_t ms = now - l->at;
    if (l->at && ms < 1000) return false;
    uint32_t n = frames - l->frames;
    bool first = !l->at, much = !first && (int64_t)n * 1000 >= LOAD_FRAMES * ms;
    l->at = now;
    l->frames = frames;
    if (much) { l->idle = 0; if (l->busy < 3) l->busy++; }
    else { l->busy = 0; if (l->idle < 5) l->idle++; }
    if (!l->heavy) {
        if (l->busy == 3) { l->heavy = true; l->since = now; }
        return false;
    }
    bool over = l->idle == 5;
    if (!over && now - l->since < 60000) return false;
    l->since = now;
    if (over) l->heavy = false;
    if (l->said && now - l->said_at < 600000 && lowest + 4096 > l->said_low) return false;
    l->said = true;
    l->said_at = now;
    l->said_low = lowest;
    return true;
}

// ---------------------------------------------------------------- packets

static uint16_t checksum(const uint8_t *p, size_t n) {
    uint32_t s = 0;
    for (size_t i = 0; i + 1 < n; i += 2) s += (uint32_t)p[i] << 8 | p[i + 1];
    if (n & 1) s += (uint32_t)p[n - 1] << 8;
    while (s >> 16) s = (s & 0xFFFF) + (s >> 16);
    return (uint16_t)~s;
}

static void put16(uint8_t *p, uint16_t v) { p[0] = (uint8_t)(v >> 8); p[1] = (uint8_t)v; }
static uint16_t get16(const uint8_t *p) { return (uint16_t)(p[0] << 8 | p[1]); }

size_t net_ping_build(uint8_t *p, uint16_t id, uint16_t seq) {
    memset(p, 0, 8);
    p[0] = 8;
    put16(p + 4, id);
    put16(p + 6, seq);
    for (int i = 8; i < NET_PING_SIZE; i++) p[i] = (uint8_t)('a' + i % 23);
    put16(p + 2, checksum(p, NET_PING_SIZE));
    return NET_PING_SIZE;
}

bool net_ping_answer(const uint8_t *p, size_t len, uint32_t from, uint16_t id, uint16_t seq) {
    if (len < 28 || p[0] >> 4 != 4 || p[9] != 1) return false;
    size_t h = (size_t)(p[0] & 15) * 4;
    if (h < 20 || len < h + 8) return false;
    uint32_t src = (uint32_t)p[12] << 24 | (uint32_t)p[13] << 16 | (uint32_t)p[14] << 8 | p[15];
    return src == from && p[h] == 0 && p[h + 1] == 0 && get16(p + h + 4) == id && get16(p + h + 6) == seq;
}

size_t net_dns_answer(uint8_t *p, size_t len, size_t size, uint32_t ip) {
    if (len < 12 || (p[2] & 0xF8) || get16(p + 4) != 1) return 0;       // not a plain question, or not exactly one
    size_t at = 12;
    while (at < len && p[at]) {
        if (p[at] > 63) return 0;
        at += (size_t)p[at] + 1;
    }
    if (at + 5 > len) return 0;
    uint16_t type = get16(p + at + 1), class = get16(p + at + 3);
    size_t end = at + 5;
    p[2] = (uint8_t)(0x84 | (p[2] & 1));                                // an answer, from the one who knows
    p[3] = ip ? 0x80 : 0x82;                                            // 2: server failure
    memset(p + 6, 0, 6);
    if (!ip || type != 1 || class != 1 || end + 16 > size) return end;  // an empty answer: no such record
    static const uint8_t head[12] = { 0xC0, 12, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4 };     // the question's name, A, IN, to be kept 0 s
    p[7] = 1;
    memcpy(p + end, head, 12);
    put16(p + end + 12, (uint16_t)(ip >> 16));
    put16(p + end + 14, (uint16_t)ip);
    return end + 16;
}

bool net_dhcp_name(const uint8_t *m, size_t len, uint8_t mac[6], char name[33]) {
    static const uint8_t cookie[4] = { 0x63, 0x82, 0x53, 0x63 };
    if (len < 240 || m[0] != 1 || m[1] != 1 || m[2] != 6 || memcmp(m + 236, cookie, 4)) return false;
    memcpy(mac, m + 28, 6);
    for (size_t at = 240; at < len && m[at] != 255;) {
        if (m[at] == 0) { at++; continue; }
        if (at + 2 > len || at + 2 + m[at + 1] > len) return false;
        size_t n = m[at + 1];
        if (m[at] == 12) {
            const uint8_t *s = m + at + 2;
            while (n && !s[n - 1]) n--;         // some devices send the final 0 too
            if (n > 32) n = 32;
            for (size_t i = 0; i < n; i++) name[i] = s[i] >= 32 && s[i] < 127 && s[i] != '"' && s[i] != '\\' && s[i] != '<' ? (char)s[i] : '?';
            name[n] = 0;
            return n > 0;
        }
        at += 2 + n;
    }
    return false;
}
