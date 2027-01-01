// The main USB port's wires and both USB controllers at a start and a restart. The choice of who owns GPIO24/25 survives a restart by
// software, and neither controller is among the parts that ESP-IDF resets "to avoid memory corruption" before one: their DMA goes on.
#include "core_int.h"
#include "esp_private/startup_internal.h"
#include "esp_system.h"
#include "hal/usb_serial_jtag_ll.h"
#include "hal/usb_utmi_ll.h"
#include "hal/usb_wrap_ll.h"

void segap_main_port_console(void) { usb_serial_jtag_ll_phy_select(0); }

// Without the lock that ESP-IDF's macros ask for: nobody else uses these registers at these moments, and its owner may hang.
void core_usb_reset(void) {
    _usb_utmi_ll_reset_register();
    _usb_wrap_ll_reset_register();
}

// Before the heap exists, so before a transfer of the last run can write into it.
ESP_SYSTEM_INIT_FN(segap_main_port, CORE, BIT(0), 2) {
    core_usb_reset();
    segap_main_port_console();
    return ESP_OK;
}

static void before_restart(void) {
    core_usb_reset();
    segap_main_port_console();
}

// Registered first, so that it runs last
esp_err_t core_main_port_start(void) { return esp_register_shutdown_handler(before_restart); }
