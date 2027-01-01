// The network adapter and the serial port on the main USB port. Everything but what is marked [any] belongs to the task sg_port.
#pragma once
#include "driver/gpio.h"
#include "segap_int.h"

esp_err_t usbnet_start(segap_why_t *why);       // takes the wires over and begins; on an error the port is the console again
void usbnet_run(void) __attribute__((noreturn));
segap_usbport_state_t usbnet_state(segap_why_t *why);   // WAITING, RUNNING or ASLEEP [any]
void usbnet_replan(void);                       // the configuration changed [any]
void usbnet_flash(void);                        // restart, and be the console until the restart after that [any]
void usbport_mark_flash(void);                  // usbport.c: the next start is for flashing

// GPIO24/25 with the strength USB needs: usb_new_phy() does it only for the pins of the other PHY
static inline void usbport_drive(void) {
    gpio_set_drive_capability(24, GPIO_DRIVE_CAP_3);
    gpio_set_drive_capability(25, GPIO_DRIVE_CAP_3);
}
