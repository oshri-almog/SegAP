// What usb_dev.c needs of SegAP, for test_usb_dev.c on a PC. The functions are in the test.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "cJSON.h"
#include "esp_err.h"
#include "esp_log.h"
typedef struct { uint32_t addr; } esp_ip4_addr_t;
typedef struct { char user[65], pass[129]; } segap_login_t;
#define SEGAP_USB_BOARDS 4
#define SEGAP_USB_DEVICES 6
#define SEGAP_LOG_USB "usb"
#define segap_log(level, tag, ...) do { char line_[400]; snprintf(line_, sizeof line_, __VA_ARGS__); (void)(level); if (fake_show()) printf("%7u %s\n", (unsigned)fake_now(), line_); } while (0)
typedef enum { SEGAP_MAC_ETH, SEGAP_MAC_USB } segap_mac_t;
void segap_mac(segap_mac_t kind, int n, uint8_t out[6]);
bool segap_safe_allows(const char *part);
int segap_watch_add(const char *task, uint32_t limit_s);
void segap_alive(int n);
esp_err_t segap_flash_run(esp_err_t (*fn)(void *arg), void *arg);
typedef enum { SEGAP_EVENT_CONFIG = 8 } segap_event_t;
typedef struct { segap_event_t id; } segap_event_info_t;
typedef void (*segap_event_fn)(const segap_event_info_t *event, void *arg);
esp_err_t segap_listen(segap_event_fn fn, void *arg);
typedef struct { const char *name, *model; uint8_t mac[6]; esp_err_t (*send)(void *arg, const void *frame, size_t n); void *arg; } segap_port_driver_t;
int segap_net_port_add(const segap_port_driver_t *d);
void segap_net_port_link(int port, bool up, uint16_t mbit);
void segap_net_port_input(int port, void *frame, size_t n);
void segap_net_port_problem(int port, const char *text);
void segap_net_port_gone(int port);
bool segap_usbport_takes_boards(void);
enum { SEGAP_ON_RADIO0, SEGAP_ON_BOARD_WIFI, SEGAP_ON_BOARD_HALOW, SEGAP_ON_ETH, SEGAP_ON_USBETH, SEGAP_ON_USBPORT };
typedef struct { uint8_t n_seg, n_uplink; struct { int on; } seg[4]; struct { char name[24]; } uplink[4]; struct { uint8_t mac[6]; } usbeth; } segap_plan_t;
segap_plan_t *segap_plan_get(void);
void segap_plan_free(segap_plan_t *p);
#ifndef __APPLE__
size_t strlcpy(char *d, const char *s, size_t n);
#endif
