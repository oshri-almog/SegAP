// The RCP's byte stream as the device /dev/uart/2. See segap/lane.h.
//
// ESP-IDF's spinel code opens "/dev/uart/<number>" and then uses read, write, select and close (openthread/src/spinel/esp_radio_spinel_uart_transport.cpp,
// and esp-zigbee-lib's esp_zigbee_radio_spinel_uart.c). Its VFS gives a path to the longest prefix that fits, so this device stands in front of UART 2
// while all others stay ESP-IDF's. What fails here ends the program there (ESP_ERROR_CHECK): write takes everything, read says EAGAIN or has data.
#include <errno.h>
#include <fcntl.h>
#include <stdatomic.h>
#include <string.h>
#include <sys/select.h>
#include <unistd.h>
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "esp_vfs.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lane_int.h"
#include "lane_wire.h"
#include "segap_int.h"

#define TEXT_(n) #n
#define TEXT(n) TEXT_(n)
#define PATH "/dev/uart/" TEXT(SEGAP_LANE_UART)
#define ROOM 16384              // a power of two; 802.15.4 brings 31 KB a second at most
#define SEND_TRIES 50           // ms that a write waits for a place in the lane's queue
#define SETTLE_MS 100           // what a fresh RCP says by itself has arrived by then

// One task writes (ESP-Hosted's receiving one, arrived()), one reads (the stack's). Both counters only grow
static uint8_t *ring;
static atomic_uint head, tail;
static atomic_bool is_open;
static atomic_uint in, out, lost_in, lost_out, most;

// Selects under way. The semaphore is deleted after end_select(), so it is only given under the lock, as ESP-IDF's own drivers do it
typedef struct { bool used; fd_set *read; esp_vfs_select_sem_t sem; } waiter_t;
static waiter_t waiters[2];
static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;

static bool filled(void) { return head != tail; }

static void arrived(uint8_t kind, const uint8_t *body, size_t n) {
    if (kind != LANE_SPINEL_DATA || !n || !is_open) return;
    unsigned h = head, used = h - tail;
    if (n > ROOM - used) { lost_in += n; return; }      // as a whole: its HDLC frame has a wrong checksum then, and is asked for again
    size_t at = h % ROOM, first = n < ROOM - at ? n : ROOM - at;
    memcpy(ring + at, body, first);
    memcpy(ring, body + first, n - first);
    head = h + n;
    if (used + n > most) most = used + n;
    taskENTER_CRITICAL(&lock);
    for (size_t i = 0; i < sizeof waiters / sizeof *waiters; i++) if (waiters[i].used) esp_vfs_select_triggered(waiters[i].sem);
    taskEXIT_CRITICAL(&lock);
}

// ---------------------------------------------------------------- the device. path: what is behind PATH, "/" for the device itself

static int fail(int e) { errno = e; return -1; }

static int dev_open(const char *path, int flags, int mode) {
    if (strcmp(path, "/")) return fail(ENOENT);
    if (is_open) return fail(EBUSY);
    tail = (unsigned)head;      // what an earlier one left
    is_open = true;
    return 0;
}

static int dev_close(int fd) { is_open = false; return 0; }

static ssize_t dev_read(int fd, void *to, size_t size) {
    unsigned t = tail, n = head - t;
    if (!size) return 0;
    if (!n) return fail(EAGAIN);        // never waits, also without O_NONBLOCK: both stacks open it with that
    if (n > size) n = size;
    size_t at = t % ROOM, first = n < ROOM - at ? n : ROOM - at;
    memcpy(to, ring + at, first);
    memcpy((uint8_t *)to + first, ring, n - first);
    tail = t + n;
    in += n;
    return n;
}

static ssize_t dev_write(int fd, const void *from, size_t size) {
    for (size_t at = 0, n; at < size; at += n) {
        n = size - at < LANE_SPINEL_MAX ? size - at : LANE_SPINEL_MAX;
        esp_err_t e;
        int tries = 0;
        while ((e = segap_lane_send(LANE_CH_SPINEL, LANE_SPINEL_DATA, (const uint8_t *)from + at, n)) == ESP_ERR_NO_MEM && ++tries < SEND_TRIES) vTaskDelay(1);
        if (e == ESP_OK) out += n;
        else lost_out += n;
    }
    return size;
}

static int dev_fcntl(int fd, int cmd, int arg) {
    if (cmd == F_GETFL) return O_RDWR | O_NONBLOCK;
    return cmd == F_SETFL ? 0 : fail(ENOSYS);
}

static int dev_access(const char *path, int mode) { return strcmp(path, "/") ? fail(ENOENT) : mode & X_OK ? fail(EACCES) : 0; }

// The sets hold only this device's own numbers, of which there is one: 0. What stays in them is reported as ready
static esp_err_t start_select(int nfds, fd_set *r, fd_set *w, fd_set *e, esp_vfs_select_sem_t sem, void **arg) {
    bool ready = FD_ISSET(0, w);        // writing always works
    waiter_t *mine = NULL;
    *arg = NULL;
    FD_CLR(0, e);
    if (FD_ISSET(0, r)) {
        taskENTER_CRITICAL(&lock);
        for (size_t i = 0; i < sizeof waiters / sizeof *waiters && !mine; i++) if (!waiters[i].used) mine = &waiters[i];
        if (mine) *mine = (waiter_t){ true, r, sem };
        taskEXIT_CRITICAL(&lock);
        if (!mine) return ESP_ERR_NO_MEM;
        FD_CLR(0, r);
        ready |= filled();              // after the entry above: what comes from now on finds it
    }
    *arg = mine;
    if (ready) esp_vfs_select_triggered(sem);
    return ESP_OK;
}

static esp_err_t end_select(void *arg) {
    waiter_t *mine = arg;
    if (!mine) return ESP_OK;
    if (filled()) FD_SET(0, mine->read);
    taskENTER_CRITICAL(&lock);
    mine->used = false;
    taskEXIT_CRITICAL(&lock);
    return ESP_OK;
}

static const esp_vfs_dir_ops_t dir_ops = { .access = dev_access };
static const esp_vfs_select_ops_t select_ops = { .start_select = start_select, .end_select = end_select };
static const esp_vfs_fs_ops_t ops = { .open = dev_open, .close = dev_close, .read = dev_read, .write = dev_write, .fcntl = dev_fcntl, .dir = &dir_ops, .select = &select_ops };

// ----------------------------------------------------------------

esp_err_t segap_lane_uart_start(void) {
    static atomic_bool begun;
    if (atomic_exchange(&begun, true)) return ESP_OK;
    ring = heap_caps_malloc(ROOM, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    esp_err_t e = ring ? esp_vfs_register_fs(PATH, &ops, ESP_VFS_FLAG_STATIC, NULL) : ESP_ERR_NO_MEM;
    if (e == ESP_OK) { lane_sink(LANE_CH_SPINEL, arrived); return ESP_OK; }
    free(ring);
    begun = false;
    return e;
}

void segap_lane_uart(segap_lane_uart_t *o) { *o = (segap_lane_uart_t){ .open = is_open, .in = in, .out = out, .lost_in = lost_in, .lost_out = lost_out, .most = most }; }

// The stack has closed and opened the device, called its handler, and then waits 2 s for the message that the RCP was reset. An RCP that was switched
// on again after an "off" says nothing by itself, a fresh one may have said it already. A second such message later would count as a new failure: so
// all that has come is thrown away first, and then exactly one is asked for.
esp_err_t segap_lane_rcp_again(uint32_t timeout_ms, segap_why_t *why) {
    static const uint8_t reset[] = { 0x7E, 0x80, 0x01, 0x02, 0xEA, 0xF0, 0x7E };     // HDLC: spinel's header, CMD_RESET, RESET_STACK, checksum
    int64_t end = esp_timer_get_time() / 1000 + timeout_ms;
    while (segap_lane_rcp(true, why) != ESP_OK) {
        if (esp_timer_get_time() / 1000 >= end) return ESP_ERR_TIMEOUT;
        vTaskDelay(pdMS_TO_TICKS(500));
    }
    vTaskDelay(pdMS_TO_TICKS(SETTLE_MS));
    tail = (unsigned)head;
    dev_write(0, reset, sizeof reset);
    return ESP_OK;
}
