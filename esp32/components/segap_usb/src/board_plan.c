#include "board_plan.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

uint64_t board_hash(uint64_t h, const void *data, size_t n) {
    if (!h) h = 0xCBF29CE484222325u;
    for (const uint8_t *p = data; n--; p++) h = (h ^ *p) * 0x100000001B3u;
    return h;
}

// ---------------------------------------------------------------- building

static const cJSON *obj(const cJSON *o, const char *key) { return cJSON_GetObjectItemCaseSensitive(o, key); }
static const char *str(const cJSON *o, const char *key) { const char *s = cJSON_GetStringValue(obj(o, key)); return s ? s : ""; }
static bool is(const cJSON *o, const char *key, const char *word) { return !strcmp(str(o, key), word); }
static uint32_t host(esp_ip4_addr_t ip) { return __builtin_bswap32(ip.addr); }

static cJSON *sub(cJSON *o, const char *key) {          // the object of that name, made when it isn't there
    cJSON *x = cJSON_GetObjectItemCaseSensitive(o, key);
    return x ? x : cJSON_AddObjectToObject(o, key);
}
static void put(cJSON *o, const char *key, const char *v) { cJSON_DeleteItemFromObjectCaseSensitive(o, key); cJSON_AddStringToObject(o, key, v); }
static void put_num(cJSON *o, const char *key, double v) { cJSON_DeleteItemFromObjectCaseSensitive(o, key); cJSON_AddNumberToObject(o, key, v); }
static void put_bool(cJSON *o, const char *key, bool v) { cJSON_DeleteItemFromObjectCaseSensitive(o, key); cJSON_AddBoolToObject(o, key, v); }
static void put_ip(cJSON *o, const char *key, uint32_t ip) { char t[16]; board_ip4_text(ip, t); put(o, key, t); }

static void put_pass(cJSON *o, const char *pass_key, const char *open_key, const char *pass) {
    if (pass[0]) put(o, pass_key, pass);
    put_bool(o, open_key, !pass[0]);
}

// At most 100 addresses, all in the /24 of the board's own one (HaLowRouter's validateLan).
static void put_lan(cJSON *radio, const segap_plan_t *p, const segap_plan_seg_t *s, int isolate) {
    cJSON *l = sub(radio, "lan");
    uint32_t ip = host(s->ip), mask = host(s->mask), a = host(s->dhcp_first), b = host(s->dhcp_last), net24 = ip & 0xFFFFFF00u;
    if ((a & 0xFFFFFF00u) != net24) a = net24 + 10;
    if (a <= ip && b >= ip) a = ip + 1;
    if (b - a > 99 || b < a) b = a + 99;
    uint32_t top = (ip | ~mask) - 1, top24 = net24 + 254;
    if (b > top) b = top;
    if (b > top24) b = top24;
    uint32_t lease = p->net[s->net].lease_min;
    put_ip(l, "ip", ip);
    put_ip(l, "mask", mask);
    put_bool(l, "dhcp", true);
    put_ip(l, "dhcp_start", a);
    put_ip(l, "dhcp_end", b);
    put_num(l, "lease_min", lease < 1 ? 120 : lease > 10080 ? 10080 : lease);
    put_bool(l, "nat", false);          // this device sees the devices' own addresses; the same on all LANs of a board
    if (isolate >= 0) put_bool(l, "isolate", isolate > 0);
}

static void put_blocked(cJSON *wifi, const segap_plan_t *p) {
    cJSON *a = cJSON_AddArrayToObject(wifi, "blocked");
    for (int i = 0; i < p->n_blocked && i < 32; i++) {
        const uint8_t *m = p->blocked[i];
        static const uint8_t none[6];
        char t[18];
        bool twice = false;         // the board keeps each once, and takes no settings with a 0 in the list
        for (int k = 0; k < i; k++) twice |= !memcmp(p->blocked[k], m, 6);
        if (m[0] & 1 || twice || !memcmp(m, none, 6)) continue;
        snprintf(t, sizeof t, "%02X:%02X:%02X:%02X:%02X:%02X", m[0], m[1], m[2], m[3], m[4], m[5]);
        cJSON_AddItemToArray(a, cJSON_CreateString(t));
    }
}

static void fail(board_want_t *o, const char *text) { if (!o->problem[0]) snprintf(o->problem, sizeof o->problem, "%s", text); }

static void put_wifi(cJSON *set, const board_ask_t *a, const board_status_t *st, const segap_plan_seg_t *s, int isolate, board_want_t *o) {
    if (!a->plan->net[s->net].password[0]) fail(o, "The network's password is missing: type it again");      // lost, never an open network
    cJSON *w = sub(set, "wifi");
    uint8_t ch = s->channel ? s->channel : a->wifi_channel;
    put(w, "mode", "ap");
    put(w, "ap_ssid", s->ssid);
    put_pass(w, "ap_pass", "ap_open", a->plan->net[s->net].password);
    if (ch >= 1 && ch <= 11) put_num(w, "ap_channel", ch);
    put_bool(w, "ap_hidden", s->hidden);
    put_num(w, "ap_max_clients", s->max_clients >= 1 && s->max_clients <= 10 ? s->max_clients : 10);
    put_num(w, "tx_power_qdbm", s->tx_dbm * 4);
    if (st->can_block) put_blocked(w, a->plan);
    put_lan(w, a->plan, s, isolate);
}

// ---------------------------------------------------------------- HaLow

static const char *const halow_modes[] = { "", "off", "sta", "ap", "mesh_gw", "mesh_point" };   // segap_halow_mode_t
static bool gives(segap_halow_mode_t m) { return m == SEGAP_HALOW_AP || m == SEGAP_HALOW_MESH_GW; }        // it is an access point
static bool takes(segap_halow_mode_t m) { return m == SEGAP_HALOW_STA || m == SEGAP_HALOW_MESH_POINT; }

static bool is_own(const board_ask_t *a, const uint8_t m[6]) {
    for (int i = 0; i < a->n_own; i++) if (!memcmp(a->own[i], m, 6)) return true;
    return false;
}

static void put_base_list(cJSON *h, uint8_t to[][6], int n) {
    cJSON *list = cJSON_AddArrayToObject(h, "bases");
    for (int i = 0; i < 4; i++) {
        char t[18] = "";
        if (i < n) snprintf(t, sizeof t, "%02X:%02X:%02X:%02X:%02X:%02X", to[i][0], to[i][1], to[i][2], to[i][3], to[i][4], to[i][5]);
        cJSON_AddItemToArray(list, cJSON_CreateString(t));
    }
    put_bool(h, "bases_only", n > 0);
}

static bool own_name(const board_ask_t *a, const segap_plan_link_t *l) {
    for (int i = 0; i < a->n_own; i++) if (!strcmp(a->halow_own[i], l->halow.ssid)) return true;
    return false;
}

// Which access points the board may join. It must never be one of our own: that would be a loop.
static void put_bases(cJSON *h, const board_ask_t *a, const segap_plan_link_t *l, board_want_t *o) {
    uint8_t to[4][6];
    int n = l->halow.n_bases > 4 ? 4 : l->halow.n_bases;
    memcpy(to, l->halow.bases, sizeof to);
    for (int i = 0; i < n; i++) if (is_own(a, to[i])) { fail(o, "One of the access points it may join is this device's own: that would be a loop"); return; }
    if (n || !own_name(a, l)) put_base_list(h, to, n);      // else: hold_on()
}

// The same HaLow name above and below this device, and none picked: the board holds on to the one it has, or is connected to now.
static void hold_on(cJSON *set, const board_ask_t *a, const board_status_t *st, const segap_plan_link_t *l, const cJSON *have, board_want_t *o) {
    const cJSON *h = obj(have, "halow"), *b;
    uint8_t to[4][6], none[6] = { 0 };
    int n = 0;
    if (is(h, "ssid", l->halow.ssid) && cJSON_IsTrue(obj(h, "bases_only")))
        cJSON_ArrayForEach(b, obj(h, "bases")) if (n < 4 && cJSON_IsString(b) && board_mac(b->valuestring, to[n]) && !is_own(a, to[n])) n++;
    if (!n && !a->own_starts && !strcmp(st->halow, "sta") && st->halow_up && memcmp(st->halow_bssid, none, 6) && !is_own(a, st->halow_bssid)) memcpy(to[n++], st->halow_bssid, 6);
    if (!n && a->own_starts) o->wait = true;        // the one it is connected to may be ours: known in a moment
    else if (!n) fail(o, "An access point of this device has the same HaLow name: pick the one this board is to join, else it may join our own");
    else put_base_list(sub(set, "halow"), to, n);
}

static void put_halow(cJSON *set, const board_ask_t *a, const segap_plan_link_t *l, board_want_t *o) {
    cJSON *h = sub(set, "halow");
    const segap_halow_mode_t m = l->halow.mode;
    put(h, "mode", halow_modes[m]);
    if (m == SEGAP_HALOW_OFF) return;
    if (l->halow.region[0]) put(h, "region", l->halow.region);
    put(h, "ssid", l->halow.ssid);
    if (!l->halow.open && !l->halow.password[0]) fail(o, "Its HaLow password is missing: type it again");       // lost, never an open network
    put_pass(h, "pass", "open", l->halow.open ? "" : l->halow.password);
    if (l->halow.tx_dbm) put_num(h, "tx_power_dbm", l->halow.tx_dbm);
    if (m == SEGAP_HALOW_STA) { put_bases(h, a, l, o); return; }
    if (gives(m) && l->halow.max_stations) put_num(h, "max_stas", l->halow.max_stations);
    if (m == SEGAP_HALOW_MESH_GW) put_num(h, "mesh_gw_id", 0);      // the numbered ones need NAT
    if (m == SEGAP_HALOW_MESH_POINT) {      // the mesh decides, not we: without a channel it keeps the board's own
        if (l->halow.channel) { put_num(h, "channel", l->halow.channel); put_num(h, "bw", l->halow.bw); }
        return;
    }
    o->choose = !a->halow_channel;
    if (o->choose) return;
    put_num(h, "channel", a->halow_channel);
    put_num(h, "bw", a->halow_bw);
}

// ---------------------------------------------------------------- the jobs

static void find_segs(const board_ask_t *a, int8_t seg[2]) {
    seg[0] = seg[1] = -1;
    for (int i = 0; a->link >= 0 && i < a->plan->n_seg; i++) {
        const segap_plan_seg_t *s = &a->plan->seg[i];
        if (s->link != a->link) continue;
        if (s->on == SEGAP_ON_BOARD_WIFI && a->hotspots && seg[0] < 0) seg[0] = (int8_t)i;
        if (s->on == SEGAP_ON_BOARD_HALOW && seg[1] < 0) seg[1] = (int8_t)i;
    }
}

static void can_it(const board_status_t *st, const segap_plan_link_t *l, board_want_t *o) {
    if (!st->fw[0]) return;             // not known yet: nothing is refused because of it
    const segap_halow_mode_t m = l->halow.mode;
    if (o->client && !st->can_wan) fail(o, o->managed ? "It can't be an access point: its firmware has HaLow client only, or is too old" : "This board's firmware can't take its internet from USB: update it first");
    if (o->seg[0] >= 0 && !st->can_wifi) fail(o, "It can't carry a 2.4 GHz network: it has no Wi-Fi");
    if (((o->seg[1] >= 0 && m == SEGAP_HALOW_KEEP) || m == SEGAP_HALOW_AP) && !st->can_ap) fail(o, "It can't be a HaLow access point: it has HaLow client only");
    if ((m == SEGAP_HALOW_MESH_GW || m == SEGAP_HALOW_MESH_POINT) && !st->can_mesh) fail(o, "It can't be part of a mesh: it has HaLow client only");
}

// Two networks on one board stay apart only with HaLowRouter 1.11. -1: nothing to set
static int isolate(const segap_plan_t *p, const board_status_t *st, const segap_plan_link_t *l, board_want_t *o) {
    if (o->seg[0] < 0 || o->seg[1] < 0) return st->can_isolate ? 0 : -1;
    const int a = p->seg[o->seg[0]].net, b = p->seg[o->seg[1]].net;
    const bool there = p->net[a].reach_nets >> b & 1, back = p->net[b].reach_nets >> a & 1;
    if (a == b || (there && back)) return st->can_isolate ? 0 : -1;
    if (!st->can_isolate) snprintf(o->note, sizeof o->note, "%.24s can't keep %.24s and %.24s apart: update its firmware", l->name, p->net[a].name, p->net[b].name);
    else if (there || back) snprintf(o->note, sizeof o->note, "%.24s and %.24s don't reach each other on the same board", p->net[a].name, p->net[b].name);
    return st->can_isolate ? 1 : -1;
}

static void as_client(cJSON *set, const board_ask_t *a, const board_status_t *st, const segap_plan_link_t *l, board_want_t *o) {
    const segap_plan_t *p = a->plan;
    cJSON *usb = sub(set, "usb"), *w = sub(sub(sub(set, "wan"), "ifs"), "usb");
    put(usb, "mode", "wan");
    esp_ip4_addr_t d1 = l->dns1, d2 = l->dns2;
    const int first = o->seg[0] >= 0 ? o->seg[0] : o->seg[1];
    if (first >= 0 && p->net[p->seg[first].net].dns1.addr) { d1 = p->net[p->seg[first].net].dns1; d2 = p->net[p->seg[first].net].dns2; }
    put_bool(w, "dhcp", false);
    put_ip(w, "ip", host(l->peer));
    put_ip(w, "mask", host(l->mask));
    put_ip(w, "gw", host(l->ip));
    put_ip(w, "dns1", host(d1));
    put_ip(w, "dns2", host(d2));
    if (!o->managed) return;
    put_bool(usb, "wan_admin", true);
    const int apart = isolate(p, st, l, o);
    if (o->seg[0] >= 0) put_wifi(set, a, st, &p->seg[o->seg[0]], apart, o);
    o->wait |= o->seg[0] >= 0 && !p->seg[o->seg[0]].channel && !a->wifi_channel;
    if (o->seg[1] >= 0) put_lan(sub(set, "halow"), p, &p->seg[o->seg[1]], apart);
    o->factory = st->factory_login && (o->seg[0] >= 0 || o->seg[1] >= 0 || gives(l->halow.mode));
}

// Nothing for its Wi-Fi: then it is off. HaLowRouter comes with a hotspot of its own, whose password is published.
static bool no_wifi(const segap_plan_link_t *l, const board_want_t *o) {
    return l && o->managed && o->seg[0] < 0 && (o->client || (l->halow.mode == SEGAP_HALOW_OFF && !l->source));
}

// What depends on the board's own settings. A second way to the internet on an access point would lead past this device.
static void beside(cJSON *set, const board_status_t *st, const cJSON *have, board_want_t *o) {
    if (!o->client || !have) return;
    if (!o->managed) {          // what 0.2 writes: a firmware that doesn't tell the key has it switched off
        if (!obj(obj(have, "usb"), "wan_admin")) put_bool(sub(set, "usb"), "wan_admin", true);
        return;
    }
    const cJSON *wifi = obj(have, "wifi"), *halow = obj(have, "halow");
    const char *hm = obj(obj(set, "halow"), "mode") ? str(obj(set, "halow"), "mode") : str(halow, "mode");
    const char *wm = obj(obj(set, "wifi"), "mode") ? str(obj(set, "wifi"), "mode") : str(wifi, "mode");
    bool other = !strcmp(hm, "sta") || !strcmp(hm, "mesh_point") || !strcmp(wm, "sta") || !strcmp(wm, "apsta");
    if (is(obj(have, "eth"), "mode", "wan")) {
        if (st->eth_link) other = true;
        else put(sub(set, "eth"), "mode", "off");
    }
    put_bool(sub(set, "sys"), "dns_proxy", other);      // off: the devices ask the servers of their network. It refuses "off" with a second uplink
    if (other && !o->note[0]) snprintf(o->note, sizeof o->note, "It has a second way to the internet of its own: its devices may not go through this device");
}

static void as_router(cJSON *set, const board_ask_t *a, const segap_plan_link_t *l) {
    cJSON *usb = sub(set, "usb");
    put(usb, "mode", "lan");
    if (a->usb_third) {
        const uint32_t net = 0xC0A80000u | (uint32_t)a->usb_third << 8;
        cJSON *lan = sub(usb, "lan");
        put_ip(lan, "ip", net + 1);
        put_ip(lan, "dhcp_start", net + 100);
        put_ip(lan, "dhcp_end", net + 199);
    }
    if ((a->ours & OURS_CLIENT) || l->halow.n_bases || (l->halow.mode == SEGAP_HALOW_STA && own_name(a, l))) put_bool(sub(set, "sys"), "dns_proxy", true);
}

// The address we gave its USB side while it was an access point can have moved on to its HaLow side: with it the board joins, but
// never gets online (seen with HaLowRouter 1.10.2).
static void no_old_address(cJSON *set, const cJSON *have) {
    const cJSON *ifs = obj(obj(have, "wan"), "ifs"), *usb = obj(ifs, "usb"), *halow = obj(ifs, "halow");
    if (cJSON_IsFalse(obj(usb, "dhcp")) && cJSON_IsFalse(obj(halow, "dhcp")) && str(usb, "ip")[0] && !strcmp(str(usb, "ip"), str(halow, "ip")))
        put_bool(sub(sub(sub(set, "wan"), "ifs"), "halow"), "dhcp", true);
}

// A radio that we switched on and that has no job any more: the old name and password must not stay on the air.
static void take_back(cJSON *set, const board_ask_t *a, const segap_plan_link_t *l, const board_want_t *o) {
    if ((a->ours & OURS_WIFI) && o->seg[0] < 0) put(sub(set, "wifi"), "mode", "off");
    const bool keep = !l || l->halow.mode == SEGAP_HALOW_KEEP;
    if ((a->ours & OURS_HALOW_LAN) && o->seg[1] < 0 && (keep || gives(l->halow.mode))) {    // an access point in which a network of ours was: HaLowRouter's addresses again
        cJSON *lan = sub(sub(set, "halow"), "lan");
        put(lan, "ip", "192.168.150.1");
        put(lan, "mask", "255.255.255.0");
        put(lan, "dhcp_start", "192.168.150.100");
        put(lan, "dhcp_end", "192.168.150.199");
        put_bool(lan, "nat", true);
    }
    if (!keep) return;
    bool up = (a->ours & OURS_HALOW_UP) && o->client;       // it was the way in before the direction changed
    if (((a->ours & OURS_HALOW_AP) && o->seg[1] < 0) || up) put(sub(set, "halow"), "mode", "off");
}

static void mark(board_want_t *o, const segap_plan_link_t *l) {
    o->ours = (uint8_t)((o->seg[0] >= 0 ? OURS_WIFI : 0) | (l && gives(l->halow.mode) ? OURS_HALOW_AP : 0) | (l && takes(l->halow.mode) ? OURS_HALOW_UP : 0) |
                        (o->client ? OURS_CLIENT : 0) | (o->seg[1] >= 0 ? OURS_HALOW_LAN : 0));
}

void board_want(const board_ask_t *a, const board_status_t *st, const cJSON *have, board_want_t *o) {
    memset(o, 0, sizeof *o);
    const segap_plan_link_t *l = a->link >= 0 && a->plan->link[a->link].enabled ? &a->plan->link[a->link] : NULL;
    find_segs(a, o->seg);
    if (!l) o->seg[0] = o->seg[1] = -1;
    o->client = l && !l->router;
    if (!o->client) o->seg[0] = o->seg[1] = -1;
    const bool halow = l && l->halow.mode != SEGAP_HALOW_KEEP;
    o->managed = halow || o->seg[0] >= 0 || o->seg[1] >= 0;
    mark(o, l);
    cJSON *set = cJSON_CreateObject();
    if (o->client) as_client(set, a, st, l, o);
    else if (l) as_router(set, a, l);
    if (halow) put_halow(set, a, l, o);
    take_back(set, a, l, o);
    if (l) can_it(st, l, o);
    if (o->client && !l->ip.addr) fail(o, "Its USB link has no usable addresses: set them in the configuration");
    if (have && o->seg[1] >= 0 && l->halow.mode == SEGAP_HALOW_KEEP && !is(obj(have, "halow"), "mode", "ap") && !is(obj(have, "halow"), "mode", "mesh_gw"))
        fail(o, "Its HaLow is no access point: choose what this board is for");
    o->secrets = o->seg[0] >= 0 || (halow && l->halow.mode != SEGAP_HALOW_OFF);
    char *t = cJSON_PrintUnformatted(set);
    if (t) {
        o->hash = board_hash(0, t, strlen(t));
        memset(t, 0, strlen(t));
        cJSON_free(t);
    }
    if (have && halow && l->halow.mode == SEGAP_HALOW_STA && !l->halow.n_bases && own_name(a, l)) hold_on(set, a, st, l, have, o);
    if (have && no_wifi(l, o) && is(obj(have, "wifi"), "mode", "ap")) put(sub(set, "wifi"), "mode", "off");
    beside(set, st, have, o);
    if (have && l && l->router) no_old_address(set, have);
    if (o->problem[0] || !t || !set->child) cJSON_Delete(set);
    else o->set = set;
}

// ---------------------------------------------------------------- comparing

static bool same_value(const cJSON *a, const cJSON *b) {
    if (cJSON_IsString(a) && cJSON_IsString(b)) return !strcmp(a->valuestring, b->valuestring);
    if (!cJSON_IsArray(a) || !cJSON_IsArray(b)) return cJSON_Compare(a, b, true);
    const cJSON *x = a->child, *y = b->child;       // addresses: in either case
    for (; x && y; x = x->next, y = y->next) if (!cJSON_IsString(x) || !cJSON_IsString(y) || strcasecmp(x->valuestring, y->valuestring)) return false;
    return !x && !y;
}

// A key the board doesn't tell. A password: "" and "<key>_set". Or its firmware doesn't know the key.
static bool untold(const cJSON *have, const char *key) {
    char set[32];
    snprintf(set, sizeof set, "%s_set", key);
    return !obj(have, key) || (obj(have, set) && !str(have, key)[0]);
}

static bool differs(const cJSON *want, const cJSON *have, bool unknown) {
    const cJSON *w;
    cJSON_ArrayForEach(w, want) {
        const cJSON *h = obj(have, w->string);
        if (cJSON_IsObject(w)) { if (!h || differs(w, h, unknown)) return true; }
        else if (have && untold(have, w->string)) { if (unknown) return true; }
        else if (!same_value(w, h)) return true;
    }
    return false;
}

static cJSON *missing(const cJSON *want, const cJSON *have) {
    cJSON *out = cJSON_CreateObject();
    const cJSON *w;
    cJSON_ArrayForEach(w, want) {
        const cJSON *h = obj(have, w->string);
        cJSON *x = NULL;
        if (cJSON_IsObject(w) && h) { x = missing(w, h); if (x && !x->child) { cJSON_Delete(x); x = NULL; } }
        else if (!h || untold(have, w->string) || !same_value(w, h)) x = cJSON_Duplicate(w, true);
        if (x) cJSON_AddItemToObject(out, w->string, x);
    }
    return out;
}

cJSON *board_diff(const cJSON *want, const cJSON *have, bool unknown) { return want && differs(want, have, unknown) ? missing(want, have) : NULL; }

void board_nets(const cJSON *have, board_net_t out[2]) {
    memset(out, 0, 2 * sizeof *out);
    const cJSON *w = obj(have, "wifi"), *h = obj(have, "halow");
    const bool on[2] = { is(w, "mode", "ap") || is(w, "mode", "apsta"), is(h, "mode", "ap") || is(h, "mode", "mesh_gw") };
    for (int i = 0; i < 2; i++) if (on[i]) {
        const cJSON *l = obj(i ? h : w, "lan");
        out[i] = (board_net_t){ board_ip4(str(l, "ip")), board_ip4(str(l, "mask")) };
    }
}

// ---------------------------------------------------------------- who decides

void board_owns(const segap_plan_t *p, int link, char owns[4][16]) {
    memset(owns, 0, 4 * sizeof *owns);
    if (link < 0 || !p->link[link].enabled) return;
    int n = 0;
    int8_t seg[2];
    find_segs(&(board_ask_t){ .plan = p, .link = link, .hotspots = true }, seg);
    strcpy(owns[n++], "usb");
    if (!p->link[link].router) strcpy(owns[n++], "wan.ifs.usb");
    const segap_plan_link_t *l = &p->link[link];
    const board_want_t w = { .client = !l->router, .managed = l->halow.mode != SEGAP_HALOW_KEEP || seg[0] >= 0 || seg[1] >= 0, .seg = { seg[0], seg[1] } };
    if (seg[0] >= 0 || no_wifi(l, &w)) strcpy(owns[n++], "wifi");
    if (p->link[link].halow.mode != SEGAP_HALOW_KEEP) strcpy(owns[n++], "halow");
    else if (seg[1] >= 0) strcpy(owns[n++], "halow.lan");
}

const char *board_owned(const cJSON *changes, const char owns[4][16]) {
    for (int i = 0; i < 4 && owns[i][0]; i++) {
        const cJSON *o = changes;
        char t[16];
        strcpy(t, owns[i]);
        for (char *at = t, *dot; o && at; at = dot) {
            if ((dot = strchr(at, '.'))) *dot++ = 0;
            o = obj(o, at);
            if (o && dot && !cJSON_IsObject(o)) return owns[i];       // "wan": null and the like
        }
        if (o) return owns[i];
    }
    return NULL;
}
