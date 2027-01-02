#include "plan_build.h"
#include <stdio.h>
#include "config_doc.h"
#include "text.h"

#define SEG_PREFIX 26           // 51 devices are more than any of these radios takes

static esp_ip4_addr_t addr(uint32_t ip) { return (esp_ip4_addr_t){ __builtin_bswap32(ip) }; }
static esp_ip4_addr_t addr_of(const cJSON *o, const char *key, const char *def) { return addr(ipv4(str(o, key, def)).ip); }
#define COPY(to, from) snprintf(to, sizeof to, "%s", from)
static uint8_t byte(int v) { return v < 0 || v > 255 ? 0 : (uint8_t)v; }
static int8_t pin(const cJSON *o, const char *key, int def) {
    int v = num(o, key, def);
    return v < -1 || v > 54 ? -1 : (int8_t)v;
}
static void mac_of(const char *s, uint8_t out[6]) { if (mac_ok(s)) for (int i = 0; i < 6; i++) out[i] = (uint8_t)strtoul(s + 3 * i, NULL, 16); }

int segap_plan_net_by_id(const segap_plan_t *p, const char *id) {
    for (int i = 0; id && i < p->n_net; i++) if (!strcmp(p->net[i].id, id)) return i;
    return -1;
}
int segap_plan_seg_by_name(const segap_plan_t *p, const char *on) {
    for (int i = 0; on && i < p->n_seg; i++) if (!strcmp(p->seg[i].name, on)) return i;
    return -1;
}
int segap_plan_link_by_serial(const segap_plan_t *p, const char *serial) {
    for (int i = 0; serial && *serial && i < p->n_link; i++) if (!strcmp(p->link[i].serial, serial)) return i;
    return -1;
}

// ---------------------------------------------------------------- networks

static const char *real(const char *password) { return strcmp(password, MASK) ? password : ""; }

static uint32_t reach_bits(const segap_plan_t *p, const cJSON *list, bool links) {
    const cJSON *v;
    uint32_t bits = 0;
    cJSON_ArrayForEach(v, list) {
        if (links) { for (int i = 0; i < p->n_link; i++) if (!strcmp(p->link[i].id, elem(v))) bits |= 1u << i; }
        else for (int i = 0; i < p->n_net; i++) if (!strcmp(p->net[i].id, elem(v))) bits |= 1u << i;
    }
    return bits;
}

static void uplink_text(const segap_plan_t *p, const char *name, char out[SEGAP_NAME]) {
    const char *id = uplink_link(name);
    if (id) snprintf(out, SEGAP_NAME, "usb:%.16s", id);
    else snprintf(out, SEGAP_NAME, "%.20s", strcmp(name, "auto") ? name : "");
    if (!strcmp(name, "usb")) for (int i = 0; i < p->n_link; i++) if (p->link[i].source) { snprintf(out, SEGAP_NAME, "usb:%.16s", p->link[i].id); return; }
}

static void make_net(const segap_plan_t *p, const cJSON *g, segap_plan_net_t *n) {
    COPY(n->id, str(g, "id", ""));
    COPY(n->name, str(g, "name", n->id));
    sg_utf8_trim(n->name);
    COPY(n->password, real(str(g, "password", "")));
    n->internet = flag(g, "internet", true);
    n->tailscale = flag(g, "tailscale", false);
    n->share = flag(g, "shareSubnet", false);
    n->isolate = !flag(g, "devicesSeeEachOther", true);
    n->reach_links = reach_bits(p, get(g, "canReach"), true);
    uplink_text(p, str(g, "uplink", ""), n->uplink);
    n->strict = flag(g, "uplinkStrict", false) && n->uplink[0];
    int hours = num(g, "leaseHours", 12);
    n->lease_min = 60 * (uint32_t)(hours < 1 || hours > 168 ? 12 : hours);
    n->dns1 = addr_of(g, "dns1", "1.1.1.1");
    n->dns2 = addr_of(g, "dns2", "");
}

// ---------------------------------------------------------------- subnets of further radios

static net_t seg_net(uint32_t ip) { return (net_t){ ip, SEG_PREFIX, true }; }

static bool taken_by_document(const cJSON *doc, net_t n) {
    const cJSON *o, *r, *esp = get(doc, "esp32");
    cJSON_ArrayForEach(o, get(doc, "groups")) if (overlap(n, net_of(o))) return true;      // also one that is switched off
    cJSON_ArrayForEach(o, get(doc, "usbLinks")) {
        if (!is_phone(o)) continue;
        if (overlap(n, net_of(o))) return true;
        cJSON_ArrayForEach(r, get(o, "remoteSubnets")) if (overlap(n, cidr(elem(r)))) return true;
    }
    return overlap(n, static_net(get(esp, "eth"))) || overlap(n, static_net(get(esp, "usbeth"))) || overlap(n, static_net(get(esp, "usbPort")));
}

static net_t the_block(const cJSON *doc) {
    net_t b = cidr(str(get(doc, "addressing"), "block", ""));
    b.ok &= b.prefix >= 8 && b.prefix <= SEG_PREFIX;
    b.ip &= mask_of(b.prefix);
    return b;
}

static int mem_find(const plan_mem_t *m, const char *net, const char *on) {
    for (uint32_t i = 0; i < m->n; i++) if (!strcmp(m->e[i].net, net) && !strcmp(m->e[i].on, on)) return (int)i;
    return -1;
}
static bool mem_in_use(const segap_plan_t *p, const plan_mem_t *m, int i) {
    for (int k = 0; k < p->n_seg; k++) if (!p->seg[k].first && !strcmp(m->e[i].net, p->net[p->seg[k].net].id) && !strcmp(m->e[i].on, p->seg[k].name)) return true;
    return false;
}
static int mem_add(const segap_plan_t *p, plan_mem_t *m, const char *net, const char *on) {
    if (m->n == PLAN_MEM_MAX) for (int i = 0; i < PLAN_MEM_MAX; i++) if (!mem_in_use(p, m, i)) {        // the oldest that nobody needs
        memmove(&m->e[i], &m->e[i + 1], (PLAN_MEM_MAX - 1 - (size_t)i) * sizeof m->e[0]);
        m->n--;
        break;
    }
    int i = (int)m->n++;                // at most SEGAP_SEGS are in use, so there is room
    memset(&m->e[i], 0, sizeof m->e[i]);
    COPY(m->e[i].net, net);
    COPY(m->e[i].on, on);
    return i;
}

typedef struct { const cJSON *doc; const plan_env_t *env; const plan_mem_t *mem; const segap_plan_t *p; int self; } pick_t;
// careful: nor what an uplink has now, nor what a radio had that is out of use at the moment
static bool is_free(const pick_t *k, uint32_t ip, bool careful) {
    net_t n = seg_net(ip);
    if (ip == k->mem->e[k->self].not_here || taken_by_document(k->doc, n)) return false;
    for (uint32_t i = 0; i < k->mem->n; i++) if ((int)i != k->self && k->mem->e[i].ip == ip && (careful || mem_in_use(k->p, k->mem, (int)i))) return false;
    for (size_t i = 0; careful && i < k->env->n_taken; i++) if (!((ip ^ k->env->taken[i].ip) & k->env->taken[i].mask & mask_of(SEG_PREFIX))) return false;
    return true;
}
static uint32_t pick_in(const pick_t *k, net_t block) {
    uint32_t size = ~mask_of(block.prefix) + 1;
    for (uint32_t at = size; at >= 64; at -= 64) if (is_free(k, block.ip + at - 64, true)) return block.ip + at - 64;
    return 0;
}
#define RANGE  (10u << 24 | 49u << 16)
#define RANGE2 (172u << 24 | 29u << 16)     // when an uplink has all of 10.x
static uint32_t pick(const pick_t *k, uint32_t range, bool careful) {
    for (int m = 128 + k->env->mac_last % 127; m >= 0; m--) for (int q = 3; q >= 0; q--) {
        uint32_t ip = range | (uint32_t)m << 8 | (uint32_t)q << 6;
        if (is_free(k, ip, careful)) return ip;
    }
    return 0;
}

// Every segment but the networks' first ones gets its /26: first those that had one and may keep it, then the new ones.
static void give_subnets(segap_plan_t *p, const cJSON *doc, const plan_env_t *env, plan_mem_t *m) {
    const net_t block = the_block(doc);
    if (m->mark != PLAN_MEM_MARK || m->n > PLAN_MEM_MAX) { memset(m, 0, sizeof *m); m->mark = PLAN_MEM_MARK; }
    uint32_t sign = block.ok ? block.ip | (uint32_t)block.prefix : 0;
    if (m->block != sign) {
        m->block = sign;
        for (uint32_t i = 0; i < m->n; i++) m->e[i].moved = 0;
    }
    int at[SEGAP_SEGS];
    for (int i = 0; i < p->n_seg; i++) {
        at[i] = -1;
        if (!p->seg[i].first && mem_find(m, p->net[p->seg[i].net].id, p->seg[i].name) < 0) mem_add(p, m, p->net[p->seg[i].net].id, p->seg[i].name);
    }
    for (int i = 0; i < p->n_seg; i++) if (!p->seg[i].first) at[i] = mem_find(m, p->net[p->seg[i].net].id, p->seg[i].name);
    for (int pass = 0; pass < 2; pass++) for (int i = 0; i < p->n_seg; i++) {
        if (at[i] < 0) continue;
        pick_t k = { doc, env, m, p, at[i] };
        uint32_t had = m->e[at[i]].ip;
        bool inside = !block.ok || m->e[at[i]].moved || overlap(block, seg_net(had));
        bool twice = false;             // only after damage
        for (int q = 0; q < i; q++) twice |= at[q] >= 0 && m->e[at[q]].ip == had;
        if (had && inside && !twice && !taken_by_document(doc, seg_net(had))) continue;
        if (!pass) { m->e[at[i]].ip = 0; continue; }
        uint32_t ip = block.ok ? pick_in(&k, block) : 0;
        if (!ip) {
            if (!(ip = pick(&k, RANGE, true))) ip = pick(&k, RANGE2, true);
            m->e[at[i]].moved |= block.ok && ip;        // the block is full
        }
        // Uplinks everywhere: where it was is as good as any other place, and moving back and forth would never end
        uint32_t was = m->e[at[i]].not_here;
        if (!ip && was) { m->e[at[i]].not_here = 0; if (is_free(&k, was, false)) ip = was; m->e[at[i]].not_here = was; }
        if (!ip) ip = pick(&k, RANGE, false);
        m->e[at[i]].ip = ip;
    }
    int n = 0;
    for (int i = 0; i < p->n_seg; i++) {
        segap_plan_seg_t *s = &p->seg[i];
        uint32_t ip = at[i] >= 0 ? m->e[at[i]].ip : 0;
        if (at[i] >= 0 && !ip) continue;        // not one free subnet left: can't happen with 129 or more of them, each with four
        if (ip) {
            s->ip = addr(ip + 1);
            s->mask = addr(mask_of(SEG_PREFIX));
            s->dhcp_first = addr(ip + 10);
            s->dhcp_last = addr(ip + 60);
        }
        if (n != i) p->seg[n] = *s;
        n++;
    }
    p->n_seg = (uint8_t)n;
}

bool plan_move(plan_mem_t *m, const char *on, const char *net_id) {
    int i = mem_find(m, net_id, on);
    if (i < 0) return false;
    m->e[i].not_here = m->e[i].ip;
    m->e[i].ip = 0;
    m->e[i].moved = 1;
    return true;
}

// ---------------------------------------------------------------- networks on radios and ports

static void rank_name(const cJSON *doc, int rank, char out[SEGAP_NAME]) {
    static const char *const own[] = { "radio0", "eth", "usbeth", "usbport" };
    if (rank < ON_BOARDS) snprintf(out, SEGAP_NAME, "%s", own[rank]);
    else snprintf(out, SEGAP_NAME, "%s:%.16s", (rank - ON_BOARDS) % 2 ? "halow" : "wifi", str(rank_link(doc, rank), "id", ""));
}

// What is on the air there. False: the radio is switched off in the profile.
static bool make_air(const cJSON *doc, const cJSON *g, const segap_plan_t *p, int rank, const plan_env_t *env, segap_plan_seg_t *s) {
    const cJSON *r = NULL;
    if (s->on == SEGAP_ON_ETH || s->on == SEGAP_ON_USBETH || s->on == SEGAP_ON_USBPORT) return true;
    if (s->on == SEGAP_ON_BOARD_HALOW) {
        const segap_plan_link_t *l = &p->link[(rank - ON_BOARDS) / 2];
        COPY(s->ssid, l->halow.ssid);
        s->channel = l->halow.channel;
        s->width = l->halow.bw;
        s->tx_dbm = l->halow.tx_dbm;
        s->max_clients = l->halow.max_stations;
        return true;
    }
    COPY(s->ssid, net_ssid(doc, g));
    s->hidden = flag(doc, "hidden", false);
    s->max_clients = byte(num(doc, "maxClients", 10));
    if (s->on == SEGAP_ON_BOARD_WIFI) {
        r = get(get(find(get(doc, "profiles"), "id", str(doc, "activeProfile", "")), "radios"), s->name);
        s->channel = byte(num(r, "channel", 0));
        s->tx_dbm = byte(num(r, "txPower", 0));
        s->hidden = flag(r, "hidden", s->hidden);
        s->max_clients = byte(num(r, "maxClients", s->max_clients));
        return flag(r, "on", true);
    }
    s->band5 = on_5ghz(doc) && env->able && env->able->band5;
    s->channel = byte(num(doc, s->band5 ? "channel5" : "channel", s->band5 ? 0 : 6));
    s->width = s->band5 ? byte(num(doc, "width5", 0)) : flag(doc, "bandwidth40", false) && !flag(doc, "keepWidth24", false) ? 40 : 20;
    s->tx_dbm = byte(num(doc, "txPower", 0));
    return true;
}

static void make_segments(segap_plan_t *p, const cJSON *doc, const plan_env_t *env) {
    static const segap_on_t own[] = { SEGAP_ON_RADIO0, SEGAP_ON_ETH, SEGAP_ON_USBETH, SEGAP_ON_USBPORT };
    uint32_t used = 0;
    for (int i = 0; i < p->n_net; i++) {
        const cJSON *g = find(get(doc, "groups"), "id", p->net[i].id);
        uint32_t on = on_bits(doc, g);
        int first = on ? __builtin_ctz(on) : -1;
        for (int r = 0; r < ON_RANKS && p->n_seg < SEGAP_SEGS; r++) {
            bool several = r == ON_RADIO0 && env->able && env->able->radio_nets > 1;
            if (!(on >> r & 1) || (used >> r & 1 && !several)) continue;      // the first network that wants it has it
            segap_plan_seg_t *s = &p->seg[p->n_seg];
            memset(s, 0, sizeof *s);
            s->net = (uint8_t)i;
            s->link = (int8_t)(r < ON_BOARDS ? -1 : (r - ON_BOARDS) / 2);
            s->on = r < ON_BOARDS ? own[r] : (r - ON_BOARDS) % 2 ? SEGAP_ON_BOARD_HALOW : SEGAP_ON_BOARD_WIFI;
            s->first = r == first;
            rank_name(doc, r, s->name);
            if (s->link >= 0 && (!p->link[s->link].enabled || p->link[s->link].router)) continue;
            used |= 1u << r;
            if (!make_air(doc, g, p, r, env, s)) continue;
            if (s->first) {
                net_t n = net_of(g);
                s->ip = addr(n.ip);
                s->mask = addr(mask_of(n.prefix));
                s->dhcp_first = addr_of(g, "dhcpStart", "");
                s->dhcp_last = addr_of(g, "dhcpEnd", "");
            }
            p->n_seg++;
        }
    }
}

// ---------------------------------------------------------------- links

static void make_link(const cJSON *l, segap_plan_link_t *k) {
    const cJSON *v;
    COPY(k->id, str(l, "id", ""));
    COPY(k->name, str(l, "name", k->id));
    sg_utf8_trim(k->name);
    COPY(k->serial, str(l, "serial", ""));
    k->enabled = flag(l, "enabled", true);
    k->router = !is_phone(l);
    k->source = k->enabled && is_source(l);
    k->share = flag(l, "shareBoard", false) && !k->router;
    if (k->router) return;
    net_t n = net_of(l);
    k->ip = addr(n.ip);
    k->mask = addr(mask_of(n.prefix));
    k->peer = addr_of(l, "peerIp", "");
    k->dns1 = addr_of(l, "dns1", "1.1.1.1");
    k->dns2 = addr_of(l, "dns2", "8.8.8.8");
    k->internet = flag(l, "internet", true);
    k->tailscale = flag(l, "tailscale", false);
    cJSON_ArrayForEach(v, get(l, "remoteSubnets")) {
        net_t b = cidr(elem(v));
        if (!b.ok || k->n_behind == sizeof k->behind / sizeof *k->behind) continue;
        k->behind[k->n_behind].ip = addr(b.ip & mask_of(b.prefix));
        k->behind[k->n_behind++].mask = addr(mask_of(b.prefix));
    }
}

// Where the link names no name and password, they come from the network that is on the board's HaLow.
static void make_halow(const cJSON *doc, const cJSON *pw, const cJSON *l, int i, segap_plan_link_t *k) {
    static const struct { const char *word; segap_halow_mode_t mode; } modes[] = { { "off", SEGAP_HALOW_OFF }, { "sta", SEGAP_HALOW_STA }, { "ap", SEGAP_HALOW_AP },
        { "mesh_gw", SEGAP_HALOW_MESH_GW }, { "mesh_point", SEGAP_HALOW_MESH_POINT } };
    const cJSON *h = get(l, "halow"), *g = NULL, *v;
    const char *ssid = str(h, "ssid", ""), *password = str(h, "password", "");
    for (size_t m = 0; m < sizeof modes / sizeof *modes; m++) if (!strcmp(str(h, "mode", ""), modes[m].word)) k->halow.mode = modes[m].mode;
    if (k->halow.mode == SEGAP_HALOW_KEEP) return;
    char key[sizeof CFG_PW_HALOW + 20];
    snprintf(key, sizeof key, CFG_PW_HALOW "%.19s", k->id);
    if (!strcmp(password, MASK)) password = str(pw, key, "");
    if (k->halow.mode == SEGAP_HALOW_AP || k->halow.mode == SEGAP_HALOW_MESH_GW) cJSON_ArrayForEach(v, get(doc, "groups")) {
        if (!g && flag(v, "enabled", true) && on_bits(doc, v) >> (ON_BOARDS + 2 * i + 1) & 1) g = v;
    }
    k->halow.open = flag(h, "open", false);
    if (!g && (!*ssid || (!*password && !k->halow.open)) && (k->halow.mode == SEGAP_HALOW_AP || k->halow.mode == SEGAP_HALOW_MESH_GW)) {
        k->halow.mode = SEGAP_HALOW_OFF;        // its network is gone or switched off, and there is nothing else to put on the air
        return;
    }
    if (*ssid || !g) COPY(k->halow.ssid, ssid);
    else {
        char t[33 - 6];         // cut so that the ending fits
        snprintf(t, sizeof t, "%s", net_ssid(doc, g));
        sg_utf8_trim(t);
        snprintf(k->halow.ssid, sizeof k->halow.ssid, "%s-HaLow", t);
    }
    if (!k->halow.open) COPY(k->halow.password, *password || !g ? password : real(str(g, "password", "")));
    const char *region = str(h, "region", "");
    COPY(k->halow.region, *region ? region : str(get(doc, "esp32"), "halowRegion", ""));
    k->halow.channel = byte(num(h, "channel", 0));
    k->halow.bw = byte(num(h, "bw", 0));
    k->halow.tx_dbm = byte(num(h, "txPower", 0));
    k->halow.max_stations = byte(num(h, "maxStations", 0));
    if (k->halow.mode == SEGAP_HALOW_STA) cJSON_ArrayForEach(v, get(h, "bases")) if (mac_ok(elem(v)) && k->halow.n_bases < 4) mac_of(elem(v), k->halow.bases[k->halow.n_bases++]);
}

// ---------------------------------------------------------------- uplinks, ports, the rest

static void add_uplink(segap_plan_t *p, const char *name, bool gateway_check) {
    for (int i = 0; i < p->n_uplink; i++) if (!strcmp(p->uplink[i].name, name)) return;
    if (p->n_uplink == SEGAP_UPLINKS) return;
    COPY(p->uplink[p->n_uplink].name, name);
    p->uplink[p->n_uplink++].gateway_check = gateway_check;
}

static bool by_gateway(const cJSON *check, const char *id) {        // id: a link's. Its own word counts before that for "usb"
    char a[SEGAP_NAME], b[SEGAP_NAME];
    snprintf(a, sizeof a, "usb:%.16s", id);
    snprintf(b, sizeof b, "usb.%.16s", id);
    return !strcmp(str(check, a, str(check, b, str(check, "usb", ""))), "gateway");
}

static void make_uplinks(segap_plan_t *p, const cJSON *esp) {
    static const char *const def[] = { "usb", "wifi", "eth" }, *const known[] = { "wifi", "eth", "usbeth", "usbport" };
    const cJSON *list = get(esp, "uplinks"), *check = get(esp, "uplinkCheck"), *probe = get(esp, "uplinkProbe"), *hosts = get(probe, "hosts");
    int n = list ? cJSON_GetArraySize(list) : 3;
    for (int i = 0; i < n; i++) {
        const char *name = list ? elem(cJSON_GetArrayItem(list, i)) : def[i], *id = uplink_link(name);
        if (id || !strcmp(name, "usb")) for (int k = 0; k < p->n_link; k++) {
            char full[SEGAP_NAME];
            snprintf(full, sizeof full, "usb:%.16s", p->link[k].id);
            if (p->link[k].source && (!id || !strcmp(id, p->link[k].id))) add_uplink(p, full, by_gateway(check, p->link[k].id));
        }
        for (int k = 0; k < 4; k++) {
            bool lan = false;
            for (int s = 0; s < p->n_seg; s++) lan |= !strcmp(p->seg[s].name, name);
            if (!strcmp(name, known[k]) && !lan) add_uplink(p, name, !strcmp(str(check, name, ""), "gateway"));
        }
    }
    int back = num(esp, "uplinkFailbackS", 60), every = num(probe, "everyS", 5), fail = num(probe, "failN", 3), ok = num(probe, "okN", 2);
    p->failback_s = (uint16_t)(back < 0 || back > 3600 ? 60 : back);
    p->probe.every_s = (uint8_t)(every < 2 || every > 10 ? 5 : every);
    p->probe.fail_n = (uint8_t)(fail < 1 || fail > 10 ? 3 : fail);
    p->probe.ok_n = (uint8_t)(ok < 1 || ok > 10 ? 2 : ok);
    for (int i = 0; i < 2; i++) p->probe.host[i] = addr(ipv4(elem(cJSON_GetArrayItem(hosts, i))).ip);
    if (!p->probe.host[0].addr) { p->probe.host[0] = p->probe.host[1]; p->probe.host[1].addr = 0; }
    if (!p->probe.host[0].addr) { p->probe.host[0] = addr(0x01010101); p->probe.host[1] = addr(0x08080808); }
}

static void make_addr(const cJSON *port, segap_plan_addr_t *to) {
    const cJSON *a = get(port, "address");
    net_t n = static_net(port);
    ip_t gw = ipv4(str(a, "gateway", ""));
    to->dhcp = !n.ok || !gw.ok;
    if (to->dhcp) return;
    to->ip = addr(n.ip);
    to->mask = addr(mask_of(n.prefix));
    to->gateway = addr(gw.ip);
    to->dns1 = addr_of(a, "dns1", "");
    to->dns2 = addr_of(a, "dns2", "");
}

static void make_ports(segap_plan_t *p, const cJSON *esp, const cfg_ability_t *able) {
    const cJSON *eth = get(esp, "eth"), *pins = get(eth, "pins"), *usbeth = get(esp, "usbeth"), *port = get(esp, "usbPort");
    COPY(p->eth.module, str(eth, "module", ""));
    p->eth.sclk = pin(pins, "sclk", able ? able->eth.sclk : -1);
    p->eth.mosi = pin(pins, "mosi", able ? able->eth.mosi : -1);
    p->eth.miso = pin(pins, "miso", able ? able->eth.miso : -1);
    p->eth.cs = pin(pins, "cs", able ? able->eth.cs : -1);
    p->eth.irq = pin(pins, "int", able ? able->eth.irq : -1);
    p->eth.rst = pin(pins, "rst", able ? able->eth.rst : -1);
    make_addr(eth, &p->eth.addr);
    mac_of(str(usbeth, "mac", ""), p->usbeth.mac);
    make_addr(usbeth, &p->usbeth.addr);
    const char *use = str(port, "use", "console");
    bool can = !able || able->usb_main;
    p->usbport.use = can && !strcmp(use, "boards") ? SEGAP_PORT_BOARDS : can && !strcmp(use, "network") ? SEGAP_PORT_NETWORK : SEGAP_PORT_CONSOLE;
    p->usbport.offer_gateway = flag(port, "offerGateway", true);
    make_addr(port, &p->usbport.addr);
}

static void make_gps(segap_plan_t *p, const cJSON *gps) {
    const char *mode = str(gps, "mode", "off");
    int m = num(gps, "precisionM", 0), baud = num(gps, "baud", 0);
    p->gps.mode = !strcmp(mode, "auto") ? SEGAP_GPS_AUTO : !strcmp(mode, "uart") ? SEGAP_GPS_UART : SEGAP_GPS_OFF;
    p->gps.rx = pin(gps, "rx", -1);
    p->gps.tx = pin(gps, "tx", -1);
    p->gps.baud = baud < 0 ? 0 : (uint32_t)baud;
    p->gps.set_clock = flag(gps, "setClock", true);
    p->gps.use_boards = flag(gps, "useBoards", true);
    p->gps.give_boards = flag(gps, "giveBoards", true);
    p->gps.share = flag(gps, "share", true);
    p->gps.prefer_fixed = !strcmp(str(gps, "prefer", ""), "fixed");
    p->gps.precision_m = (uint16_t)(m == 100 || m == 1000 ? m : 0);
}

static void make_storage(segap_plan_t *p, const cJSON *s) {
    int days = num(s, "logDays", 30);
    p->storage.enabled = flag(s, "enabled", false);
    p->storage.logs = flag(s, "logs", true);
    p->storage.reports = flag(s, "reports", true);
    p->storage.traffic = flag(s, "traffic", true);
    p->storage.backups = flag(s, "backups", true);
    p->storage.track = flag(s, "track", false);
    p->storage.log_days = (uint16_t)(days < 1 || days > 365 ? 30 : days);
}

static void make_mqtt(segap_plan_t *p, const cJSON *esp, const cJSON *pw) {
    const cJSON *m = get(esp, "mqtt"), *r = get(get(esp, "rtl433"), "mqtt");
    const char *password = str(m, "password", ""), *topic = str(m, "topic", "segap"), *prefix = str(m, "discoveryPrefix", "homeassistant");
    int port = num(m, "port", 0), seen = num(r, "minSeen", 2), most = num(r, "maxDevices", 50);
    if (!strcmp(password, MASK)) password = str(pw, CFG_PW_MQTT, "");
    p->mqtt.enabled = flag(m, "enabled", false) && *str(m, "host", "");
    p->mqtt.tls = flag(m, "tls", false);
    p->mqtt.port = (uint16_t)(port > 0 && port <= 65535 ? port : p->mqtt.tls ? 8883 : 1883);
    COPY(p->mqtt.host, str(m, "host", ""));
    COPY(p->mqtt.username, str(m, "username", ""));
    COPY(p->mqtt.password, password);
    COPY(p->mqtt.client_id, str(m, "clientId", ""));
    COPY(p->mqtt.topic, *topic ? topic : "segap");
    COPY(p->mqtt.prefix, *prefix ? prefix : "homeassistant");
    p->mqtt.discovery = flag(m, "discovery", true);
    p->mqtt.location = flag(m, "location", false);
    p->mqtt.commands = flag(m, "commands", false);
    p->rtl433.events = flag(r, "events", true);
    p->rtl433.undecoded = flag(r, "undecoded", false);
    p->rtl433.discovery = flag(r, "discovery", true);
    p->rtl433.min_seen = (uint8_t)(seen >= 1 && seen <= 10 ? seen : 2);
    p->rtl433.max_devices = (uint8_t)(most >= 1 && most <= 200 ? most : 50);
}

static void make_update(segap_plan_t *p, const cJSON *u) {
    const char *by = str(u, "auto", "off");
    const cJSON *w = get(u, "window");
    int every = num(u, "checkH", 24), from = cfg_rules_clock(str(w, "from", "")), to = cfg_rules_clock(str(w, "to", ""));
    p->update.by = !strcmp(by, "github") ? SEGAP_AUTO_GITHUB : !strcmp(by, "server") ? SEGAP_AUTO_SERVER : SEGAP_AUTO_OFF;
    p->update.check_h = (uint8_t)(every >= 1 && every <= 168 ? every : 24);
    bool window = from >= 0 && to >= 0 && from != to;
    p->update.from_min = (int16_t)(window ? from : -1);
    p->update.to_min = (int16_t)(window ? to : -1);
    p->update.pre = flag(u, "pre", false);
}

static void make_lists(segap_plan_t *p, const cJSON *doc, const cJSON *esp, const cJSON *pw) {
    const cJSON *v;
    cJSON_ArrayForEach(v, get(esp, "wifi")) {
        const char *ssid = str(v, "ssid", ""), *shown = str(v, "password", MASK), *real_one = str(pw, ssid, NULL);
        if (!*ssid || p->n_wifi == sizeof p->wifi / sizeof *p->wifi || (*shown && !real_one)) continue;     // never take a lost password for an open network
        COPY(p->wifi[p->n_wifi].ssid, ssid);
        COPY(p->wifi[p->n_wifi++].password, *shown ? real_one : "");
    }
    cJSON_ArrayForEach(v, get(doc, "blockedMacs")) if (mac_ok(elem(v)) && p->n_blocked < 64) mac_of(elem(v), p->blocked[p->n_blocked++]);
    cJSON_ArrayForEach(v, get(doc, "staticLeases")) {
        int net = segap_plan_net_by_id(p, str(v, "groupId", ""));
        ip_t ip = ipv4(str(v, "ip", ""));
        bool here = false;
        for (int i = 0; i < p->n_seg; i++) here |= p->seg[i].first && p->seg[i].net == net && p->seg[i].link < 0;
        if (!here || !ip.ok || !mac_ok(str(v, "mac", "")) || p->n_fixed == 64) continue;
        mac_of(str(v, "mac", ""), p->fixed[p->n_fixed].mac);
        p->fixed[p->n_fixed++].ip = addr(ip.ip);
    }
}

void plan_build(segap_plan_t *p, const cJSON *doc, const cJSON *pw, const plan_env_t *env, plan_mem_t *mem) {
    const cJSON *esp = get(doc, "esp32"), *v, *at = get(doc, "location");
    memset(p, 0, sizeof *p);
    COPY(p->profile_id, str(doc, "activeProfile", ""));
    COPY(p->country, str(esp, "country", ""));
    const char *security = str(esp, "security", "wpa2");
    p->security = !strcmp(security, "wpa2wpa3") ? 1 : !strcmp(security, "wpa3") ? 2 : 0;
    p->fallback = flag(esp, "hotspotFallback", false);
    cJSON_ArrayForEach(v, get(doc, "usbLinks")) {
        if (p->n_link == SEGAP_LINKS) break;
        make_link(v, &p->link[p->n_link]);
        make_halow(doc, pw, v, p->n_link, &p->link[p->n_link]);
        p->n_link++;
    }
    cJSON_ArrayForEach(v, get(doc, "groups")) {
        const char *id = str(v, "id", "");
        if (p->n_net == SEGAP_NETS || !flag(v, "enabled", true) || !net_of(v).ok || find(get(doc, "groups"), "id", id) != v) continue;
        make_net(p, v, &p->net[p->n_net++]);
    }
    for (int i = 0; i < p->n_net; i++) p->net[i].reach_nets = reach_bits(p, get(find(get(doc, "groups"), "id", p->net[i].id), "canReach"), false) & ~(1u << i);
    for (int i = 0; i < p->n_link; i++) if (!p->link[i].router) p->link[i].reach_nets = reach_bits(p, get(cJSON_GetArrayItem(get(doc, "usbLinks"), i), "canReach"), false);
    make_segments(p, doc, env);
    give_subnets(p, doc, env, mem);
    make_uplinks(p, esp);
    make_ports(p, esp, env->able);
    make_gps(p, get(esp, "gps"));
    make_storage(p, get(esp, "storage"));
    make_mqtt(p, esp, pw);
    make_update(p, get(esp, "update"));
    make_lists(p, doc, esp, pw);
    if (cJSON_IsNumber(get(at, "lat")) && cJSON_IsNumber(get(at, "lon"))) {
        p->has_location = true;
        p->lat = get(at, "lat")->valuedouble;
        p->lon = get(at, "lon")->valuedouble;
    }
    net_t b = the_block(doc);
    if (b.ok) {
        p->block = addr(b.ip);
        p->block_mask = addr(mask_of(b.prefix));
    }
}
