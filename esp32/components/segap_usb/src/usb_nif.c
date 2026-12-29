#include "usb_int.h"
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_mac.h"
#include "esp_netif_net_stack.h"
#include "freertos/queue.h"
#include "lwip/dhcp.h"
#include "ncm.h"

#define TX_QUEUE 64

typedef struct {
    esp_netif_driver_base_t base;   // must be first (esp_netif_attach)
    QueueHandle_t queue;            // usb_frame_t *
    atomic_bool up;
    atomic_uchar gen;               // frames queued before the link went down are dropped, not sent later
} nif_t;
static nif_t nifs[USB_NIFS];
static SemaphoreHandle_t make_lock;

static esp_err_t transmit(void *h, void *data, size_t len) {    // lwIP's task: never waits
    nif_t *n = h;
    if (!atomic_load(&n->up) || len == 0 || len > NCM_MAX_FRAME) return ESP_ERR_INVALID_STATE;
    usb_frame_t *f = heap_caps_malloc(sizeof *f + len, MALLOC_CAP_SPIRAM);
    if (!f) { usb_count.tx_lost++; return ESP_ERR_NO_MEM; }
    f->len = (uint16_t)len;
    f->gen = atomic_load(&n->gen);
    memcpy(f->data, data, len);
    if (xQueueSend(n->queue, &f, 0) != pdTRUE) { free(f); usb_count.tx_lost++; return ESP_ERR_NO_MEM; }
    usb_dev_wake();
    return ESP_OK;
}
static esp_err_t transmit_wrap(void *h, void *data, size_t len, void *pbuf) { return transmit(h, data, len); }
static void free_rx(void *h, void *data) { free(data); }

static esp_err_t post_attach(esp_netif_t *netif, void *args) {
    nif_t *n = args;
    n->base.netif = netif;
    const esp_netif_driver_ifconfig_t c = { .handle = n, .transmit = transmit, .transmit_wrap = transmit_wrap, .driver_free_rx_buffer = free_rx };
    return esp_netif_set_driver_config(netif, &c);
}

static void on_ip(void *arg, esp_event_base_t base, int32_t id, void *data) { usb_boards_wake(); }

esp_err_t usb_nif_start(void) {
    make_lock = xSemaphoreCreateMutex();
    if (!make_lock) return ESP_ERR_NO_MEM;
    esp_err_t e = esp_event_handler_register(IP_EVENT, IP_EVENT_ETH_GOT_IP, on_ip, NULL);
    if (e == ESP_OK) e = esp_event_handler_register(IP_EVENT, IP_EVENT_ETH_LOST_IP, on_ip, NULL);
    if (e != ESP_OK) return e;
    return usb_nif(0) ? ESP_OK : ESP_ERR_NO_MEM;
}

static esp_netif_t *make(int i) {
    static const char *const keys[USB_NIFS] = { "USB0", "USB1", "USB2", "USB3" };   // Tailscale uses interfaces named USB...
    nif_t *n = &nifs[i];
    if (!n->queue) n->queue = xQueueCreate(TX_QUEUE, sizeof(usb_frame_t *));
    if (!n->queue) return NULL;
    esp_netif_inherent_config_t base = {
        .flags = ESP_NETIF_DHCP_CLIENT | ESP_NETIF_FLAG_GARP | ESP_NETIF_FLAG_EVENT_IP_MODIFIED,
        .get_ip_event = IP_EVENT_ETH_GOT_IP, .lost_ip_event = IP_EVENT_ETH_LOST_IP,
        .if_key = keys[i], .if_desc = keys[i], .route_prio = 10,        // segap_net chooses the way to the internet
    };
    const esp_netif_config_t c = { .base = &base, .stack = ESP_NETIF_NETSTACK_DEFAULT_ETH };
    esp_netif_t *netif = esp_netif_new(&c);
    if (!netif) return NULL;
    n->base.post_attach = post_attach;
    uint8_t mac[6];
    if (esp_netif_attach(netif, n) != ESP_OK || esp_read_mac(mac, ESP_MAC_ETH) != ESP_OK) { esp_netif_destroy(netif); n->base.netif = NULL; return NULL; }
    mac[0] |= 2;
    mac[5] ^= (uint8_t)(i << 4);
    esp_netif_set_mac(netif, mac);
    esp_netif_action_start(netif, NULL, 0, NULL);
    esp_netif_set_hostname(netif, segap_ident()->hostname);
    return netif;
}

esp_netif_t *usb_nif(int i) {
    if (i < 0 || i >= USB_NIFS) return NULL;
    static esp_netif_t *made[USB_NIFS];
    xSemaphoreTake(make_lock, portMAX_DELAY);
    if (!made[i]) made[i] = make(i);
    esp_netif_t *n = made[i];
    xSemaphoreGive(make_lock);
    return n;
}

static void drain(nif_t *n) { usb_frame_t *f; while (xQueueReceive(n->queue, &f, 0) == pdTRUE) free(f); }

void usb_nif_up(int i, const uint8_t mac[6]) {
    nif_t *n = &nifs[i];
    if (!n->base.netif || atomic_load(&n->up)) return;
    drain(n);
    uint8_t m[6];
    memcpy(m, mac, 6);
    esp_netif_set_mac(n->base.netif, m);
    atomic_store(&n->up, true);
    esp_netif_action_connected(n->base.netif, NULL, 0, NULL);       // starts DHCP
}

void usb_nif_down(int i) {
    nif_t *n = &nifs[i];
    if (!n->base.netif || !atomic_exchange(&n->up, false)) return;
    atomic_fetch_add(&n->gen, 1);
    esp_netif_action_disconnected(n->base.netif, NULL, 0, NULL);
    drain(n);
    usb_boards_wake();
}

usb_frame_t *usb_nif_take(int i) {
    nif_t *n = &nifs[i];
    usb_frame_t *f;
    while (n->queue && xQueueReceive(n->queue, &f, 0) == pdTRUE) {
        if (f->gen == atomic_load(&n->gen)) return f;
        free(f);
    }
    return NULL;
}

void usb_nif_deliver(int i, const uint8_t *frame, size_t len) {
    nif_t *n = &nifs[i];
    if (!atomic_load(&n->up)) return;
    uint8_t *copy = heap_caps_malloc(len, MALLOC_CAP_SPIRAM);
    if (!copy) { usb_count.rx_lost++; return; }
    memcpy(copy, frame, len);
    // takes the copy in every case (free_rx); lwIP's queue has a fixed length, so this never waits
    if (esp_netif_receive(n->base.netif, copy, len, copy) == ESP_OK) usb_count.rx++;
    else usb_count.rx_lost++;
}

typedef struct { struct netif *netif; uint32_t server; } server_t;
static esp_err_t read_server(void *arg) {       // lwIP's task
    server_t *s = arg;
    const struct dhcp *d = netif_dhcp_data(s->netif);
    s->server = d ? ip_addr_get_ip4_u32(&d->server_ip_addr) : 0;
    return ESP_OK;
}

bool usb_nif_lease(int i, usb_lease_t *o) {
    memset(o, 0, sizeof *o);
    nif_t *n = &nifs[i];
    esp_netif_ip_info_t ip;
    if (i < 0 || i >= USB_NIFS || !n->base.netif || !atomic_load(&n->up) || esp_netif_get_ip_info(n->base.netif, &ip) != ESP_OK || !ip.ip.addr) return false;
    server_t s = { .netif = esp_netif_get_netif_impl(n->base.netif) };
    esp_netif_tcpip_exec(read_server, &s);
    *o = (usb_lease_t){ .ip = ip.ip, .mask = ip.netmask, .gw = ip.gw, .server.addr = s.server };
    return true;
}
