// The memory's lowest values, and a line in the log about them after heavy load. In sg_net.
#include "esp_heap_caps.h"
#include "esp_hosted_misc.h"
#include "net_int.h"
#include "wifi_rules.h"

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
