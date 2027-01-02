// OpenThread's RCP beside ESP-Hosted. ESP-IDF knows it behind a UART, SPI or USB; here its HDLC stream goes over the lane, without a change in
// ESP-IDF: it starts as if it had no host at all (HOST_CONNECTION_MODE_NONE), and the linker gives its calls of the UART to the functions below
// (--wrap, in patches/). So the real ones and the UART driver aren't even linked.
//
// The RCP can't be ended ("RCP deinitialization is not supported for now", ESP-IDF's esp_openthread.cpp stops the chip there). Off therefore means:
// radio asleep, nothing wanted from Wi-Fi, the stream swallowed both ways. Its memory comes back with the radio's next start.
#include <stdatomic.h>
#include "esp_coex_i154.h"
#include "esp_coexist.h"
#include "esp_heap_caps.h"
#include "esp_ieee802154.h"
#include "esp_log.h"
#include "esp_openthread.h"
#include "esp_openthread_instance.h"        // this and the next are ESP-IDF's own, private_include of the component openthread
#include "esp_openthread_task_queue.h"
#include "esp_openthread_lock.h"
#include "esp_system.h"
#include "esp_vfs_eventfd.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/stream_buffer.h"
#include "freertos/task.h"
#include "openthread/instance.h"
#include "segap_lane_cp.h"
#include "utils/uart.h"

// Its deepest place is the radio's first calibration, which is here when Wi-Fi wasn't started before: about 3,200 bytes by the image, without what the
// chip's ROM takes. Espressif's 3072 are for images with the short printf. lane_status_rcp_t.stack_left tells what was really left
#define STACK       5120
#define IN_ROOM     (2 * LANE_SPINEL_MAX)
#define HEAP_MIN    (20 * 1024)     // below this it isn't tried: OpenThread and the driver stop the chip, and Wi-Fi with it, when they get none
#define BLOCK_MIN   (STACK + 1024)
#define WAIT_MS     2000

static const char TAG[] = "segap_rcp";
static atomic_int state;            // LANE_RCP_...
static uint8_t reason;
static bool there;                  // OpenThread has started, and stays
static StreamBufferHandle_t in;     // written by ESP-Hosted's receiving task, read by OpenThread's
static atomic_bool posted;          // take_in() waits in OpenThread's queue: one at a time, so that queue is never full
static SemaphoreHandle_t done;
static TaskHandle_t task;
static uint16_t starts;
static uint32_t heap;
static atomic_uint in_n, out_n, lost_in, lost_out;     // bytes

// ---------------------------------------------------------------- from the ESP32-P4

static void take_in(void *arg) {    // in OpenThread's task
    uint8_t b[128];
    size_t n;
    posted = false;
    while ((n = xStreamBufferReceive(in, b, sizeof b, 0))) {
        if (state == LANE_RCP_RUNNING) otPlatUartReceived(b, n);
        else lost_in += n;
    }
}

static void on_lane(uint8_t kind, const uint8_t *body, size_t n) {
    // A piece that doesn't fit is left out as a whole: its frame then has a wrong checksum, and the stack asks again
    if (kind != LANE_SPINEL_DATA || n > LANE_SPINEL_MAX || state != LANE_RCP_RUNNING || xStreamBufferSpacesAvailable(in) < n) { lost_in += n; return; }
    xStreamBufferSend(in, body, n, 0);
    in_n += n;
    if (!atomic_exchange(&posted, true) && esp_openthread_task_queue_post(take_in, NULL) != ESP_OK) posted = false;
}

// ---------------------------------------------------------------- to the ESP32-P4, in place of ESP-IDF's esp_openthread_uart.c

otError __wrap_otPlatUartEnable(void);
otError __wrap_otPlatUartSend(const uint8_t *b, uint16_t n);
esp_err_t __wrap_esp_openthread_host_rcp_uart_init(const esp_openthread_platform_config_t *config);
void __wrap_esp_openthread_uart_deinit(void);

otError __wrap_otPlatUartEnable(void) { return OT_ERROR_NONE; }
esp_err_t __wrap_esp_openthread_host_rcp_uart_init(const esp_openthread_platform_config_t *config) { return ESP_ERR_NOT_SUPPORTED; }
void __wrap_esp_openthread_uart_deinit(void) {}

// In OpenThread's task. It may wait for SDIO: meanwhile the driver keeps what is heard (CONFIG_IEEE802154_RX_BUFFER_SIZE frames)
otError __wrap_otPlatUartSend(const uint8_t *b, uint16_t n) {
    for (size_t at = 0, k; at < n && state == LANE_RCP_RUNNING; at += k) {
        k = n - at < LANE_SPINEL_MAX ? n - at : LANE_SPINEL_MAX;
        if (lane_cp_send(LANE_CH_SPINEL, LANE_SPINEL_DATA, b + at, k)) out_n += k;
        else lost_out += k;
    }
    otPlatUartSendDone();           // also when it was lost: else OpenThread would never send again
    return OT_ERROR_NONE;
}

// ---------------------------------------------------------------- on and off

static void sleep_now(void *arg) {  // in OpenThread's task, as the next one
#ifdef CONFIG_OPENTHREAD_MULTIPAN_RCP_ENABLE
    for (int i = 0; i < CONFIG_OPENTHREAD_MULTIPLE_INTERFACES_COUNT; i++) otInstanceResetRadioStack(otInstanceGetInstance(i));
#else
    otInstanceResetRadioStack(esp_openthread_get_instance());
#endif
    esp_ieee802154_sleep();
    esp_coex_ieee802154_status_disable();
    xSemaphoreGive(done);
}

static void wake_now(void *arg) {   // the stack on the ESP32-P4 begins with a reset of its own, which sets everything else
    esp_coex_ieee802154_status_enable();
    xSemaphoreGive(done);
}

static bool in_openthread(esp_openthread_task_t fn) {
    xSemaphoreTake(done, 0);
    return esp_openthread_task_queue_post(fn, NULL) == ESP_OK && xSemaphoreTake(done, pdMS_TO_TICKS(WAIT_MS)) == pdTRUE;
}

static void rcp_task(void *arg) {
    static const esp_openthread_platform_config_t config = {
        .radio_config = { .radio_mode = RADIO_MODE_NATIVE },
        .host_config = { .host_connection_mode = HOST_CONNECTION_MODE_NONE },
        .port_config = { .storage_partition_name = "nvs", .netif_queue_size = 1, .task_queue_size = 8 },     // it stores nothing and has no netif
    };
    esp_err_t e = esp_openthread_init(&config);
    if (e == ESP_OK) {
        esp_openthread_lock_acquire(portMAX_DELAY);
        esp_openthread_ncp_app_init(esp_openthread_get_instance());
        esp_openthread_lock_release();
        esp_coex_wifi_i154_enable();        // once: it counts, as Wi-Fi's own does
        there = true;
    } else ESP_LOGE(TAG, "OpenThread: %s", esp_err_to_name(e));
    xSemaphoreGive(done);
    if (e == ESP_OK) esp_openthread_launch_mainloop();      // doesn't come back
    vTaskDelete(NULL);
}

static uint8_t begin(void) {
    static bool events;
    uint32_t before = esp_get_free_heap_size();
    if (before < HEAP_MIN || heap_caps_get_largest_free_block(MALLOC_CAP_8BIT) < BLOCK_MIN) return LANE_RCP_NO_MEMORY;
    if (!done) done = xSemaphoreCreateBinary();
    if (!in) in = xStreamBufferCreate(IN_ROOM, 1);
    if (!done || !in) return LANE_RCP_NO_MEMORY;
    if (!events) {
        esp_err_t e = esp_vfs_eventfd_register(&(esp_vfs_eventfd_config_t){ .max_fds = 2 });       // OpenThread's queue, the 802.15.4 driver
        if (e != ESP_OK && e != ESP_ERR_INVALID_STATE) return LANE_RCP_NO_START;
        events = true;
    }
    xSemaphoreTake(done, 0);
    // Below the lane and ESP-NOW: a Zigbee frame takes 4 ms in the air, and the driver acknowledges it by itself
    if (xTaskCreate(rcp_task, "segap_rcp", STACK, NULL, CONFIG_ESP_HOSTED_DEFAULT_TASK_PRIORITY - 3, &task) != pdPASS) return LANE_RCP_NO_MEMORY;
    xSemaphoreTake(done, portMAX_DELAY);
    if (!there) return LANE_RCP_NO_START;
    uint32_t after = esp_get_free_heap_size();
    heap = before > after ? before - after : 1;     // about: Wi-Fi takes and gives meanwhile
    return LANE_RCP_NO_REASON;
}

lane_rcp_answer_t segap_rcp_cp_switch(bool on) {
    if (state != (on ? LANE_RCP_RUNNING : LANE_RCP_OFF)) {
        reason = LANE_RCP_NO_REASON;
        if (!on) {
            bool was = state == LANE_RCP_RUNNING;
            state = LANE_RCP_OFF;           // first: nothing goes in or out any more
            if (was && !in_openthread(sleep_now)) { state = LANE_RCP_FAILED; reason = LANE_RCP_NO_START; }
        } else {
            reason = !there ? begin() : in_openthread(wake_now) ? LANE_RCP_NO_REASON : LANE_RCP_NO_START;
            if (!reason) starts++;
            state = reason ? LANE_RCP_FAILED : LANE_RCP_RUNNING;
        }
        ESP_LOGI(TAG, "%s: state %d, reason %d", on ? "on" : "off", (int)state, reason);
    }
    return (lane_rcp_answer_t){ .state = state, .reason = reason };
}

// The RCP for several networks (sdkconfig.multipan) answers a reset under another interface number: the usual stack would wait for it in vain
uint8_t segap_rcp_cp_ability(void) {
#ifdef CONFIG_OPENTHREAD_MULTIPAN_RCP_ENABLE
    return LANE_CAN_RCP_MULTI;
#else
    return LANE_CAN_RCP;
#endif
}

void segap_rcp_cp_status(lane_status_rcp_t *s) {
    *s = (lane_status_rcp_t){ .state = state, .reason = reason, .starts = starts, .in = in_n, .out = out_n, .lost_in = lost_in, .lost_out = lost_out, .heap = heap,
        .stack_left = there ? uxTaskGetStackHighWaterMark(task) : 0 };
}

void segap_rcp_cp_start(void) { lane_cp_listen(LANE_CH_SPINEL, on_lane); }
