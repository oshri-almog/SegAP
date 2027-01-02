// The hotspot: one network on the radio's access point, and its devices. Addresses and DHCP are in lan.c. In sg_net.
#include <stdio.h>
#include <string.h>
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_netif.h"
#include "esp_random.h"
#include "esp_wifi.h"
#include "esp_wifi_ap_get_sta_list.h"
#include "esp_wifi_netif.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lwip/def.h"
#include "ap_int.h"

static volatile int8_t net_ap_forced = -1;  // segap_net_hotspot_set: 1 on, 0 off, -1 not used

typedef struct {
    bool enabled, band5, hidden;
    uint8_t channel, width, max_clients, tx_dbm, security;
    char ssid[33], password[65];
} air_t;                                // all zero but for what is set: compared byte by byte

static esp_netif_t *netif;
static wifi_netif_driver_t driver;
static segap_plan_t *plan;              // our copy of the one in force
static int seg = -1;                    // its network on "radio0"
static air_t air;
static net_lan_cfg_t lan;
static uint8_t mac[6];
static bool on, started;                // on: on the air; started: the interface was started
enum { AIR = 1, ADDRESSES = 2 };        // new settings for the radio: every device is thrown out; devices need a new address
static unsigned todo;                   // what isn't in force yet
static int64_t retry_at, look_at;
static net_lan_clash_t clash;
static char fail_text[120];
static uint32_t auto_scan;              // the scan that finds the quietest channel
static uint8_t picked, radio_channel;   // the channel asked for; the one the radio is on, 0 = unknown
static bool fixed_new;                  // other fixed addresses: devices with the wrong one have to ask again

// Shown to others: under net_lock
static segap_hotspot_t shown;
static EXT_RAM_BSS_ATTR segap_client_t clients[SEGAP_CLIENTS];
static int64_t since[SEGAP_CLIENTS];
static int n_clients;

static bool safe(void) { return !segap_safe_allows("hotspot"); }

void segap_net_hotspot(segap_hotspot_t *out) {
    net_lock();
    *out = shown;
    net_unlock();
}

size_t segap_net_clients(segap_client_t *out, size_t max) {
    int64_t now = net_ms();
    net_lock();
    size_t n = (size_t)n_clients < max ? (size_t)n_clients : max;
    for (size_t i = 0; i < n; i++) { out[i] = clients[i]; out[i].connected_s = (uint32_t)((now - since[i]) / 1000); }
    net_unlock();
    return n + net_ports_clients(out + n, max - n);
}

void net_client_bytes(segap_client_t *list, size_t n) {
    enum { MAX = 64 };
    net_count_t *c = n ? heap_caps_malloc(MAX * sizeof *c, MALLOC_CAP_SPIRAM) : NULL;
    int k = c ? net_fwd_counts(c, MAX) : 0;
    for (size_t i = 0; i < n; i++) for (int j = 0; j < k; j++) if (!memcmp(c[j].mac, list[i].mac, 6)) { list[i].rx += c[j].rx; list[i].tx += c[j].tx; }
    free(c);
}

int net_ap_clients(void) { return n_clients; }
uint8_t net_ap_dbm(void) { return air.tx_dbm; }
bool net_ap_band5(void) { return air.band5 && net_radio_band5() && !net_radio_only24(); }
void net_ap_bands(void) { if (air.band5 || net_band5(radio_channel)) { todo |= AIR; retry_at = 0; } }

uint8_t net_ap_channel_now(void) {
    net_lock();
    uint8_t c = shown.channel;
    net_unlock();
    return c;
}

void net_ap_channel(uint8_t channel) {
    bool uplink = net_sta_channel() != 0;
    if (radio_channel && channel && channel != radio_channel && (on || uplink))
        segap_log(ESP_LOG_INFO, SEGAP_LOG_NET, "Wi-Fi: the radio moved from channel %u to %u%s%s", radio_channel, channel, uplink ? ", the uplink's" : "",
            on && n_clients ? ": the hotspot's devices have to follow" : "");
    radio_channel = channel;
    net_lock();
    shown.channel = on ? channel : 0;
    net_unlock();
}

bool net_ap_settled(bool *ok) {
    *ok = shown.state == SEGAP_AP_RUNNING || (shown.state == SEGAP_AP_STOPPED && !clash.at);
    return shown.state != SEGAP_AP_STARTING;
}

static void show(segap_ap_state_t state, const char *reason) {
    net_lock();
    bool changed = shown.state != state || strcmp(shown.reason, reason);
    shown.state = state;
    if (changed) strlcpy(shown.reason, reason, sizeof shown.reason);
    shown.shared = on && net_sta_channel();
    shown.clients = (uint8_t)n_clients;
    if (!on) shown.channel = 0;
    net_unlock();
    if (!changed || state == SEGAP_AP_STARTING) return;
    static const char *const words[] = { "stopped", "starting", "running", "failed" };
    char where[64] = "";
    if (state == SEGAP_AP_RUNNING) snprintf(where, sizeof where, ", \"%s\" on channel %u", air.ssid, radio_channel);
    segap_log(state == SEGAP_AP_FAILED ? ESP_LOG_ERROR : ESP_LOG_INFO, SEGAP_LOG_NET, "hotspot %s%s%s%s", words[state], where, *reason ? ": " : "", reason);
    segap_emit(SEGAP_EVENT_HOTSPOT, words[state], 0, true);
}

// ---------------------------------------------------------------- the radio's side

static uint8_t pick_channel(void) {
    uint8_t sta = net_sta_channel(), may[NET_CHANNELS], boards[NET_BOARDS];
    if (sta) return sta;
    bool band5 = net_ap_band5();
    if (air.channel && air.band5 == band5) return air.channel;
    static net_channel_t t[NET_CHANNELS];       // only in sg_net
    size_t n = net_air(t, NULL), n_may = segap_net_channels(band5, may, sizeof may), n_boards = band5 ? 0 : net_board_channels(boards);
    uint8_t c = net_auto_channel(t, n, band5, air.width == 40, may, n_may, boards, n_boards);
    return c ? c : band5 ? 36 : 6;
}

static bool width_write(bool wide) {        // 40 MHz exists only without 802.11ax
    const uint8_t b = WIFI_PROTOCOL_11B, g = WIFI_PROTOCOL_11G, n = WIFI_PROTOCOL_11N, ax = wide ? 0 : WIFI_PROTOCOL_11AX;
    const wifi_bandwidth_t width = wide ? WIFI_BW_HT40 : WIFI_BW_HT20;
    if (!net_radio_band5()) return net_rpc("hotspot's protocol", esp_wifi_set_protocol(WIFI_IF_AP, b | g | n | ax))
        && net_rpc("hotspot's width", esp_wifi_set_bandwidth(WIFI_IF_AP, width));
    // A radio with both bands refuses these two
    wifi_protocols_t p = { .ghz_2g = b | g | n | ax, .ghz_5g = WIFI_PROTOCOL_11A | n | (wide ? 0 : WIFI_PROTOCOL_11AC) | ax };
    wifi_bandwidths_t w = { .ghz_2g = width, .ghz_5g = width };
    return net_rpc("hotspot's protocols", esp_wifi_set_protocols(WIFI_IF_AP, &p)) && net_rpc("hotspot's widths", esp_wifi_set_bandwidths(WIFI_IF_AP, &w));
}

// The settings on the radio. real false: a hidden name nobody can join
static bool air_write(bool real) {
    wifi_config_t w = { 0 };
    w.ap.beacon_interval = 100;
    w.ap.pairwise_cipher = WIFI_CIPHER_TYPE_CCMP;
    w.ap.pmf_cfg.capable = true;
    w.ap.authmode = WIFI_AUTH_WPA2_PSK;
    if (real) {
        w.ap.ssid_len = (uint8_t)strlen(air.ssid);
        memcpy(w.ap.ssid, air.ssid, w.ap.ssid_len);
        memcpy(w.ap.password, air.password, strnlen(air.password, 63));
        w.ap.channel = picked = pick_channel();
        w.ap.ssid_hidden = air.hidden;
        w.ap.max_connection = air.max_clients;
        if (air.security) {
            w.ap.authmode = air.security == 2 ? WIFI_AUTH_WPA3_PSK : WIFI_AUTH_WPA2_WPA3_PSK;
            w.ap.sae_pwe_h2e = WPA3_SAE_PWE_BOTH;
            w.ap.pmf_cfg.required = air.security == 2;
        }
        width_write(air.width == 40);
    } else {
        w.ap.ssid_len = (uint8_t)snprintf((char *)w.ap.ssid, sizeof w.ap.ssid, "off");
        snprintf((char *)w.ap.password, sizeof w.ap.password, "%08lx%08lx", (unsigned long)esp_random(), (unsigned long)esp_random());
        w.ap.ssid_hidden = 1;
        w.ap.max_connection = 1;
        w.ap.channel = 1;
    }
    bool ok = net_rpc("hotspot's settings", esp_wifi_set_config(WIFI_IF_AP, &w));
    memset(&w, 0, sizeof w);
    return ok;
}

void net_ap_radio(const uint8_t m[6]) { memcpy(mac, m, 6); }
void net_ap_first(void) { if (!air.enabled || safe() || !air_write(true)) air_write(false); }

void net_ap_power(uint8_t dbm) {
    static int set = -1;
    if (dbm != set) net_rpc("transmit power", esp_wifi_set_max_tx_power((int8_t)((dbm ? dbm : 20) * 4)));      // in quarter dBm
    set = dbm;
}

// ---------------------------------------------------------------- addresses

static esp_err_t addresses_up(void) {
    if (!started) esp_netif_set_mac(netif, mac);
    esp_err_t e = net_lan_up(netif, plan, seg);
    if (e == ESP_OK && !started) e = esp_wifi_register_if_rxcb(driver, esp_netif_receive, netif);
    started = true;
    if (e == ESP_OK) net_fwd_lan("radio0", plan->net[plan->seg[seg].net].id, netif);
    return e;
}

static void addresses_down(void) {
    if (!started) return;
    net_fwd_lan("radio0", "", NULL);
    net_lan_down(netif);
    started = false;
}

// ---------------------------------------------------------------- devices

static bool is_blocked(const uint8_t m[6]) {
    for (int i = 0; plan && i < plan->n_blocked; i++) if (!memcmp(plan->blocked[i], m, 6)) return true;
    return false;
}

static int client_at(const uint8_t m[6]) {
    for (int i = 0; i < n_clients; i++) if (!memcmp(clients[i].mac, m, 6)) return i;
    return -1;
}

static void log_device(const uint8_t m[6], const char *text) {
    char name[33];
    net_client_name(m, name);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_NET, "hotspot: %s%s%02x:%02x:%02x:%02x:%02x:%02x%s %s", name, *name ? " (" : "", m[0], m[1], m[2], m[3], m[4], m[5], *name ? ")" : "", text);
}

// Said one by one: who loses the hotspot again and again, and why, can't be seen otherwise.
void net_ap_device(const uint8_t m[6], bool came, int reason) {
    look_at = 0;
    if (is_blocked(m)) return;              // it tries for ever
    int i = client_at(m);
    int64_t now = net_ms();
    if (came) {
        if (i >= 0 && now - since[i] < 3000) return;        // the list named it before this event came
        log_device(m, i < 0 ? "joined" : "joined again");
        net_lock();
        if (i < 0 && n_clients < SEGAP_CLIENTS) {           // the list fills in the rest
            i = n_clients++;
            memset(&clients[i], 0, sizeof clients[i]);
            memcpy(clients[i].mac, m, 6);
            strcpy(clients[i].on, "radio0");
            strlcpy(clients[i].net_id, shown.group_id, sizeof clients[i].net_id);
        }
        if (i >= 0) since[i] = now;
        net_unlock();
        return;
    }
    char text[120], after[48] = "";
    const char *why = net_leave_reason(reason);
    if (i >= 0) snprintf(after, sizeof after, " after %lld s, signal %d dBm", (long long)(now - since[i]) / 1000, clients[i].rssi);
    snprintf(text, sizeof text, "left%s: reason %d%s%s%s", after, reason, *why ? " (" : "", why, *why ? ")" : "");
    log_device(m, text);
    if (i < 0) return;
    net_lock();
    n_clients--;
    memmove(&clients[i], &clients[i + 1], (size_t)(n_clients - i) * sizeof clients[0]);
    memmove(&since[i], &since[i + 1], (size_t)(n_clients - i) * sizeof since[0]);
    net_unlock();
}

static void throw_out(const uint8_t m[6], const char *what) {
    uint16_t aid = 0;
    if (net_rpc(what, esp_wifi_ap_get_sta_aid(m, &aid)) && aid) net_rpc(what, esp_wifi_deauth_sta(aid));
}

static void find_ip(segap_client_t *k) {
    esp_netif_pair_mac_ip_t p = { 0 };
    memcpy(p.mac, k->mac, 6);
    if (esp_netif_dhcps_get_clients_by_mac(netif, 1, &p) != ESP_OK || !p.ip.addr) esp_netif_arp_get_client_by_mac(netif, &p);
    k->ip = p.ip;       // a device that kept its address over our restart is known by its ARP entry only
}

// Also asked regularly: ESP-Hosted reports no devices whose MAC starts with 00, and its events may be lost.
static void clients_step(int64_t now) {
    if (now < look_at) return;
    look_at = now + 5000;
    static wifi_sta_list_t list;
    memset(&list, 0, sizeof list);
    if (!net_rpc("hotspot's devices", esp_wifi_ap_get_sta_list(&list))) return;
    static EXT_RAM_BSS_ATTR segap_client_t next[SEGAP_CLIENTS];
    static int64_t next_since[SEGAP_CLIENTS];
    memset(next, 0, sizeof next);
    int n = 0;
    for (int i = 0; i < list.num && i < ESP_WIFI_MAX_CONN_NUM && n < SEGAP_CLIENTS; i++) {
        const wifi_sta_info_t *d = &list.sta[i];
        if (is_blocked(d->mac)) {
            if (client_at(d->mac) >= 0) log_device(d->mac, "is blocked now: sent away");
            throw_out(d->mac, "blocked device");
            continue;
        }
        segap_client_t *k = &next[n];
        memcpy(k->mac, d->mac, 6);
        strcpy(k->on, "radio0");
        strlcpy(k->net_id, shown.group_id, sizeof k->net_id);
        k->rssi = (int8_t)d->rssi;
        find_ip(k);
        net_client_name(k->mac, k->hostname);
        int had = client_at(k->mac);
        next_since[n++] = had < 0 ? now : since[had];
        if (had < 0) log_device(k->mac, "joined");
        if (fixed_new && net_lan_wrong(k)) { log_device(k->mac, "is sent away once: it gets another IP address now"); throw_out(k->mac, "new address"); }
    }
    for (int i = 0; i < n_clients; i++) {
        bool there = is_blocked(clients[i].mac);
        for (int j = 0; j < n && !there; j++) there = !memcmp(next[j].mac, clients[i].mac, 6);
        if (there) continue;
        if (now - since[i] >= 3000) log_device(clients[i].mac, "is gone: the radio gave no reason");
        else if (n < SEGAP_CLIENTS) { next[n] = clients[i]; next_since[n++] = since[i]; }      // joined while the list was on its way
    }
    fixed_new = false;
    net_client_bytes(next, (size_t)n);
    net_lock();
    memcpy(clients, next, sizeof clients);
    memcpy(since, next_since, (size_t)n * sizeof *since);
    n_clients = n;
    net_unlock();
}

static void clients_gone(void) {
    net_lock();
    n_clients = 0;
    net_unlock();
}

// ---------------------------------------------------------------- on and off

static bool same_networks(const segap_plan_t *a, const segap_plan_t *b) {
    return a->n_net == b->n_net && a->n_seg == b->n_seg && a->security == b->security && !memcmp(a->net, b->net, sizeof a->net) && !memcmp(a->seg, b->seg, sizeof a->seg);
}

void net_ap_plan(const segap_plan_t *p) {
    segap_plan_t *n = net_plan_copy(p);
    if (!n) { segap_log(ESP_LOG_ERROR, SEGAP_LOG_NET, "no memory for the new configuration: the hotspot stays as it is"); return; }
    int at = segap_plan_seg_by_name(n, "radio0");
    air_t a;
    memset(&a, 0, sizeof a);
    if (at >= 0) {
        const segap_plan_seg_t *s = &n->seg[at];
        a.enabled = s->ssid[0] != 0;
        a.band5 = s->band5;
        a.hidden = s->hidden;
        a.channel = s->channel;
        a.width = s->width;
        a.max_clients = s->max_clients ? s->max_clients : 10;
        a.tx_dbm = s->tx_dbm;
        a.security = n->security;
        strlcpy(a.ssid, s->ssid, sizeof a.ssid);
        strlcpy(a.password, n->net[s->net].password, sizeof a.password);
    }
    const net_lan_cfg_t l = net_lan_cfg(n, at);
    const char *id = at < 0 ? "" : n->net[n->seg[at].net].id;
    uint8_t dbm = air.tx_dbm;
    air.tx_dbm = a.tx_dbm;              // takes effect without throwing anybody out
    if (memcmp(&a, &air, sizeof a)) todo |= AIR;
    if (memcmp(&l, &lan, sizeof l) || strcmp(shown.group_id, id)) todo |= ADDRESSES;
    if (plan && (plan->n_fixed != n->n_fixed || memcmp(plan->fixed, n->fixed, sizeof n->fixed))) { fixed_new = true; look_at = 0; }
    if (!plan || todo || dbm != a.tx_dbm || (strcmp(plan->rev, n->rev) && !same_networks(plan, n))) { net_ap_forced = -1; retry_at = clash.at = 0; }
    segap_plan_free(plan);
    plan = n;
    seg = at;
    air = a;
    lan = l;
    net_lan_fixed(n);
    net_lock();
    strlcpy(shown.ssid, a.ssid, sizeof shown.ssid);
    strlcpy(shown.group_id, id, sizeof shown.group_id);
    strlcpy(shown.profile_id, n->profile_id, sizeof shown.profile_id);
    shown.ip.addr = lwip_htonl(l.ip);
    shown.mask.addr = lwip_htonl(l.mask);
    net_unlock();
}

static bool switch_on(void) {
    esp_err_t e = !on || (todo & ADDRESSES) ? addresses_up() : ESP_OK;
    if (e != ESP_OK) {
        snprintf(fail_text, sizeof fail_text, "The hotspot's addresses don't work (%s)", esp_err_to_name(e));
        return false;
    }
    bool ok = on || net_rpc("hotspot on", esp_wifi_set_mode(WIFI_MODE_APSTA));
    if (ok && (!on || (todo & AIR))) ok = air_write(true);
    if (!ok) { strlcpy(fail_text, "The radio refused the hotspot's settings", sizeof fail_text); return false; }
    if (on && (todo & ADDRESSES)) net_rpc("new addresses", esp_wifi_deauth_sta(0));      // all: they come back and ask for one
    if (!on && !net_sta_channel()) radio_channel = 0;       // where it was while nobody used it says nothing
    on = true;
    todo = 0;
    look_at = 0;
    net_ap_channel(picked);
    return true;
}

static void switch_off(void) {
    net_rpc("hotspot off", esp_wifi_set_mode(WIFI_MODE_STA));
    on = false;
    addresses_down();
    clients_gone();
}

void net_ap_lost(void) {
    on = false;
    radio_channel = 0;
    addresses_down();
    clients_gone();
}

static bool wait_for_scan(void) {       // for the quietest channel: once, before the first start
    if ((air.channel && air.band5 == net_ap_band5()) || net_sta_channel() || auto_scan == UINT32_MAX) return false;
    if (!auto_scan) auto_scan = net_scan_ask();
    if (!net_scan_done(auto_scan, NULL)) return true;
    auto_scan = UINT32_MAX;
    return false;
}

static const char *note(void) {         // it runs, but not as it is set
    static char text[120];
    if (!air.band5 || net_band5(radio_channel)) return "";
    if (!net_radio_band5()) return "This device's radio has 2.4 GHz only: the hotspot runs there. Choose 2.4 GHz in the profile";
    if (net_radio_only24()) return "The hotspot is on 2.4 GHz: ESP-NOW needs it";
    snprintf(text, sizeof text, "The hotspot is on 2.4 GHz, channel %u: it has to share the channel of the Wi-Fi uplink", radio_channel);
    return text;
}

void net_ap_step(int64_t now, segap_radio_state_t radio, const char *radio_why) {
    if (!plan) { show(SEGAP_AP_STARTING, ""); return; }
    net_ap_in_t in = { .enabled = air.enabled && !safe(), .was_on = on, .forced = net_ap_forced, .fallback = plan->fallback,
                       .clash = net_lan_clash(&clash, plan, seg, netif, now), .clients = n_clients };
    net_uplink_times(&in.offline_ms, &in.online_ms);
    const char *why;
    bool want = net_hotspot_wanted(&in, &why);
    if (safe()) why = "Off in safe mode";
    else if (!air.enabled && plan->n_net) why = "No network that is switched on uses this device's own radio";
    if (radio != SEGAP_RADIO_UP) {
        if (want && radio == SEGAP_RADIO_STARTING) show(SEGAP_AP_STARTING, "The radio is starting");
        else if (want && radio == SEGAP_RADIO_FAILED) show(SEGAP_AP_FAILED, radio_why);
        else show(SEGAP_AP_STOPPED, want ? radio_why : why ? why : clash.text);
        return;
    }
    net_ap_power(air.tx_dbm);
    if (!want) {
        if (on) switch_off();
        show(SEGAP_AP_STOPPED, why ? why : clash.text);
        return;
    }
    if (on && net_lan_dns_stale(netif, n_clients)) todo |= ADDRESSES;
    if (!on || todo) {
        if (now < retry_at) return;
        show(SEGAP_AP_STARTING, "");
        if (!on && wait_for_scan()) return;
        if (!switch_on()) {
            if (on) switch_off(); else addresses_down();
            retry_at = now + 30000;
            show(SEGAP_AP_FAILED, fail_text);
            return;
        }
    }
    clients_step(now);
    show(SEGAP_AP_RUNNING, note());
}

// Stop and start mean every 2.4 GHz hotspot of this device: segap_usb looks at segap_net_hotspot_wanted() for those on boards.
esp_err_t segap_net_hotspot_set(bool want, uint32_t timeout_ms, segap_why_t *why) {
    segap_plan_t *p = segap_plan_get();
    bool own = p && segap_plan_seg_by_name(p, "radio0") >= 0, boards = false;
    for (int i = 0; p && i < p->n_seg; i++) boards |= p->seg[i].on == SEGAP_ON_BOARD_WIFI;
    segap_plan_free(p);
    segap_radio_state_t r = segap_net_radio(NULL, NULL);
    if (r == SEGAP_RADIO_NONE && !boards) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This device has no Wi-Fi radio");
    net_ap_forced = want;
    uint32_t ticket = net_poke(false);
    if (boards) segap_emit(SEGAP_EVENT_HOTSPOT, want ? "running" : "stopped", 0, true);
    if (boards && (!own || r == SEGAP_RADIO_NONE)) return ESP_OK;
    int64_t end = net_ms() + timeout_ms;
    segap_hotspot_t h;
    for (;;) {
        bool looked = net_poked(ticket);
        segap_net_hotspot(&h);
        if (looked && h.state != SEGAP_AP_STARTING) break;
        if (net_ms() >= end) return segap_fail(why, ESP_ERR_TIMEOUT, "The hotspot is still %s", want ? "starting" : "stopping");
        vTaskDelay(pdMS_TO_TICKS(50));
    }
    if (h.state == SEGAP_AP_FAILED || want != (h.state == SEGAP_AP_RUNNING)) return segap_fail(why, ESP_FAIL, "%s", h.reason);
    return ESP_OK;
}

bool segap_net_hotspot_wanted(void) { return net_ap_forced != 0 && !safe(); }

void net_ap_start(void) {
    esp_netif_config_t nc = ESP_NETIF_DEFAULT_WIFI_AP();
    netif = esp_netif_new(&nc);
    driver = esp_wifi_create_if_driver(WIFI_IF_AP);
    if (netif && driver) esp_netif_attach(netif, driver);
    if (netif) esp_netif_set_hostname(netif, segap_ident()->hostname);
    shown.state = SEGAP_AP_STARTING;
    net_lan_start();
}
