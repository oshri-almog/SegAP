// Names for the hotspot's devices while the board is new: every name leads to the board, so that a phone opens the setup page by
// itself. Devices keep the DNS server they were given, so once the page has a password the questions go on to the uplink's
// DNS server. Runs only in a start without a password; later starts give out the configured servers directly.
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_random.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/task.h"
#include "lwip/sockets.h"
#include "dns_rules.h"
#include "net_int.h"

#define PACKET 1500
#define WAITING 32              // questions on their way; a new one takes the oldest one's place
static volatile bool failed;    // the task gave up: devices must not be sent to a server that isn't there
static struct { uint16_t id, own; uint32_t server; struct sockaddr_in from; } waiting[WAITING];

static int open_socket(uint16_t port) {
    int s = socket(AF_INET, SOCK_DGRAM, 0);
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = lwip_htons(port) };
    if (s >= 0 && bind(s, (struct sockaddr *)&a, sizeof a) == 0) return s;
    if (s >= 0) close(s);
    return -1;
}

static bool from_hotspot(uint32_t ip) {         // nobody on an uplink's network may ask
    segap_hotspot_t h;
    segap_net_hotspot(&h);
    return h.state == SEGAP_AP_RUNNING && ((ip ^ h.ip.addr) & h.mask.addr) == 0;
}

static void question(int inside, int outside, uint8_t *p, size_t size) {
    static unsigned next;
    struct sockaddr_in from;
    socklen_t fl = sizeof from;
    int n = recvfrom(inside, p, size, 0, (struct sockaddr *)&from, &fl);
    if (n < 12 || !from_hotspot(from.sin_addr.s_addr)) return;
    esp_ip4_addr_t dns[2];
    segap_hotspot_t h;
    segap_net_dns(dns);
    segap_net_hotspot(&h);
    bool lead = segap_web_in_setup();
    if (lead || !dns[0].addr) {
        size_t k = net_dns_answer(p, (size_t)n, size, lead ? lwip_ntohl(h.ip.addr) : 0);
        if (k) sendto(inside, p, k, 0, (struct sockaddr *)&from, fl);
        return;
    }
    unsigned i = next++ % WAITING;
    waiting[i].id = (uint16_t)(p[0] << 8 | p[1]);
    waiting[i].own = (uint16_t)((esp_random() & ~(WAITING - 1u)) | i);      // the low bits find the entry again
    waiting[i].server = dns[0].addr;
    waiting[i].from = from;
    p[0] = (uint8_t)(waiting[i].own >> 8);
    p[1] = (uint8_t)waiting[i].own;
    struct sockaddr_in to = { .sin_family = AF_INET, .sin_port = lwip_htons(53), .sin_addr.s_addr = dns[0].addr };
    sendto(outside, p, (size_t)n, 0, (struct sockaddr *)&to, sizeof to);
}

static void answer(int inside, int outside, uint8_t *p, size_t size) {
    struct sockaddr_in from;
    socklen_t fl = sizeof from;
    int n = recvfrom(outside, p, size, 0, (struct sockaddr *)&from, &fl);
    if (n < 12) return;
    uint16_t own = (uint16_t)(p[0] << 8 | p[1]);
    unsigned i = own % WAITING;
    if (!waiting[i].server || waiting[i].own != own || waiting[i].server != from.sin_addr.s_addr || from.sin_port != lwip_htons(53)) return;
    waiting[i].server = 0;
    p[0] = (uint8_t)(waiting[i].id >> 8);
    p[1] = (uint8_t)waiting[i].id;
    sendto(inside, p, (size_t)n, 0, (struct sockaddr *)&waiting[i].from, sizeof waiting[i].from);
}

static void dns_task(void *arg) {
    int inside = open_socket(53), outside = open_socket(0);
    uint8_t *p = heap_caps_malloc(PACKET, MALLOC_CAP_SPIRAM);
    if (inside < 0 || outside < 0 || !p) segap_log(ESP_LOG_WARN, SEGAP_LOG_NET, "the hotspot has no DNS server: open the setup page by its address");
    else for (;;) {
        fd_set r;
        FD_ZERO(&r);
        FD_SET(inside, &r);
        FD_SET(outside, &r);
        if (select((inside > outside ? inside : outside) + 1, &r, NULL, NULL, NULL) <= 0) { vTaskDelay(pdMS_TO_TICKS(1000)); continue; }
        if (FD_ISSET(inside, &r)) question(inside, outside, p, PACKET);
        if (FD_ISSET(outside, &r)) answer(inside, outside, p, PACKET);
    }
    failed = true;
    if (inside >= 0) close(inside);
    if (outside >= 0) close(outside);
    free(p);
    vTaskDeleteWithCaps(NULL);
}

bool net_hotspot_dns(void) {
    static bool runs;
    if (!runs && segap_web_in_setup())
        runs = xTaskCreateWithCaps(dns_task, "sg_dns", 4096, NULL, 4, NULL, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) == pdPASS;
    return runs && !failed && segap_web_in_setup();
}
