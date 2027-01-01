// Development of segap_net: the whole of SegAP, and once every 10 s what the network does.
#include <stdio.h>
#include "esp_heap_caps.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "segap_int.h"

static void report(void *arg) {
    static const char *const ap[] = { "stopped", "starting", "running", "failed" };
    for (;; vTaskDelay(pdMS_TO_TICKS(10000))) {
        static segap_uplink_t u[SEGAP_UPLINKS];
        size_t n = segap_net_uplinks(u, SEGAP_UPLINKS);
        for (size_t i = 0; i < n; i++) printf("NET %s (%s): up %d, internet %d, current %d, " IPSTR " gw " IPSTR ", %s %d dBm, %s\n", u[i].name, u[i].device, u[i].up,
            u[i].internet, u[i].current, IP2STR(&u[i].ip), IP2STR(&u[i].gateway), u[i].ssid, u[i].rssi, u[i].problem);
        segap_hotspot_t h;
        segap_net_hotspot(&h);
        char version[20];
        printf("NET hotspot \"%s\" %s %s, channel %d, %d devices; radio %d (%s)\n", h.ssid, ap[h.state], h.reason, h.channel, h.clients, segap_net_radio(version, NULL), version);
        static segap_client_t c[SEGAP_CLIENTS];
        n = segap_net_clients(c, SEGAP_CLIENTS);
        for (size_t i = 0; i < n; i++) printf("NET device " IPSTR " \"%s\" %d dBm, %lu s\n", IP2STR(&c[i].ip), c[i].hostname, c[i].rssi, (unsigned long)c[i].connected_s);
        esp_ip4_addr_t d[2];
        segap_net_dns(d);
        segap_ping_t p;
        segap_why_t why = { "" };
        esp_err_t e = segap_net_ping("one.one.one.one", NULL, 2, 1000, &p, &why);
        printf("NET dns " IPSTR " " IPSTR ", clock %lld, ping %s %s %d/%d %.1f ms, memory for DMA %u KB free (lowest %u)\n", IP2STR(&d[0]), IP2STR(&d[1]), segap_time_ms(), esp_err_to_name(e),
            why.text, p.received, p.sent, p.avg_ms, heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA) / 1024,
            heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA) / 1024);
    }
}

void app_main(void) {
    segap_config_t c = SEGAP_CONFIG_DEFAULT();
    c.product = "segap-dev";
    ESP_ERROR_CHECK(segap_start(&c));
    vTaskDelay(pdMS_TO_TICKS(3000));
    xTaskCreate(report, "report", 6144, NULL, 3, NULL);
}
