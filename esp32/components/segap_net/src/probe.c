// Pings that tell whether an uplink reaches the internet, and those for the map (package UP; DESIGN 3.4): one raw PCB of lwIP for all, in
// lwIP's task. A standby uplink is asked through itself, whatever the routes say. Also counts each uplink's bytes.
#include <stdatomic.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_netif.h"
#include "esp_netif_net_stack.h"
#include "esp_random.h"
#include "lwip/ip.h"
#include "lwip/raw.h"
#include "up_int.h"
#include "uplink_rules.h"

// ---------------------------------------------------------------- pings by number

// Written in lwIP's task
static struct { bool open; uint16_t id, seq; uint32_t ip; struct netif *netif; int64_t at; atomic_int ms; } echo[NET_ECHOES];
static struct raw_pcb *pcb;

static u8_t answer(void *arg, struct raw_pcb *r, struct pbuf *p, const ip_addr_t *from) {
    uint8_t d[60 + 8];
    uint32_t ip;
    uint16_t id, seq;
    if (!net_ping_read(d, pbuf_copy_partial(p, d, sizeof d, 0), &ip, &id, &seq) || !id || id > NET_PING_IDS) return 0;
    for (int n = 0; n < NET_ECHOES; n++) {
        if (!echo[n].open || echo[n].id != id || echo[n].seq != seq || echo[n].ip != lwip_htonl(ip) || echo[n].netif != ip_current_input_netif()) continue;
        int ms = (int)(net_ms() - echo[n].at);
        echo[n].open = false;
        atomic_store(&echo[n].ms, ms < 1 ? 1 : ms > 65535 ? 65535 : ms);
        net_uplink_look();
        pbuf_free(p);
        return 1;
    }
    return 0;           // somebody else's, or too late: segap_net_ping() has a socket of its own
}

static uint16_t free_id(void) {
    for (;;) {
        uint16_t id = (uint16_t)(1 + esp_random() % NET_PING_IDS);
        bool used = false;
        for (int n = 0; n < NET_ECHOES; n++) used |= echo[n].open && echo[n].id == id;
        if (!used) return id;
    }
}

typedef struct { int n; esp_netif_t *netif; uint32_t ip; } echo_send_t;

static esp_err_t send_it(void *arg) {
    const echo_send_t *a = arg;
    echo[a->n].open = false;
    atomic_store(&echo[a->n].ms, -1);
    struct netif *out = a->netif ? esp_netif_get_netif_impl(a->netif) : NULL;
    if (!a->netif) for (struct netif *i = netif_list; i && !out; i = i->next) {
        if (netif_is_up(i) && !ip4_addr_isany(netif_ip4_addr(i)) && ((a->ip ^ netif_ip4_addr(i)->addr) & netif_ip4_netmask(i)->addr) == 0) out = i;
    }
    if (!pcb) {
        pcb = raw_new_ip_type(IPADDR_TYPE_V4, IP_PROTO_ICMP);
        if (!pcb) return ESP_ERR_NO_MEM;            // no answer, then
        raw_recv(pcb, answer, NULL);
    }
    if (!out || !a->ip || !netif_is_up(out) || ip4_addr_isany(netif_ip4_addr(out))) return ESP_ERR_INVALID_STATE;
    struct pbuf *p = pbuf_alloc(PBUF_IP, NET_PING_SIZE, PBUF_RAM);
    if (!p) return ESP_ERR_NO_MEM;
    echo[a->n].id = free_id();
    echo[a->n].seq = (uint16_t)esp_random();
    echo[a->n].ip = a->ip;
    echo[a->n].netif = out;
    echo[a->n].at = net_ms();
    echo[a->n].open = true;
    net_ping_build(p->payload, echo[a->n].id, echo[a->n].seq);
    ip_addr_t to = IPADDR4_INIT(a->ip);
    err_t e = raw_sendto_if_src(pcb, p, &to, out, netif_ip_addr4(out));
    pbuf_free(p);
    return e == ERR_OK ? ESP_OK : ESP_FAIL;
}

void net_echo_send(int n, esp_netif_t *netif, uint32_t ip) {
    echo_send_t a = { n, netif, ip };
    esp_netif_tcpip_exec(send_it, &a);
}

static esp_err_t forget_it(void *arg) {
    int n = *(int *)arg;
    echo[n].open = false;
    atomic_store(&echo[n].ms, -1);
    return ESP_OK;
}

void net_echo_forget(int n) { esp_netif_tcpip_exec(forget_it, &n); }

int net_echo_ms(int n) { return atomic_load(&echo[n].ms); }

// ---------------------------------------------------------------- for the map

#define WAYS (SEGAP_CLIENTS + SEGAP_USB_BOARDS)
#define MAP_ROUND_MS 5000
#define MAP_PATIENCE_MS 1000
typedef struct { uint32_t ip; esp_netif_t *netif; } target_t;       // netif NULL: the one with that address
static target_t target[WAYS];               // only for sg_check
static net_way_t way[WAYS];                 // under net_lock
static int64_t watch_until;                 // the same

void segap_net_watch_pings(uint32_t seconds) {
    net_lock();
    watch_until = net_ms() + seconds * 1000LL;
    net_unlock();
    net_uplink_look();
}

bool segap_net_rtt(esp_ip4_addr_t ip, uint16_t *rtt_ms, uint8_t *loss_percent) {
    bool known = false;
    net_lock();
    for (int i = 0; i < WAYS && ip.addr; i++) if (way[i].ip == ip.addr && way[i].n && net_ms() - way[i].at < 90000) {
        if (rtt_ms) *rtt_ms = way[i].rtt_ms;
        if (loss_percent) *loss_percent = net_way_loss(&way[i]);
        known = true;
    }
    net_unlock();
    return known;
}

static int targets(void) {
    int n = 0;
    segap_client_t *c = heap_caps_calloc(SEGAP_CLIENTS, sizeof *c, MALLOC_CAP_SPIRAM);
    segap_usb_board_t *b = heap_caps_calloc(SEGAP_USB_BOARDS, sizeof *b, MALLOC_CAP_SPIRAM);
    size_t clients = c ? segap_net_clients(c, SEGAP_CLIENTS) : 0, boards = b ? segap_usb_boards(b, SEGAP_USB_BOARDS) : 0;
    for (size_t i = 0; i < boards; i++) if (b[i].up && b[i].ip.addr) target[n++] = (target_t){ b[i].ip.addr, segap_usb_netif(b[i].serial) };
    for (size_t i = 0; i < clients; i++) if (c[i].ip.addr) target[n++] = (target_t){ c[i].ip.addr, NULL };
    free(c);
    free(b);
    return n;
}

static void noted(uint32_t ip, int ms, int64_t now) {
    net_lock();
    int at = 0;
    for (int i = 0; i < WAYS; i++) if (way[i].ip == ip) { at = i; break; } else if (way[i].at < way[at].at) at = i;
    if (way[at].ip != ip) way[at] = (net_way_t){ .ip = ip };
    net_way_note(&way[at], ms, now);
    net_unlock();
}

int64_t net_map_step(int64_t now) {
    static int n, next;
    static bool waiting;
    static int64_t sent, round_at;
    net_lock();
    bool look = now < watch_until;
    net_unlock();
    if (waiting) {
        int ms = net_echo_ms(NET_ECHO_MAP);
        if (ms < 0 && now < sent + MAP_PATIENCE_MS) return sent + MAP_PATIENCE_MS;
        waiting = false;
        noted(target[next++].ip, ms, now);
    }
    if (!look) { n = next = 0; return INT64_MAX; }
    if (next >= n) {
        if (round_at && now < round_at + MAP_ROUND_MS) return round_at + MAP_ROUND_MS;
        round_at = now;
        next = 0;
        n = targets();
        if (!n) return round_at + MAP_ROUND_MS;
    }
    net_echo_send(NET_ECHO_MAP, target[next].netif, target[next].ip);
    waiting = true;
    sent = now;
    return sent + MAP_PATIENCE_MS;
}

// ---------------------------------------------------------------- bytes

// lwIP counts nothing per interface, so its two ways in and out lead over here. A netif stays where it is for good (segap/net.h) and keeps
// its place here; but each start of it puts the originals back: net_count_start() is called again and again, and does nothing while ours
// are in place.
static struct { struct netif *netif; netif_input_fn in; netif_linkoutput_fn out; atomic_uint rx, tx; } count[NET_SLOTS];

static int counted(const struct netif *i) {
    for (int n = 0; n < NET_SLOTS; n++) if (count[n].netif == i) return n;
    return -1;
}

static err_t count_in(struct pbuf *p, struct netif *i) {            // in the driver's task
    int n = counted(i);
    atomic_fetch_add(&count[n].rx, p->tot_len);
    return count[n].in(p, i);
}

static err_t count_out(struct netif *i, struct pbuf *p) {
    int n = counted(i);
    atomic_fetch_add(&count[n].tx, p->tot_len);
    return count[n].out(i, p);
}

static esp_err_t count_it(void *arg) {
    struct netif *i = esp_netif_get_netif_impl(arg);
    if (!i || !i->input || !i->linkoutput) return ESP_OK;
    int n = counted(i);
    if (n < 0) n = counted(NULL);
    if (n < 0) return ESP_ERR_NO_MEM;               // not counted
    if (i->input != count_in) count[n].in = i->input;
    if (i->linkoutput != count_out) count[n].out = i->linkoutput;
    count[n].netif = i;
    atomic_thread_fence(memory_order_seq_cst);
    i->input = count_in;
    i->linkoutput = count_out;
    return ESP_OK;
}

void net_count_start(esp_netif_t *netif) { esp_netif_tcpip_exec(count_it, netif); }

void net_count_get(esp_netif_t *netif, uint32_t *rx, uint32_t *tx) {
    struct netif *i = esp_netif_get_netif_impl(netif);
    int n = i ? counted(i) : -1;
    *rx = n < 0 ? 0 : atomic_load(&count[n].rx);
    *tx = n < 0 ? 0 : atomic_load(&count[n].tx);
}
