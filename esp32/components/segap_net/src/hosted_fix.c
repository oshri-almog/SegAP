// Faults of ESP-Hosted 2.13.1, mended from outside: the linker leads two of its inner calls here (CMakeLists.txt), and
// net_hosted_mend() changes three entries of its table of system functions.
#include <stdatomic.h>
#include <stdbool.h>
#include <stdlib.h>
#include "esp_heap_caps.h"
#include "esp_netif_types.h"
#include "net_int.h"
#include "port_esp_hosted_host_os.h"
#include "rpc_slave_if.h"
#include "transport_drv.h"

// ---------------------------------------------------------------- the hotspot's devices
// It crashes the board when the radio doesn't answer the question for them in time (issue 288: rpc_wifi_ap_get_sta_list reads
// through a NULL answer).

ctrl_cmd_t *__real_rpc_slaveif_wifi_ap_get_sta_list(ctrl_cmd_t *req);
ctrl_cmd_t *__wrap_rpc_slaveif_wifi_ap_get_sta_list(ctrl_cmd_t *req);

ctrl_cmd_t *__wrap_rpc_slaveif_wifi_ap_get_sta_list(ctrl_cmd_t *req) {
    ctrl_cmd_t *r = __real_rpc_slaveif_wifi_ap_get_sta_list(req);
    if (r || !(r = calloc(1, sizeof *r))) return r;
    r->msg_type = RPC_TYPE__Resp;
    r->msg_id = RPC_ID__Resp_WifiApGetStaList;
    r->resp_event_status = ESP_FAIL;        // the caller frees the answer and returns this
    return r;
}

// ---------------------------------------------------------------- frames for the radio
// ESP-Hosted waits without limit for a place in its queue, and that in lwIP's task: while the radio is busy (or hangs) nothing
// moves over USB, Ethernet or Tailscale either, and received frames pile up in front of lwIP. So a frame that finds no place is
// dropped here, and the original never waits. Small frames (acknowledgements, pings, DNS, ARP) find room when large ones no longer
// do, and both directions get the same share.

#define ALL CONFIG_ESP_HOSTED_SDIO_TX_Q_SIZE    // not more: then the queue has room, and so has the pool the frames lie in
#define LARGE (ALL - ALL / 5)                   // of these for large frames
#define SMALL 256                               // bytes

int __real_esp_hosted_tx(uint8_t type, uint8_t num, uint8_t *data, uint16_t len, uint8_t zcopy, uint8_t *owner, void (*release)(void *), uint8_t flags);
int __wrap_esp_hosted_tx(uint8_t type, uint8_t num, uint8_t *data, uint16_t len, uint8_t zcopy, uint8_t *owner, void (*release)(void *), uint8_t flags);

// [0] station, [1] hotspot
static atomic_int waiting[2];               // given to ESP-Hosted and not released yet
static atomic_uint sent[2], dropped[2];
static void (*release_real[2])(void *);

static void sta_left(void *p) { atomic_fetch_sub(&waiting[0], 1); release_real[0](p); }
static void ap_left(void *p) { atomic_fetch_sub(&waiting[1], 1); release_real[1](p); }

static bool room(int i, uint16_t len) {
    int own = atomic_load(&waiting[i]), all = own + atomic_load(&waiting[!i]);
    // three times what is left: 3/4 of the places for one interface alone, 3/7 for each of two that both want all
    return len <= SMALL ? all < ALL : own < 3 * (LARGE - all);
}

// Only lwIP's task sends these frames.
int __wrap_esp_hosted_tx(uint8_t type, uint8_t num, uint8_t *data, uint16_t len, uint8_t zcopy, uint8_t *owner, void (*release)(void *), uint8_t flags) {
    if ((type != ESP_STA_IF && type != ESP_AP_IF) || !release || !owner) return __real_esp_hosted_tx(type, num, data, len, zcopy, owner, release, flags);
    int i = type == ESP_AP_IF;
    if (!room(i, len)) {
        atomic_fetch_add(&dropped[i], 1);
        release(owner);
        return ESP_ERR_ESP_NETIF_TX_FAILED;
    }
    release_real[i] = release;              // always the same one
    atomic_fetch_add(&waiting[i], 1);
    atomic_fetch_add(&sent[i], 1);
    return __real_esp_hosted_tx(type, num, data, len, zcopy, owner, i ? ap_left : sta_left, flags);
}

void net_hosted_frames(net_frames_t out[2]) {
    for (int i = 0; i < 2; i++) out[i] = (net_frames_t){ .sent = atomic_load(&sent[i]), .dropped = atomic_load(&dropped[i]) };
}

// ---------------------------------------------------------------- received frames
// Each is copied into a malloc() of its own, which lies in internal memory, and lwIP keeps up to CONFIG_LWIP_TCPIP_RECVMBOX_SIZE of
// them waiting, plus what sockets haven't read: over 100 KB. Nothing of it is ever reached by DMA, so it can lie in PSRAM.

#define TINY 64

static void *hosted_malloc_psram(size_t n) {
    return n > TINY ? heap_caps_malloc_prefer(n, 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) : malloc(n);
}

// ---------------------------------------------------------------- waiting for the radio
// While the radio has no free buffer, the task that writes to it looks again after 0.4 ms, 0.8 ms, ... 20 ms, half a second in all,
// and keeps the bus locked all that time: nothing is read from the radio, which then loses what it receives. Here the bus is free
// during these pauses, and the first ten are 1 ms. sdio_drv.c uses _h_usleep nowhere else.

static int (*lock_real)(void *mutex, int timeout_ms);
static _Atomic(TaskHandle_t) writer;
static void *bus;                           // the mutex the writer took last, its only one. Only the writer uses this variable

static int hosted_lock(void *mutex, int timeout_ms) {
    int e = lock_real(mutex, timeout_ms);
    if (e == 0 && atomic_load(&writer) == xTaskGetCurrentTaskHandle()) bus = mutex;
    return e;
}

static unsigned hosted_pause(unsigned us) {
    TaskHandle_t me = xTaskGetCurrentTaskHandle();
    if (atomic_load(&writer) != me) { bus = NULL; atomic_store(&writer, me); }      // the first time the bus stays locked: it isn't known yet
    void *m = bus;
    if (m) g_hosted_osi_funcs._h_unlock_mutex(m);
    vTaskDelay(us <= 4000 ? 1 : pdMS_TO_TICKS(us / 1000));
    if (m) lock_real(m, HOSTED_BLOCK_MAX);
    return 0;
}

void net_hosted_mend(void) {
    if (lock_real) return;
    lock_real = g_hosted_osi_funcs._h_lock_mutex;
    g_hosted_osi_funcs._h_lock_mutex = hosted_lock;
    g_hosted_osi_funcs._h_usleep = hosted_pause;
    g_hosted_osi_funcs._h_malloc = hosted_malloc_psram;
}
