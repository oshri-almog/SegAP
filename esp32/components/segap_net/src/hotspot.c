// The hotspot: one network on the radio's access point, its addresses, DHCP, address translation and devices. In sg_net.
#include <stdio.h>
#include <string.h>
#include "dhcpserver/dhcpserver.h"
#include "esp_netif.h"
#include "esp_netif_net_stack.h"
#include "esp_random.h"
#include "esp_wifi.h"
#include "esp_wifi_ap_get_sta_list.h"
#include "esp_wifi_netif.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lwip/lwip_napt.h"
#include "mdns.h"
#include "ap_int.h"

static volatile int8_t net_ap_forced = -1;  // segap_net_hotspot_set: 1 on, 0 off, -1 not used

static esp_netif_t *netif;
static wifi_netif_driver_t driver;
static net_hotspot_cfg_t c;
static uint8_t mac[6];
static bool on, started;                // on: on the air; started: esp_netif_start was done
static unsigned todo;                   // NET_AP_...: what of c isn't in force yet
static int64_t retry_at, clash_at, look_at;
static char clash_text[120], fail_text[120];
static uint32_t auto_scan;              // the scan that finds the quietest channel
static net_filter_t filter;
static bool own_dns;                    // the board itself is the devices' DNS server (hotspot_dns.c)

// Shown to others: under net_lock
static segap_hotspot_t shown;
static segap_client_t clients[SEGAP_CLIENTS];
static int64_t since[SEGAP_CLIENTS];
static int n_clients;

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
    return n;
}

int net_ap_clients(void) { return n_clients; }

// Said one by one: who loses the hotspot again and again, and why, can't be seen otherwise.
void net_ap_device(const uint8_t m[6], bool came, int reason) {
    char name[33], text[40] = "";
    net_client_name(m, name);
    if (!came) snprintf(text, sizeof text, " (reason %d)", reason);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_NET, "hotspot: %02x:%02x:%02x:%02x:%02x:%02x%s%s %s%s", m[0], m[1], m[2], m[3], m[4], m[5], *name ? " " : "", name, came ? "joined" : "left", text);
    look_at = 0;
}

void net_ap_channel(uint8_t channel) {
    if (on && shown.channel && channel && channel != shown.channel)
        segap_log(ESP_LOG_INFO, SEGAP_LOG_NET, "hotspot: the radio moved from channel %u to %u%s", shown.channel, channel, net_sta_channel() ? ", the Wi-Fi uplink's" : "");
    net_lock();
    shown.channel = on ? channel : 0;
    net_unlock();
}

bool net_ap_settled(bool *ok) {
    *ok = shown.state == SEGAP_AP_RUNNING || (shown.state == SEGAP_AP_STOPPED && !clash_at);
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
    segap_log(state == SEGAP_AP_FAILED ? ESP_LOG_ERROR : ESP_LOG_INFO, SEGAP_LOG_NET, "hotspot %s%s%s", words[state], *reason ? ": " : "", reason);
    segap_emit(SEGAP_EVENT_HOTSPOT, words[state], 0, true);
}

// ---------------------------------------------------------------- the radio's side

static uint8_t pick_channel(const net_hotspot_cfg_t *n) {
    uint8_t sta = net_sta_channel();
    if (sta || n->channel) return sta ? sta : n->channel;
    net_ap_t *list = net_room();
    return net_auto_channel(list, net_found(list, NET_FOUND_MAX));
}

bool net_ap_write(const net_hotspot_cfg_t *n) {
    wifi_config_t w = { 0 };
    w.ap.beacon_interval = 100;
    w.ap.pairwise_cipher = WIFI_CIPHER_TYPE_CCMP;
    w.ap.pmf_cfg.capable = true;
    w.ap.authmode = WIFI_AUTH_WPA2_PSK;
    if (n) {
        w.ap.ssid_len = (uint8_t)strlen(n->ssid);
        memcpy(w.ap.ssid, n->ssid, w.ap.ssid_len);
        memcpy(w.ap.password, n->password, strnlen(n->password, 63));
        w.ap.channel = pick_channel(n);
        w.ap.ssid_hidden = n->hidden;
        w.ap.max_connection = n->max_clients;
        if (n->security != NET_WPA2) {
            w.ap.authmode = n->security == NET_WPA3 ? WIFI_AUTH_WPA3_PSK : WIFI_AUTH_WPA2_WPA3_PSK;
            w.ap.sae_pwe_h2e = WPA3_SAE_PWE_BOTH;
            w.ap.pmf_cfg.required = n->security == NET_WPA3;
        }
        // 40 MHz exists only without 802.11ax
        uint8_t modes = WIFI_PROTOCOL_11B | WIFI_PROTOCOL_11G | WIFI_PROTOCOL_11N | (n->ht40 ? 0 : WIFI_PROTOCOL_11AX);
        net_rpc("hotspot's protocol", esp_wifi_set_protocol(WIFI_IF_AP, modes));
        net_rpc("hotspot's width", esp_wifi_set_bandwidth(WIFI_IF_AP, n->ht40 ? WIFI_BW_HT40 : WIFI_BW_HT20));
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

// ---------------------------------------------------------------- addresses

static esp_err_t napt_on(void *arg) {   // in lwIP's task. esp_netif_napt_enable() would switch it off on all other interfaces
    return ip_napt_enable_netif(arg, 1) ? ESP_OK : ESP_FAIL;
}

static esp_err_t napt_off(void *arg) { ip_napt_enable_netif(arg, 0); return ESP_OK; }

static esp_err_t dhcp_options(void) {
    uint32_t first = 0, last = 0;
    dhcps_lease_t range = { .enable = net_dhcp_range(c.ip, c.mask, c.dhcp_start, c.dhcp_end, &first, &last) };
    range.start_ip.addr = lwip_htonl(first);
    range.end_ip.addr = lwip_htonl(last);
    uint32_t lease = c.lease_min * 60 / DHCPS_LEASE_UNIT;
    uint8_t yes = 1;
    own_dns = net_hotspot_dns();
    esp_netif_dns_info_t d = { .ip = { .type = ESP_IPADDR_TYPE_V4, .u_addr.ip4.addr = lwip_htonl(own_dns ? c.ip : c.dns1) } };
    esp_err_t e = esp_netif_dhcps_option(netif, ESP_NETIF_OP_SET, ESP_NETIF_REQUESTED_IP_ADDRESS, &range, sizeof range);
    if (e == ESP_OK) e = esp_netif_dhcps_option(netif, ESP_NETIF_OP_SET, ESP_NETIF_IP_ADDRESS_LEASE_TIME, &lease, sizeof lease);
    if (e == ESP_OK) e = esp_netif_dhcps_option(netif, ESP_NETIF_OP_SET, ESP_NETIF_DOMAIN_NAME_SERVER, &yes, sizeof yes);
    if (e == ESP_OK) e = esp_netif_set_dns_info(netif, ESP_NETIF_DNS_MAIN, &d);
    if (c.dns2 && !own_dns) d.ip.u_addr.ip4.addr = lwip_htonl(c.dns2);      // none: the first again, since 0 can't be set
    if (e == ESP_OK) e = esp_netif_set_dns_info(netif, ESP_NETIF_DNS_BACKUP, &d);
    return e;
}

static void filter_step(bool force) {
    net_filter_t f = { .on = on, .hotspot_if = (uint8_t)esp_netif_get_netif_impl_index(netif), .ip = c.ip, .mask = c.mask, .internet = c.internet, .tailscale = c.tailscale };
    static segap_usb_board_t b[SEGAP_USB_BOARDS];       // only in sg_net
    size_t n = on ? segap_usb_boards(b, SEGAP_USB_BOARDS) : 0;
    for (size_t i = 0; i < n && f.n < NET_REACH_MAX; i++) {
        esp_netif_t *u = segap_usb_netif(b[i].serial);
        esp_netif_ip_info_t ip;
        if (!u || esp_netif_get_ip_info(u, &ip) != ESP_OK || !ip.ip.addr) continue;
        f.board[f.n].ip = lwip_ntohl(ip.ip.addr);
        f.board[f.n].mask = lwip_ntohl(ip.netmask.addr);
        for (int k = 0; k < c.n_reach; k++) f.board[f.n].allow |= b[i].link_id[0] && !strcmp(c.reach[k], b[i].link_id);
        f.n++;
    }
    if (!memcmp(&f, &filter, sizeof f) && !force) return;
    filter = f;
    net_filter_set(&f, (const uint8_t (*)[6])c.blocked, c.n_blocked);
}

static esp_err_t addresses_up(void) {
    esp_netif_ip_info_t ip = { .ip.addr = lwip_htonl(c.ip), .gw.addr = lwip_htonl(c.ip), .netmask.addr = lwip_htonl(c.mask) };
    esp_netif_dhcps_stop(netif);        // it only takes settings while stopped; its leases go with it
    esp_err_t e = esp_netif_set_ip_info(netif, &ip);
    if (e == ESP_OK && !started) {
        esp_netif_set_mac(netif, mac);
        esp_netif_action_start(netif, WIFI_EVENT, WIFI_EVENT_AP_START, NULL);
        e = esp_wifi_register_if_rxcb(driver, esp_netif_receive, netif);
        started = true;
    }
    if (e == ESP_OK) e = dhcp_options();
    if (e == ESP_OK) e = esp_netif_dhcps_start(netif);
    if (e == ESP_OK) e = esp_netif_tcpip_exec(napt_on, esp_netif_get_netif_impl(netif));
    // ESP-Hosted may swallow the event mDNS waits for
    if (e == ESP_OK) mdns_netif_action(netif, MDNS_EVENT_ENABLE_IP4 | MDNS_EVENT_ANNOUNCE_IP4);
    return e;
}

static void addresses_down(void) {
    if (!started) return;
    mdns_netif_action(netif, MDNS_EVENT_DISABLE_IP4);
    esp_netif_tcpip_exec(napt_off, esp_netif_get_netif_impl(netif));
    esp_netif_action_stop(netif, WIFI_EVENT, WIFI_EVENT_AP_STOP, NULL);
    started = false;
}

// ---------------------------------------------------------------- devices

static bool is_blocked(const uint8_t m[6]) {
    for (int i = 0; i < c.n_blocked; i++) if (!memcmp(c.blocked[i], m, 6)) return true;
    return false;
}

static void find_ip(segap_client_t *k) {
    esp_netif_pair_mac_ip_t p = { 0 };
    memcpy(p.mac, k->mac, 6);
    if (esp_netif_dhcps_get_clients_by_mac(netif, 1, &p) != ESP_OK || !p.ip.addr) esp_netif_arp_get_client_by_mac(netif, &p);
    k->ip = p.ip;       // a device that kept its address over our restart is known by its ARP entry only
}

// Also asked regularly: ESP-Hosted reports no devices whose MAC starts with 00.
static void clients_step(int64_t now) {
    if (now < look_at) return;
    look_at = now + 5000;
    static wifi_sta_list_t list;
    memset(&list, 0, sizeof list);
    if (!net_rpc("hotspot's devices", esp_wifi_ap_get_sta_list(&list))) return;
    static segap_client_t next[SEGAP_CLIENTS];
    static int64_t next_since[SEGAP_CLIENTS];
    memset(next, 0, sizeof next);
    int n = 0;
    for (int i = 0; i < list.num && i < ESP_WIFI_MAX_CONN_NUM && n < SEGAP_CLIENTS; i++) {
        const wifi_sta_info_t *d = &list.sta[i];
        if (is_blocked(d->mac)) {
            uint16_t aid = 0;
            if (net_rpc("blocked device", esp_wifi_ap_get_sta_aid(d->mac, &aid)) && aid) net_rpc("blocked device", esp_wifi_deauth_sta(aid));
            continue;
        }
        segap_client_t *k = &next[n];
        memcpy(k->mac, d->mac, 6);
        strcpy(k->on, "radio0");
        strlcpy(k->net_id, c.group_id, sizeof k->net_id);
        k->rssi = (int8_t)d->rssi;
        find_ip(k);
        net_client_name(k->mac, k->hostname);
        next_since[n] = now;
        for (int j = 0; j < n_clients; j++) if (!memcmp(clients[j].mac, k->mac, 6)) next_since[n] = since[j];
        n++;
    }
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

void net_ap_radio(const uint8_t m[6]) { memcpy(mac, m, 6); }

void net_ap_config(const net_hotspot_cfg_t *n) {
    todo |= net_ap_changes(&c, n);
    c = *n;
    retry_at = clash_at = 0;
    net_ap_forced = -1;
    net_lock();
    strlcpy(shown.ssid, c.ssid, sizeof shown.ssid);
    strlcpy(shown.group_id, c.group_id, sizeof shown.group_id);
    strlcpy(shown.profile_id, c.profile_id, sizeof shown.profile_id);
    shown.ip.addr = c.enabled ? lwip_htonl(c.ip) : 0;
    shown.mask.addr = c.enabled ? lwip_htonl(c.mask) : 0;
    net_unlock();
}

void net_ap_power(uint8_t dbm) {
    static int set = -1;
    if (dbm != set) net_rpc("transmit power", esp_wifi_set_max_tx_power((int8_t)((dbm ? dbm : 20) * 4)));      // in quarter dBm
    set = dbm;
}

static bool switch_on(void) {
    esp_err_t e = !on || (todo & NET_AP_ADDRESSES) ? addresses_up() : ESP_OK;
    if (e != ESP_OK) {
        snprintf(fail_text, sizeof fail_text, "The hotspot's addresses don't work (%s)", esp_err_to_name(e));
        return false;
    }
    bool ok = on || net_rpc("hotspot on", esp_wifi_set_mode(WIFI_MODE_APSTA));
    if (ok && (!on || (todo & NET_AP_AIR))) ok = net_ap_write(&c);
    if (!ok) { strlcpy(fail_text, "The radio refused the hotspot's settings", sizeof fail_text); return false; }
    if (on && (todo & NET_AP_ADDRESSES)) net_rpc("new addresses", esp_wifi_deauth_sta(0));      // all: they come back and ask for one
    on = true;
    filter_step(true);
    todo = 0;
    look_at = 0;
    net_ap_channel(pick_channel(&c));
    return true;
}

static void switch_off(void) {
    net_rpc("hotspot off", esp_wifi_set_mode(WIFI_MODE_STA));
    on = false;
    addresses_down();
    clients_gone();
    filter_step(false);
}

void net_ap_lost(void) {
    on = false;
    addresses_down();
    clients_gone();
    filter_step(false);
}

// The hotspot steps aside for an uplink with the same addresses, and stays so for 5 minutes after that one is gone: it must
// not come and go with a weak uplink.
static void clash_step(int64_t now) {
    net_subnet_t list[NET_SUBNETS];
    int n = net_subnets(list);
    const net_subnet_t *k = c.enabled ? net_clash(c.ip, c.mask, netif, list, n) : NULL;
    if (k) {
        esp_ip4_addr_t net = { lwip_htonl(c.ip & c.mask) };
        snprintf(clash_text, sizeof clash_text, "%.24s has the same addresses (" IPSTR "/%d): change this network's gateway", k->what, IP2STR(&net), net_prefix(c.mask));
        if (clash_text[0] == 't') clash_text[0] = 'T';
        clash_at = now;
    } else if (clash_at && now - clash_at > 300000) clash_at = 0;
}

static bool wait_for_scan(void) {       // for the quietest channel: once, before the first start
    if (c.channel || net_sta_channel() || auto_scan == UINT32_MAX) return false;
    if (!auto_scan) auto_scan = net_scan_ask();
    if (!net_scan_done(auto_scan, NULL)) return true;
    auto_scan = UINT32_MAX;
    return false;
}

void net_ap_step(int64_t now, bool fallback, segap_radio_state_t radio, const char *radio_why) {
    clash_step(now);
    bool safe = !segap_safe_allows("hotspot");
    net_ap_in_t in = { .enabled = c.enabled && !safe, .was_on = on, .forced = net_ap_forced, .fallback = fallback, .clash = clash_at != 0, .clients = n_clients };
    net_uplink_times(&in.offline_ms, &in.online_ms);
    const char *why;
    bool want = net_hotspot_wanted(&in, &why);
    if (safe) why = "Off in safe mode 2";
    if (radio != SEGAP_RADIO_UP) {
        if (want && radio == SEGAP_RADIO_STARTING) show(SEGAP_AP_STARTING, "The radio is starting");
        else if (want && radio == SEGAP_RADIO_FAILED) show(SEGAP_AP_FAILED, radio_why);
        else show(SEGAP_AP_STOPPED, want ? radio_why : why ? why : clash_text);
        return;
    }
    net_ap_power(c.tx_dbm);
    if (!want) {
        if (on) switch_off();
        show(SEGAP_AP_STOPPED, why ? why : clash_text);
        return;
    }
    // The web server came up later than the radio, or our DNS server didn't start
    bool dns = on && net_hotspot_dns();
    if (on && ((dns && !own_dns && !n_clients) || (!dns && own_dns && segap_web_in_setup()))) todo |= NET_AP_ADDRESSES;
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
    filter_step(false);
    show(SEGAP_AP_RUNNING, "");
}

esp_err_t segap_net_hotspot_set(bool on, uint32_t timeout_ms, segap_why_t *why) {
    segap_why_t radio = { 0 };
    segap_radio_state_t r = segap_net_radio(NULL, &radio);
    if (r == SEGAP_RADIO_NONE) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This board has no Wi-Fi radio");
    net_ap_forced = on;
    uint32_t ticket = net_poke(false);
    int64_t end = net_ms() + timeout_ms;
    segap_hotspot_t h;
    for (;;) {
        bool looked = net_poked(ticket);
        segap_net_hotspot(&h);
        if (looked && h.state != SEGAP_AP_STARTING) break;
        if (net_ms() >= end) return segap_fail(why, ESP_ERR_TIMEOUT, "The hotspot is still %s", on ? "starting" : "stopping");
        vTaskDelay(pdMS_TO_TICKS(50));
    }
    if (h.state == SEGAP_AP_FAILED || on != (h.state == SEGAP_AP_RUNNING)) return segap_fail(why, ESP_FAIL, "%s", h.reason);
    return ESP_OK;
}

bool segap_net_hotspot_wanted(void) { return net_ap_forced != 0; }

// stub: AP. Takes the place of net_ap_config
void net_ap_plan(const segap_plan_t *p) { }

void net_ap_start(void) {
    esp_netif_config_t nc = ESP_NETIF_DEFAULT_WIFI_AP();
    netif = esp_netif_new(&nc);
    driver = esp_wifi_create_if_driver(WIFI_IF_AP);
    if (netif && driver) esp_netif_attach(netif, driver);
    if (netif) esp_netif_set_hostname(netif, segap_ident()->hostname);
    shown.state = SEGAP_AP_STARTING;
}
