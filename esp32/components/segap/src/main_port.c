// The main USB port's wires and both USB controllers at a start and a restart. The choice of who owns GPIO24/25 survives a restart by
// software, and neither controller is among the parts that ESP-IDF resets "to avoid memory corruption" before one: their DMA goes on.
#include "core_int.h"
#include "driver/usb_serial_jtag.h"
#include "esp_private/periph_ctrl.h"
#include "esp_private/startup_internal.h"
#include "esp_rom_sys.h"
#include "esp_system.h"
#include "hal/usb_serial_jtag_ll.h"
#include "hal/usb_utmi_ll.h"
#include "hal/usb_wrap_ll.h"
#include "sdkconfig.h"
#include "soc/lp_system_struct.h"

void segap_main_port_console(void) { usb_serial_jtag_ll_phy_select(0); }

// The clock of these wires' driver (PHY 0) is the console's own, also when the other controller uses them: a build with its console on UART0
// has switched it off.
void segap_main_port_otg(void) {
    PERIPH_RCC_ATOMIC() { usb_serial_jtag_ll_enable_bus_clock(true); }
    usb_wrap_ll_phy_select(&USB_WRAP, 0);
}

// By the start-of-frame that a computer sends every millisecond. True for the first moments after the start, whatever is plugged in; a
// sleeping computer sends none.
bool segap_main_port_computer(void) {
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG_ENABLED
    return segap_board() && segap_board()->usb_main && !LP_SYS.usb_ctrl.sw_usb_phy_sel && usb_serial_jtag_is_connected();
#else
    return false;       // the console is on UART0: nobody watches this port
#endif
}

// Without the lock that ESP-IDF's macros ask for: nobody else uses these registers at these moments, and its owner may hang.
void core_usb_reset(void) {
    _usb_utmi_ll_reset_register();
    _usb_wrap_ll_reset_register();
}

// Before the heap exists, so before a transfer of the last run can write into it.
ESP_SYSTEM_INIT_FN(segap_main_port, CORE, BIT(0), 2) {
    bool switched = LP_SYS.usb_ctrl.sw_usb_phy_sel;
    core_usb_reset();
    // After a crash the computer must see the network adapter pulled out, else it goes on talking to it. A planned restart does it itself
    if (switched) esp_rom_delay_us(20000);
    segap_main_port_console();
    return ESP_OK;
}

static void before_restart(void) {
    core_usb_reset();
    segap_main_port_console();
}

// Registered first, so that it runs last
esp_err_t core_main_port_start(void) { return esp_register_shutdown_handler(before_restart); }
