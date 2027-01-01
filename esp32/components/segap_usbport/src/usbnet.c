// The main port as a network adapter (CDC-NCM) and a serial port (CDC-ACM) for a computer, phone or router. From HaLowRouter's
// usbnet.cpp, on the P4's OTG_FS controller with our copy of TinyUSB.
//
// The task sg_port makes every tud_* call. lwIP's task only queues frames, and the console's task reads and writes text in rings; both
// wake sg_port. TinyUSB's and our own buffers lie in PSRAM: its driver copies with the CPU, in an interrupt that waits while flash is
// written.
#include "sdkconfig.h"
#if CONFIG_SEGAP_USBPORT_NETWORK
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_private/usb_phy.h"
#include "esp_rom_sys.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "hal/usb_wrap_ll.h"
#include "port_desc.h"
#include "port_rules.h"
#include "tusb.h"
#include "device/usbd_pvt.h"            // usbd_defer_func
#include "usbnet.h"

#define TX_FRAMES 24
#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)

typedef struct { uint16_t n; uint8_t data[]; } frame_t;

static TaskHandle_t task;
static usb_phy_handle_t phy;
static int port = -1;                   // segap_net's number
static QueueHandle_t tx;                // frame_t *
static atomic_bool link_up;             // the computer uses the adapter: has it configured, switched on, isn't asleep
static atomic_bool mounted, asleep, flash_wanted, replan, wake_sent;
static atomic_uint mounted_at;          // ms

// Only sg_port
static bool away;                       // off the bus by us; TinyUSB's state is the old one until the computer has found us again
static uint32_t back_at;                // 0 = not waiting to go back on the bus
static port_stall_t stall;
static port_lines_t lines;

static uint32_t ms(void) { return (uint32_t)(esp_timer_get_time() / 1000); }
static void *psram(size_t n) { return heap_caps_calloc(1, n, PSRAM); }

// ---------------------------------------------------------------- waking the task

static void woken(void *arg) { atomic_store(&wake_sent, false); }

// Never from sg_port itself: it alone empties the queue this goes into. At most one is under way.
static void wake(void) {
    if (xPortInIsrContext() || !tud_inited() || xTaskGetCurrentTaskHandle() == task || atomic_exchange(&wake_sent, true)) return;
    if (!usbd_defer_func(woken, NULL, false)) atomic_store(&wake_sent, false);
}

// ---------------------------------------------------------------- console

static port_ring_t out, in;             // to and from the computer, under `lock`
static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;
static SemaphoreHandle_t typed;
static atomic_bool terminal;            // somebody has the port open and says so (DTR)
static _Atomic(TaskHandle_t) reader;    // the console's task
#define PIECE 256                       // bytes moved under the lock at a time

static size_t ring_get(port_ring_t *r, uint8_t *p, size_t n) {
    portENTER_CRITICAL_SAFE(&lock);
    n = port_ring_get(r, p, n < PIECE ? n : PIECE);
    portEXIT_CRITICAL_SAFE(&lock);
    return n;
}

static size_t ring_put(port_ring_t *r, const uint8_t *p, size_t n) {
    size_t done = 0, k;
    do {
        portENTER_CRITICAL_SAFE(&lock);
        k = port_ring_put(r, p + done, n - done < PIECE ? n - done : PIECE);
        portEXIT_CRITICAL_SAFE(&lock);
        done += k;
    } while (k && done < n);
    return done;
}

static size_t count(const port_ring_t *r) {
    portENTER_CRITICAL_SAFE(&lock);
    size_t n = port_ring_count(r);
    portEXIT_CRITICAL_SAFE(&lock);
    return n;
}

static int console_read(void *buf, size_t n, uint32_t wait) {
    atomic_store(&reader, xTaskGetCurrentTaskHandle());
    size_t got = ring_get(&in, buf, n);
    if (!got && xSemaphoreTake(typed, pdMS_TO_TICKS(wait)) == pdTRUE) got = ring_get(&in, buf, n);
    if (got) wake();                    // there is room for more
    return (int)got;
}

// A log line never waits. The console's own answers do, so that a long one isn't cut: a second when a terminal is open, and else as
// long as somebody reads (many programs open the port without DTR). With nobody there the newest text replaces the oldest.
static void console_write(const void *data, size_t n) {
    const uint8_t *p = data;
    size_t done = ring_put(&out, p, n), left = count(&out);
    wake();
    if (xTaskGetCurrentTaskHandle() == atomic_load(&reader)) {
        uint32_t start = ms(), moved = start;
        while (done < n) {
            vTaskDelay(pdMS_TO_TICKS(2));
            size_t now = count(&out);
            if (now < left) moved = ms();
            if (atomic_load(&terminal) ? ms() - start > 1000 : ms() - moved > 100) break;
            done += ring_put(&out, p + done, n - done);
            left = count(&out);
            wake();
        }
    }
    if (atomic_load(&terminal)) return;
    for (size_t k; done < n; done += k) {
        k = n - done < PIECE ? n - done : PIECE;
        portENTER_CRITICAL_SAFE(&lock);
        port_ring_push(&out, p + done, k);
        portEXIT_CRITICAL_SAFE(&lock);
    }
}

static void pump_console(void) {
    if (!tud_mounted()) return;
    uint8_t b[64];
    size_t n, room;
    bool wrote = false;
    while ((room = tud_cdc_write_available()) && (n = ring_get(&out, b, room < sizeof b ? room : sizeof b))) {
        tud_cdc_write(b, n);
        wrote = true;
    }
    if (wrote) tud_cdc_write_flush();
    bool came = false;
    while ((room = in.size - count(&in)) && (n = tud_cdc_read(b, room < sizeof b ? room : sizeof b))) {
        ring_put(&in, b, n);
        came = true;
    }
    if (came) xSemaphoreGive(typed);
}

void tud_cdc_line_coding_cb(uint8_t itf, cdc_line_coding_t const *c) { lines.baud = c->bit_rate; }
void tud_cdc_line_state_cb(uint8_t itf, bool dtr, bool rts) {
    atomic_store(&terminal, dtr);
    if (port_lines(&lines, dtr, rts, ms())) atomic_store(&flash_wanted, true);
}

// ---------------------------------------------------------------- frames

// segap_net's way out, in lwIP's task
static esp_err_t send(void *arg, const void *data, size_t n) {
    if (!atomic_load(&link_up)) return ESP_ERR_INVALID_STATE;
    if (!n || n > CFG_TUD_NET_MTU) return ESP_ERR_INVALID_SIZE;
    frame_t *f = heap_caps_malloc(sizeof *f + n, PSRAM);
    if (!f) return ESP_ERR_NO_MEM;
    f->n = (uint16_t)n;
    memcpy(f->data, data, n);
    if (xQueueSend(tx, &f, 0) != pdTRUE) { free(f); return ESP_ERR_NO_MEM; }
    wake();
    return ESP_OK;
}

static void drop_frames(void) {
    for (frame_t *f; xQueueReceive(tx, &f, 0) == pdTRUE; ) free(f);
}

// Into TinyUSB's blocks, as long as one has room. False: nothing moved.
static bool pump_frames(void) {
    bool moved = false;
    for (frame_t *f; xQueuePeek(tx, &f, 0) == pdTRUE && tud_network_can_xmit(f->n); moved = true) {
        xQueueReceive(tx, &f, 0);
        tud_network_xmit(f, f->n);      // copies, by tud_network_xmit_cb
        free(f);
    }
    return moved;
}

uint16_t tud_network_xmit_cb(uint8_t *to, void *ref, uint16_t n) { memcpy(to, ((frame_t *)ref)->data, n); return n; }

// One frame from the computer. In PSRAM: a fast computer fills lwIP's queue when the way on is slow.
bool tud_network_recv_cb(const uint8_t *from, uint16_t n) {
    void *f = n >= 14 && n <= CFG_TUD_NET_MTU ? heap_caps_malloc(n, PSRAM) : NULL;
    if (f) {
        memcpy(f, from, n);
        segap_net_port_input(port, f, n);
    }
    tud_network_recv_renew();
    return true;
}
void tud_network_init_cb(void) { }

// ---------------------------------------------------------------- the computer

void tud_mount_cb(void) {               // after a reset of the bus, so what TinyUSB knows is new
    away = false;
    atomic_store(&mounted_at, ms());
    atomic_store(&asleep, false);
    atomic_store(&mounted, true);
}
void tud_umount_cb(void) { atomic_store(&mounted, false); }
void tud_suspend_cb(bool wakeup) { atomic_store(&asleep, true); }
void tud_resume_cb(void) { atomic_store(&asleep, false); }

static void look_after_link(uint32_t now) {
    if (back_at && (int32_t)(now - back_at) >= 0) { back_at = 0; tud_connect(); }
    bool up = !back_at && !away && tud_ready() && tud_network_data_active();
    if (up != atomic_exchange(&link_up, up)) {
        segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, up ? "a computer uses the main USB port's network" : "the computer on the main USB port is gone or asleep");
        segap_net_port_link(port, up, 12);
        stall.moved = now;
    }
    if (!up) { drop_frames(); return; }
    bool moved = pump_frames();
    if (!port_stall(&stall, uxQueueMessagesWaiting(tx) > 0, moved, now)) return;
    segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "the computer on the main USB port takes no more data: leaving the bus for a moment");
    tud_disconnect();
    away = true;
    back_at = (now + PORT_AWAY_MS) | 1;
}

// What a computer learns from our DHCP server. It keeps its old address until the cable seems to have been out.
typedef struct { uint32_t role, ip, mask, first, last, lease, dns1, dns2, gateway; } told_t;
static told_t told;

static told_t plan_told(void) {
    told_t t = { 0 };
    segap_plan_t *p = segap_plan_get();
    int s = p ? segap_plan_seg_by_name(p, "usbport") : -1;
    if (s >= 0) {
        const segap_plan_seg_t *g = &p->seg[s];
        const segap_plan_net_t *n = &p->net[g->net];
        t = (told_t){ 1, g->ip.addr, g->mask.addr, g->dhcp_first.addr, g->dhcp_last.addr, n->lease_min, n->dns1.addr, n->dns2.addr, p->usbport.offer_gateway };
    }
    segap_plan_free(p);
    return t;
}

static void look_after_plan(uint32_t now) {
    static enum { QUIET, WAIT, OUT } state;
    static uint32_t since;
    if (atomic_exchange(&replan, false)) {
        told_t t = plan_told();
        if (memcmp(&t, &told, sizeof t)) { told = t; if (state == QUIET) { state = WAIT; since = now; } }
    }
    if (state == WAIT && now - since > 500 && (!(segap_cfg_steps() & SEGAP_STEP_NET) || now - since > 15000)) {
        tud_network_link_state(0, false);       // "cable out": the computer asks for an address again when it is back
        state = OUT;
        since = now;
    } else if (state == OUT && now - since > 2000) {
        tud_network_link_state(0, true);
        state = QUIET;
    }
}

// ---------------------------------------------------------------- start, flashing, restart

// Before the device restarts: the computer must see the cable pulled, else it goes on talking to an adapter that is gone.
static void leave(void) {
    tud_disconnect();
    esp_rom_delay_us(100000);
}

static void restart_for_flashing(void) {
    segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "the main USB port becomes the console for flashing; the restart after that brings the network back");
    pump_console();
    usbport_mark_flash();
    vTaskDelay(pdMS_TO_TICKS(50));
    tud_disconnect();
    segap_restart("the main USB port is wanted for flashing", 0);
    for (;;) vTaskDelay(portMAX_DELAY);
}

static esp_err_t no(segap_why_t *why, esp_err_t e, const char *what) {
    return segap_fail(why, e, "The main USB port's network adapter doesn't start (%s, %s): the port stays the console", what, esp_err_to_name(e));
}

static esp_err_t memory(void) {
    if (!tx) tx = xQueueCreateWithCaps(TX_FRAMES, sizeof(frame_t *), PSRAM);
    if (!typed) typed = xSemaphoreCreateBinary();
    if (!out.buf) out.buf = psram(8192);
    if (!in.buf) in.buf = psram(1024);
    if (!tx || !typed || !out.buf || !in.buf || !tud_network_memory(psram) || !tud_cdc_memory(psram)) return ESP_ERR_NO_MEM;
    out.size = 8192;
    in.size = 1024;
    return ESP_OK;
}

static esp_err_t add_port(void) {
    segap_port_driver_t d = { .name = "usbport", .model = "USB-C", .send = send };
    segap_mac(SEGAP_MAC_PORT, 0, d.mac);
    port = segap_net_port_add(&d);
    return port < 0 ? ESP_ERR_NOT_SUPPORTED : ESP_OK;
}

esp_err_t usbnet_start(segap_why_t *why) {
    task = xTaskGetCurrentTaskHandle();
    told = plan_told();
    esp_err_t e = memory();
    if (e == ESP_OK) e = add_port();
    if (e != ESP_OK) return no(why, e, "preparation");

    const segap_ident_t *id = segap_ident();
    const uint8_t *m = id->mac;
    char serial[13];
    uint8_t theirs[6];
    snprintf(serial, sizeof serial, "%02X%02X%02X%02X%02X%02X", m[0], m[1], m[2], m[3], m[4], m[5]);
    segap_mac(SEGAP_MAC_PORT_HOST, 0, theirs);
    port_desc_init(serial, id->suffix, id->version, theirs);

    const usb_phy_config_t c = { .controller = USB_PHY_CTRL_OTG, .target = USB_PHY_TARGET_INT, .otg_mode = USB_OTG_MODE_DEVICE, .otg_speed = USB_PHY_SPEED_FULL };
    e = usb_new_phy(&c, &phy);
    if (e != ESP_OK) { segap_net_port_gone(port); return no(why, e, "usb_new_phy"); }
    // Nothing holds D+ up while the wires change hands, and for a while: the computer sees the console pulled out
    const usb_wrap_pull_override_vals_t none = { 0 };
    usb_wrap_ll_phy_enable_pull_override(&USB_WRAP, &none);
    segap_main_port_otg();
    usbport_drive();
    vTaskDelay(pdMS_TO_TICKS(300));

    const tusb_rhport_init_t how = { .role = TUSB_ROLE_DEVICE, .speed = TUSB_SPEED_FULL };
    if (!tusb_init(0, &how)) {          // the computer finds us from here on
        segap_main_port_console();
        usb_del_phy(phy);
        segap_net_port_gone(port);
        return no(why, ESP_FAIL, "tusb_init");
    }
    static const segap_console_io_t io = { console_read, console_write };
    segap_console_io(&io);
    e = esp_register_shutdown_handler(leave);
    if (e != ESP_OK) segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "no place for the main USB port's work before a restart: %s", esp_err_to_name(e));
    return ESP_OK;
}

static void once(void) {
    tud_task_ext(20, false);            // comes back when nothing is left to do
    uint32_t now = ms();
    if (atomic_load(&flash_wanted)) restart_for_flashing();
    look_after_link(now);
    look_after_plan(now);
    pump_console();
}

void usbnet_run(void) {
    int watch = segap_watch_add("sg_port", 180);
    for (uint32_t alive = ms();;) {
        once();
        if (watch >= 0 && ms() - alive > 1000) { alive = ms(); segap_alive(watch); }
    }
}

void usbnet_replan(void) { atomic_store(&replan, true); }
void usbnet_flash(void) { atomic_store(&flash_wanted, true); wake(); }

segap_usbport_state_t usbnet_state(segap_why_t *why) {
    if (atomic_load(&link_up)) return SEGAP_USBPORT_RUNNING;
    if (!atomic_load(&mounted)) segap_fail(why, ESP_OK, "No computer is connected to the main USB port");
    else if (atomic_load(&asleep)) {
        segap_fail(why, ESP_OK, "The computer on the main USB port sleeps, or its cable was pulled out");
        return SEGAP_USBPORT_ASLEEP;
    } else if (ms() - atomic_load(&mounted_at) > 10000)
        segap_fail(why, ESP_OK, "A computer is connected to the main USB port, but doesn't use the network adapter: look at it in the computer's network settings");
    return SEGAP_USBPORT_WAITING;
}
#endif
