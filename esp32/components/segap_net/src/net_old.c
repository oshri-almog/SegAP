#include "net_old.h"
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

// ---------------------------------------------------------------- forwarding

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
