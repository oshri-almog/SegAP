// The start, and the small public functions that only look at what the tasks found out.
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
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
    if (e == ESP_OK) e = up;
    esp_err_t eth = net_eth_start();
    return e == ESP_OK && eth != ESP_ERR_NOT_SUPPORTED ? eth : e;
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

esp_err_t segap_net_scan(segap_ap_t *out, size_t *n, segap_why_t *why) {
    size_t max = *n;
    *n = 0;
    segap_why_t radio = { 0 };
    segap_radio_state_t r = segap_net_radio(NULL, &radio);
    if (r == SEGAP_RADIO_NONE) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This board has no Wi-Fi radio");
    if (r == SEGAP_RADIO_FAILED) return segap_fail(why, ESP_FAIL, "%s", radio.text);
    if (r != SEGAP_RADIO_UP) return segap_fail(why, ESP_ERR_INVALID_STATE, "The radio is still starting, try again in a minute");
    uint32_t ticket = net_scan_ask();
    int64_t end = net_ms() + 15000;
    bool ok = false;
    while (!net_scan_done(ticket, &ok)) {
        if (net_ms() >= end) return segap_fail(why, ESP_ERR_TIMEOUT, "The radio is busy, try again");
        vTaskDelay(pdMS_TO_TICKS(50));
    }
    if (!ok) return segap_fail(why, ESP_FAIL, "The radio could not scan, try again");
    net_ap_t *list = malloc(max * sizeof *list);
    if (!list && max) return segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
    *n = net_found(list, max);
    for (size_t i = 0; i < *n; i++) {
        out[i] = (segap_ap_t){ .rssi = list[i].rssi, .channel = list[i].channel, .open = list[i].open };
        strlcpy(out[i].ssid, list[i].ssid, sizeof out[i].ssid);
    }
    free(list);
    return ESP_OK;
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
