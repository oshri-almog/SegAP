// Hardware test for a new ESP32-P4 board: chip, memory, the radio's firmware, a Wi-Fi scan and what hangs on USB.
// Prints one line per finding, starting with "HW", every 10 s.
#include <stdio.h>
#include <string.h>
#include "esp_attr.h"
#include "esp_chip_info.h"
#include "esp_event.h"
#include "esp_flash.h"
#include "esp_heap_caps.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_psram.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nvs_flash.h"
#include "segap_radio.h"
#include "usb/usb_host.h"

static usb_host_client_handle_t client;
static volatile int usb_new, usb_gone, usb_tries;
static volatile esp_err_t usb_host_err = ESP_ERR_INVALID_STATE;
static char usb_seen[200] = "none";
static void *main_stack;
static uint32_t port_reg(void) { return *(volatile uint32_t *)(0x50000000 + 0x440); }  // HPRT of the high-speed controller
static char wifi_line[160] = "Wi-Fi: not started";

// The high-speed controller's registers. Variants tried in turn: bit 0 = no high-speed negotiation (HCFG.FSLSSupp),
// bit 1 = frame interval and PHY clock for full speed as TinyUSB sets them (HFIR 29999, GUSBCFG bit 15).
#define REG(o) (*(volatile uint32_t *)(0x50000000 + (o)))
static volatile int variant;
static volatile uint32_t seen_hcfg, seen_hfir, seen_usbcfg, seen_rate;
static void line_task(void *arg) {     // how the two data lines look: at rest a full-speed device holds D+ high, D- low
    for (;; vTaskDelay(pdMS_TO_TICKS(700))) {
        if (usb_host_err != ESP_OK || usb_new > usb_gone) continue;
        uint32_t c[4] = { 0 }, chg = 0, h0 = REG(0x440), last = 9;
        int64_t t = esp_timer_get_time();
        for (int i = 0; i < 20000; i++) { uint32_t l = (REG(0x440) >> 10) & 3; c[l]++; if (l != last) chg++; last = l; }
        t = esp_timer_get_time() - t;
        printf("HW LINES: port %08lx: both low %lu, D+ high %lu, D- high %lu, both high %lu, changes %lu, in %lld us\n", (unsigned long)h0,
               (unsigned long)c[0], (unsigned long)c[1], (unsigned long)c[2], (unsigned long)c[3], (unsigned long)chg, t);
    }
}

static void poke_task(void *arg) {
    uint32_t t0 = 0, n0 = 0;
    for (;; vTaskDelay(1)) {
        if (usb_host_err != ESP_OK || usb_new > usb_gone) continue;
        if ((variant & 1) && !(REG(0x400) & 4)) REG(0x400) |= 4;
        bool en = REG(0x440) & 4;
        if ((variant & 2) && en) {
            if (!(REG(0x00C) & 0x8000)) REG(0x00C) |= 0x8000;
            if ((REG(0x404) & 0xFFFF) != 29999) REG(0x404) = (REG(0x404) & ~0xFFFFu) | 29999;
        }
        if (en) {
            uint32_t now = esp_timer_get_time(), n = REG(0x408) & 0xFFFF;
            if (!t0) { t0 = now; n0 = n; }
            else if (now - t0 >= 15000) { seen_rate = ((n - n0) & 0x3FFF) * 1000000 / (now - t0); t0 = 0; }
            seen_hcfg = REG(0x400); seen_hfir = REG(0x404); seen_usbcfg = REG(0x00C);
        } else t0 = 0;
    }
}

static void str(const usb_str_desc_t *s, char *out, size_t n) {
    size_t k = 0;
    for (int i = 0; s && i < (s->bLength - 2) / 2 && k + 1 < n; i++) out[k++] = s->wData[i] < 128 ? (char)s->wData[i] : '?';
    out[k] = 0;
}

static void on_usb(const usb_host_client_event_msg_t *m, void *arg) {
    if (m->event == USB_HOST_CLIENT_EVENT_DEV_GONE) {
        usb_gone++;
        printf("HW USB: device gone\n");
        usb_host_device_close(client, m->dev_gone.dev_hdl);
        return;
    }
    if (m->event != USB_HOST_CLIENT_EVENT_NEW_DEV) return;
    usb_new++;
    usb_device_handle_t d;
    esp_err_t e = usb_host_device_open(client, m->new_dev.address, &d);
    if (e != ESP_OK) { printf("HW USB: new device %d, open failed: %s\n", m->new_dev.address, esp_err_to_name(e)); return; }
    const usb_device_desc_t *dd; const usb_config_desc_t *c; usb_device_info_t in;
    usb_host_get_device_descriptor(d, &dd);
    usb_host_get_active_config_descriptor(d, &c);
    usb_host_device_info(d, &in);
    char man[40], prod[40], ser[40];
    str(in.str_desc_manufacturer, man, sizeof man); str(in.str_desc_product, prod, sizeof prod); str(in.str_desc_serial_num, ser, sizeof ser);
    snprintf(usb_seen, sizeof usb_seen, "%04x:%04x \"%s\" serial %s speed %d", dd->idVendor, dd->idProduct, prod, ser, in.speed);
    printf("HW USB: %04x:%04x \"%s\" \"%s\" serial %s, speed %s, %d interfaces, %d mA\n", dd->idVendor, dd->idProduct, man, prod, ser,
           in.speed == USB_SPEED_HIGH ? "high" : in.speed == USB_SPEED_FULL ? "full" : "low", c->bNumInterfaces, c->bMaxPower * 2);
}

static void usb_task(void *arg) {
    usb_host_config_t hc = { .intr_flags = ESP_INTR_FLAG_LEVEL1 };
    esp_err_t e = usb_host_install(&hc);
    usb_host_err = e;
    printf("HW USB: host %s\n", esp_err_to_name(e));
    if (e != ESP_OK) vTaskDelete(NULL);
    usb_host_client_config_t cc = { .max_num_event_msg = 5, .async = { .client_event_callback = on_usb } };
    ESP_ERROR_CHECK(usb_host_client_register(&cc, &client));
    int64_t next = esp_timer_get_time() + 4000000, on_at = 0;
    for (;;) {
        uint32_t f;
        usb_host_lib_handle_events(pdMS_TO_TICKS(20), &f);
        usb_host_client_handle_events(client, pdMS_TO_TICKS(20));
        // a device whose first request failed is not asked again by the stack: port off, a pause, port on
        int64_t now = esp_timer_get_time();
        if (on_at && now > on_at) {
            on_at = 0;
            variant = (usb_tries + 1) % 4;
            printf("HW USB: port on (try %d, variant %d): %s\n", ++usb_tries, variant, esp_err_to_name(usb_host_lib_set_root_port_power(true)));
            next = now + 6000000;
        } else if (!on_at && usb_new == usb_gone && now > next) {
            printf("HW USB: variant %d: port %08lx hcfg %08lx hfir %08lx usbcfg %08lx, %lu frames/s; without a device, off: %s\n", variant, (unsigned long)port_reg(),
                   (unsigned long)seen_hcfg, (unsigned long)seen_hfir, (unsigned long)seen_usbcfg, (unsigned long)seen_rate, esp_err_to_name(usb_host_lib_set_root_port_power(false)));
            on_at = now + 1000000 + 1000000 * (usb_tries % 4);
        }
    }
}

static void on_wifi(void *arg, esp_event_base_t b, int32_t id, void *data) {
    if (id != WIFI_EVENT_SCAN_DONE) return;
    uint16_t n = 0;
    esp_wifi_scan_get_ap_num(&n);
    uint16_t k = n > 20 ? 20 : n;
    wifi_ap_record_t *r = calloc(k ? k : 1, sizeof *r);
    esp_wifi_scan_get_ap_records(&k, r);
    snprintf(wifi_line, sizeof wifi_line, "Wi-Fi: scan found %u networks, strongest %d dBm on channel %u", n, k ? r[0].rssi : 0, k ? r[0].primary : 0);
    static int shown;
    for (int i = 0; i < k && shown < 60; i++, shown++) printf("HW AP: \"%s\" " MACSTR " %d dBm ch %u\n", (char *)r[i].ssid, MAC2STR(r[i].bssid), r[i].rssi, r[i].primary);
    free(r);
}

static void work(void *arg);
void app_main(void) {
    int here;
    main_stack = &here;
    printf("HW main task: stack at %p, internal free %u KB\n", (void *)&here, heap_caps_get_free_size(MALLOC_CAP_INTERNAL) / 1024);
    heap_caps_print_heap_info(MALLOC_CAP_INTERNAL);
    // The radio's software takes most of the memory that exists before the start-up area is released, so this stack may lie
    // in the SPM, where flash writes are not allowed: work in a task made now.
    xTaskCreate(work, "work", 8192, NULL, 5, NULL);
}

static void work(void *arg) {
    esp_chip_info_t ci;
    esp_chip_info(&ci);
    uint32_t fs = 0;
    esp_flash_get_size(NULL, &fs);
    uint8_t mac[6];
    esp_read_mac(mac, ESP_MAC_BASE);
    printf("HW chip: rev v%d.%d, flash %lu MB, PSRAM %u MB, MAC " MACSTR ", last reset %d\n", ci.revision / 100, ci.revision % 100,
           (unsigned long)(fs >> 20), (unsigned)(esp_psram_get_size() >> 20), MAC2STR(mac), esp_reset_reason());
    esp_err_t e = nvs_flash_init();
    if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) { nvs_flash_erase(); e = nvs_flash_init(); }
    ESP_ERROR_CHECK(e);
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    xTaskCreate(line_task, "line", 4096, NULL, 19, NULL);
    xTaskCreate(poke_task, "poke", 4096, NULL, 20, NULL);
    xTaskCreate(usb_task, "usb", 6144, NULL, 5, NULL);
    segap_radio_info_t ri;
    segap_radio_result_t rr = segap_radio_check(&ri);
    printf("HW radio: %s runs %s, stored %s, result %d %s\n", ri.chip_name[0] ? ri.chip_name : "?", ri.running, ri.stored, rr, ri.error);
    if (rr == SEGAP_RADIO_UPDATED) {
        vTaskDelay(pdMS_TO_TICKS(8000));    // the old firmware restarts by itself a few seconds after the update
        printf("HW restart after the radio's update\n");
        esp_restart();
    }
    esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_wifi, NULL);
    esp_netif_create_default_wifi_sta();
    wifi_init_config_t wc = WIFI_INIT_CONFIG_DEFAULT();
    esp_err_t w = esp_wifi_init(&wc);
    if (w == ESP_OK) w = esp_wifi_set_mode(WIFI_MODE_STA);
    if (w == ESP_OK) w = esp_wifi_start();
    printf("HW Wi-Fi: start %s\n", esp_err_to_name(w));
    for (;;) {
        if (w == ESP_OK) esp_wifi_scan_start(NULL, false);
        vTaskDelay(pdMS_TO_TICKS(10000));
        printf("HW %llds: main stack %p | radio fw %s | USB host %s, port %08lx, %s | %s | USB: %d attached, %d gone | free: internal %u KB (min %u), DMA %u KB, PSRAM %u KB\n", esp_timer_get_time() / 1000000, main_stack,
               ri.running, esp_err_to_name(usb_host_err), (unsigned long)port_reg(), usb_seen,
               wifi_line, usb_new, usb_gone, heap_caps_get_free_size(MALLOC_CAP_INTERNAL) / 1024,
               heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL) / 1024, heap_caps_get_free_size(MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL) / 1024,
               heap_caps_get_free_size(MALLOC_CAP_SPIRAM) / 1024);
    }
}
