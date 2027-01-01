// Who uses which GPIO, and the addresses of the interfaces. The rules: pin_rules.h.
#include <stdatomic.h>
#include "core_int.h"
#include "driver/gpio.h"
#include "esp_mac.h"
#include "pin_rules.h"

_Static_assert((int)PIN_MAC_USB == SEGAP_MAC_USB && (int)PIN_MAC_PORT == SEGAP_MAC_PORT && (int)PIN_MAC_PORT_HOST == SEGAP_MAC_PORT_HOST, "the same kinds");

static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;
static pin_table_t table;

esp_err_t segap_pin_claim(int gpio, const char *owner, segap_why_t *why) {
    if (gpio < 0 || gpio >= PINS || !owner) return segap_fail(why, ESP_ERR_INVALID_ARG, "GPIO%d: an ESP32-P4 has GPIO0 to GPIO54", gpio);
    taskENTER_CRITICAL(&lock);
    const char *has = pin_take(&table, gpio, owner);
    taskEXIT_CRITICAL(&lock);
    return has ? segap_fail(why, ESP_ERR_INVALID_STATE, "GPIO%d is used by %s: choose another pin for %s, or switch %s off", gpio, has, owner, has) : ESP_OK;
}

void segap_pin_release(int gpio, const char *owner) {
    taskENTER_CRITICAL(&lock);
    pin_give(&table, gpio, owner);
    taskEXIT_CRITICAL(&lock);
}

const char *segap_pin_user(int gpio) {
    if (gpio < 0 || gpio >= PINS) return NULL;
    taskENTER_CRITICAL(&lock);
    const char *u = table.user[gpio];
    taskEXIT_CRITICAL(&lock);
    return u ? u : segap_board() ? pin_fixed(segap_board(), gpio) : NULL;
}

bool segap_pin_ok(int gpio, bool output, segap_why_t *why) {        // every GPIO of this chip can be an output
    const char *t = segap_board() ? pin_why_not(segap_board(), gpio) : "the device has not started yet";
    if (t) segap_fail(why, ESP_ERR_NOT_SUPPORTED, "%s", t);
    return !t;
}

esp_err_t segap_gpio_isr(void) {
    static atomic_bool done;
    if (done) return ESP_OK;
    esp_err_t e = gpio_install_isr_service(0);
    done = e == ESP_OK || e == ESP_ERR_INVALID_STATE;       // the project, or the radio's driver, did it before
    return done ? ESP_OK : e;
}

void segap_mac(segap_mac_t kind, int n, uint8_t out[6]) {
    esp_read_mac(out, ESP_MAC_ETH);
    pin_mac(out, (pin_mac_t)kind, n);
}
