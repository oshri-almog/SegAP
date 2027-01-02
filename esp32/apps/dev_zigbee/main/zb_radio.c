// The radio under the Zigbee stack: SegAP's radio firmware as OpenThread's RCP, and what happens when it goes away.
//
// When the RCP doesn't answer for 2 s, OpenThread's spinel code resets it over the stream, and if that isn't answered either, it calls our failure
// handler, waits 2 s for the RCP's "I was reset" and then sets everything again that the stack had set. So the handler is the place to wait for a
// radio that restarts: the stack stands still meanwhile and then goes on with its network. The other two callbacks are the end: after them, and
// after a few failures in a row, OpenThread calls exit(). Its task is then held for good instead, with the stack's lock: the rest goes on.
#include <stdio.h>
#include <stdlib.h>
#include "app.h"
#include "esp_radio_spinel.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

volatile bool zb_radio_waits;
const char *volatile zb_radio_broken;
static TaskHandle_t volatile task;

void zb_radio_task(void *stack_task) { task = stack_task; }

static void failed(void) {
    static unsigned times;
    segap_why_t why = { "" };
    printf("zb: the radio's 802.15.4 part doesn't answer (failure %u). Zigbee waits for it\n", ++times);
    zb_radio_waits = true;
    while (segap_lane_rcp_again(10000, &why) != ESP_OK) printf("zb: still waiting for the radio: %s\n", why.text);
    zb_radio_waits = false;
    printf("zb: the radio is back, Zigbee goes on\n");
}

// A command may ask the radio too ("zb info": the sending power). The console can't be held, it has to take "restart"
static void __attribute__((noreturn)) stop_here(const char *why) {
    zb_radio_broken = why;
    if (xTaskGetCurrentTaskHandle() != task) {
        printf("zb: BROKEN: %s. It was a command that noticed it: this board restarts\n", why);
        abort();
    }
    printf("zb: BROKEN: %s. Zigbee stands still until \"restart\"\n", why);
    for (;;) vTaskSuspend(NULL);
}

static void incompatible(void) { stop_here("the radio's RCP doesn't fit this firmware"); }
static void no_reset(void) { stop_here("the radio's RCP can't be reset"); }

// Linked in place of exit(), which only OpenThread calls here (DieNow in its exit_code.h)
void __wrap_exit(int code) __attribute__((noreturn));
void __wrap_exit(int code) {
    printf("zb: OpenThread's spinel code gives up, exit code %d\n", code);
    stop_here("OpenThread's spinel code gave up");
}

esp_err_t zb_radio_start(segap_why_t *why) {
    esp_err_t e = segap_lane_uart_start();
    if (e != ESP_OK) return segap_fail(why, e, "no device at the UART's place: %s", esp_err_to_name(e));
    if ((e = segap_lane_rcp(true, why)) != ESP_OK) return e;
    vTaskDelay(pdMS_TO_TICKS(100));         // a fresh RCP says by itself that it has started: not for the stack, which asks for that message again
    esp_radio_spinel_register_rcp_failure_handler(failed, ESP_RADIO_SPINEL_ZIGBEE);
    esp_radio_spinel_set_compatibility_error_callback(incompatible);
    esp_radio_spinel_set_coprocessor_reset_failure_callback(no_reset);
    return ESP_OK;
}
