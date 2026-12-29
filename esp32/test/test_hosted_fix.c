// segap_net/src/hosted_fix.c against a model of ESP-Hosted's queue for frames: a radio that hangs must not hold up lwIP's task,
// one that is only busy loses nothing, and every frame is released exactly once.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include "rpc_slave_if.h"
#include "transport_drv.h"

#define SLOTS CONFIG_ESP_HOSTED_SDIO_TX_Q_SIZE
typedef void (*release_t)(void *);
int __wrap_esp_hosted_tx(uint8_t type, uint8_t num, uint8_t *data, uint16_t len, uint8_t zcopy, uint8_t *owner, release_t release, uint8_t flags);
int __real_esp_hosted_tx(uint8_t type, uint8_t num, uint8_t *data, uint16_t len, uint8_t zcopy, uint8_t *owner, release_t release, uint8_t flags);
ctrl_cmd_t *__wrap_rpc_slaveif_wifi_ap_get_sta_list(ctrl_cmd_t *req);
ctrl_cmd_t *__real_rpc_slaveif_wifi_ap_get_sta_list(ctrl_cmd_t *req) { (void)req; return NULL; }

static struct { void *p; release_t release; } q[SLOTS + 1];     // [0]: with the task that writes to the radio
static int n, frame_ms, refused, released_sta, released_ap, serial;
static int64_t now_ms, done_ms;

int64_t esp_timer_get_time(void) { return now_ms * 1000; }

static void pass(int64_t ms) {          // the time goes on, the writing task works
    for (; ms; ms--) {
        now_ms++;
        if (!n) { done_ms = now_ms; continue; }
        if (now_ms - done_ms < frame_ms) continue;
        q[0].release(q[0].p);
        n--;
        for (int i = 0; i < n; i++) q[i] = q[i + 1];
        done_ms = now_ms;
    }
}

int __real_esp_hosted_tx(uint8_t type, uint8_t num, uint8_t *data, uint16_t len, uint8_t zcopy, uint8_t *owner, release_t release, uint8_t flags) {
    (void)num; (void)data; (void)len; (void)zcopy; (void)flags;
    if (type == ESP_SERIAL_IF) { serial++; release(owner); return 0; }
    while (n == SLOTS + 1) pass(1);     // for ever, as the original
    q[n].p = owner;
    q[n++].release = release;
    return 0;
}

static void free_sta(void *p) { released_sta++; free(p); }
static void free_ap(void *p) { released_ap++; free(p); }

static int64_t send(int frames, int every_ms) {     // the longest time one frame held up the caller
    int64_t worst = 0;
    refused = 0;
    for (int i = 0; i < frames; i++) {
        bool ap = i % 3 == 0;
        uint8_t *b = malloc(64);
        int64_t t = now_ms;
        if (__wrap_esp_hosted_tx(ap ? ESP_AP_IF : ESP_STA_IF, 0, b, 64, 1, b, ap ? free_ap : free_sta, 0)) refused++;
        if (now_ms - t > worst) worst = now_ms - t;
        pass(every_ms);
    }
    return worst;
}
static void drain(int frames) {
    pass(100000);
    assert(n == 0 && released_sta + released_ap == frames);
    released_sta = released_ap = 0;
}

int main(void) {
    frame_ms = 1;                       // as fast as they come
    assert(send(1000, 1) == 0 && refused == 0);
    drain(1000);
    frame_ms = 4;                       // busy: the caller waits, nothing is lost
    send(1000, 0);
    assert(refused == 0);
    drain(1000);
    pass(3600000);                      // a burst after a long pause
    assert(send(SLOTS + 1, 0) == 0 && refused == 0);
    drain(SLOTS + 1);

    frame_ms = 500;                     // it hangs
    int64_t from = now_ms, worst = send(1000, 1), took = now_ms - from;
    printf("a hanging radio: 1000 frames held up the caller for %d ms in all, at most %d ms at once\n", (int)(took - 1000), (int)worst);
    assert(worst <= 500 && took < 4000 && refused > 900);
    drain(1000);
    frame_ms = 1;                       // it recovers
    assert(send(1000, 1) == 0 && refused == 0);
    drain(1000);

    uint8_t *b = malloc(1);             // the radio's own messages are left alone
    assert(__wrap_esp_hosted_tx(ESP_SERIAL_IF, 0, b, 1, 0, b, free, 0) == 0 && serial == 1);
    ctrl_cmd_t *r = __wrap_rpc_slaveif_wifi_ap_get_sta_list(NULL);
    assert(r && r->resp_event_status == ESP_FAIL);
    free(r);
    puts("hosted_fix: ok");
}
