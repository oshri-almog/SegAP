// esp-zigbee-lib 2.0.5's small queue of functions for the stack's task, written again: the one in its library for the ESP32-P4 asks "am I in an interrupt?"
// with the register mintthresh (CSR 0x347), which only chips from v3.0 on have. On a v1.x esp_zigbee_task_queue_post() ends in "Illegal instruction",
// and the library calls it itself, for example to stop. Same names, same behaviour (read from the disassembly, licence Apache-2.0): with all of them
// here the linker leaves the library's file out. zb.c calls zb_queue_ours() for that reason.
#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <sys/select.h>
#include <sys/time.h>
#include <unistd.h>
#include "esp_err.h"
#include "esp_vfs_eventfd.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"

typedef struct { fd_set read, write, error; int max_fd; struct timeval timeout; } loop_t;      // what the library's main loop gives to select()
_Static_assert(offsetof(loop_t, max_fd) == 24 && offsetof(loop_t, timeout) == 32, "the library's own layout");
typedef struct { void (*fn)(void *); void *ctx; } item_t;

esp_err_t esp_zigbee_platform_workflow_register(const char *name, void (*update)(loop_t *), esp_err_t (*process)(const loop_t *));
void esp_zigbee_platform_workflow_unregister(const char *name);
bool ezb_tasklet_has_pendings(void);
void ezb_tasklet_process(void);

static const char NAME[] = "task_queue";
static QueueHandle_t queue;
static int fd = -1;

void zb_queue_ours(void) {}

void ezb_tasklet_signal_pending(void) {
    uint64_t one = 1;
    ssize_t n = write(fd, &one, sizeof one);
    assert(n == sizeof one);
    (void)n;
}

void esp_zigbee_task_queue_update(loop_t *l) {
    if (fd >= 0) {
        FD_SET(fd, &l->read);
        if (l->max_fd < fd) l->max_fd = fd;
    }
    if (ezb_tasklet_has_pendings()) l->timeout = (struct timeval){ 0 };
}

esp_err_t esp_zigbee_task_queue_process(const loop_t *l) {
    if (fd >= 0 && FD_ISSET(fd, &l->read)) {
        uint64_t n;
        ssize_t got = read(fd, &n, sizeof n);
        assert(got == sizeof n);
        (void)got;
    }
    ezb_tasklet_process();
    if (!queue) return ESP_ERR_INVALID_STATE;
    for (item_t i; queue && xQueueReceive(queue, &i, 0) == pdTRUE; ) i.fn(i.ctx);
    return ESP_OK;
}

esp_err_t esp_zigbee_task_queue_post(void (*fn)(void *), void *ctx) {
    item_t i = { fn, ctx };
    if (!queue) return ESP_ERR_INVALID_STATE;
    if (xPortInIsrContext()) {
        BaseType_t woken = pdFALSE;
        if (xQueueSendFromISR(queue, &i, &woken) != pdTRUE) return ESP_FAIL;
        ezb_tasklet_signal_pending();
        if (woken) portYIELD_FROM_ISR();
        return ESP_OK;
    }
    if (xQueueSend(queue, &i, 10) != pdTRUE) return ESP_FAIL;
    ezb_tasklet_signal_pending();
    return ESP_OK;
}

esp_err_t esp_zigbee_task_queue_init(void) {
    fd = eventfd(0, EFD_SUPPORT_ISR);
    if (fd < 0) return ESP_FAIL;
    queue = xQueueCreate(8, sizeof(item_t));
    esp_err_t e = queue ? esp_zigbee_platform_workflow_register(NAME, esp_zigbee_task_queue_update, esp_zigbee_task_queue_process) : ESP_ERR_NO_MEM;
    if (e == ESP_OK) return e;
    if (queue) vQueueDelete(queue);
    queue = NULL;
    close(fd);
    fd = -1;
    return e;
}

void esp_zigbee_task_queue_deinit(void) {
    if (queue) vQueueDelete(queue);
    queue = NULL;
    if (fd >= 0) close(fd);
    fd = -1;
    esp_zigbee_platform_workflow_unregister(NAME);
}
