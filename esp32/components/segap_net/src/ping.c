// diag.ping: in the caller's task, with a socket of its own.
#include <string.h>
#include "esp_random.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "lwip/dns.h"
#include "lwip/sockets.h"
#include "lwip/tcpip.h"
#include "up_int.h"
#include "uplink_rules.h"

esp_err_t net_bind(int sock, esp_netif_t *netif) {
    struct ifreq r = { 0 };
    esp_err_t e = esp_netif_get_netif_impl_name(netif, r.ifr_name);
    if (e != ESP_OK) return e;
    return setsockopt(sock, SOL_SOCKET, SO_BINDTODEVICE, &r, sizeof r) ? ESP_FAIL : ESP_OK;
}

// lwIP's own lookup may take longer than the caller wants to wait, and then still answers: the last one frees this.
typedef struct { SemaphoreHandle_t done; int users; uint32_t ip; char name[128]; } lookup_t;

static void lookup_leave(lookup_t *l) {
    net_lock();
    bool last = --l->users == 0;
    net_unlock();
    if (last) { vSemaphoreDelete(l->done); free(l); }
}

static void lookup_found(const char *name, const ip_addr_t *a, void *arg) {
    lookup_t *l = arg;
    if (a && IP_IS_V4(a)) l->ip = ip_2_ip4(a)->addr;
    xSemaphoreGive(l->done);
    lookup_leave(l);
}

static void lookup_start(void *arg) {           // in lwIP's task
    lookup_t *l = arg;
    ip_addr_t a;
    err_t e = dns_gethostbyname_addrtype(l->name, &a, lookup_found, l, LWIP_DNS_ADDRTYPE_IPV4);
    if (e != ERR_INPROGRESS) lookup_found(l->name, e == ERR_OK ? &a : NULL, l);
}

static esp_err_t lookup(const char *name, uint32_t *ip, uint32_t timeout_ms) {
    if (net_ip_parse(name, ip)) { *ip = lwip_htonl(*ip); return ESP_OK; }
    if (net_host_get(name, ip)) return ESP_OK;
    lookup_t *l = strlen(name) < sizeof l->name ? calloc(1, sizeof *l) : NULL;
    if (l) l->done = xSemaphoreCreateBinary();
    if (!l || !l->done) { free(l); return ESP_ERR_NO_MEM; }
    strcpy(l->name, name);
    l->users = 2;
    if (tcpip_callback(lookup_start, l) != ERR_OK) { l->users = 1; lookup_leave(l); return ESP_FAIL; }
    bool in_time = xSemaphoreTake(l->done, pdMS_TO_TICKS(timeout_ms)) == pdTRUE;
    *ip = in_time ? l->ip : 0;
    lookup_leave(l);
    return *ip ? ESP_OK : ESP_ERR_NOT_FOUND;
}

// Milliseconds until the answer, < 0 = none.
static float one(int sock, uint32_t ip, uint16_t id, uint16_t seq, int timeout_ms) {
    uint8_t p[128];
    struct sockaddr_in to = { .sin_family = AF_INET, .sin_addr.s_addr = ip };
    size_t n = net_ping_build(p, id, seq);
    int64_t t0 = esp_timer_get_time(), end = t0 + (int64_t)timeout_ms * 1000;
    if (sendto(sock, p, n, 0, (struct sockaddr *)&to, sizeof to) != (int)n) { vTaskDelay(pdMS_TO_TICKS(timeout_ms)); return -1; }
    for (int64_t left; (left = end - esp_timer_get_time()) > 0;) {
        struct timeval tv = { .tv_sec = left / 1000000, .tv_usec = left % 1000000 };
        if (tv.tv_sec == 0 && tv.tv_usec < 1000) tv.tv_usec = 1000;     // 0 would wait for ever
        setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
        int got = recv(sock, p, sizeof p, 0);
        if (got > 0 && net_ping_answer(p, (size_t)got, lwip_ntohl(ip), id, seq)) return (float)(esp_timer_get_time() - t0) / 1000;
    }
    return -1;
}

esp_err_t segap_net_ping(const char *target, const char *uplink, int count, int timeout_ms, segap_ping_t *out, segap_why_t *why) {
    memset(out, 0, sizeof *out);
    if (!target || !*target) return segap_fail(why, ESP_ERR_INVALID_ARG, "Give an address or a name");
    if (count < 1 || count > 10 || timeout_ms < 1 || timeout_ms > 60000) return segap_fail(why, ESP_ERR_INVALID_ARG, "1 to 10 pings, each up to 60 seconds");
    esp_netif_t *netif = uplink ? net_uplink_find(uplink) : NULL;
    if (uplink && !netif) return segap_fail(why, ESP_ERR_NOT_FOUND, "The uplink %.23s is not connected", uplink);
    uint32_t ip;
    esp_err_t e = lookup(target, &ip, 5000);
    if (e != ESP_OK) return segap_fail(why, e, "%.100s: the name was not found", target);
    int s = socket(AF_INET, SOCK_RAW, IPPROTO_ICMP);
    if (s < 0) return segap_fail(why, ESP_ERR_NO_MEM, "No free socket");
    if (netif && (e = net_bind(s, netif)) != ESP_OK) { close(s); return segap_fail(why, e, "The uplink %.23s is not ready", uplink); }
    uint16_t id = (uint16_t)(1 + esp_random() % NET_PING_IDS);
    float sum = 0;
    for (int i = 0; i < count; i++) {
        float ms = one(s, ip, id, (uint16_t)(i + 1), timeout_ms);
        out->sent++;
        if (ms < 0) continue;
        if (!out->received++ || ms < out->min_ms) out->min_ms = ms;
        if (ms > out->max_ms) out->max_ms = ms;
        sum += ms;
        int rest = (timeout_ms < 200 ? timeout_ms : 200) - (int)ms;
        if (i + 1 < count && rest > 0) vTaskDelay(pdMS_TO_TICKS(rest));
    }
    close(s);
    if (out->received) out->avg_ms = sum / (float)out->received;
    return ESP_OK;
}
