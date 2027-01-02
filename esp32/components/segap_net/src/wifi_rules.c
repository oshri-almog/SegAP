#include "wifi_rules.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void copy(char *out, size_t size, const char *s) {
    size_t n = s ? strlen(s) : 0;
    if (n >= size) n = size - 1;
    if (n) memcpy(out, s, n);
    out[n] = 0;
}

// ---------------------------------------------------------------- addresses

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

// ---------------------------------------------------------------- hotspot

bool net_hotspot_wanted(const net_ap_in_t *in, const char **why) {
    *why = "";
    if (!in->enabled) { *why = "No network is switched on"; return false; }
    if (in->clash) { *why = NULL; return false; }           // the caller knows with whom
    if (in->forced == 0) { *why = "Switched off until the next restart"; return false; }
    if (in->forced == 1 || !in->fallback) return true;
    bool on = in->was_on ? !(in->online_ms >= 300000 && in->clients == 0) : in->offline_ms >= 120000;
    if (!on) *why = "It starts when this device has been offline for 2 minutes";
    return on;
}

const char *net_leave_reason(int reason) {
    switch (reason) {
    case 2: return "its login expired";
    case 3: case 8: case 36: return "it left by itself";
    case 4: case 39: return "nothing heard from it for a long time";
    case 5: return "the hotspot is full";
    case 6: case 7: return "it sent data without being connected";
    case 12: case 207: return "it moved to another access point";
    case 14: return "damaged encryption";
    case 15: case 23: case 202: case 204: return "wrong password, or it didn't answer the password check";
    case 16: return "it didn't take the new group key";
    case 34: return "it doesn't confirm what is sent to it";
    case 46: return "it ended the connection";
    case 47: return "the hotspot ended the connection";
    case 209: return "it didn't answer the security query";
    default: return "";
    }
}

// ---------------------------------------------------------------- Wi-Fi

size_t net_scan_add(net_ap_t *list, size_t n, size_t max, const net_ap_t *ap) {
    if (!ap->ssid[0]) return n;
    size_t at = n;
    for (size_t i = 0; i < n; i++) if (!strcmp(list[i].ssid, ap->ssid) && net_band5(list[i].channel) == net_band5(ap->channel)) at = i;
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

#define WEAK_RSSI -85

static int best_ap(const net_known_t *w, const net_ap_t *found, size_t n, bool band5, bool *seen) {
    int best = -1, best_score = 0;
    *seen = false;
    for (size_t k = 0; k < n; k++) {
        if (strcmp(found[k].ssid, w->ssid)) continue;
        *seen = true;
        if (found[k].open != !w->password[0]) continue;     // an open network with the name of a protected one is somebody else's
        int score = found[k].rssi + (found[k].rssi >= WEAK_RSSI && net_band5(found[k].channel) == band5 ? 1000 : 0);
        if (best < 0 || score > best_score) { best = (int)k; best_score = score; }
    }
    return best;
}

int net_pick_wifi(const net_known_t *known, int n_known, const net_try_t *t, const net_ap_t *found, size_t n, int64_t now, unsigned blind, bool band5, int *ap) {
    int weak = -1, weak_ap = -1, unseen[NET_KNOWN], n_unseen = 0;
    *ap = -1;
    for (int i = 0; i < n_known && i < NET_KNOWN; i++) {
        bool seen;
        int k = best_ap(&known[i], found, n, band5, &seen);
        if (!seen && now >= t[i].blind_before) unseen[n_unseen++] = i;
        if (k < 0 || now < t[i].not_before) continue;
        if (found[k].rssi >= WEAK_RSSI) { *ap = k; return i; }
        if (weak < 0) { weak = i; weak_ap = k; }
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

bool net_search_due(int64_t last, int64_t now, bool rare) { return !rare || !last || now - last >= NET_RARE_MS; }

void net_join_problem(int reason, const char *ssid, char *out, size_t size) {
    const char *f;
    switch (reason) {
    case 15: case 202: case 204: f = "The password for \"%s\" is probably wrong"; break;
    case 201: f = "\"%s\" is not in range"; break;
    case 210: case 211: f = "\"%s\" uses a protection this device refuses"; break;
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

// ---------------------------------------------------------------- channels

size_t net_channel_add(net_channel_t *t, size_t n, size_t max, uint8_t channel, int rssi) {
    size_t i = 0;
    while (i < n && t[i].channel != channel) i++;
    if (i == n) {
        if (!channel || n == max) return n;
        t[n++] = (net_channel_t){ .channel = channel, .strongest = -128 };
    }
    if (t[i].networks < 255) t[i].networks++;
    if (rssi > t[i].strongest) t[i].strongest = (int8_t)rssi;
    if (rssi > -95) t[i].load += (uint32_t)(rssi + 95);
    return n;
}

#define OWN_LOAD 20000u     // more than all that a scan can find
#define FAR_LOAD 30u        // 149 and up: in many countries with a tenth of the power only

static uint32_t load_at(const net_channel_t *t, size_t n, uint8_t c, bool band5, bool wide, const uint8_t *own, size_t n_own) {
    uint32_t sum = band5 && c >= 149 ? FAR_LOAD : 0;
    int near = band5 ? (wide ? 5 : 1) : 4;      // 2.4 GHz channels overlap the next three by a good deal
    for (size_t i = 0; i < n; i++) {
        int d = band5 && wide ? (t[i].channel < c ? near : t[i].channel - c) : abs((int)t[i].channel - c);
        if (d < near) sum += t[i].load * (uint32_t)(band5 ? 1 : near - d);
    }
    for (size_t i = 0; i < n_own; i++) {
        int d = abs((int)own[i] - c);           // so close together even the fourth one disturbs
        if (own[i] && d < 5) sum += OWN_LOAD * (uint32_t)(5 - d);
    }
    return sum;
}

static bool has(const uint8_t *list, size_t n, int c) {
    for (size_t i = 0; i < n; i++) if (list[i] == c) return true;
    return false;
}

uint8_t net_auto_channel(const net_channel_t *t, size_t n, bool band5, bool wide, const uint8_t *may, size_t n_may, const uint8_t *own, size_t n_own) {
    static const uint8_t three[] = { 6, 1, 11 };        // the first one when all are equal
    const uint8_t *list = band5 ? may : three;
    size_t count = band5 ? n_may : 3;
    uint8_t best = 0;
    uint32_t least = 0;
    for (size_t i = 0; i < count; i++) {
        uint8_t c = list[i];
        if (band5 != net_band5(c)) continue;
        if (band5 && wide && ((c - (c >= 149 ? 149 : 36)) % 8 || !has(may, n_may, c + 4))) continue;    // the lower one of a pair
        uint32_t l = load_at(t, n, c, band5, wide, own, n_own);
        if (!best || l < least) { best = c; least = l; }
    }
    return best;
}

bool net_spread(net_board_t *b, size_t n, const net_board_t *before, size_t n_before, uint8_t own, const net_channel_t *t, size_t n_t) {
    bool changed = n != n_before;
    for (size_t i = 0; i < n; i++) {
        b[i].chosen = b[i].channel;
        for (size_t k = 0; k < n_before && !b[i].channel; k++) if (!strcmp(before[k].name, b[i].name)) b[i].chosen = before[k].chosen;
        if (b[i].channel || !b[i].chosen) continue;
        bool clash = own && abs((int)own - b[i].chosen) < 5;
        for (size_t k = 0; k < n; k++) clash |= b[k].channel && abs((int)b[k].channel - b[i].chosen) < 5;
        if (clash) b[i].chosen = 0;
    }
    for (size_t i = 0; i < n; i++) {
        if (!b[i].chosen) {
            uint8_t others[NET_BOARDS + 1] = { own };
            size_t m = 1;
            for (size_t k = 0; k < n && m <= NET_BOARDS; k++) if (k != i && b[k].chosen) others[m++] = b[k].chosen;
            b[i].chosen = net_auto_channel(t, n_t, false, false, NULL, 0, others, m);
        }
        if (!changed) changed = strcmp(b[i].name, before[i].name) || b[i].chosen != before[i].chosen || b[i].channel != before[i].channel;
    }
    return changed;
}

// ---------------------------------------------------------------- ESP-NOW

net_now_t net_now_band(const net_now_in_t *in) {
    if (!in->two_bands || in->wanted == in->only_24 || in->busy) return NET_NOW_FINE;
    return in->wanted && net_band5(in->joined) ? NET_NOW_LEAVE : NET_NOW_BAND;
}

uint8_t net_now_channel(const net_now_in_t *in) {
    return !in->wanted || in->busy || in->joined || in->hotspot ? 0 : in->channel ? in->channel : 1;
}

// ---------------------------------------------------------------- another DHCP server on a LAN's cable

static void put16(uint8_t *p, unsigned v) { p[0] = (uint8_t)(v >> 8); p[1] = (uint8_t)v; }
static unsigned get16(const uint8_t *p) { return (unsigned)p[0] << 8 | p[1]; }

size_t net_discover(uint8_t f[NET_DISCOVER_SIZE], const uint8_t mac[6], uint32_t xid) {
    memset(f, 0, NET_DISCOVER_SIZE);
    memset(f, 0xFF, 6);
    memcpy(f + 6, mac, 6);
    f[12] = 8;
    uint8_t *ip = f + 14, *udp = ip + 20, *d = udp + 8, *o = d + 236;
    ip[0] = 0x45;
    put16(ip + 2, NET_DISCOVER_SIZE - 14);
    ip[8] = 64;
    ip[9] = 17;
    memset(ip + 16, 0xFF, 4);
    uint32_t sum = 0;
    for (int i = 0; i < 20; i += 2) sum += get16(ip + i);
    put16(ip + 10, ~((sum & 0xFFFF) + (sum >> 16)) & 0xFFFF);
    put16(udp, 68);
    put16(udp + 2, 67);
    put16(udp + 4, NET_DISCOVER_SIZE - 34);         // without a checksum, which IPv4 allows
    d[0] = 1; d[1] = 1; d[2] = 6;
    put16(d + 4, xid >> 16);
    put16(d + 6, xid & 0xFFFF);
    d[10] = 0x80;                                   // the answer to everybody: we have no address
    memcpy(d + 28, mac, 6);
    static const uint8_t options[] = { 0x63, 0x82, 0x53, 0x63, 53, 1, 1, 55, 3, 1, 3, 6, 255 };
    memcpy(o, options, sizeof options);
    return NET_DISCOVER_SIZE;
}

bool net_dhcp_answer(const uint8_t *f, size_t n, uint32_t xid) {
    if (n < 14 + 20 + 8 + 236 || f[12] != 8 || f[13] || f[14] >> 4 != 4 || f[23] != 17) return false;
    size_t ip = (size_t)(f[14] & 15) * 4;
    const uint8_t *udp = f + 14 + ip, *d = udp + 8;
    if (ip < 20 || n < 14 + ip + 8 + 236 || (get16(f + 20) & 0x1FFF) || get16(udp) != 67 || get16(udp + 2) != 68 || d[0] != 2) return false;
    return !xid || (get16(d + 4) << 16 | get16(d + 6)) == xid;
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
