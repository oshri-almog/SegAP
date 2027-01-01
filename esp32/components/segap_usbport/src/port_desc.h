// What a computer reads about the main port: descriptors and texts, and Windows 10's way to its driver. TinyUSB asks for them.
#pragma once
#include <stdbool.h>
#include <stdint.h>

#define PORT_VID 0x303A                 // Espressif's
// A number for development, to be replaced by one of our own (github.com/espressif/usb-pids). Never 0x1001 (the chip's console) or 0x4071
// (HaLowRouter): SegAP on phones and routers would take this device for a HaLow board
#define PORT_PID 0x4072

// serial: 12 hex digits; name: of the device; version: "0.3.0"; mac: the address the computer gives its adapter. Before tusb_init().
void port_desc_init(const char *serial, const char *name, const char *version, const uint8_t mac[6]);
