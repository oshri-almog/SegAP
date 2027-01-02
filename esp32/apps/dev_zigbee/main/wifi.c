// Wi-Fi beside Zigbee, for experiment E5. Off until asked for: then the radio has no Wi-Fi at all. Names and passwords are only kept in memory.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "app.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

static bool begun, sta_on, ap_on, started, was_off;
static esp_netif_t *sta, *ap;
static esp_ip4_addr_t address;
static wifi_ps_type_t ps = WIFI_PS_MIN_MODEM;       // what Espressif's gateway example takes beside Zigbee; SegAP itself has NONE

static void on_wifi(void *arg, esp_event_base_t base, int32_t id, void *data) {
    if (id == WIFI_EVENT_STA_DISCONNECTED) {
        printf("wifi: not connected, reason %d\n", ((wifi_event_sta_disconnected_t *)data)->reason);
        address.addr = 0;
        if (sta_on) { vTaskDelay(pdMS_TO_TICKS(1000)); esp_wifi_connect(); }
    } else if (id == WIFI_EVENT_AP_STACONNECTED) printf("wifi: a device joined the hotspot\n");
    else if (id == WIFI_EVENT_AP_STADISCONNECTED) printf("wifi: a device left the hotspot\n");
}

static void on_address(void *arg, esp_event_base_t base, int32_t id, void *data) {
    address = ((ip_event_got_ip_t *)data)->ip_info.ip;
    printf("wifi: connected, address " IPSTR "\n", IP2STR(&address));
}

static esp_err_t begin(void) {
    if (begun) return ESP_OK;
    sta = esp_netif_create_default_wifi_sta();
    ap = esp_netif_create_default_wifi_ap();
    wifi_init_config_t c = WIFI_INIT_CONFIG_DEFAULT();
    c.tx_buf_type = 1;              // as SegAP does it (segap_net/src/wifi.c), for the same use of the radio's memory
    c.static_tx_buf_num = c.cache_tx_buf_num = 0;
    c.dynamic_tx_buf_num = 32;
    c.feature_caps &= ~(uint64_t)CONFIG_FEATURE_CACHE_TX_BUF_BIT;
    esp_err_t e = esp_wifi_init(&c);
    if (e == ESP_OK) e = esp_wifi_set_storage(WIFI_STORAGE_RAM);
    if (e == ESP_OK) e = esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_wifi, NULL);
    if (e == ESP_OK) e = esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_address, NULL);
    begun = e == ESP_OK;
    return e;
}

static esp_err_t set(wifi_interface_t i, wifi_config_t *c) {
    wifi_mode_t m = sta_on && ap_on ? WIFI_MODE_APSTA : ap_on ? WIFI_MODE_AP : WIFI_MODE_STA;
    esp_err_t e = esp_wifi_set_mode(m);
    if (e == ESP_OK) e = esp_wifi_set_config(i, c);
    memset(c, 0, sizeof *c);        // the password
    if (e == ESP_OK && !started) { e = esp_wifi_start(); started = e == ESP_OK; }
    if (e == ESP_OK) e = esp_wifi_set_ps(ap_on ? WIFI_PS_NONE : ps);
    if (e == ESP_OK && i == WIFI_IF_STA) e = esp_wifi_connect();
    return e;
}

static esp_err_t join(const char *name, const char *pass) {
    wifi_config_t c = { 0 };
    strncpy((char *)c.sta.ssid, name, sizeof c.sta.ssid);
    strncpy((char *)c.sta.password, pass, sizeof c.sta.password);
    if (sta_on) { sta_on = false; esp_wifi_disconnect(); vTaskDelay(pdMS_TO_TICKS(200)); }
    sta_on = true;
    return set(WIFI_IF_STA, &c);
}

static esp_err_t hotspot(const char *name, const char *pass, int channel) {
    wifi_config_t c = { .ap = { .channel = channel, .max_connection = 4, .authmode = *pass ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN, .ssid_len = strlen(name) } };
    memcpy(c.ap.ssid, name, strlen(name));
    strncpy((char *)c.ap.password, pass, sizeof c.ap.password - 1);
    ap_on = true;
    return set(WIFI_IF_AP, &c);
}

void wifi_print(void) {
    printf("wifi: station %s", sta_on ? "on" : "off");
    wifi_ap_record_t r;
    if (sta_on && address.addr && esp_wifi_sta_get_ap_info(&r) == ESP_OK) printf(", connected on channel %d, %d dBm, address " IPSTR, r.primary, r.rssi, IP2STR(&address));
    printf("; hotspot %s", ap_on ? "on" : "off");
    wifi_sta_list_t l;
    if (ap_on && esp_wifi_ap_get_sta_list(&l) == ESP_OK) printf(", %d devices", l.num);
    printf("; power save %s\n", !started ? "-" : ap_on || ps == WIFI_PS_NONE ? "none" : "min");
}

void wifi_command(int n, char **w) {
    const char *what = n > 1 ? w[1] : "";
    if (n == 1) { wifi_print(); return; }
    bool is_sta = !strcmp(what, "sta"), is_ap = !strcmp(what, "ap");
    const char *pass = n > 3 ? w[3] : "";
    esp_err_t e = ESP_OK;
    if ((is_sta || is_ap) && n > 2) {
        if (!*w[2] || strlen(w[2]) > 32 || strlen(pass) > 63 || (*pass && strlen(pass) < 8)) { printf("wifi: a name has 1 to 32 characters, a password 8 to 63\n"); return; }
        if (was_off) printf("wifi: it was off before in this run: ESP-Hosted may not connect again. For a measurement, \"restart\" first\n");
        e = begin();
        if (e == ESP_OK) e = is_sta ? join(w[2], pass) : hotspot(w[2], pass, n > 4 ? atoi(w[4]) : 6);
    } else if (!strcmp(what, "off")) {
        sta_on = ap_on = false;
        address.addr = 0;
        if (started) { esp_wifi_disconnect(); e = esp_wifi_stop(); was_off = true; }
        started = false;
    } else if (!strcmp(what, "ps") && n == 3) {
        ps = strcmp(w[2], "none") ? WIFI_PS_MIN_MODEM : WIFI_PS_NONE;
        if (started) e = esp_wifi_set_ps(ap_on ? WIFI_PS_NONE : ps);
    } else { printf("wifi sta <name> [password] | wifi ap <name> [password] [channel] | wifi off | wifi ps none|min\n"); return; }
    printf("wifi: %s\n", e == ESP_OK ? "ok" : esp_err_to_name(e));
}
