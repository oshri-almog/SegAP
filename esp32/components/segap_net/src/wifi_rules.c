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
