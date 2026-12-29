// Faults of ESP-Hosted 2.13.1, mended from outside: the linker leads its inner calls here (CMakeLists.txt).
#include <stdatomic.h>
#include <stdbool.h>
#include <stdlib.h>
#include "esp_netif_types.h"
#include "esp_timer.h"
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
// It waits without limit for a place in its queue, and that in lwIP's task. A radio that hangs takes half a second per frame
// (2 s when its bus is dead too), and until segap_net gives it up nothing moves over USB, Ethernet or Tailscale either. So once a
// frame had to wait that long, the next ones are dropped while the queue is full, until half of it is empty. A radio that is only
// busy is waited for as before.

#define FULL CONFIG_ESP_HOSTED_SDIO_TX_Q_SIZE
#define STUCK_MS 50

int __real_esp_hosted_tx(uint8_t type, uint8_t num, uint8_t *data, uint16_t len, uint8_t zcopy, uint8_t *owner, void (*release)(void *), uint8_t flags);
int __wrap_esp_hosted_tx(uint8_t type, uint8_t num, uint8_t *data, uint16_t len, uint8_t zcopy, uint8_t *owner, void (*release)(void *), uint8_t flags);

static atomic_int waiting;                  // Wi-Fi frames given to ESP-Hosted and not released yet
static bool stuck;                          // only lwIP's task sends these frames
static void (*release_sta)(void *), (*release_ap)(void *);

static void sta_left(void *p) { atomic_fetch_sub(&waiting, 1); release_sta(p); }
static void ap_left(void *p) { atomic_fetch_sub(&waiting, 1); release_ap(p); }

int __wrap_esp_hosted_tx(uint8_t type, uint8_t num, uint8_t *data, uint16_t len, uint8_t zcopy, uint8_t *owner, void (*release)(void *), uint8_t flags) {
    if ((type != ESP_STA_IF && type != ESP_AP_IF) || !release || !owner) return __real_esp_hosted_tx(type, num, data, len, zcopy, owner, release, flags);
    int n = atomic_load(&waiting);
    if (n < FULL / 2) stuck = false;
    if (stuck && n >= FULL) {
        release(owner);
        return ESP_ERR_ESP_NETIF_TX_FAILED;
    }
    if (type == ESP_STA_IF) release_sta = release; else release_ap = release;      // always the same one
    atomic_fetch_add(&waiting, 1);
    int64_t from = esp_timer_get_time();
    int e = __real_esp_hosted_tx(type, num, data, len, zcopy, owner, type == ESP_STA_IF ? sta_left : ap_left, flags);
    if (esp_timer_get_time() - from > STUCK_MS * 1000) stuck = true;
    return e;
}
