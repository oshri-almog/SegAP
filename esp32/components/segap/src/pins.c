// Who uses which GPIO, and the addresses of the interfaces (package CORE).
#include "core_int.h"
#include "esp_mac.h"

// stub: CORE
esp_err_t segap_pin_claim(int gpio, const char *owner, segap_why_t *why) { return ESP_OK; }
void segap_pin_release(int gpio, const char *owner) { }
const char *segap_pin_user(int gpio) { return NULL; }
bool segap_pin_ok(int gpio, bool output, segap_why_t *why) { return false; }
esp_err_t segap_gpio_isr(void) { return ESP_ERR_NOT_SUPPORTED; }

void segap_mac(segap_mac_t kind, int n, uint8_t out[6]) {
    esp_read_mac(out, ESP_MAC_ETH);
    if (kind == SEGAP_MAC_ETH) return;
    if (kind != SEGAP_MAC_PORT_HOST) out[0] |= 2;       // without it Android calls the port an Ethernet adapter
    out[5] ^= (uint8_t)(kind == SEGAP_MAC_USB ? n << 4 : kind == SEGAP_MAC_PORT ? 0x50 : 0x60);
}
