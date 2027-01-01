// The uplinks (DESIGN.md 4): which ones are there, which reach the internet, which one carries the traffic (default route and DNS).
// The task sg_check does it all and waits only for its own timers and for lwIP. The decisions are in uplink_rules.c, the pings in probe.c.
#include <stdatomic.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/task.h"
#include "lwip/def.h"
#include "lwip/tcpip.h"
#include "mdns.h"
#include "up_int.h"
#include "uplink_rules.h"

#define SETTLE_MS 90000             // after the start the order counts at once,
#define CHANGED_MS 10000            // and for so long after the user changed something: a new one must be checked first
#define FAULT_S 300
#define NOWHERE 255
static const uint32_t public_dns[] = { 0x01010101, 0x08080808 };

typedef enum { REFUSED_NOT, REFUSED_SAFE_MODE, REFUSED_ADDRESSES } refused_t;

// One interface. What the functions marked [any] write stands first; the rest is written by sg_check alone (under the lock, for those who
// look), which therefore reads it without.
typedef struct {
    esp_netif_t *netif;             // NULL: free
    char name[SEGAP_NAME], label[49], problem[96];
    bool usable, gone, fresh;       // gone: removed, sg_check clears the place. fresh: another name or interface, all below is void
    segap_fault_t fault;
    int64_t fault_end;

    char device[8];
    esp_netif_ip_info_t ip;
    uint8_t place;                  // in the configuration's order, NOWHERE
    refused_t refused;
    char same_as[49];               // REFUSED_ADDRESSES: the network
    net_link_t link;
    net_round_t round;
    int8_t gateway;                 // it answered in the last round: 1, 0, -1 = not known
    uint16_t rtt;
    bool lost;                      // failed, and its connections haven't been ended yet
    segap_up_state_t state;
    int64_t state_at, back_at;
    uint64_t rx, tx;
    uint32_t rx_seen, tx_seen;
} slot_t;

typedef struct {                    // what the plan says about all this
    uint8_t n_up, n_seg;
    uint16_t failback_s;
    net_probe_t probe;
    uint32_t host[2];
    struct { char name[SEGAP_NAME], label[49]; bool gateway_check, own; } up[SEGAP_UPLINKS];      // own: a network asks for this one
    struct { char on[SEGAP_NAME], net_id[17], net[49]; uint32_t ip, mask; bool first; } seg[SEGAP_SEGS];
    bool eth;                       // a module is configured
} order_t;

// Under net_lock, in PSRAM
static struct {
    slot_t slot[NET_SLOTS];
    order_t order;
    uint32_t plans;                 // counts changes of `order`
    char pin[SEGAP_NAME];
    int64_t settle_until;           // until then nobody waits for anything
    char ssid[33];
    int8_t rssi;
    net_subnet_t subnets[NET_SUBNETS];
    int n_subnets;
    order_t taken;                  // sg_check's own copy
} *st;
static int current = -1;            // a slot's number
static bool online;
static int64_t online_at, offline_at, changed_at;
static esp_ip4_addr_t dns[2];

static TaskHandle_t task;
static esp_netif_t *nothing;
static atomic_uint look_want, look_done;            // net_uplink_ask

// ---------------------------------------------------------------- what the others tell and ask

void net_uplink_look(void) { if (task) xTaskNotifyGive(task); }

uint32_t net_uplink_ask(void) {
    uint32_t t = atomic_fetch_add(&look_want, 1) + 1;
    net_uplink_look();
    return t;
}

bool net_uplink_asked(uint32_t t) { return !task || (int32_t)(atomic_load(&look_done) - t) >= 0; }

// "usb.u1" is the server's spelling of "usb:u1".
static bool same_name(const char *asked, const char *name) {
    return !strcmp(asked, name) || (!strncmp(asked, "usb.", 4) && !strncmp(name, "usb:", 4) && !strcmp(asked + 4, name + 4));
}

static int place_of(const order_t *o, const char *name) {
    for (int i = 0; i < o->n_up; i++) if (same_name(name, o->up[i].name)) return i;
    return -1;
}

static const char *kind_label(const char *name) {
    return !strcmp(name, "wifi") ? "Wi-Fi" : !strcmp(name, "eth") ? "Ethernet" : !strcmp(name, "usbeth") ? "USB Ethernet" : !strcmp(name, "usbport") ? "USB port" : "HaLow board";
}

// Under the lock
static void settle(void) { if (st->settle_until < net_ms() + CHANGED_MS) st->settle_until = net_ms() + CHANGED_MS; }

static void order_set(const order_t *o) {
    net_lock();
    if (memcmp(o, &st->order, sizeof *o)) {
        st->order = *o;
        st->plans++;
        settle();
        if (st->pin[0] && place_of(o, st->pin) < 0) st->pin[0] = 0;
    }
    net_unlock();
    net_uplink_look();
}

void net_uplink_plan(const segap_plan_t *p) {
    order_t *o = p ? heap_caps_calloc(1, sizeof *o, MALLOC_CAP_SPIRAM) : NULL;      // all zero: it is compared as a whole
    if (!o) return;
    o->n_up = p->n_uplink;
    o->n_seg = p->n_seg;
    o->failback_s = p->failback_s;
    o->probe = (net_probe_t){ p->probe.every_s ? p->probe.every_s : 5, p->probe.fail_n ? p->probe.fail_n : 3, p->probe.ok_n ? p->probe.ok_n : 2 };
    for (int i = 0; i < 2; i++) o->host[i] = p->probe.host[i].addr;
    if (!o->host[0]) { o->host[0] = o->host[1]; o->host[1] = 0; }
    if (!o->host[0]) for (int i = 0; i < 2; i++) o->host[i] = lwip_htonl(public_dns[i]);
    if (!o->host[1]) o->host[1] = o->host[0];
    o->eth = p->eth.module[0] && strcmp(p->eth.module, "none");
    for (int i = 0; i < p->n_uplink; i++) {
        const char *name = p->uplink[i].name, *label = kind_label(name);
        for (int k = 0; k < p->n_link; k++) if (!strncmp(name, "usb:", 4) && !strcmp(name + 4, p->link[k].id) && p->link[k].name[0]) label = p->link[k].name;
        strlcpy(o->up[i].name, name, sizeof o->up[i].name);
        strlcpy(o->up[i].label, label, sizeof o->up[i].label);
        o->up[i].gateway_check = p->uplink[i].gateway_check;
        for (int k = 0; k < p->n_net; k++) o->up[i].own |= same_name(p->net[k].uplink, name);
    }
    for (int i = 0; i < p->n_seg; i++) {
        strlcpy(o->seg[i].on, p->seg[i].name, sizeof o->seg[i].on);
        strlcpy(o->seg[i].net_id, p->net[p->seg[i].net].id, sizeof o->seg[i].net_id);
        strlcpy(o->seg[i].net, p->net[p->seg[i].net].name, sizeof o->seg[i].net);
        o->seg[i].ip = lwip_ntohl(p->seg[i].ip.addr);
        o->seg[i].mask = lwip_ntohl(p->seg[i].mask.addr);
        o->seg[i].first = p->seg[i].first;
    }
    order_set(o);
    free(o);
}

static void order_default(order_t *o) {
    o->failback_s = 60;
    o->probe = (net_probe_t){ 5, 3, 2 };
    for (int i = 0; i < 2; i++) o->host[i] = lwip_htonl(public_dns[i]);
}

static void order_add(order_t *o, const char *name) {
    strlcpy(o->up[o->n_up].name, name, sizeof o->up[0].name);
    strlcpy(o->up[o->n_up++].label, kind_label(name), sizeof o->up[0].label);
}

void net_plan_net_name(const char *id, char *out, size_t size) {
    strlcpy(out, "the hotspot", size);
    net_lock();
    for (int i = 0; i < st->order.n_seg; i++) if (!strcmp(st->order.seg[i].net_id, id)) { strlcpy(out, "the network ", size); strlcat(out, st->order.seg[i].net, size); break; }
    net_unlock();
}

void net_uplink_wifi(const char *ssid, int8_t rssi) {
    net_lock();
    strlcpy(st->ssid, ssid, sizeof st->ssid);
    st->rssi = rssi;
    net_unlock();
}

// Under the lock
static slot_t *slot_of(const char *name) {
    for (int k = 0; k < NET_SLOTS; k++) if (st->slot[k].netif && !st->slot[k].gone && same_name(name, st->slot[k].name)) return &st->slot[k];
    return NULL;
}

esp_err_t segap_net_uplink_add(const char *name, const char *label, esp_netif_t *netif) {
    if (!name || !*name || strlen(name) >= SEGAP_NAME || !netif) return ESP_ERR_INVALID_ARG;
    esp_err_t e = ESP_OK;
    net_lock();
    slot_t *s = NULL, *other = slot_of(name);
    for (int k = 0; k < NET_SLOTS; k++) if (st->slot[k].netif == netif) s = &st->slot[k];
    if (other && other != s) other->gone = true;                    // the same board at another place
    for (int k = 0; k < NET_SLOTS && !s; k++) if (!st->slot[k].netif) s = &st->slot[k];
    if (!s) e = ESP_ERR_NO_MEM;
    else if (s->netif != netif || s->gone || strcmp(s->name, name)) {
        s->netif = netif;
        strlcpy(s->name, name, sizeof s->name);
        s->usable = s->gone = false;
        s->fresh = true;
        s->problem[0] = 0;
        s->fault = SEGAP_FAULT_NONE;
    }
    if (s) strlcpy(s->label, label && *label ? label : kind_label(name), sizeof s->label);
    net_unlock();
    net_uplink_look();
    return e;
}

void segap_net_uplink_update(esp_netif_t *netif, bool usable, const char *problem) {
    bool changed = false;
    if (!problem || usable) problem = "";
    net_lock();
    for (int k = 0; k < NET_SLOTS; k++) {
        slot_t *s = &st->slot[k];
        if (!netif || s->netif != netif || s->gone) continue;
        changed = s->usable != usable || strncmp(s->problem, problem, sizeof s->problem - 1);
        s->usable = usable;
        strlcpy(s->problem, problem, sizeof s->problem);
    }
    net_unlock();
    if (changed || usable) net_uplink_look();       // usable again: its address may be another one
}

void segap_net_uplink_remove(esp_netif_t *netif) {
    net_lock();
    for (int k = 0; k < NET_SLOTS; k++) if (netif && st->slot[k].netif == netif) st->slot[k].gone = true;
    net_unlock();
    net_uplink_look();
}

esp_err_t segap_net_uplink_use(const char *name, segap_why_t *why) {
    bool any = !name || !*name || !strcmp(name, "auto");
    esp_err_t e = ESP_OK;
    char label[49] = "", problem[96] = "";
    net_lock();
    int place = any ? -1 : place_of(&st->order, name);
    slot_t *s = place < 0 ? NULL : slot_of(name);
    if (!any && place < 0) e = ESP_ERR_NOT_FOUND;
    else if (!any) {
        strlcpy(label, st->order.up[place].label, sizeof label);
        if (!s || !s->link.up) { e = ESP_ERR_INVALID_STATE; if (s) strlcpy(problem, s->problem, sizeof problem); }
        else if (s->link.internet == 0 && online && s != &st->slot[current]) e = ESP_ERR_INVALID_RESPONSE;
    }
    if (e == ESP_OK) {
        strlcpy(st->pin, any ? "" : st->order.up[place].name, sizeof st->pin);
        settle();
    }
    net_unlock();
    if (e == ESP_ERR_NOT_FOUND) return segap_fail(why, e, "%.23s is not an uplink of this device: add it to the uplinks first", name);
    if (e == ESP_ERR_INVALID_RESPONSE) return segap_fail(why, ESP_ERR_INVALID_STATE, "%s has no internet now: the uplink in use stays", label);
    if (e != ESP_OK) return segap_fail(why, e, "%s is not connected%s%s", label, problem[0] ? ": " : "", problem);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_NET, any ? "uplinks: the order decides again" : "uplinks: %s is to be used as long as it works", label);
    net_uplink_look();
    return ESP_OK;
}

esp_err_t segap_net_uplink_fault(const char *name, segap_fault_t f, uint32_t seconds, segap_why_t *why) {
    if (!name || f > SEGAP_FAULT_INTERNET) return segap_fail(why, ESP_ERR_INVALID_ARG, "Name an uplink, and none, link, gateway or internet");
    if (!seconds) seconds = FAULT_S;
    if (seconds > 3600) seconds = 3600;
    net_lock();
    slot_t *s = slot_of(name);
    if (s) { s->fault = f; s->fault_end = net_ms() + seconds * 1000LL; }
    net_unlock();
    if (!s) return segap_fail(why, ESP_ERR_NOT_FOUND, "There is no uplink %.23s now", name);
    if (f) segap_log(ESP_LOG_WARN, SEGAP_LOG_NET, "test: uplink %s fails for %lu s", name, (unsigned long)seconds);
    else segap_log(ESP_LOG_INFO, SEGAP_LOG_NET, "test: uplink %s works again", name);
    net_uplink_look();
    return ESP_OK;
}

// An uplink of the standard order that this device doesn't have isn't worth a line.
static bool on_board(const char *name) {
    const segap_board_t *b = segap_board();
    return !b || (!strcmp(name, "wifi") ? b->radio : !strcmp(name, "eth") ? b->eth.address >= 0 || st->order.eth : strncmp(name, "usb", 3) || !strcmp(name, "usbport") || b->usb_host);
}

// The sentence the user reads: what is wrong, and what to look at
static void explain(const slot_t *s, bool gateway_check, segap_uplink_t *u) {
    char gw[16] = "";
    if (s->ip.gw.addr) esp_ip4addr_ntoa(&s->ip.gw, gw, sizeof gw);
    size_t n = sizeof u->problem;
    if (s->fault) snprintf(u->problem, n, "A test makes it fail, for %d more seconds", (int)((s->fault_end - net_ms()) / 1000));
    else if (s->refused == REFUSED_SAFE_MODE) strlcpy(u->problem, segap_safe_mode() ? "Safe mode: only the uplink that last reached the server is used" : "Left out: the device crashed three times with it", n);
    else if (s->refused) snprintf(u->problem, n, "Same addresses as \"%.20s\", which has devices: change that network's gateway", s->same_as);
    else if (s->problem[0]) strlcpy(u->problem, s->problem, n);
    else if (!s->link.up) strlcpy(u->problem, s->usable ? "Waiting for an address" : "Not connected", n);
    else if (s->link.internet) u->problem[0] = 0;
    else if (!gw[0]) strlcpy(u->problem, "It names no router (gateway): check its address settings", n);
    else if (gateway_check) snprintf(u->problem, n, "Its router %s doesn't answer: check the cable or the signal", gw);
    else if (s->gateway == 1) snprintf(u->problem, n, "Its router %s answers, but the internet doesn't: check that router", gw);
    else snprintf(u->problem, n, "No answer, not even from its router %s: check the cable or the signal", gw);
}

static void show(int place, segap_uplink_t *u) {
    const char *name = st->order.up[place].name;
    const slot_t *s = slot_of(name);
    memset(u, 0, sizeof *u);
    strlcpy(u->name, name, sizeof u->name);
    strlcpy(u->label, st->order.up[place].label, sizeof u->label);
    u->internet = -1;
    u->metric = (place + 1) * 10;
    u->pinned = !strcmp(st->pin, name);
    int64_t now = net_ms();
    if (!s) {
        u->since_s = (uint32_t)(now / 1000);
        strlcpy(u->problem, !strncmp(name, "usb:", 4) ? "The board is not plugged in" : !strcmp(name, "usbeth") ? "No USB Ethernet adapter is plugged in" : "Not connected", sizeof u->problem);
        return;
    }
    strlcpy(u->device, s->device, sizeof u->device);
    u->state = s->state;
    u->since_s = (uint32_t)((now - s->state_at) / 1000);
    u->up = s->link.up;
    u->internet = s->link.up ? s->link.internet : -1;
    u->current = s == &st->slot[current < 0 ? 0 : current] && current >= 0;
    u->ip = s->ip.ip;
    u->mask = s->ip.netmask;
    u->gateway = s->ip.gw;
    u->rtt_ms = s->rtt;
    u->back_in_s = s->back_at > now ? (uint32_t)((s->back_at - now + 999) / 1000) : 0;
    u->fault = s->fault;
    u->rx = s->rx;
    u->tx = s->tx;
    if (!strcmp(name, "wifi")) { strlcpy(u->ssid, st->ssid, sizeof u->ssid); u->rssi = st->rssi; }
    explain(s, st->order.up[place].gateway_check, u);
}

size_t segap_net_uplinks(segap_uplink_t *out, size_t max) {
    size_t n = 0;
    net_lock();
    for (int i = 0; i < st->order.n_up && n < max; i++) if (slot_of(st->order.up[i].name) || on_board(st->order.up[i].name)) show(i, &out[n++]);
    net_unlock();
    return n;
}

bool segap_net_current(segap_uplink_t *out) {
    if (out) memset(out, 0, sizeof *out);
    net_lock();
    bool on = online && current >= 0;
    int place = on && out ? place_of(&st->order, st->slot[current].name) : -1;
    if (place >= 0) show(place, out);
    net_unlock();
    return on;
}

void segap_net_dns(esp_ip4_addr_t out[2]) {
    net_lock();
    memcpy(out, dns, sizeof dns);
    net_unlock();
}

void net_uplink_times(int64_t *offline_ms, int64_t *online_ms) {
    int64_t now = net_ms();
    net_lock();
    *offline_ms = online ? 0 : now - offline_at + 1;
    *online_ms = online ? now - online_at + 1 : 0;
    net_unlock();
}

bool net_uplink_up(bool *other) {
    bool any = false;
    *other = false;
    net_lock();
    for (int k = 0; k < NET_SLOTS; k++) {
        const slot_t *s = &st->slot[k];
        any |= s->link.up;
        *other |= s->link.up && s->link.internet == 1 && strcmp(s->name, "wifi");
    }
    net_unlock();
    return any;
}

esp_netif_t *net_uplink_find(const char *name) {
    esp_netif_t *n = NULL;
    net_lock();
    const slot_t *s = slot_of(name);
    if (!s && !strcmp(name, "usb")) {
        if (current >= 0 && !strncmp(st->slot[current].name, "usb:", 4)) s = &st->slot[current];
        for (int i = 0; i < st->order.n_up && (!s || !s->link.up); i++) if (!strncmp(st->order.up[i].name, "usb:", 4)) s = slot_of(st->order.up[i].name);
    }
    if (s && s->link.up) n = s->netif;
    net_unlock();
    return n;
}

int net_subnets(net_subnet_t out[NET_SUBNETS]) {
    net_lock();
    int n = st->n_subnets;
    memcpy(out, st->subnets, (size_t)n * sizeof *out);
    net_unlock();
    out[n++] = (net_subnet_t){ .ip = NET_TAILNET, .mask = NET_TAILNET_MASK, .what = "Tailscale" };
    return n;
}

// ---------------------------------------------------------------- the interfaces' addresses

// The board's name on that network; mDNS knows the Wi-Fi by itself.
static void announce(esp_netif_t *n) {
    esp_err_t e = mdns_register_netif(n);
    if (e == ESP_OK || e == ESP_ERR_INVALID_STATE) mdns_netif_action(n, MDNS_EVENT_ENABLE_IP4 | MDNS_EVENT_ANNOUNCE_IP4);
}

// Another interface, name or address: everything known about the uplink is void. Returns whether that is so.
static bool slot_address(slot_t *s, int64_t now) {
    net_lock();
    esp_netif_t *netif = s->netif;
    bool fresh = s->fresh, gone = s->gone;
    s->fresh = false;
    if (s->fault && now >= s->fault_end) s->fault = SEGAP_FAULT_NONE;
    net_unlock();
    if (!netif) return false;
    esp_netif_ip_info_t ip = { 0 };
    if (!gone && esp_netif_get_ip_info(netif, &ip) != ESP_OK) memset(&ip, 0, sizeof ip);
    bool other = fresh || gone || ip.ip.addr != s->ip.ip.addr;
    if (other) for (int i = 0; i < NET_ECHO_SLOT; i++) net_echo_forget((int)(s - st->slot) * NET_ECHO_SLOT + i);
    if (other && s->link.up) net_fwd_lost(netif);
    char device[8] = "";
    if (other && ip.ip.addr) esp_netif_get_netif_impl_name(netif, device);    // not before: a Wi-Fi interface has no name yet when it is added
    net_lock();
    if (gone && s->gone) memset(s, 0, sizeof *s);           // not when it was added again meanwhile
    else if (!gone) {
        if (other) {
            net_link_up(&s->link, false);
            s->round = (net_round_t){ 0 };
            s->gateway = -1;
            s->rtt = 0;
            s->lost = false;
            s->refused = REFUSED_NOT;
        }
        if (device[0]) strlcpy(s->device, device, sizeof s->device);
        if (fresh) {
            s->rx = s->tx = 0;
            s->state = SEGAP_UP_DOWN;
            s->state_at = now;
        }
        s->ip = ip;
    }
    net_unlock();
    return other && ip.ip.addr;
}

static bool good(const slot_t *s) { return s->link.up && s->link.internet == 1; }

static int devices_on(const char *on, const char *net_id) {
    int n = 0;
    if (strchr(on, ':')) {
        segap_segment_t *s = heap_caps_calloc(SEGAP_SEGS, sizeof *s, MALLOC_CAP_SPIRAM);
        size_t k = s ? segap_net_segments(s, SEGAP_SEGS) : 0;
        for (size_t i = 0; i < k; i++) if (!strcmp(s[i].on, on) && !strcmp(s[i].net_id, net_id)) n += s[i].clients;
        free(s);
    } else {
        segap_client_t *c = heap_caps_calloc(SEGAP_CLIENTS, sizeof *c, MALLOC_CAP_SPIRAM);
        size_t k = c ? segap_net_clients(c, SEGAP_CLIENTS) : 0;
        for (size_t i = 0; i < k; i++) n += !strcmp(c[i].on, on) && !strcmp(c[i].net_id, net_id);
        free(c);
    }
    return n;
}

// Uplinks with the addresses of our own networks: a subnet that this device chose moves, a network's own stays when devices would lose it.
static void addresses_step(int64_t now) {
    static int64_t used_at[SEGAP_SEGS];     // since when an uplink in use has the addresses of that segment
    static uint32_t plans;
    const order_t *o = &st->taken;
    if (plans != st->plans) { plans = st->plans; memset(used_at, 0, sizeof used_at); }
    uint32_t used = 0;
    for (int k = 0; k < NET_SLOTS; k++) {
        slot_t *s = &st->slot[k];
        if (!s->netif) continue;
        refused_t refused = segap_safe_allows(s->name) ? REFUSED_NOT : REFUSED_SAFE_MODE;
        const char *same_as = "";
        bool other = false;
        for (int i = 0; i < NET_SLOTS; i++) other |= i != k && good(&st->slot[i]);
        for (int i = 0; i < o->n_seg && !refused && s->place != NOWHERE && s->usable && s->ip.ip.addr; i++) {
            if (!net_overlap(o->seg[i].ip, o->seg[i].mask, lwip_ntohl(s->ip.ip.addr), lwip_ntohl(s->ip.netmask.addr))) continue;
            net_same_t c = { .first = o->seg[i].first, .used = k == current || o->up[s->place].own, .other = other, .refused = s->refused == REFUSED_ADDRESSES };
            if (c.used && !used_at[i]) used_at[i] = now;
            if (c.used) used |= 1u << i;
            c.since = used_at[i];
            if (c.first && other && !c.refused) c.devices = devices_on(o->seg[i].on, o->seg[i].net_id);
            net_same_do_t what = net_same_addresses(&c, now);
            if (what == NET_SAME_REFUSE) { refused = REFUSED_ADDRESSES; same_as = o->seg[i].net; }
            if (what == NET_SAME_MOVE) {
                segap_log(ESP_LOG_WARN, SEGAP_LOG_NET, "uplink %s has the addresses of %s on %s: that one moves", s->name, o->seg[i].net, o->seg[i].on);
                used_at[i] = now;           // once more in 30 s, if nothing happens
                segap_plan_move(o->seg[i].on, o->seg[i].net_id);
            }
        }
        if (refused == s->refused) continue;
        if (refused == REFUSED_ADDRESSES) segap_log(ESP_LOG_WARN, SEGAP_LOG_NET, "uplink %s is not used: it has the addresses of the network %s, which has devices", s->name, same_as);
        net_lock();
        s->refused = refused;
        strlcpy(s->same_as, same_as, sizeof s->same_as);
        net_unlock();
    }
    for (int i = 0; i < SEGAP_SEGS; i++) if (!(used & 1u << i)) used_at[i] = 0;
}

typedef struct { net_subnet_t list[NET_SUBNETS]; int n; } netifs_t;

static esp_err_t collect(void *arg) {               // in lwIP's task: no interface goes away meanwhile
    netifs_t *a = arg;
    for (esp_netif_t *n = NULL; (n = esp_netif_next_unsafe(n)) != NULL && a->n < NET_SUBNETS - 1;) {
        esp_netif_ip_info_t ip;
        const char *key = esp_netif_get_ifkey(n);
        // our own networks are no obstacle to themselves
        if (!key || !strncmp(key, "WIFI_AP", 7) || !strncmp(key, "AP", 2) || !strncmp(key, "LAN_", 4)) continue;
        if (!esp_netif_is_netif_up(n) || esp_netif_get_ip_info(n, &ip) != ESP_OK || !ip.ip.addr) continue;
        net_subnet_t *s = &a->list[a->n++];
        s->ip = lwip_ntohl(ip.ip.addr);
        s->mask = lwip_ntohl(ip.netmask.addr);
        s->own = n;
        strlcpy(s->what, !strncmp(key, "USB", 3) ? "a HaLow board on USB" : "another connection", sizeof s->what);
    }
    return ESP_OK;
}

// A refused uplink is in nobody's way, and a new one counts only after addresses_step() has seen it.
static void subnets_step(void) {
    static EXT_RAM_BSS_ATTR netifs_t a;
    memset(&a, 0, sizeof a);
    esp_netif_tcpip_exec(collect, &a);
    int n = 0;
    for (int i = 0; i < a.n; i++) {
        const slot_t *s = NULL;
        for (int k = 0; k < NET_SLOTS; k++) if (st->slot[k].netif == a.list[i].own && !st->slot[k].gone) s = &st->slot[k];
        if (s && (s->refused || lwip_ntohl(s->ip.ip.addr) != a.list[i].ip)) continue;
        if (s && !strcmp(s->name, "wifi")) strlcpy(a.list[i].what, "the Wi-Fi uplink", sizeof a.list[i].what);
        else if (s) snprintf(a.list[i].what, sizeof a.list[i].what, "the uplink %.36s", s->label);
        a.list[n++] = a.list[i];
    }
    memset(&a.list[n], 0, (size_t)(NET_SUBNETS - n) * sizeof a.list[0]);
    net_lock();
    bool changed = n != st->n_subnets || memcmp(a.list, st->subnets, sizeof a.list);
    if (changed) { memcpy(st->subnets, a.list, sizeof a.list); st->n_subnets = n; }
    net_unlock();
    if (changed) net_post(NET_MSG_LOOK, 0, 0);      // a network may have to step aside, or may come back
}

// ---------------------------------------------------------------- checks

static void checked(slot_t *s, bool ok, int64_t now) {
    int k = (int)(s - st->slot);
    int8_t before = s->link.internet;
    bool gateway = net_echo_ms(k * NET_ECHO_SLOT) >= 0 && s->fault != SEGAP_FAULT_GATEWAY, in_use = k == current || st->taken.up[s->place].own;
    net_lock();
    net_link_result(&s->link, &st->taken.probe, ok, now);
    net_round_next(&s->round, &s->link, &st->taken.probe, in_use, now);
    if (gateway || !ok) s->gateway = gateway;
    net_unlock();
    if (before != s->link.internet) {
        bool on = s->link.internet == 1;
        if (!on) s->lost = true;
        segap_log(on ? ESP_LOG_INFO : ESP_LOG_WARN, SEGAP_LOG_NET, "uplink %s %s the %s", s->name, on ? "reaches" : "doesn't reach", st->taken.up[s->place].gateway_check ? "router" : "internet");
    }
    // the first doubt about the one in use: ask the others now, so that the next one is known to work
    if (k == current && !ok && s->link.bad == 1) for (int i = 0; i < NET_SLOTS; i++) if (i != k && !st->slot[i].round.stage && st->slot[i].round.next > now) st->slot[i].round.next = now;
}

// Other settings, or another uplink in use: who is asked more often now doesn't wait for a round that was planned for later.
static void rounds_again(int64_t now) {
    for (int k = 0; k < NET_SLOTS; k++) {
        slot_t *s = &st->slot[k];
        if (!s->link.up || s->round.stage) continue;
        net_round_t r = s->round;
        net_round_next(&r, &s->link, &st->taken.probe, k == current || st->taken.up[s->place].own, now);
        if (r.next < s->round.next) s->round.next = r.next;
    }
}

// Returns when to come back
static int64_t probe_step(slot_t *s, int64_t now) {
    if (!s->link.up) return INT64_MAX;
    int first = (int)(s - st->slot) * NET_ECHO_SLOT;
    bool gateway_check = st->taken.up[s->place].gateway_check;
    int rtt = -1;
    for (int i = gateway_check ? 0 : 1; i < NET_ECHO_SLOT && rtt < 0; i++) rtt = net_echo_ms(first + i);
    if (s->fault == SEGAP_FAULT_GATEWAY || (s->fault == SEGAP_FAULT_INTERNET && !gateway_check)) rtt = -1;
    net_round_do_t what = net_round_step(&s->round, rtt >= 0, now);
    switch (what) {
    case NET_ROUND_FIRST:
        for (int i = 1; i < NET_ECHO_SLOT; i++) net_echo_forget(first + i);
        net_echo_send(first, s->netif, s->ip.gw.addr);
        if (!gateway_check) net_echo_send(first + 1, s->netif, st->taken.host[0]);
        break;
    case NET_ROUND_SECOND:
        net_echo_send(first + 2, s->netif, gateway_check ? s->ip.gw.addr : st->taken.host[1]);
        break;
    case NET_ROUND_GOOD:
        s->rtt = (uint16_t)rtt;
        /* fall through */
    case NET_ROUND_BAD:
        checked(s, what == NET_ROUND_GOOD, now);
        break;
    case NET_ROUND_WAIT: break;
    }
    return net_round_wake(&s->round);
}

// ---------------------------------------------------------------- route and DNS

static bool dns_get(esp_netif_t *n, esp_netif_dns_type_t t, uint32_t *ip) {
    esp_netif_dns_info_t d = { 0 };
    bool ok = esp_netif_get_dns_info(n, t, &d) == ESP_OK && d.ip.type == ESP_IPADDR_TYPE_V4;
    *ip = ok ? d.ip.u_addr.ip4.addr : 0;
    return *ip != 0;
}

static void dns_default(esp_netif_t *n, esp_netif_dns_type_t t, uint32_t ip) {
    uint32_t had;
    if (dns_get(n, t, &had)) return;
    esp_netif_dns_info_t d = { .ip = { .type = ESP_IPADDR_TYPE_V4, .u_addr.ip4.addr = lwip_htonl(ip) } };
    esp_netif_set_dns_info(n, t, &d);
}

static void route_to(esp_netif_t *n) {
    if (n) {
        dns_default(n, ESP_NETIF_DNS_MAIN, public_dns[0]);      // the network named none
        dns_default(n, ESP_NETIF_DNS_FALLBACK, public_dns[1]);
    }
    if (n || nothing) esp_netif_set_default_netif(n ? n : nothing);     // takes the DNS servers along
}

// esp_netif clears the DNS servers in use whenever any interface starts its DHCP client: put them back.
static void route_check(esp_netif_t *n) {
    uint32_t want = 0, have = 0, second = 0;
    if (n && dns_get(n, ESP_NETIF_DNS_MAIN, &want)) {
        dns_get(NULL, ESP_NETIF_DNS_MAIN, &have);
        if (have != want) route_to(n);
        dns_get(n, ESP_NETIF_DNS_BACKUP, &second);
        if (!second) dns_get(n, ESP_NETIF_DNS_FALLBACK, &second);
    } else if (n) route_to(n);
    net_lock();
    dns[0].addr = want;
    dns[1].addr = second;
    net_unlock();
}

// ---------------------------------------------------------------- choosing

static void forward_to(const int at[], int n) {
    static net_fwd_up_t told[SEGAP_UPLINKS];
    static int n_told, current_told = -1;
    net_fwd_up_t list[SEGAP_UPLINKS];
    int k = 0, cur = -1;
    memset(list, 0, sizeof list);
    for (int i = 0; i < n; i++) if (at[i] >= 0 && st->slot[at[i]].link.up) {
        const slot_t *s = &st->slot[at[i]];
        if (at[i] == current) cur = k;
        strlcpy(list[k].name, s->name, sizeof list[k].name);
        list[k].netif = s->netif;
        list[k++].internet = s->link.internet == 1;
    }
    if (k == n_told && cur == current_told && !memcmp(list, told, sizeof list)) return;
    memcpy(told, list, sizeof list);
    n_told = k;
    current_told = cur;
    net_fwd_uplinks(list, k, cur);
}

static segap_up_state_t state_of(int k) {
    const slot_t *s = &st->slot[k];
    return s->refused ? SEGAP_UP_REFUSED : !s->link.up ? SEGAP_UP_DOWN : s->link.internet < 0 ? SEGAP_UP_CHECKING : !s->link.internet ? SEGAP_UP_FAILED
        : k == current ? SEGAP_UP_ACTIVE : SEGAP_UP_STANDBY;
}

static esp_netif_t *choose(bool new_address, int64_t now) {
    net_link_t l[SEGAP_UPLINKS];
    int at[SEGAP_UPLINKS], n = st->taken.n_up;
    net_choice_t c = { .current = -1, .pinned = -1, .changed = changed_at, .failback_s = st->taken.failback_s };
    memset(l, 0, sizeof l);
    memset(at, -1, sizeof at);
    net_lock();
    int before = current;
    c.settle = now < st->settle_until;
    for (int k = 0; k < NET_SLOTS; k++) {
        const slot_t *s = &st->slot[k];
        if (!s->netif || s->place == NOWHERE) continue;
        at[s->place] = k;
        l[s->place] = s->link;
        if (k == before) c.current = s->place;
        if (st->pin[0] && !strcmp(st->pin, s->name)) c.pinned = s->place;
    }
    int pick = net_pick_uplink(l, n, &c, now);
    current = pick < 0 ? -1 : at[pick];
    int k = current;
    bool on = k >= 0 && good(&st->slot[k]), was = online, changed = k != before;
    online = on;
    if (on && !was) online_at = now;
    if (!on && was) offline_at = now;
    if (changed) changed_at = now;
    c.current = pick;
    c.changed = changed_at;
    for (int i = 0; i < n; i++) if (at[i] >= 0) {
        slot_t *s = &st->slot[at[i]];
        int64_t back = net_back_in(l, n, &c, i, now);
        s->back_at = back ? now + back : 0;
    }
    for (int i = 0; i < NET_SLOTS; i++) {
        slot_t *s = &st->slot[i];
        segap_up_state_t state = state_of(i);
        if (s->state != state) { s->state = state; s->state_at = now; }
    }
    esp_netif_t *netif = k < 0 ? NULL : st->slot[k].netif;
    net_unlock();
    forward_to(at, n);
    // A failed one's connections end once there is another way for them; until then it may come back in time
    for (int i = 0; i < NET_SLOTS; i++) {
        slot_t *s = &st->slot[i];
        if (!s->lost || (!good(s) && !(on && i != k))) continue;
        if (!good(s)) net_fwd_lost(s->netif);
        s->lost = false;
    }
    const char *name = k < 0 ? NULL : st->slot[k].name;
    if (changed || (k >= 0 && new_address)) {
        route_to(netif);
        segap_log(ESP_LOG_INFO, SEGAP_LOG_NET, k < 0 ? "no uplink" : "traffic goes over %s", name);
        if (k >= 0) segap_emit(SEGAP_EVENT_UPLINK_CHANGED, name, 0, true);
    }
    if (on != was) segap_emit(on ? SEGAP_EVENT_ONLINE : SEGAP_EVENT_OFFLINE, name, 0, true);
    if (changed || on != was) net_post(NET_MSG_LOOK, 0, 0);
    return netif;
}

// ---------------------------------------------------------------- the task

static void bytes_step(void) {
    for (int k = 0; k < NET_SLOTS; k++) {
        slot_t *s = &st->slot[k];
        if (!s->netif || s->gone) continue;
        uint32_t rx, tx;
        net_count_start(s->netif);
        net_count_get(s->netif, &rx, &tx);
        net_lock();
        if (s->device[0]) { s->rx += rx - s->rx_seen; s->tx += tx - s->tx_seen; }
        s->rx_seen = rx;
        s->tx_seen = tx;
        net_unlock();
    }
}

static bool order_take(void) {
    static uint32_t plans = UINT32_MAX;
    net_lock();
    bool other = plans != st->plans;
    if (other) { st->taken = st->order; plans = st->plans; }
    for (int k = 0; k < NET_SLOTS; k++) {
        slot_t *s = &st->slot[k];
        int place = s->netif && !s->gone ? place_of(&st->taken, s->name) : -1;
        s->place = place < 0 ? NOWHERE : (uint8_t)place;
    }
    net_unlock();
    return other;
}

// Posted into lwIP's task once a second: when it hangs, its own name is the one that is noted down.
// lwIP's task is late only while a call waits for it: else a hanging sg_check, which asks it, would be reported as lwIP.
static int lwip_watch;
static atomic_bool lwip_asked;
static void lwip_answer(void *arg) {
    segap_busy(lwip_watch, UINT32_MAX);
    atomic_store(&lwip_asked, false);
}
static void lwip_ask(void) {
    static bool full;
    if (atomic_load(&lwip_asked)) return;
    if (!full) segap_alive(lwip_watch);             // from here on its time runs, also while there is no room for the call
    atomic_store(&lwip_asked, true);
    full = tcpip_try_callback(lwip_answer, NULL) != ERR_OK;
    if (full) atomic_store(&lwip_asked, false);
}

// One look at everything; returns when the next one is due.
static int64_t step(int64_t now) {
    static int64_t slow;
    int64_t next = now + 1000;
    unsigned ticket = atomic_load(&look_want);
    bool new_address = false;
    for (int k = 0; k < NET_SLOTS; k++) {
        slot_t *s = &st->slot[k];
        if (!slot_address(s, now)) continue;
        new_address |= k == current;
        if (strcmp(s->name, "wifi")) announce(s->netif);
    }
    bool again = order_take();
    addresses_step(now);
    for (int k = 0; k < NET_SLOTS; k++) {
        slot_t *s = &st->slot[k];
        bool was = s->link.up;
        net_lock();
        net_link_up(&s->link, s->netif && !s->gone && !s->fresh && s->usable && s->place != NOWHERE && s->ip.ip.addr && !s->refused && s->fault != SEGAP_FAULT_LINK);
        if (!s->link.up) s->round = (net_round_t){ 0 };
        net_unlock();
        if (was && !s->link.up) { net_fwd_lost(s->netif); s->lost = false; }
        int64_t t = probe_step(s, now);
        if (t < next) next = t;
    }
    int before = current;
    esp_netif_t *n = choose(new_address, now);
    if (again || current != before) { rounds_again(now); next = now; }
    if (now >= slow || new_address || current != before || ticket != atomic_load(&look_done)) {
        slow = now + 1000;
        lwip_ask();
        subnets_step();
        route_check(n);
        bytes_step();
        net_clock_tick(n != NULL);
        net_ports_tick(now);
    }
    atomic_store(&look_done, ticket);
    int64_t t = net_map_step(now);
    return t < next ? t : next;
}

static void check_task(void *arg) {
    int watch = segap_watch_add("sg_check", SEGAP_WATCH_S);
    lwip_watch = segap_watch_add("lwIP", SEGAP_WATCH_S - 5);        // earlier than sg_check, which would wait for it
    for (;;) {
        segap_alive(watch);
        int64_t wait = step(net_ms()) - net_ms();
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(wait < 10 ? 10 : wait));
    }
}

esp_err_t net_uplink_init(void) {
    st = heap_caps_calloc(1, sizeof *st, MALLOC_CAP_SPIRAM);
    if (!st) return ESP_ERR_NO_MEM;
    order_default(&st->order);
    static const char *const first[] = { "usb", "wifi", "eth" };     // until the configuration says something else
    for (size_t i = 0; i < sizeof first / sizeof *first; i++) order_add(&st->order, first[i]);
    offline_at = net_ms();
    st->settle_until = SETTLE_MS;
    return ESP_OK;
}

esp_err_t net_uplink_start(esp_netif_t *none) {
    nothing = none;
    route_to(NULL);     // from now on esp_netif leaves the default route to us
    // 6 KB: the log's line buffer alone takes 400 bytes, printf more
    return xTaskCreateWithCaps(check_task, "sg_check", 6144, NULL, 5, &task, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}
