// The start, and the small public functions that only look at what the tasks found out.
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "lwip/def.h"
#include "net_int.h"

static SemaphoreHandle_t lock;
void net_lock(void) { xSemaphoreTake(lock, portMAX_DELAY); }
void net_unlock(void) { xSemaphoreGive(lock); }

esp_err_t segap_net_start(void) {
    static StaticSemaphore_t mem;
    net_memory_start();
    segap_lwip_hooks_start();
    lock = xSemaphoreCreateMutexStatic(&mem);
    net_ap_start();
    esp_err_t e = net_wifi_start();                                 // makes the station's interface, used or not
    esp_err_t up = net_uplink_start(net_sta());                     // in any case: USB and Ethernet need no radio
    esp_err_t ports = net_ports_start();
    return e != ESP_OK ? e : up != ESP_OK ? up : ports;
}

bool segap_net_clash(esp_ip4_addr_t ip, esp_ip4_addr_t mask, const esp_netif_t *own, segap_why_t *why) {
    net_subnet_t list[NET_SUBNETS + 1];
    int n = net_subnets(list);
    segap_hotspot_t h;
    segap_net_hotspot(&h);
    if (h.state == SEGAP_AP_RUNNING) {      // one that has stepped aside is in nobody's way
        list[n] = (net_subnet_t){ .ip = lwip_ntohl(h.ip.addr), .mask = lwip_ntohl(h.mask.addr), .what = "the hotspot" };
        n++;
    }
    uint32_t a = lwip_ntohl(ip.addr), m = lwip_ntohl(mask.addr);
    const net_subnet_t *c = net_clash(a, m, own, list, n);
    if (!c) return false;
    esp_ip4_addr_t net = { ip.addr & mask.addr };
    segap_fail(why, ESP_FAIL, "The addresses " IPSTR "/%d are also those of %s", IP2STR(&net), net_prefix(m), c->what);
    return true;
}
