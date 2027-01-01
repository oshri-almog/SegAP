// The idea and the rules are those of HaLowRouter's dhcpkeep.cpp, which mirrors the server's private structure. Here ESP-IDF's own source
// is included instead, under other names, so the structure is always the right one; the linker drops the second copy's functions.
#include "dhcp_fixed.h"
#define dhcps_new fixed_dhcps_new
#define dhcps_delete fixed_dhcps_delete
#define dhcps_option_info fixed_dhcps_option_info
#define dhcps_set_option_info fixed_dhcps_set_option_info
#define node_remove_from_list fixed_node_remove_from_list
#define dhcps_pbuf_alloc fixed_dhcps_pbuf_alloc
#define dhcps_set_new_lease_cb fixed_dhcps_set_new_lease_cb
#define dhcps_start fixed_dhcps_start
#define dhcps_stop fixed_dhcps_stop
#define dhcp_search_ip_on_mac fixed_dhcp_search_ip_on_mac
#define dhcps_dns_setserver fixed_dhcps_dns_setserver
#define dhcps_dns_setserver_by_type fixed_dhcps_dns_setserver_by_type
#define dhcps_dns_getserver fixed_dhcps_dns_getserver
#define dhcps_dns_getserver_by_type fixed_dhcps_dns_getserver_by_type
#include "../../apps/dhcpserver/dhcpserver.c"       // from lwIP's folder include/apps
#include "lwip/sys.h"

static dhcp_fixed_t fixed[DHCP_FIXED];
static int n_fixed;
static dhcp_kept_t kept;
static bool kept_new;
static unsigned refused;
static struct { uint32_t ip, at; } declined[8];     // somebody else uses it: not given out for 10 minutes
static udp_recv_fn server_recv;

// ---------------------------------------------------------------- addresses set by the user

void dhcp_fixed_set(const dhcp_fixed_t *list, int n) {
    n_fixed = n < 0 ? 0 : n > DHCP_FIXED ? DHCP_FIXED : n;
    if (n_fixed) memcpy(fixed, list, (size_t)n_fixed * sizeof *list);
}

uint32_t dhcp_fixed_for(const uint8_t mac[6], uint32_t ip, uint32_t mask) {
    for (int i = 0; i < n_fixed; i++) if (!memcmp(fixed[i].mac, mac, 6) && ((fixed[i].ip ^ ip) & mask) == 0) return fixed[i].ip;
    return 0;
}

const uint8_t *dhcp_fixed_owner(uint32_t ip) {
    for (int i = 0; i < n_fixed; i++) if (fixed[i].ip == ip) return fixed[i].mac;
    return NULL;
}

static bool for_other(uint32_t ip, const uint8_t *mac) {
    const uint8_t *m = dhcp_fixed_owner(ip);
    return m && memcmp(m, mac, 6);
}

// ---------------------------------------------------------------- addresses devices had

void dhcp_kept_load(const dhcp_kept_t *t) { if (t->version == DHCP_KEPT_VERSION) kept = *t; }

bool dhcp_kept_changed(dhcp_kept_t *out) {
    bool yes = kept_new;
    kept_new = false;
    kept.version = DHCP_KEPT_VERSION;
    if (yes) *out = kept;
    return yes;
}

unsigned dhcp_refused(void) { return refused; }

static int kept_at(const struct dhcps_t *d, const uint8_t *mac) {      // in this server's network
    for (int i = 0; i < DHCP_KEPT; i++)
        if (kept.e[i].ip && !memcmp(kept.e[i].mac, mac, 6) && ((kept.e[i].ip ^ d->server_address.addr) & d->dhcps_mask.addr) == 0) return i;
    return -1;
}

static int kept_by(uint32_t ip) {
    for (int i = 0; i < DHCP_KEPT; i++) if (kept.e[i].ip == ip) return i;
    return -1;
}

static void keep(const struct dhcps_t *d, const uint8_t *mac, uint32_t ip) {
    int i = kept_at(d, mac), other = kept_by(ip);
    if (other >= 0 && other != i) kept.e[other].ip = 0;
    if (i < 0) for (int k = i = 0; k < DHCP_KEPT; k++) {
        if (!kept.e[k].ip) { i = k; break; }
        if (kept.e[k].seq < kept.e[i].seq) i = k;
    }
    kept_new |= kept.e[i].ip != ip || memcmp(kept.e[i].mac, mac, 6);
    memcpy(kept.e[i].mac, mac, 6);
    kept.e[i].ip = ip;
    kept.e[i].seq = ++kept.seq;
}

// ---------------------------------------------------------------- the server's list

static list_node *node_of(const struct dhcps_t *d, const uint8_t *mac) {
    for (list_node *n = d->plist; n; n = n->pnext) if (!memcmp(((struct dhcps_pool *)n->pnode)->mac, mac, 6)) return n;
    return NULL;
}

static list_node *node_at(const struct dhcps_t *d, uint32_t ip) {
    for (list_node *n = d->plist; n; n = n->pnext) if (((struct dhcps_pool *)n->pnode)->ip.addr == ip) return n;
    return NULL;
}

static void node_drop(struct dhcps_t *d, list_node *n) {
    node_remove_from_list(&d->plist, n);
    free(n->pnode);
    free(n);
}

static bool node_add(struct dhcps_t *d, const uint8_t *mac, uint32_t ip) {
    struct dhcps_pool *p = mem_calloc(1, sizeof *p);
    list_node *n = mem_calloc(1, sizeof *n);
    if (!p || !n) { free(p); free(n); return false; }
    p->ip.addr = ip;
    memcpy(p->mac, mac, 6);
    p->lease_timer = d->dhcps_lease_time * DHCPS_LEASE_UNIT / DHCPS_COARSE_TIMER_SECS;
    n->pnode = p;
    node_insert_to_list(&d->plist, n);
    return true;
}

static bool was_declined(uint32_t ip) {
    for (int i = 0; i < 8; i++) if (declined[i].ip == ip && sys_now() - declined[i].at < 600000) return true;
    return false;
}

static bool free_for(const struct dhcps_t *d, const uint8_t *mac, uint32_t ip) {
    uint32_t h = lwip_ntohl(ip);
    return ip && h >= lwip_ntohl(d->dhcps_poll.start_ip.addr) && h <= lwip_ntohl(d->dhcps_poll.end_ip.addr)
        && ip != d->server_address.addr && !for_other(ip, mac) && !was_declined(ip) && !node_at(d, ip);
}

static uint32_t choose(const struct dhcps_t *d, const uint8_t *mac, uint32_t asked) {
    int i = kept_at(d, mac), other = kept_by(asked);
    if (i >= 0 && free_for(d, mac, kept.e[i].ip)) return kept.e[i].ip;
    if (other < 0 && free_for(d, mac, asked)) return asked;
    uint32_t oldest = 0, seq = 0, last = lwip_ntohl(d->dhcps_poll.end_ip.addr);
    for (uint32_t h = lwip_ntohl(d->dhcps_poll.start_ip.addr); h <= last; h++) {
        uint32_t ip = lwip_htonl(h);
        if (!free_for(d, mac, ip)) continue;
        int k = kept_by(ip);
        if (k < 0) return ip;
        if (!oldest || kept.e[k].seq < seq) { oldest = ip; seq = kept.e[k].seq; }   // none is unused: of the device that was here last
    }
    return oldest;
}

// The device is in the server's list afterwards, with the right address: the server takes that one. Returns it, 0 = none is left.
static uint32_t prepare(struct dhcps_t *d, const uint8_t *mac, uint32_t asked) {
    uint32_t want = dhcp_fixed_for(mac, d->server_address.addr, d->dhcps_mask.addr);
    if (want == d->server_address.addr) want = 0;
    list_node *n = node_of(d, mac);
    uint32_t has = n ? ((struct dhcps_pool *)n->pnode)->ip.addr : 0;
    if (n && (want ? has == want : !for_other(has, mac))) return has;
    if (n) node_drop(d, n);
    if (want) {
        list_node *other = node_at(d, want);        // had it before it was given to this one: gets a "no" when it asks again
        if (other) node_drop(d, other);
    } else want = choose(d, mac, asked);
    return want && node_add(d, mac, want) ? want : 0;
}

// ---------------------------------------------------------------- messages

typedef struct { uint8_t mac[6], type; uint32_t asked; } message_t;

static bool message_read(struct pbuf *p, message_t *m) {
    uint8_t h[240], o[2], *a = (uint8_t *)&m->asked;
    memset(m, 0, sizeof *m);
    if (pbuf_copy_partial(p, h, sizeof h, 0) != sizeof h || h[0] != DHCP_REQUEST || h[2] != DHCP_HLEN_ETHERNET || memcmp(h + 236, &magic_cookie, 4)) return false;
    memcpy(m->mac, h + 28, 6);
    memcpy(a, h + 12, 4);                           // the address it has
    for (u16_t at = 240; at < p->tot_len;) {
        uint8_t code = pbuf_get_at(p, at);
        if (code == DHCP_OPTION_PAD) { at++; continue; }
        if (code == DHCP_OPTION_END || pbuf_copy_partial(p, o, 2, at) != 2) break;
        if (code == DHCP_OPTION_MSG_TYPE && o[1] >= 1) m->type = pbuf_get_at(p, (u16_t)(at + 2));
        if (code == DHCP_OPTION_REQ_IPADDR && o[1] >= 4) pbuf_copy_partial(p, a, 4, (u16_t)(at + 2));
        at = (u16_t)(at + 2 + o[1]);
    }
    return true;
}

static void note_declined(const struct dhcps_t *d, const message_t *m) {
    if (!m->asked) return;
    int k = 0;
    for (int i = 0; i < 8; i++) {
        if (!declined[i].ip) { k = i; break; }
        if (sys_now() - declined[i].at > sys_now() - declined[k].at) k = i;
    }
    declined[k].ip = m->asked;
    declined[k].at = sys_now();
    int i = kept_at(d, m->mac);
    if (i >= 0 && kept.e[i].ip == m->asked) { kept.e[i].ip = 0; kept_new = true; }
}

static void on_message(void *arg, struct udp_pcb *pcb, struct pbuf *p, const ip_addr_t *addr, u16_t port) {
    struct dhcps_t *d = arg;
    message_t m;
    if (!p || p->tot_len > 1500 || !message_read(p, &m)) { server_recv(arg, pcb, p, addr, port); return; }
    const ip4_addr_t end = d->dhcps_poll.end_ip;
    if (m.type == DHCPDISCOVER || m.type == DHCPREQUEST) {
        uint32_t ip = prepare(d, m.mac, m.asked);
        if (!ip) { refused++; pbuf_free(p); return; }
        // A fixed address may lie outside the range. The server compares with its end only, and as the number in memory
        if (ip > end.addr) d->dhcps_poll.end_ip.addr = ip;
    } else if (m.type == DHCPDECLINE) note_declined(d, &m);
    server_recv(arg, pcb, p, addr, port);
    d->dhcps_poll.end_ip = end;
    if (m.type != DHCPREQUEST) return;
    list_node *n = node_of(d, m.mac);               // after a "no" it is gone
    if (n) keep(d, m.mac, ((struct dhcps_pool *)n->pnode)->ip.addr);
}

bool dhcp_fixed_hook(struct netif *netif) {
    for (struct udp_pcb *pcb = udp_pcbs; pcb; pcb = pcb->next) {
        struct dhcps_t *d = pcb->recv_arg;
        if (pcb->local_port != DHCPS_SERVER_PORT || pcb->netif_idx != netif_get_index(netif) || !d) continue;
        if (pcb->recv == on_message) return true;
        // Compiled from the same source, yet looked at: a wrong guess here would destroy memory
        if (d->dhcps_netif != netif || d->dhcps_pcb != pcb || d->state != DHCPS_HANDLE_STARTED || d->server_address.addr != netif_ip4_addr(netif)->addr) return false;
        server_recv = pcb->recv;
        pcb->recv = on_message;
        return true;
    }
    return false;
}
