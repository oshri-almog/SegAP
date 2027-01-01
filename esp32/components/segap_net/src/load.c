// The memory's lowest values, and a line in the log about them after heavy load; the hourly traffic for the card. In sg_net.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "esp_heap_caps.h"
#include "esp_hosted_misc.h"
#include "ap_int.h"

// ESP-IDF sets the lowest value of the pool it reserves for DMA (CONFIG_SPIRAM_MALLOC_RESERVE_INTERNAL) to 0 for good, so all
// totals read up to 64 KB too low. This starts every pool's lowest value again at what is free now. Never to be "stopped": that
// would bring the 0 back. The totals add up each pool's own lowest value, so they are at most what was really left.
void net_memory_start(void) { heap_caps_monitor_local_minimum_free_size_start(); }

#define KB(n) ((unsigned)((n) / 1024))

void net_load_tick(int64_t now) {
    static net_load_t load;
    net_frames_t f[2];
    net_hosted_frames(f);
    const uint32_t dma = MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA, all = MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT;
    uint32_t lowest = heap_caps_get_minimum_free_size(dma);
    if (!net_load_step(&load, now, f[0].sent + f[0].dropped + f[1].sent + f[1].dropped, lowest)) return;
    segap_log(ESP_LOG_INFO, SEGAP_LOG_NET, "memory after heavy load, KB: for DMA %u free, lowest %u, largest block %u; internal %u, lowest %u; PSRAM %u, lowest %u",
        KB(heap_caps_get_free_size(dma)), KB(lowest), KB(heap_caps_get_largest_free_block(dma)), KB(heap_caps_get_free_size(all)),
        KB(heap_caps_get_minimum_free_size(all)), KB(heap_caps_get_free_size(MALLOC_CAP_SPIRAM)), KB(heap_caps_get_minimum_free_size(MALLOC_CAP_SPIRAM)));
    esp_hosted_config_mem_monitor_t ask = { .config = ESP_HOSTED_MEMMONITOR_NO_CHANGE };
    esp_hosted_curr_mem_info_t radio = { 0 };
    if (segap_net_radio(NULL, NULL) == SEGAP_RADIO_UP) net_rpc("memory", esp_hosted_set_mem_monitor(&ask, &radio));
    segap_log(ESP_LOG_INFO, SEGAP_LOG_NET, "frames to the radio since the start: Wi-Fi uplink %lu sent, %lu dropped; hotspot %lu sent, %lu dropped; the radio has %u KB free, largest block %u",
        (unsigned long)f[0].sent, (unsigned long)f[0].dropped, (unsigned long)f[1].sent, (unsigned long)f[1].dropped,
        KB(radio.curr_internal.cap_dma.free_size), KB(radio.curr_internal.cap_dma.largest_free_block));
}

// ---------------------------------------------------------------- traffic (esp32.storage.traffic)

#define HOUR_MS 3600000
static struct { char id[17], name[49]; uint64_t rx, tx; } nets[SEGAP_NETS];     // of this device's own radio and ports
static struct { char name[SEGAP_NAME]; uint64_t rx, tx; } ups[SEGAP_UPLINKS];
static int n_nets;
static bool write_traffic;

void net_traffic_plan(const segap_plan_t *p) {
    write_traffic = p->storage.enabled && p->storage.traffic;
    for (int i = 0; i < p->n_net && i < SEGAP_NETS; i++) {
        if (i >= n_nets || strcmp(nets[i].id, p->net[i].id)) { memset(&nets[i], 0, sizeof nets[i]); strlcpy(nets[i].id, p->net[i].id, sizeof nets[i].id); }
        strlcpy(nets[i].name, p->net[i].name, sizeof nets[i].name);
    }
    n_nets = p->n_net;
}

static uint64_t more(uint64_t now, uint64_t *before) {      // a counter that started again counts from 0
    uint64_t d = now >= *before ? now - *before : now;
    *before = now;
    return d;
}

static void line(const char *kind, const char *name, uint64_t rx, uint64_t tx) {
    time_t t = (time_t)(segap_time_ms() / 1000);
    struct tm u;
    char text[160], plain[49];
    size_t n = 0;
    for (; *name && n < sizeof plain - 1; name++) plain[n++] = *name == ',' || *name == '"' || (unsigned char)*name < ' ' ? ' ' : *name;
    plain[n] = 0;
    gmtime_r(&t, &u);
    size_t k = strftime(text, sizeof text, "%Y-%m-%dT%H:%M:%SZ", &u);
    snprintf(text + k, sizeof text - k, ",%s,%s,%llu,%llu", kind, plain, (unsigned long long)rx, (unsigned long long)tx);
    segap_store_line("traffic", text);
}

void net_traffic_tick(int64_t now) {
    static int64_t next = HOUR_MS;
    if (now < next) return;
    next = now + HOUR_MS;
    bool write = write_traffic && segap_time_ms();
    enum { MAX = 64 };
    net_count_t *c = heap_caps_malloc(MAX * sizeof *c, MALLOC_CAP_SPIRAM);
    segap_uplink_t *u = heap_caps_malloc(SEGAP_UPLINKS * sizeof *u, MALLOC_CAP_SPIRAM);
    int n = c ? net_fwd_counts(c, MAX) : 0;
    for (int k = 0; k < n_nets && c; k++) {
        uint64_t rx = 0, tx = 0;
        char id[17];
        for (int i = 0; i < n; i++) if (net_lan_of(c[i].ip, NULL, NULL, id) && !strcmp(id, nets[k].id)) { rx += c[i].rx; tx += c[i].tx; }
        rx = more(rx, &nets[k].rx);
        tx = more(tx, &nets[k].tx);
        if (write && (rx || tx)) line("network", nets[k].name, rx, tx);
    }
    size_t m = u ? segap_net_uplinks(u, SEGAP_UPLINKS) : 0;
    for (size_t i = 0; i < m; i++) {
        size_t k = 0;
        while (k < SEGAP_UPLINKS && ups[k].name[0] && strcmp(ups[k].name, u[i].name)) k++;
        if (k == SEGAP_UPLINKS) continue;
        strlcpy(ups[k].name, u[i].name, sizeof ups[k].name);
        uint64_t rx = more(u[i].rx, &ups[k].rx), tx = more(u[i].tx, &ups[k].tx);
        if (write && (rx || tx)) line("uplink", u[i].name, rx, tx);
    }
    free(c);
    free(u);
}
