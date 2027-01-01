// The main USB-C port's job (DESIGN.md 4): console, HaLow boards, or a network adapter for a computer or phone. Decided once per
// start: the port's USB controller has one role at a time, so the config store restarts the device for another one.
#include <stdatomic.h>
#include <string.h>
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/task.h"
#include "port_rules.h"
#include "sdkconfig.h"
#include "usbnet.h"

#define INTERNAL (MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT)

static RTC_NOINIT_ATTR port_note_t note;
static port_in_t in;
static bool boards;                     // constant after the start
static _Atomic port_job_t job;
static _Atomic(const char *) why;       // fixed texts only
static segap_why_t error;               // written once, before `job` says ERROR

void usbport_mark_flash(void) { port_note_set(&note); }

#if !CONFIG_SEGAP_USBPORT_NETWORK
esp_err_t usbnet_start(segap_why_t *w) { return ESP_ERR_NOT_SUPPORTED; }
void usbnet_run(void) { for (;;) vTaskDelay(portMAX_DELAY); }
segap_usbport_state_t usbnet_state(segap_why_t *w) { return SEGAP_USBPORT_ERROR; }
void usbnet_replan(void) { }
void usbnet_flash(void) { }
#endif

static port_job_t wanted(const segap_plan_t *p) {
    return !p || p->usbport.use == SEGAP_PORT_CONSOLE ? PORT_CONSOLE : p->usbport.use == SEGAP_PORT_BOARDS ? PORT_BOARDS : PORT_NETWORK;
}

// Notes the outcome and tells the config store, whose trial waits for it after a planned restart.
static void settle(const port_out_t *out) {
    atomic_store(&why, out->why);
    atomic_store(&job, out->job);
    if (out->why) segap_log(ESP_LOG_WARN, SEGAP_LOG_USB, "%s", out->why);
    else if (out->job != PORT_CONSOLE) segap_log(ESP_LOG_INFO, SEGAP_LOG_USB, "the main USB port is now for %s", out->job == PORT_BOARDS ? "a HaLow board" : "a computer's network");
    if (out->failed) { segap_cfg_step_failed(SEGAP_STEP_RESTART, out->failed); return; }
    // The plan may be a newer one by now. When it wants another job, this step isn't done: the store restarts the device again
    segap_plan_t *p = segap_plan_get();
    if (p && wanted(p) == in.want) segap_cfg_step_done(SEGAP_STEP_RESTART, p->number);
    segap_plan_free(p);
}

static bool saw_computer(void) {
    bool seen = false;
    for (int ms = 0; ms < PORT_WAIT_MS; ms += 20) {
        vTaskDelay(pdMS_TO_TICKS(20));
        seen |= segap_main_port_computer();
    }
    return seen;
}

static void port_task(void *arg) {
    in.computer = saw_computer();
    in.free = heap_caps_get_free_size(INTERNAL);
    port_out_t out = port_decide(&in);
    if (out.job == PORT_BOARDS && !segap_usb_running()) {     // nobody would serve it, and the console would be gone for nothing
        static const char no[] = "USB for HaLow boards didn't start, so the main USB port stays the console: restart this device (SegAP)";
        out = (port_out_t){ PORT_ERROR, no, no };
    }
    if (out.job == PORT_BOARDS) {       // the USB library has the controller since the start: for it a board is plugged in now
        segap_main_port_otg();
        usbport_drive();
    } else if (out.job == PORT_NETWORK) {
        segap_starting("usbport");
        esp_err_t e = usbnet_start(&error);
        segap_starting(NULL);
        if (e != ESP_OK) out = (port_out_t){ PORT_ERROR, error.text, error.text };
    }
    settle(&out);
    if (out.job == PORT_NETWORK) usbnet_run();
    vTaskDeleteWithCaps(NULL);
}

static void on_event(const segap_event_info_t *e, void *arg) {
    if (e->id != SEGAP_EVENT_CONFIG) return;
    if (atomic_load(&job) == PORT_NETWORK) usbnet_replan();
    if (atomic_load(&job) != PORT_HELD && atomic_load(&job) != PORT_ERROR) return;
    segap_plan_t *p = segap_plan_get();         // somebody gave up what didn't work: then nothing is wrong any more
    if (p && wanted(p) == PORT_CONSOLE) {
        atomic_store(&why, NULL);
        atomic_store(&job, PORT_CONSOLE);
    }
    segap_plan_free(p);
}

esp_err_t segap_usbport_start(void) {
    bool flashing = port_note_take(&note) && esp_reset_reason() != ESP_RST_POWERON;
    segap_cfg_follower(SEGAP_STEP_RESTART);
    segap_listen(on_event, NULL);
    segap_plan_t *p = segap_plan_get();
    in = (port_in_t){
        .want = wanted(p), .connector = segap_board()->usb_main, .safe_mode = segap_safe_mode() != SEGAP_SAFE_NO, .flashing = flashing,
        .allowed = segap_safe_allows("usbport"), .free = SIZE_MAX,
#if CONFIG_SEGAP_USBPORT_NETWORK
        .built = true,
#endif
    };
    segap_plan_free(p);
    port_out_t out = port_decide(&in);
    if (out.job != PORT_BOARDS && out.job != PORT_NETWORK) { settle(&out); return ESP_OK; }
    boards = out.job == PORT_BOARDS;
    if (boards) { segap_starting("usbport"); segap_starting(NULL); }    // the library starts next, with this port's controller
    if (xTaskCreateWithCaps(port_task, "sg_port", 4096, NULL, 10, NULL, INTERNAL) == pdPASS) return ESP_OK;
    settle(&(port_out_t){ PORT_ERROR, "No memory for the main USB port's job: it stays the console", "No memory for the main USB port's job" });
    return ESP_ERR_NO_MEM;
}

segap_usbport_state_t segap_usbport_state(segap_why_t *w) {
    port_job_t j = atomic_load(&job);
    const char *text = atomic_load(&why);
    if (j == PORT_NETWORK) return usbnet_state(w);
    if (text) segap_fail(w, ESP_OK, "%s", text);
    return j == PORT_HELD ? SEGAP_USBPORT_HELD : j == PORT_BOARDS ? SEGAP_USBPORT_BOARDS : j == PORT_ERROR ? SEGAP_USBPORT_ERROR : SEGAP_USBPORT_CONSOLE;
}

bool segap_usbport_takes_boards(void) { return boards; }

void segap_usbport_flash(void) {
    if (atomic_load(&job) == PORT_NETWORK) { usbnet_flash(); return; }      // the computer sees the cable pulled first
    usbport_mark_flash();
    segap_restart("the main USB port is wanted for flashing", 500);
}
