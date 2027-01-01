// The time: SNTP, the server's clock as a stopgap. The chip's clock goes on through a restart, so it counts when plausible.
#include <sys/time.h>
#include "esp_netif_sntp.h"
#include "esp_sntp.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "net_int.h"

#define PLAUSIBLE_S 1767225600      // 2026-01-01
static const char *const servers[] = { "pool.ntp.org", "time.cloudflare.com", "time.google.com" };
static volatile bool synced;

int64_t segap_time_ms(void) {
    struct timeval t;
    gettimeofday(&t, NULL);
    return t.tv_sec < PLAUSIBLE_S ? 0 : (int64_t)t.tv_sec * 1000 + t.tv_usec / 1000;
}

bool segap_time_wait(uint32_t timeout_ms) {
    int64_t end = net_ms() + timeout_ms;
    while (!segap_time_ms()) {
        if (net_ms() >= end) return false;
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    return true;
}

void segap_time_hint(int64_t ms) {
    if (synced || ms / 1000 < PLAUSIBLE_S) return;
    int64_t now = segap_time_ms(), off = now - ms;
    if (now && off > -2000 && off < 2000) return;       // good enough: no jumps for an answer's travel time
    struct timeval t = { .tv_sec = (time_t)(ms / 1000), .tv_usec = (suseconds_t)(ms % 1000 * 1000) };
    settimeofday(&t, NULL);
}

static void on_sync(struct timeval *t) {
    if (!synced) segap_log(ESP_LOG_INFO, SEGAP_LOG_NET, "the clock is set");
    synced = true;
}

void net_clock_tick(bool uplink) {
    static int64_t next;
    static unsigned at;
    int64_t now = net_ms();
    if (synced || !uplink || now < next) return;
    next = now + 30000;
    if (!at) {
        esp_sntp_config_t c = ESP_NETIF_SNTP_DEFAULT_CONFIG(servers[0]);
        c.sync_cb = on_sync;
        if (esp_netif_sntp_init(&c) != ESP_OK) return;
    } else {
        esp_sntp_setservername(0, servers[at % 3]);
        esp_netif_sntp_start();
    }
    at++;
}
