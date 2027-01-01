// Addresses, DHCP server, fixed addresses and DNS for one of our own LANs: a network on radio0 or on a port (package AP).
#include <stdio.h>
#include <string.h>
#include "dhcpserver/dhcpserver.h"
#include "esp_heap_caps.h"
#include "esp_netif.h"
#include "esp_netif_net_stack.h"
#include "lwip/def.h"
#include "mdns.h"
#include "nvs.h"
#include "ap_int.h"
#include "dhcp_fixed.h"

#define LANS 4
static struct { esp_netif_t *netif; uint32_t ip, mask; char net_id[17]; bool own_dns; } lan[LANS];     // those that run; under net_lock

net_lan_cfg_t net_lan_cfg(const segap_plan_t *p, int seg) {
    net_lan_cfg_t c;
    memset(&c, 0, sizeof c);        // compared byte by byte
    if (seg < 0) return c;
    const segap_plan_seg_t *s = &p->seg[seg];
    const segap_plan_net_t *n = &p->net[s->net];
    c.ip = lwip_ntohl(s->ip.addr);
    c.mask = lwip_ntohl(s->mask.addr);
    c.first = lwip_ntohl(s->dhcp_first.addr);
    c.last = lwip_ntohl(s->dhcp_last.addr);
    c.dns1 = lwip_ntohl(n->dns1.addr);
    c.dns2 = lwip_ntohl(n->dns2.addr);
    if (!c.dns1) { c.dns1 = 0x01010101; if (!c.dns2) c.dns2 = 0x08080808; }
    c.lease_min = n->lease_min ? n->lease_min : 720;
    c.gateway = s->on != SEGAP_ON_USBPORT || p->usbport.offer_gateway;
    return c;
}

static esp_err_t options(esp_netif_t *netif, const net_lan_cfg_t *c, bool own_dns) {
    uint32_t first = 0, last = 0;
    dhcps_lease_t range = { .enable = net_dhcp_range(c->ip, c->mask, c->first, c->last, &first, &last) };
    range.start_ip.addr = lwip_htonl(first);
    range.end_ip.addr = lwip_htonl(last);
    uint32_t lease = c->lease_min * 60 / DHCPS_LEASE_UNIT;
    uint8_t yes = 1, gateway = c->gateway;
    esp_netif_dns_info_t d = { .ip = { .type = ESP_IPADDR_TYPE_V4, .u_addr.ip4.addr = lwip_htonl(own_dns ? c->ip : c->dns1) } };
    esp_err_t e = esp_netif_dhcps_option(netif, ESP_NETIF_OP_SET, ESP_NETIF_REQUESTED_IP_ADDRESS, &range, sizeof range);
    if (e == ESP_OK) e = esp_netif_dhcps_option(netif, ESP_NETIF_OP_SET, ESP_NETIF_IP_ADDRESS_LEASE_TIME, &lease, sizeof lease);
    if (e == ESP_OK) e = esp_netif_dhcps_option(netif, ESP_NETIF_OP_SET, ESP_NETIF_ROUTER_SOLICITATION_ADDRESS, &gateway, sizeof gateway);
    if (e == ESP_OK) e = esp_netif_dhcps_option(netif, ESP_NETIF_OP_SET, ESP_NETIF_DOMAIN_NAME_SERVER, &yes, sizeof yes);
    if (e == ESP_OK) e = esp_netif_set_dns_info(netif, ESP_NETIF_DNS_MAIN, &d);
    if (c->dns2 && !own_dns) d.ip.u_addr.ip4.addr = lwip_htonl(c->dns2);        // none: the first again, since 0 can't be set
    if (e == ESP_OK) e = esp_netif_set_dns_info(netif, ESP_NETIF_DNS_BACKUP, &d);
    return e;
}

static esp_err_t hook(void *netif) { return dhcp_fixed_hook(netif) ? ESP_OK : ESP_FAIL; }

static void announce(esp_netif_t *netif) {      // the access point's interface is known to mDNS, the others have to be registered once
    const mdns_event_actions_t on = MDNS_EVENT_ENABLE_IP4 | MDNS_EVENT_ANNOUNCE_IP4;
    if (mdns_netif_action(netif, on) != ESP_OK && mdns_register_netif(netif) == ESP_OK) mdns_netif_action(netif, on);
}

esp_err_t net_lan_up(esp_netif_t *netif, const segap_plan_t *p, int seg) {
    const net_lan_cfg_t c = net_lan_cfg(p, seg);
    const esp_netif_ip_info_t ip = { .ip.addr = lwip_htonl(c.ip), .gw.addr = lwip_htonl(c.ip), .netmask.addr = lwip_htonl(c.mask) };
    bool own_dns = net_hotspot_dns();
    esp_netif_dhcps_stop(netif);        // it only takes settings while stopped; its leases go with it, dhcp_fixed.c has them
    esp_err_t e = esp_netif_set_ip_info(netif, &ip);
    if (e == ESP_OK && !esp_netif_is_netif_up(netif)) esp_netif_action_start(netif, NULL, 0, NULL);
    if (e == ESP_OK) e = options(netif, &c, own_dns);
    if (e == ESP_OK) e = esp_netif_dhcps_start(netif);
    if (e != ESP_OK) return e;
    if (esp_netif_tcpip_exec(hook, esp_netif_get_netif_impl(netif)) != ESP_OK)
        segap_log(ESP_LOG_WARN, SEGAP_LOG_NET, "the DHCP server isn't the one this firmware knows: fixed IPs don't work, and devices may get new addresses after a restart");
    announce(netif);
    net_lock();
    int at = -1;
    for (int i = 0; i < LANS; i++) if (lan[i].netif == netif) at = i;
    for (int i = 0; i < LANS && at < 0; i++) if (!lan[i].netif) at = i;
    if (at >= 0) {
        lan[at].netif = netif;
        lan[at].ip = ip.ip.addr;
        lan[at].mask = ip.netmask.addr;
        lan[at].own_dns = own_dns;
        strlcpy(lan[at].net_id, p->net[p->seg[seg].net].id, sizeof lan[at].net_id);
    }
    net_unlock();
    return ESP_OK;
}

void net_lan_down(esp_netif_t *netif) {
    net_lock();
    for (int i = 0; i < LANS; i++) if (lan[i].netif == netif) memset(&lan[i], 0, sizeof lan[i]);
    net_unlock();
    if (!esp_netif_is_netif_up(netif)) return;
    mdns_netif_action(netif, MDNS_EVENT_DISABLE_IP4);
    esp_netif_action_stop(netif, NULL, 0, NULL);
}

bool net_lan_of(uint32_t device, uint32_t *own, uint32_t *mask, char net_id[17]) {
    bool found = false;
    net_lock();
    for (int i = 0; i < LANS && !found; i++) if (lan[i].netif && ((device ^ lan[i].ip) & lan[i].mask) == 0) {
        found = true;
        if (own) *own = lan[i].ip;
        if (mask) *mask = lan[i].mask;
        if (net_id) memcpy(net_id, lan[i].net_id, sizeof lan[i].net_id);
    }
    net_unlock();
    return found;
}

// The web server came up later than this LAN, or our DNS server didn't start
bool net_lan_dns_stale(const esp_netif_t *netif, int clients) {
    bool dns = net_hotspot_dns(), stale = false;
    net_lock();
    for (int i = 0; i < LANS; i++) if (lan[i].netif == netif)
        stale = dns ? !lan[i].own_dns && !clients : lan[i].own_dns && segap_web_in_setup();
    net_unlock();
    return stale;
}

bool net_lan_clash(net_lan_clash_t *k, const segap_plan_t *p, int seg, const esp_netif_t *netif, int64_t now) {
    net_subnet_t list[NET_SUBNETS + 1];
    const net_subnet_t *u = NULL;
    if (seg >= 0 && p->seg[seg].first) {
        uint32_t ip = lwip_ntohl(p->seg[seg].ip.addr), mask = lwip_ntohl(p->seg[seg].mask.addr);
        u = net_clash(ip, mask, netif, list, net_subnets(list));
        if (u) {
            esp_ip4_addr_t net = { lwip_htonl(ip & mask) };
            snprintf(k->text, sizeof k->text, "%.24s has the same addresses (" IPSTR "/%d): change this network's gateway", u->what, IP2STR(&net), net_prefix(mask));
            if (k->text[0] == 't') k->text[0] = 'T';
            k->at = now;
        }
    }
    if (!u && k->at && now - k->at > 300000) k->at = 0;
    return k->at != 0;
}

// ---------------------------------------------------------------- fixed addresses, and those devices had before a restart

#define SPACE "segap_net"
#define NAME "leases"

typedef struct { const segap_plan_t *p; } fixed_arg_t;
static esp_err_t fixed_set(void *arg) {
    const segap_plan_t *p = ((fixed_arg_t *)arg)->p;
    static dhcp_fixed_t list[DHCP_FIXED];       // only in lwIP's task
    int n = p->n_fixed < DHCP_FIXED ? p->n_fixed : DHCP_FIXED;
    for (int i = 0; i < n; i++) { memcpy(list[i].mac, p->fixed[i].mac, 6); list[i].ip = p->fixed[i].ip.addr; }
    dhcp_fixed_set(list, n);
    return ESP_OK;
}
void net_lan_fixed(const segap_plan_t *p) { esp_netif_tcpip_exec(fixed_set, &(fixed_arg_t){ p }); }

typedef struct { const segap_client_t *k; uint32_t own, mask; } wrong_arg_t;
static esp_err_t wrong(void *arg) {
    const wrong_arg_t *a = arg;
    const uint8_t *owner = dhcp_fixed_owner(a->k->ip.addr);
    uint32_t want = dhcp_fixed_for(a->k->mac, a->own, a->mask);
    return (owner && memcmp(owner, a->k->mac, 6)) || (want && want != a->k->ip.addr) ? ESP_FAIL : ESP_OK;
}
bool net_lan_wrong(const segap_client_t *k) {
    wrong_arg_t a = { .k = k };
    return k->ip.addr && net_lan_of(k->ip.addr, &a.own, &a.mask, NULL) && esp_netif_tcpip_exec(wrong, &a) != ESP_OK;
}

static esp_err_t kept_read(void *arg) {
    nvs_handle_t h;
    size_t n = sizeof(dhcp_kept_t);
    esp_err_t e = nvs_open(SPACE, NVS_READONLY, &h);
    if (e != ESP_OK) return e;
    e = nvs_get_blob(h, NAME, arg, &n);
    nvs_close(h);
    return e == ESP_OK && n != sizeof(dhcp_kept_t) ? ESP_ERR_INVALID_SIZE : e;
}

static esp_err_t kept_write(void *arg) {
    nvs_handle_t h;
    esp_err_t e = nvs_open(SPACE, NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    e = nvs_set_blob(h, NAME, arg, sizeof(dhcp_kept_t));
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    return e;
}

static dhcp_kept_t *room;       // in PSRAM: a copy on its way
static esp_err_t kept_give(void *arg) { dhcp_kept_load(arg); return ESP_OK; }
static esp_err_t kept_take(void *arg) { return dhcp_kept_changed(arg) ? ESP_OK : ESP_FAIL; }

void net_lan_start(void) {
    segap_on_reset(SPACE);
    room = heap_caps_calloc(1, sizeof *room, MALLOC_CAP_SPIRAM);
    if (room && segap_flash_run(kept_read, room) == ESP_OK) esp_netif_tcpip_exec(kept_give, room);
}

// At most ten times an hour. A device that came in between asks for the address it had by itself.
void net_lan_tick(int64_t now) {
    static int64_t next = 10000;
    static unsigned refused;
    static bool unwritten;
    if (now < next || !room) return;
    next = now + 5000;
    if (esp_netif_tcpip_exec(kept_take, room) == ESP_OK) unwritten = true;
    if (unwritten) {
        next = now + 360000;
        if (segap_flash_run(kept_write, room) == ESP_OK) unwritten = false;
        else segap_log(ESP_LOG_WARN, SEGAP_LOG_NET, "the devices' addresses can't be written to flash: after a restart they may get others");
    }
    if (dhcp_refused() != refused) {
        refused = dhcp_refused();
        segap_log(ESP_LOG_WARN, SEGAP_LOG_NET, "a device got no address: all of its network's range are given away. Make the range larger or the lease shorter");
    }
}
