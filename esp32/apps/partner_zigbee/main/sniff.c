// Listens to 802.15.4, whatever it is: Zigbee, Thread or others. Without the Zigbee stack.
#include <stdio.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "esp_attr.h"
#include "esp_ieee802154.h"
#include "partner.h"

typedef struct { int8_t rssi; uint8_t lqi, channel, len, data[48]; } frame_t;
static QueueHandle_t s_q, s_ed;
static volatile uint32_t s_dropped, s_frames;
static volatile int8_t s_best;
static volatile bool s_show;

static IRAM_ATTR void on_rx(uint8_t *f, esp_ieee802154_frame_info_t *i) {
    frame_t x = { .rssi = i->rssi, .lqi = i->lqi, .channel = i->channel, .len = f[0] };
    for (int k = 0; k < (int)sizeof x.data && k < f[0]; k++) x.data[k] = f[1 + k];
    esp_ieee802154_receive_handle_done(f);
    s_frames++;
    if (x.rssi > s_best) s_best = x.rssi;
    BaseType_t w = pdFALSE;
    if (s_show && !xQueueSendFromISR(s_q, &x, &w)) s_dropped++;
    portYIELD_FROM_ISR(w);
}

static IRAM_ATTR void on_sfd(void) {}
static IRAM_ATTR void on_sent(const uint8_t *f, const uint8_t *ack, esp_ieee802154_frame_info_t *i) { if (ack) esp_ieee802154_receive_handle_done(ack); }
static IRAM_ATTR void on_not_sent(const uint8_t *f, esp_ieee802154_tx_error_t e) {}
static IRAM_ATTR void on_tx_sfd(uint8_t *f) {}
static IRAM_ATTR void on_energy(int8_t power) {
    BaseType_t w = pdFALSE;
    xQueueOverwriteFromISR(s_ed, &power, &w);
    portYIELD_FROM_ISR(w);
}

static const char *address(const uint8_t *d, int mode, char *b, size_t n) {
    if (mode == 2) snprintf(b, n, "0x%04x", d[0] | d[1] << 8);
    else if (mode == 3) snprintf(b, n, "%02x%02x%02x%02x%02x%02x%02x%02x", d[7], d[6], d[5], d[4], d[3], d[2], d[1], d[0]);
    else snprintf(b, n, "-");
    return b;
}

static void print(const frame_t *x) {
    static const char *const T[] = { "beacon", "data", "ack", "command", "type 4", "multipurpose", "type 6", "type 7" };
    static const char *const C[] = { "?", "association request", "association answer", "disassociation", "data request", "PAN conflict", "orphan", "beacon request" };
    char from[20] = "-", to[20] = "-", pan[8] = "-", more[80] = "";
    int len = x->len >= 2 ? x->len - 2 : 0, have = len < (int)sizeof x->data ? len : (int)sizeof x->data;     // without the checksum
    if (have < 2) return;
    const uint8_t *d = x->data;
    int fcf = d[0] | d[1] << 8, type = fcf & 7, dm = fcf >> 10 & 3, sm = fcf >> 14 & 3, ver = fcf >> 12 & 3;
    bool sec = fcf & 8;
    int p = 2;
    if (type <= 3 && !(ver == 2 && fcf & 0x100) && have > p) {
        snprintf(more, sizeof more, "seq %u", d[p]);
        p++;
    }
    if (type <= 3 && type != 2 && ver < 2) {
        int need = (dm ? 2 : 0) + (dm == 2 ? 2 : dm == 3 ? 8 : 0);
        if (dm && p + need <= have) {
            snprintf(pan, sizeof pan, "0x%04x", d[p] | d[p + 1] << 8);
            address(d + p + 2, dm, to, sizeof to);
        }
        p += need;
        bool own = sm && !(fcf & 0x40);
        need = (own ? 2 : 0) + (sm == 2 ? 2 : sm == 3 ? 8 : 0);
        if (sm && p + need <= have) {
            if (own && !dm) snprintf(pan, sizeof pan, "0x%04x", d[p] | d[p + 1] << 8);
            address(d + p + (own ? 2 : 0), sm, from, sizeof from);
        }
        p += need;
        size_t k = strlen(more);
        if (type == 3 && !sec && p < have) snprintf(more + k, sizeof more - k, ", %s", d[p] < 8 ? C[d[p]] : "other command");
        // beacon: superframe (2), GTS (1), pending (1), then the protocol: 0 is Zigbee, 3 is Thread
        else if (type == 0 && p + 5 <= have) snprintf(more + k, sizeof more - k, ", %s, %s for joining", d[p + 4] == 0 ? "Zigbee" : d[p + 4] == 3 ? "Thread" : "other",
            d[p + 1] & 0x80 ? "OPEN" : "closed");
        else if (type == 1 && sec) snprintf(more + k, sizeof more - k, ", encrypted by the MAC (Thread does that, Zigbee doesn't)");
    }
    say("ch %u rssi %d lqi %u len %u %s%s pan %s %s -> %s %s", x->channel, x->rssi, x->lqi, x->len, T[type], ver == 2 ? " (2015)" : "", pan, from, to, more);
}

static void task(void *arg) {
    frame_t x;
    uint32_t told = 0;
    for (;;) {
        if (xQueueReceive(s_q, &x, pdMS_TO_TICKS(500))) print(&x);
        if (s_dropped != told) say("%lu frames were not shown, too fast", (unsigned long)((told = s_dropped)));
    }
}

static void tune(int channel) {
    esp_ieee802154_set_channel(channel);
    esp_ieee802154_receive();
}

static int cmd_listen(int n, char **v) {
    long c = g_channel ? g_channel : 15;
    if (n > 1 && !number(v[1], 11, 26, &c)) return 0;
    s_frames = s_dropped = 0;
    s_show = true;
    tune(c);
    say("listening on channel %ld, %ld MHz. \"off\" ends it", c, 2405 + 5 * (c - 11));
    return 0;
}

static int cmd_off(int n, char **v) {
    s_show = false;
    esp_ieee802154_sleep();
    say("stopped, %lu frames", (unsigned long)s_frames);
    return 0;
}

static int cmd_scan(int n, char **v) {
    static uint8_t ask[] = { 10, 0x03, 0x08, 0, 0xFF, 0xFF, 0xFF, 0xFF, 0x07, 0, 0 };     // beacon request: every Zigbee router and coordinator answers
    bool quiet = n > 1 && !strcmp(v[1], "quiet");
    uint32_t total = 0;
    say("channels 11 to 26, 0.6 s each%s", quiet ? ", only listening" : ", with a beacon request");
    s_show = true;
    for (int c = 11; c <= 26; c++) {
        int8_t e, most = -127;
        tune(c);
        for (int k = 0; k < 5; k++) {
            xQueueReset(s_ed);
            if (esp_ieee802154_energy_detect(1000) == ESP_OK && xQueueReceive(s_ed, &e, pdMS_TO_TICKS(100)) && e > most) most = e;
        }
        s_frames = 0;
        s_best = -127;
        esp_ieee802154_receive();
        if (!quiet) {
            ask[3]++;
            esp_ieee802154_transmit(ask, true);
        }
        vTaskDelay(pdMS_TO_TICKS(500));
        if (s_frames) say("channel %d: energy %d dBm, %lu frames, strongest %d dBm", c, most, (unsigned long)s_frames, s_best);
        else say("channel %d: energy %d dBm, no frames", c, most);
        total += s_frames;
    }
    s_show = false;
    esp_ieee802154_sleep();
    say("scan ended, %lu frames", (unsigned long)total);
    return 0;
}

void sniff_start(void) {
    s_q = xQueueCreate(64, sizeof(frame_t));
    s_ed = xQueueCreate(1, sizeof(int8_t));
    esp_ieee802154_event_cb_list_t cb = { .rx_done_cb = on_rx, .rx_sfd_done_cb = on_sfd, .tx_done_cb = on_sent, .tx_failed_cb = on_not_sent,
        .tx_sfd_done_cb = on_tx_sfd, .ed_done_cb = on_energy };
    ESP_ERROR_CHECK(esp_ieee802154_event_callback_list_register(cb));       // ours, not the Zigbee library's
    ESP_ERROR_CHECK(esp_ieee802154_enable());
    esp_ieee802154_set_promiscuous(true);
    esp_ieee802154_set_rx_when_idle(true);
    command("listen", "listen [channel]: show every 802.15.4 frame", cmd_listen);
    command("off", "stop listening", cmd_off);
    command("scan", "scan [quiet]: energy and frames of all 16 channels; asks for beacons unless quiet", cmd_scan);
    xTaskCreate(task, "sniff", 4096, NULL, 5, NULL);
    say("listener. Type: listen [channel], scan, off");
}
