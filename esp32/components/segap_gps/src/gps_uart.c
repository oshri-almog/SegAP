// The pins and the UART of the receiver, for gps_find.c. Only the task sg_gps calls these.
#include <string.h>
#include "driver/gpio.h"
#include "driver/uart.h"
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "gps_int.h"

#define PORT UART_NUM_1             // 0 is the console on some boards
#define FREE_MIN 40960              // internal memory: below this no new driver starts
#define STORM 60000                 // edges: more than a receiver sends in the time. A clock on that pin would keep the processor busy

typedef struct { int8_t pin; volatile uint32_t edges, last, min_us; } slot_t;
static DRAM_ATTR slot_t slot[FIND_PINS];
static int n_slots;
static bool no_isr, open_now;
static gps_want_t want;
static int8_t claimed[FIND_PINS + 1];
static int n_claimed;
static segap_why_t problem;

void gps_hw_set(const gps_want_t *w) { want = *w; }
const char *gps_hw_problem(void) { return problem.text; }

// ---------------------------------------------------------------- pins

static bool claim(int8_t pin, bool output) {
    if (!segap_pin_ok(pin, output, &problem) || segap_pin_claim(pin, "GPS", &problem) != ESP_OK) return false;
    claimed[n_claimed++] = pin;
    return true;
}

static bool avoided(int8_t pin) {
    for (size_t i = 0; i < sizeof want.avoid; i++) if (want.avoid[i] == pin) return true;
    return false;
}

int gps_hw_pins(int8_t out[FIND_PINS]) {
    int n = 0;
    problem.text[0] = 0;
    gps_hw_keep(-1);
    if (want.rx >= 0) {
        if (!claim(want.rx, false)) return 0;
        out[n++] = want.rx;
        if (want.tx >= 0 && !claim(want.tx, true)) { gps_hw_keep(-1); return 0; }
        return n;
    }
    const int8_t *s = segap_board()->gps.search;
    if (!s || *s < 0) segap_fail(&problem, ESP_OK, "This device has no pins where a receiver is looked for: set the pins by hand");
    for (; s && *s >= 0 && n < FIND_PINS; s++) if (!avoided(*s) && !segap_pin_user(*s) && claim(*s, false)) out[n++] = *s;
    if (!n && !*problem.text) segap_fail(&problem, ESP_OK, "All pins where a receiver is looked for are in use: set its pins by hand");
    return n;
}

void gps_hw_keep(int8_t pin) {
    int n = 0;
    for (int i = 0; i < n_claimed; i++) {
        int8_t p = claimed[i];
        if (pin >= 0 && (p == pin || p == want.tx)) { claimed[n++] = p; continue; }
        gpio_reset_pin(p);
        segap_pin_release(p, "GPS");
    }
    n_claimed = n;
}

// ---------------------------------------------------------------- edges

static void IRAM_ATTR on_edge(void *arg) {
    slot_t *s = arg;
    uint32_t now = (uint32_t)esp_timer_get_time(), d = now - s->last;
    if (s->edges && d < s->min_us) s->min_us = d;
    s->last = now;
    if (++s->edges >= STORM) gpio_intr_disable(s->pin);
}

void gps_hw_watch(const int8_t *pins, int n) {
    no_isr = segap_gpio_isr() != ESP_OK;
    n_slots = n;
    for (int i = 0; i < n; i++) {
        slot[i] = (slot_t){ .pin = pins[i], .min_us = UINT32_MAX };
        // Pulled down an open pin stays quiet; a receiver keeps its line high between the sentences
        gpio_config_t c = { .pin_bit_mask = 1ULL << pins[i], .mode = GPIO_MODE_INPUT, .pull_down_en = GPIO_PULLDOWN_ENABLE, .intr_type = no_isr ? GPIO_INTR_DISABLE : GPIO_INTR_ANYEDGE };
        gpio_config(&c);
        if (!no_isr && gpio_isr_handler_add(pins[i], on_edge, &slot[i]) != ESP_OK) no_isr = true;
    }
}

void gps_hw_watched(gps_edges_t *out) {
    for (int i = 0; i < n_slots; i++) {
        gpio_intr_disable(slot[i].pin);
        gpio_isr_handler_remove(slot[i].pin);
        gpio_set_intr_type(slot[i].pin, GPIO_INTR_DISABLE);
        // Without interrupts nothing is known: then every pin is tried at every bit rate
        out[i] = no_isr ? (gps_edges_t){ 40, UINT32_MAX } : (gps_edges_t){ slot[i].edges, slot[i].min_us };
    }
    n_slots = 0;
}

// ---------------------------------------------------------------- UART

void gps_hw_close(void) {
    if (open_now) uart_driver_delete(PORT);
    open_now = false;
}

bool gps_hw_open(int8_t rx, uint32_t baud) {
    uart_config_t c = { .baud_rate = (int)baud, .data_bits = UART_DATA_8_BITS, .parity = UART_PARITY_DISABLE, .stop_bits = UART_STOP_BITS_1,
                        .flow_ctrl = UART_HW_FLOWCTRL_DISABLE, .source_clk = UART_SCLK_DEFAULT };
    gps_hw_close();
    if (uart_is_driver_installed(PORT)) { segap_fail(&problem, ESP_OK, "Another part of this firmware uses UART 1, which the receiver needs"); return false; }
    if (heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA) < FREE_MIN) {
        segap_fail(&problem, ESP_OK, "Not enough free memory for the GPS receiver: switch off something else, then press Look again");
        return false;
    }
    esp_err_t e = uart_driver_install(PORT, 2048, 0, 0, NULL, 0);
    open_now = e == ESP_OK;
    if (e == ESP_OK) e = uart_param_config(PORT, &c);
    // The sending pin is driven only when the settings name it: on a swapped cable two outputs would meet
    if (e == ESP_OK) e = uart_set_pin(PORT, want.rx >= 0 && want.tx >= 0 ? want.tx : UART_PIN_NO_CHANGE, rx, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE);
    if (e == ESP_OK) return true;
    segap_fail(&problem, e, "The receiver's port doesn't start (%s)", esp_err_to_name(e));
    gps_hw_close();
    return false;
}

int gps_hw_read(void *buf, int n, uint32_t ms) { return uart_read_bytes(PORT, buf, n, pdMS_TO_TICKS(ms)); }
