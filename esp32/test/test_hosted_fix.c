// segap_net/src/hosted_fix.c against a model of ESP-Hosted's queue for frames: whatever the radio does, lwIP's task is never held up,
// a radio that keeps up loses nothing, small frames and the other direction get through, and every frame is released exactly
// once. Then the changed entries of its table: where frames lie, and the bus that is free while the writer waits.
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include "esp_heap_caps.h"
#include "esp_netif_types.h"
#include "net_int.h"
#include "port_esp_hosted_host_os.h"
#include "rpc_slave_if.h"
#include "transport_drv.h"

#define SLOTS CONFIG_ESP_HOSTED_SDIO_TX_Q_SIZE
typedef void (*release_t)(void *);
int __wrap_esp_hosted_tx(uint8_t type, uint8_t num, uint8_t *data, uint16_t len, uint8_t zcopy, uint8_t *owner, release_t release, uint8_t flags);
int __real_esp_hosted_tx(uint8_t type, uint8_t num, uint8_t *data, uint16_t len, uint8_t zcopy, uint8_t *owner, release_t release, uint8_t flags);
ctrl_cmd_t *__wrap_rpc_slaveif_wifi_ap_get_sta_list(ctrl_cmd_t *req);
static ctrl_cmd_t *answer;
ctrl_cmd_t *__real_rpc_slaveif_wifi_ap_get_sta_list(ctrl_cmd_t *req) { (void)req; return answer; }

static struct { void *p; release_t release; int len; } q[SLOTS + 1];     // [0]: with the task that writes to the radio
static int n, frame_ms /* for a large one; a small one takes 1 */, given[2], refused[2], released[2], serial;
static int64_t now_ms, done_ms;

static void pass(int64_t ms) {          // the time goes on, the writing task works
    for (; ms; ms--) {
        now_ms++;
        if (!n) { done_ms = now_ms; continue; }
        if (now_ms - done_ms < (q[0].len > 256 || frame_ms > 1000 ? frame_ms : 1)) continue;
        q[0].release(q[0].p);
        n--;
        for (int i = 0; i < n; i++) q[i] = q[i + 1];
        done_ms = now_ms;
    }
}

int __real_esp_hosted_tx(uint8_t type, uint8_t num, uint8_t *data, uint16_t len, uint8_t zcopy, uint8_t *owner, release_t release, uint8_t flags) {
    (void)num; (void)data; (void)zcopy; (void)flags;
    if (type == ESP_SERIAL_IF) { serial++; release(owner); return 0; }
    assert(n < SLOTS);                  // the original would wait here
    q[n].p = owner;
    q[n].len = len;
    q[n++].release = release;
    return 0;
}

static void free_sta(void *p) { released[0]++; free(p); }
static void free_ap(void *p) { released[1]++; free(p); }

static bool send(int ap, int len) {
    uint8_t *b = malloc((size_t)len);
    given[ap]++;
    int e = __wrap_esp_hosted_tx(ap ? ESP_AP_IF : ESP_STA_IF, 0, b, (uint16_t)len, 1, b, ap ? free_ap : free_sta, 0);
    assert(e == 0 || e == ESP_ERR_ESP_NETIF_TX_FAILED);
    if (e) refused[ap]++;
    return e == 0;
}
static void drain(void) {
    pass(100000);
    assert(n == 0 && released[0] == given[0] && released[1] == given[1]);
    net_frames_t f[2];
    static net_frames_t before[2];
    net_hosted_frames(f);
    for (int i = 0; i < 2; i++) {
        assert(f[i].dropped - before[i].dropped == (uint32_t)refused[i] && f[i].sent - before[i].sent == (uint32_t)(given[i] - refused[i]));
        before[i] = f[i];
        given[i] = refused[i] = released[i] = 0;
    }
}

static void test_frames(void) {
    frame_ms = 1;                       // as fast as they come
    for (int i = 0; i < 1000; i++) { send(i % 3 == 0, 1514); pass(1); }
    assert(!refused[0] && !refused[1]);
    drain();
    for (int i = 0; i < SLOTS / 2; i++) send(1, 1514);      // a burst
    assert(!refused[1]);
    drain();

    frame_ms = 4;                       // a download by a hotspot device, twice as fast as the radio, with its acknowledgements
    for (int i = 0; i < 4000; i++) { send(1, 1514); if (i % 2) send(0, 66); pass(2); }
    printf("download: %d of %d large frames dropped, %d of %d acknowledgements\n", refused[1], given[1], refused[0], given[0]);
    assert(refused[1] > 1000 && refused[1] < 3200);
    drain();
    frame_ms = 2;                       // both directions at full speed, and a ping now and then
    int pings = 0, answers = 0;
    for (int i = 0; i < 4000; i++) {
        for (int k = 0; k < 3; k++) { send(1, 1514); send(0, 1514); }
        if (i % 10 == 0) { pings++; answers += send(i % 20 == 0, 98); }
        pass(2);
    }
    printf("both directions: Wi-Fi %d of %d, hotspot %d of %d sent, %d of %d pings\n", given[0] - refused[0], given[0], given[1] - refused[1], given[1], answers, pings);
    assert(answers == pings);
    int sta = given[0] - refused[0], ap = given[1] - refused[1];
    assert(sta > ap * 2 / 3 && ap > sta * 2 / 3);
    drain();

    frame_ms = 1 << 30;                 // it hangs: one interface can't take all places, and small ones find room for a while
    int large = 0, other = 0, small = 0;
    while (send(1, 1514)) large++;
    while (send(0, 257)) other++;
    while (send(0, 256)) small++;
    assert(large > SLOTS / 3 && large < SLOTS * 3 / 4 && other > 0 && small >= SLOTS / 5 && large + other + small == SLOTS);
    for (int i = 0; i < 1000; i++) assert(!send(i & 1, 1 + i));
    frame_ms = 1;                       // it recovers
    drain();
    assert(send(0, 1514) && send(1, 60));
    drain();

    uint8_t *b = malloc(1);             // the radio's own messages are left alone
    assert(__wrap_esp_hosted_tx(ESP_SERIAL_IF, 0, b, 1, 0, b, free, 0) == 0 && serial == 1);
}

// ---------------------------------------------------------------- the table

static int alloc_caps, alloc_fails;
void *heap_caps_malloc_prefer(size_t size, size_t num, ...) {
    va_list a;
    va_start(a, num);
    void *p = NULL;
    for (size_t i = 0; i < num && !p; i++) {
        alloc_caps = va_arg(a, int);
        if ((int)i >= alloc_fails) p = malloc(size);
    }
    va_end(a);
    return p;
}

static int task_a, task_b, bus_mutex, rpc_mutex;
static TaskHandle_t running = &task_a;
static void *held;                      // by the running task
static uint32_t slept;
static bool free_while_asleep;
TaskHandle_t xTaskGetCurrentTaskHandle(void) { return running; }
static int lock(void *m, int ms) { (void)ms; assert(!held); held = m; return 0; }
static int unlock(void *m) { assert(held == m); held = NULL; return 0; }
void vTaskDelay(uint32_t ticks) { slept += ticks; free_while_asleep = !held; assert(ticks); }
hosted_osi_funcs_t g_hosted_osi_funcs = { ._h_malloc = malloc, ._h_lock_mutex = lock, ._h_unlock_mutex = unlock };

static void test_table(void) {
    net_hosted_mend();
    net_hosted_mend();                  // a second time changes nothing
    hosted_osi_funcs_t *f = &g_hosted_osi_funcs;
    alloc_caps = 0;
    free(f->_h_malloc(8));
    assert(!alloc_caps);
    free(f->_h_malloc(1514));
    assert(alloc_caps & MALLOC_CAP_SPIRAM);
    alloc_fails = 1;                    // no PSRAM left: internal memory, for ESP-Hosted stops the board when it gets none
    void *p = f->_h_malloc(1514);
    assert(p && (alloc_caps & MALLOC_CAP_INTERNAL));
    free(p);

    f->_h_lock_mutex(&bus_mutex, -1);   // the first pause: the bus isn't known yet
    f->_h_usleep(400);
    assert(held == &bus_mutex && !free_while_asleep && slept == 1);
    f->_h_unlock_mutex(&bus_mutex);
    f->_h_lock_mutex(&bus_mutex, -1);
    slept = 0;
    for (int us = 400; us <= 20000; us += 400) {
        f->_h_usleep((unsigned)us);
        assert(free_while_asleep && held == &bus_mutex);
    }
    printf("without a free buffer in the radio for %u ms the writer gives up\n", slept);
    assert(slept > 400 && slept < 600);
    f->_h_unlock_mutex(&bus_mutex);
    running = &task_b;                  // another task's lock isn't taken for the bus
    f->_h_lock_mutex(&rpc_mutex, -1);
    f->_h_unlock_mutex(&rpc_mutex);
    running = &task_a;
    held = &bus_mutex;
    f->_h_usleep(400);
    assert(free_while_asleep && held == &bus_mutex);
}

int main(void) {
    test_frames();
    test_table();
    ctrl_cmd_t *r = __wrap_rpc_slaveif_wifi_ap_get_sta_list(NULL);
    assert(r && r->resp_event_status == ESP_FAIL);
    answer = r;                         // an answer is passed on as it is
    assert(__wrap_rpc_slaveif_wifi_ap_get_sta_list(NULL) == r);
    free(r);
    puts("hosted_fix: ok");
}
