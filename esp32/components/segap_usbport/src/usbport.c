// The main USB-C port's job (package PORT; DESIGN 3.6): console, HaLow boards, or a network adapter for a computer or phone.
#include "segap_int.h"

// stub: PORT. The port stays the console
esp_err_t segap_usbport_start(void) { return ESP_OK; }
segap_usbport_state_t segap_usbport_state(segap_why_t *why) { return SEGAP_USBPORT_CONSOLE; }
bool segap_usbport_takes_boards(void) { return false; }
