// Ethernet: the PHY of the board, or a module on the header over SPI. Finds the module, watches it, and hands frames to segap_net as
// the port "eth"; what the port is (WAN, LAN, off), its addresses and DHCP are decided there. Task sg_eth.
#include "eth_int.h"
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#define SEARCH_MS 30000     // a module that isn't there is looked for again: its power may come later
#define NEVER INT64_MAX
#define FREE_MIN 40960      // internal memory: below this no new driver starts

static TaskHandle_t task;
static SemaphoreHandle_t first;     // the first attempt is over

static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;
static struct { segap_eth_state_t state; char model[16]; segap_why_t why; } shown;     // lock

// Everything below belongs to sg_eth
static eth_want_t want;
static char refused[240];           // why what is wanted can't be tried: a pin in use, ...
static char said[200];              // the last text of no_module(), so that the log has it once
static int8_t claimed[ETH_PINS];
static int n_claimed;
static int port = -1;
static bool running, link, polled, silent, lost;    // polled: the module is asked every millisecond; lost: it was running just before
static int chip, mhz, best = ETH_MHZ_BEST;          // best: the highest rate to try
static int64_t due = NEVER;
static eth_watch_t watch;
static bool trouble;                                // sending failed; until the module has answered

static int64_t ms(void) { return esp_timer_get_time() / 1000; }

segap_eth_state_t segap_eth_state(char model[16], segap_why_t *why) {
    portENTER_CRITICAL(&lock);
    segap_eth_state_t s = shown.state;
    memcpy(model, shown.model, sizeof shown.model);
    if (why) *why = shown.why;
    portEXIT_CRITICAL(&lock);
    return s;
}

static void show(segap_eth_state_t state, const char *model, const char *why) {
    portENTER_CRITICAL(&lock);
    shown.state = state;
    strlcpy(shown.model, model, sizeof shown.model);
    strlcpy(shown.why.text, why ? why : "", sizeof shown.why.text);
    portEXIT_CRITICAL(&lock);
}

void eth_note(uint32_t bits) { if (task) xTaskNotify(task, bits, eSetBits); }
void segap_eth_look(void) { eth_note(ETH_NOTE_LOOK); }

void eth_frame(void *frame, size_t n) {
    if (port >= 0) segap_net_port_input(port, frame, n);
    else free(frame);
}

static void new_port(const char *model) {
    segap_port_driver_t d = { .name = "eth", .model = model, .send = eth_hw_send };
    segap_mac(SEGAP_MAC_ETH, 0, d.mac);
    port = segap_net_port_add(&d);
}

// Not there, or not usable. Said once; a module that stopped answering stays SILENT while it is looked for.
static void no_module(const char *why) {
    if (silent) return;
    bool again = !strcmp(said, why);
    strlcpy(said, why, sizeof said);
    show(SEGAP_ETH_NONE, "", why);
    if (port < 0) new_port("");         // so that the port can say it
    if (port >= 0) { segap_net_port_gone(port); segap_net_port_problem(port, why); }
    if (!again) segap_log(ESP_LOG_WARN, SEGAP_LOG_ETH, "%s", why);
}

// ---------------------------------------------------------------- the driver

static void stop(bool no_answer) {
    if (!running) return;
    running = link = false;
    if (port >= 0) segap_net_port_link(port, false, 0);
    eth_hw_stop(no_answer);
    eth_hw_bus_end();
}

static esp_err_t start(const char *model) {
    uint8_t mac[6];
    segap_mac(SEGAP_MAC_ETH, 0, mac);
    new_port(model);
    esp_err_t e = eth_hw_start(&want, chip, polled, mac);
    if (e != ESP_OK) return e;
    running = true;
    said[0] = 0;
    silent = lost = link = trouble = false;
    due = NEVER;
    eth_watch_start(&watch, ms());
    show(SEGAP_ETH_RUNNING, model, polled && want.pins.irq >= 0 ? "The module's INT wire brings no signal: it is asked every millisecond instead" : NULL);
    if (port >= 0) segap_net_port_problem(port, NULL);
    return ESP_OK;
}

static void try_phy(void) {
    due = NEVER;                // it can't come later: only "Look again" and a new configuration try once more
    esp_err_t e = start(want.own ? "IP101" : "RMII PHY");
    if (e == ESP_OK) { segap_log(ESP_LOG_INFO, SEGAP_LOG_ETH, "Ethernet runs over RMII"); return; }
    char t[160];
    if (want.own) snprintf(t, sizeof t, "This device's Ethernet chip doesn't start (%s): restart the device", esp_err_to_name(e));
    else snprintf(t, sizeof t, "No Ethernet PHY answers (%s): MDC goes to GPIO%d, MDIO to GPIO%d, its 50 MHz clock to GPIO%d", esp_err_to_name(e),
                  want.phy.mdc, want.phy.mdio, want.phy.clk);
    no_module(t);
}

static void try_module(void) {
    due = ms() + SEARCH_MS;
    const eth_pins_t *p = &want.pins;
    char t[160], names[48];
    // What we are going to drive must not be driven by anything else
    const int8_t drive[] = { p->sclk, p->mosi, p->cs, p->rst };
    eth_levels_t seen[4];
    int n = p->rst >= 0 ? 4 : 3;
    eth_hw_levels(drive, n, seen);
    for (int i = 0; i < n; i++) if (!eth_pin_free(seen[i], i >= 2, want.chip >= 0)) {
        snprintf(t, sizeof t, "Something else drives GPIO%d: check the wires, or choose other pins%s", drive[i],
                 want.chip < 0 ? ". Only the module is there? Then name it" : "");
        no_module(t);
        return;
    }
    esp_err_t e = eth_hw_bus(p);
    if (e != ESP_OK) {
        snprintf(t, sizeof t, "The SPI bus for the Ethernet module doesn't start (%s)", esp_err_to_name(e));
        no_module(t);
        return;
    }
    int found = eth_chip_find(eth_hw_xfer, NULL);
    if (found < 0 || (want.chip >= 0 && found != want.chip)) {
        const int8_t all[] = { p->sclk, p->mosi, p->miso, p->cs };
        eth_text_pins(names, sizeof names, all, 4);
        if (found < 0) snprintf(t, sizeof t, "No Ethernet module answers on %s: check its power and the wires, then look again", names);
        else snprintf(t, sizeof t, "The Ethernet module is a %s, not a %s: change the module in the settings", eth_chips[found].name, eth_chips[want.chip].name);
        eth_hw_bus_end();
        no_module(t);
        return;
    }
    if (lost && eth_mhz_below(mhz)) best = eth_mhz_below(mhz);      // it was there all the time: the wires don't carry that rate
    chip = found;
    for (mhz = best; mhz; mhz = eth_mhz_below(mhz)) if (eth_hw_rate(mhz) == ESP_OK && eth_line_ok(chip, eth_hw_xfer, NULL)) break;
    eth_hw_reset();             // a rate that was too high may have written anywhere
    const char *name = eth_chips[chip].name;
    if (!mhz) snprintf(t, sizeof t, "The Ethernet module (%s) answers, but with errors: shorten its wires to less than 10 cm, and check GND", name);
    else if ((e = start(name)) != ESP_OK) snprintf(t, sizeof t, "The Ethernet module (%s) answers, but doesn't start: %s", name, esp_err_to_name(e));
    else {
        segap_log(ESP_LOG_INFO, SEGAP_LOG_ETH, "Ethernet module %s at %d MHz, %s", name, mhz, polled || p->irq < 0 ? "asked every millisecond" : "with its INT wire");
        return;
    }
    eth_hw_bus_end();
    silent = false;             // it does answer
    no_module(t);
}

// ---------------------------------------------------------------- what is wanted

static eth_want_t wanted(const segap_plan_t *p) {
    const segap_board_t *b = segap_board();
    bool named = false;
    for (int i = 0; i < p->n_seg; i++) if (p->seg[i].on == SEGAP_ON_ETH) named = true;
    for (int i = 0; i < p->n_uplink; i++) if (!strcmp(p->uplink[i].name, "eth")) named = true;
    return eth_want(p->eth.module, (eth_pins_t){ p->eth.sclk, p->eth.mosi, p->eth.miso, p->eth.cs, p->eth.irq, p->eth.rst }, named,
                    (eth_phy_t){ b->eth.address, b->eth.mdc, b->eth.mdio, b->eth.clk, b->eth.reset },
                    (eth_pins_t){ b->eth_spi.sclk, b->eth_spi.mosi, b->eth_spi.miso, b->eth_spi.cs, b->eth_spi.irq, b->eth_spi.rst });
}

static void claim(void) {
    while (n_claimed) segap_pin_release(claimed[--n_claimed], ETH_OWNER);
    refused[0] = 0;
    if (want.kind == ETH_MODULE && (want.pins.sclk < 0 || want.pins.mosi < 0 || want.pins.miso < 0 || want.pins.cs < 0)) {
        strlcpy(refused, "Ethernet module: choose its pins SCLK, MOSI, MISO and CS, this device has no usual ones", sizeof refused);
        return;
    }
    int8_t pins[ETH_PINS];
    int n = eth_want_pins(&want, pins);
    const segap_board_t *b = segap_board();
    for (int i = 0; i < n; i++) {
        segap_why_t why = { "" };
        // The PHY's pins are given by the chip, among them strapping pins. The button's level would be the PHY's data: held low, it resets
        // the device to factory settings.
        if (want.kind == ETH_PHY && !want.own && pins[i] == b->button && !(segap_ident()->flags & SEGAP_FLAG_NO_BUTTON))
            snprintf(refused, sizeof refused, "An RMII PHY needs GPIO%d, which is this device's button: use a module over SPI", pins[i]);
        else if ((want.kind == ETH_MODULE && !segap_pin_ok(pins[i], pins[i] != want.pins.miso && pins[i] != want.pins.irq, &why)) ||
                 segap_pin_claim(pins[i], ETH_OWNER, &why) != ESP_OK)
            snprintf(refused, sizeof refused, "Ethernet: GPIO%d can't be used: %s", pins[i], why.text[0] ? why.text : "it isn't free on this device");
        else { claimed[n_claimed++] = pins[i]; continue; }
        while (n_claimed) segap_pin_release(claimed[--n_claimed], ETH_OWNER);
        return;
    }
}

static void take_plan(void) {
    segap_plan_t *p = segap_plan_get();
    if (!p) return;
    eth_want_t w = wanted(p);
    segap_plan_free(p);
    if (!memcmp(&w, &want, sizeof w)) return;
    stop(false);
    want = w;
    silent = lost = polled = false;
    said[0] = 0;
    best = ETH_MHZ_BEST;
    due = NEVER;
    claim();
    if (want.kind == ETH_NOTHING) {
        show(SEGAP_ETH_OFF, "", NULL);
        if (port >= 0) { segap_net_port_gone(port); segap_net_port_problem(port, NULL); }
    } else if (refused[0]) no_module(refused);
    else due = 0;
}

// ---------------------------------------------------------------- while it runs

static void restart(bool no_answer, const char *why) {
    segap_log(ESP_LOG_WARN, SEGAP_LOG_ETH, "%s", why);
    stop(no_answer);
    due = 0;
}

static void look_after(uint32_t bits, int64_t now) {
    if (bits & ETH_NOTE_LINK) {
        uint16_t mbit;
        bool fell, up = eth_hw_link(&mbit, &fell);
        if (port >= 0 && link && (fell || !up)) segap_net_port_link(port, false, 0);
        if (port >= 0 && up && (fell || !link)) segap_net_port_link(port, true, mbit);
        if (up != link) segap_log(ESP_LOG_INFO, SEGAP_LOG_ETH, up ? "cable in, %d Mbit/s" : "cable out", mbit);
        link = up;
    }
    if (want.kind != ETH_MODULE) return;
    if (bits & ETH_NOTE_STUCK) {
        lost = true;
        restart(false, "the Ethernet module sends nonsense: its driver starts again");
        return;
    }
    if (bits & ETH_NOTE_TROUBLE) trouble = true;
    if (trouble || now >= watch.due) {
        bool right = eth_chip_there(chip, eth_hw_xfer, NULL);
        eth_verdict_t v = eth_watch_id(&watch, now, right, trouble);
        if (right || v != ETH_GO_ON) trouble = false;
        if (v == ETH_RESTART) { restart(false, "the Ethernet module doesn't send any more: its driver starts again"); return; }
        if (v == ETH_SILENT) {
            silent = lost = true;
            const char *t = "The Ethernet module doesn't answer any more: check its power and the wires. It is looked for every 30 seconds";
            show(SEGAP_ETH_SILENT, eth_chips[chip].name, t);
            restart(true, t);
            if (port >= 0) segap_net_port_problem(port, t);
            return;
        }
        if (right) eth_hw_calm();
    }
    // Frames wait in the module and its INT wire says nothing, twice in a row: the wire isn't there
    if (link && !polled && want.pins.irq >= 0 && !eth_hw_frames() && eth_ask(&eth_chips[chip].got, eth_hw_xfer, NULL) && eth_hw_irq_idle()) {
        vTaskDelay(pdMS_TO_TICKS(5));
        if (!eth_hw_frames() && eth_ask(&eth_chips[chip].got, eth_hw_xfer, NULL) && eth_hw_irq_idle()) {
            polled = true;
            restart(false, "the Ethernet module's INT wire brings no signal: it is asked every millisecond from now on");
        }
    }
}

// One round; returns how long the task may sleep
static int64_t work(uint32_t bits) {
    if (bits & ETH_NOTE_PLAN) take_plan();
    if ((bits & ETH_NOTE_LOOK) && want.kind && !running) {
        if (refused[0]) claim();        // the pin may be free now
        if (refused[0]) no_module(refused);
        else {
            silent = lost = false;
            best = ETH_MHZ_BEST;
            due = 0;
            show(SEGAP_ETH_LOOKING, "", NULL);
        }
    }
    if (running) look_after(bits, ms());
    if (!running && ms() >= due) {
        if (!silent && !due) show(SEGAP_ETH_LOOKING, "", NULL);
        if (heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA) < FREE_MIN) {
            due = ms() + SEARCH_MS;
            silent = false;
            no_module("Not enough free memory for Ethernet: switch off something else. It is tried again every 30 seconds");
        } else if (want.kind == ETH_PHY) try_phy();
        else try_module();
        lost = false;
    }
    if (!running) return due == NEVER ? NEVER : due - ms();
    if (want.kind != ETH_MODULE) return NEVER;
    int64_t sleep = watch.due - ms();
    bool listen = !polled && want.pins.irq >= 0 && link && !eth_hw_frames();
    return listen && sleep > 1000 ? 1000 : sleep;
}

static void eth_task(void *arg) {
    uint32_t bits = ETH_NOTE_PLAN;
    for (;;) {
        int64_t sleep = work(bits);
        if (first) xSemaphoreGive(first);
        bits = 0;
        xTaskNotifyWait(0, UINT32_MAX, &bits, sleep == NEVER ? portMAX_DELAY : pdMS_TO_TICKS(sleep < 1 ? 1 : sleep));
    }
}

static void on_config(const segap_event_info_t *e, void *arg) {
    if (e->id == SEGAP_EVENT_CONFIG && (e->flags & (SEGAP_CFG_PORTS | SEGAP_CFG_HOTSPOT | SEGAP_CFG_UPLINKS))) eth_note(ETH_NOTE_PLAN);
}

esp_err_t segap_eth_start(void) {
    if (!segap_safe_allows("eth")) {
        show(SEGAP_ETH_OFF, "", segap_safe_mode() ? "Safe mode" : "Ethernet stays off: this device crashed three times with it");
        return ESP_OK;
    }
    segap_plan_t *p = segap_plan_get();
    bool now = p && wanted(p).kind != ETH_NOTHING;
    if (p) segap_plan_free(p);
    first = xSemaphoreCreateBinary();
    if (!first) return ESP_ERR_NO_MEM;
    esp_err_t e = eth_hw_init();
    if (e == ESP_OK) e = segap_listen(on_config, NULL);
    if (e != ESP_OK) return e;
    if (now) segap_starting("eth");
    if (xTaskCreateWithCaps(eth_task, "sg_eth", 5120, NULL, 4, &task, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) != pdPASS) e = ESP_ERR_NO_MEM;
    else if (now) xSemaphoreTake(first, pdMS_TO_TICKS(900));    // a driver that crashes does it here, where the guard knows who it was
    if (now) segap_starting(NULL);
    return e;
}
