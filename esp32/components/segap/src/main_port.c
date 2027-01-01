// Who has the main USB port's wires (GPIO24/25): the console or the USB controller; and both controllers' reset (package R21, then CORE).
#include "core_int.h"

// stub: R21
void segap_main_port_console(void) { }
void segap_main_port_otg(void) { }
bool segap_main_port_computer(void) { return false; }
