// The start, and the small public functions that only look at what the tasks found out (package UP).
#include <string.h>
#include "esp_heap_caps.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "lwip/def.h"
#include "up_int.h"

static SemaphoreHandle_t lock;
void net_lock(void) { xSemaphoreTake(lock, portMAX_DELAY); }
void net_unlock(void) { xSemaphoreGive(lock); }

esp_err_t segap_net_start(void) {
    static StaticSemaphore_t mem;
    net_memory_start();
    segap_lwip_hooks_start();
    lock = xSemaphoreCreateMutexStatic(&mem);
    esp_err_t e = net_uplink_init();
    if (e != ESP_OK) return e;
    net_ap_start();
    e = net_wifi_start();                                           // makes the station's interface, used or not
    esp_err_t ports = net_ports_start(), up = net_uplink_start(net_sta());      // in any case: USB and Ethernet need no radio
    return e != ESP_OK ? e : up != ESP_OK ? up : ports;
}

// Our own networks that run on this device's radio and ports; one that has stepped aside is in nobody's way.
static int lans(net_subnet_t *out, int max) {
    int n = 0;
    segap_hotspot_t h;
    segap_net_hotspot(&h);
    if (h.state == SEGAP_AP_RUNNING && h.ip.addr && n < max) {
        out[n] = (net_subnet_t){ .ip = lwip_ntohl(h.ip.addr), .mask = lwip_ntohl(h.mask.addr) };
        net_plan_net_name(h.group_id, out[n].what, sizeof out[n].what);
        n++;
    }
    segap_port_t *p = heap_caps_calloc(3, sizeof *p, MALLOC_CAP_SPIRAM);
    size_t ports = p ? segap_net_ports(p, 3) : 0;
    for (size_t i = 0; i < ports && n < max; i++) if (p[i].role == SEGAP_ROLE_LAN && p[i].up && p[i].ip.addr) {
        out[n] = (net_subnet_t){ .ip = lwip_ntohl(p[i].ip.addr), .mask = lwip_ntohl(p[i].mask.addr) };
        net_plan_net_name(p[i].net_id, out[n].what, sizeof out[n].what);
        n++;
    }
    free(p);
    return n;
}

bool segap_net_clash(esp_ip4_addr_t ip, esp_ip4_addr_t mask, const esp_netif_t *own, segap_why_t *why) {
    net_subnet_t *list = heap_caps_calloc(NET_SUBNETS + 4, sizeof *list, MALLOC_CAP_SPIRAM);
    if (!list) { segap_fail(why, ESP_ERR_NO_MEM, "No memory to compare the addresses: try again"); return true; }
    int n = net_subnets(list);
    n += lans(list + n, 4);
    uint32_t a = lwip_ntohl(ip.addr), m = lwip_ntohl(mask.addr);
    const net_subnet_t *c = net_clash(a, m, own, list, n);
    if (c) {
        esp_ip4_addr_t net = { ip.addr & mask.addr };
        segap_fail(why, ESP_FAIL, "The addresses " IPSTR "/%d are also those of %s", IP2STR(&net), net_prefix(m), c->what);
    }
    free(list);
    return c != NULL;
}
