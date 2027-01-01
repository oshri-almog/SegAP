// The task sg_net: the radio's start, joining a saved network, scans; hotspot.c does its part in the same task. Every
// esp_wifi_* call happens here, one at a time (ESP-Hosted gives answers of simultaneous calls to the wrong caller). That is
// why esp_netif's usual Wi-Fi handlers are not used: they call the radio from the event task.
#include <stdlib.h>
#include <string.h>
#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_hosted.h"
#include "esp_hosted_event.h"
#include "esp_wifi.h"
#include "esp_wifi_netif.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "mdns.h"
#include "ap_int.h"
#include "segap_radio.h"

#define FOUND_MAX NET_FOUND_MAX
#define TICK_MS 250
typedef struct { uint8_t kind; int8_t id; int16_t value; uint8_t mac[6]; } msg_t;     // mac: of a hotspot device

static QueueHandle_t queue;
static esp_netif_t *sta;
static wifi_netif_driver_t sta_driver;
static net_cfg_t cfg;

// Shown to others: under net_lock
static segap_radio_state_t radio;
static int64_t radio_since;
static char radio_version[20], radio_why[120];
static net_ap_t *found;                 // in PSRAM, with net_room() behind it
static size_t n_found;
static uint32_t scan_want, scan_done;   // numbers of scans
static bool scan_running, scan_ok;
static uint32_t asked, seen;            // net_poke
static bool ask_config, settled, settled_ok;
static char revs[4][SEGAP_REV_SIZE];    // the last ones that were in force here, newest first

typedef enum { STA_OFF, STA_PAUSE, STA_SCAN, STA_JOIN, STA_LEASE, STA_UP } sta_state_t;
static struct {
    sta_state_t state;
    int net;                            // cfg.up.wifi[net]
    int64_t until;
    unsigned round;                     // searches without success
    uint32_t scan;
    net_try_t tries[NET_WIFI_MAX];
    bool seen;                          // joining what a scan showed
    bool netif_up, leaving;             // leaving: the radio still owes us the "disconnected" of our own esp_wifi_disconnect
    int64_t left_at;
    uint8_t channel;
    bool tried;                         // one search came to its end since the last change of the configuration
} s;
static int64_t scan_until, house_at;
static int rpc_silent;

esp_netif_t *net_sta(void) { return sta; }
net_ap_t *net_room(void) { return found + FOUND_MAX; }
uint8_t net_sta_channel(void) { return s.state >= STA_LEASE ? s.channel : 0; }

// ---------------------------------------------------------------- messages and questions

void net_post(net_msg_kind_t kind, int id, int value) {
    msg_t m = { .kind = (uint8_t)kind, .id = (int8_t)id, .value = (int16_t)value };
    if (queue) xQueueSend(queue, &m, 0);        // full: the tick looks at everything anyway
}

uint32_t net_poke(bool config) {
    net_lock();
    uint32_t t = ++asked;
    ask_config |= config;
    net_unlock();
    net_post(NET_MSG_LOOK, 0, 0);
    return t;
}

bool net_poked(uint32_t t) {
    net_lock();
    bool yes = (int32_t)(seen - t) >= 0;
    net_unlock();
    return yes;
}

static bool settled_with(const char *rev, int64_t end, bool *ok) {      // false: the time is over
    uint32_t t = net_poke(true);
    int64_t again = net_ms() + 1000;
    for (;;) {
        net_lock();
        bool known = false, ready = (int32_t)(seen - t) >= 0 && settled;
        *ok = settled_ok;
        for (size_t i = 0; i < 4 && !known; i++) known = rev && !strcmp(revs[i], rev);
        net_unlock();
        if (ready && known) return true;
        if (net_ms() >= end) return false;
        if (!known && net_ms() >= again) { t = net_poke(true); again = net_ms() + 1000; }
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}

static bool wait_for(bool (*over)(uint32_t), uint32_t ticket, int64_t end) {
    while (!over(ticket)) {
        if (net_ms() >= end) return false;
        vTaskDelay(pdMS_TO_TICKS(20));
    }
    return true;
}

bool segap_net_wait_applied(const char *rev, uint32_t timeout_ms) {
    int64_t end = net_ms() + timeout_ms;
    bool ok, trial = segap_cfg_trial_left() > 0;
    uint32_t usb = trial ? segap_usb_follow() : 0;
    if (!settled_with(rev, end, &ok)) return false;
    if (!trial) return ok;
    // The task that talks to the boards may be waiting for one of them. Until it follows, an uplink that the change took away
    // still carries the server's answer, and the change would be kept although it cuts the board off.
    if (!wait_for(segap_usb_followed, usb, end) || !wait_for(net_uplink_asked, net_uplink_ask(), end)) return false;
    return settled_with(rev, end, &ok) && ok;
}

void segap_net_radio_kill(void) { segap_radio_hold(); }

segap_radio_state_t segap_net_radio(char version[20], segap_why_t *why) {
    net_lock();
    segap_radio_state_t r = radio;
    if (version) memcpy(version, radio_version, sizeof radio_version);
    if (why && radio_why[0]) strlcpy(why->text, radio_why, sizeof why->text);
    net_unlock();
    if (r == SEGAP_RADIO_STARTING && segap_radio_updating()) r = SEGAP_RADIO_UPDATING;
    return r;
}

esp_err_t segap_net_scan(segap_ap_t *out, size_t *n, segap_why_t *why) {
    size_t max = *n;
    *n = 0;
    segap_why_t radio = { 0 };
    segap_radio_state_t r = segap_net_radio(NULL, &radio);
    if (r == SEGAP_RADIO_NONE) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This board has no Wi-Fi radio");
    if (r == SEGAP_RADIO_FAILED) return segap_fail(why, ESP_FAIL, "%s", radio.text);
    if (r != SEGAP_RADIO_UP) return segap_fail(why, ESP_ERR_INVALID_STATE, "The radio is still starting, try again in a minute");
    uint32_t ticket = net_scan_ask();
    int64_t end = net_ms() + 15000;
    bool ok = false;
    while (!net_scan_done(ticket, &ok)) {
        if (net_ms() >= end) return segap_fail(why, ESP_ERR_TIMEOUT, "The radio is busy, try again");
        vTaskDelay(pdMS_TO_TICKS(50));
    }
    if (!ok) return segap_fail(why, ESP_FAIL, "The radio could not scan, try again");
    net_ap_t *list = malloc(max * sizeof *list);
    if (!list && max) return segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
    *n = net_found(list, max);
    for (size_t i = 0; i < *n; i++) {
        out[i] = (segap_ap_t){ .rssi = list[i].rssi, .channel = list[i].channel, .open = list[i].open };
        strlcpy(out[i].ssid, list[i].ssid, sizeof out[i].ssid);
    }
    free(list);
    return ESP_OK;
}

// stub: AP. chip, name, band and networks from segap_radio_info_t
segap_radio_state_t segap_net_radio_info(segap_radio_t *out, segap_why_t *why) {
    *out = (segap_radio_t){ .nets = 1 };
    return segap_net_radio(out->version, why);
}

// stub: AP
size_t segap_net_channels(bool band5, uint8_t *out, size_t max) { return segap_channel_list(band5, cfg.up.country, out, max); }

// stub: AP
uint8_t segap_net_auto_channel(const char *on) { return 6; }

// stub: AP
esp_err_t segap_net_survey(bool band5, segap_channel_t *out, size_t *n, segap_why_t *why) {
    *n = 0;
    return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "Measuring the channels is not in this version");
}

static void radio_set(segap_radio_state_t r, const char *why) {
    net_lock();
    radio = r;
    radio_since = net_ms();
    strlcpy(radio_why, why, sizeof radio_why);
    net_unlock();
}

uint32_t net_scan_ask(void) {
    net_lock();
    uint32_t t = scan_done + 1;         // the one under way, or the next
    if ((int32_t)(scan_want - t) < 0) scan_want = t;
    net_unlock();
    net_post(NET_MSG_LOOK, 0, 0);
    return t;
}

bool net_scan_done(uint32_t t, bool *ok) {
    net_lock();
    if (ok) *ok = scan_ok;
    bool yes = (int32_t)(scan_done - t) >= 0;
    net_unlock();
    return yes;
}

size_t net_found(net_ap_t *out, size_t max) {
    net_lock();
    size_t n = n_found < max ? n_found : max;
    if (n) memcpy(out, found, n * sizeof *out);
    net_unlock();
    return n;
}

// Runs in the event task: only passes on.
static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data) {
    int v = 0;
    const uint8_t *mac = NULL;
    if (base == ESP_HOSTED_EVENT) {
        if (id == ESP_HOSTED_EVENT_TRANSPORT_FAILURE || id == ESP_HOSTED_EVENT_CP_INIT) net_post(NET_MSG_RADIO_LOST, id, 0);
        return;
    }
    if (base == IP_EVENT) { net_uplink_look(); net_post(NET_MSG_LOOK, 0, 0); return; }
    if (id == WIFI_EVENT_STA_CONNECTED) v = ((wifi_event_sta_connected_t *)data)->channel;
    else if (id == WIFI_EVENT_STA_DISCONNECTED) v = ((wifi_event_sta_disconnected_t *)data)->reason;
    else if (id == WIFI_EVENT_SCAN_DONE) v = ((wifi_event_sta_scan_done_t *)data)->status ? 1 : 0;
    else if (id == WIFI_EVENT_AP_STACONNECTED) mac = ((wifi_event_ap_staconnected_t *)data)->mac;
    else if (id == WIFI_EVENT_AP_STADISCONNECTED) {
        mac = ((wifi_event_ap_stadisconnected_t *)data)->mac;
        v = ((wifi_event_ap_stadisconnected_t *)data)->reason;
    } else return;
    msg_t m = { .kind = NET_MSG_WIFI, .id = (int8_t)id, .value = (int16_t)v };
    if (mac) memcpy(m.mac, mac, 6);
    // The hotspot's devices are asked for regularly anyway: they must not hold up the event task while the radio is slow
    xQueueSend(queue, &m, id == WIFI_EVENT_AP_STACONNECTED || id == WIFI_EVENT_AP_STADISCONNECTED ? 0 : pdMS_TO_TICKS(100));
}

static void on_config(const segap_event_info_t *e, void *arg) {
    if (e->id == SEGAP_EVENT_CONFIG) net_poke(true);
}

// ---------------------------------------------------------------- the radio

bool net_rpc(const char *what, esp_err_t e) {
    if (e == ESP_OK) { rpc_silent = 0; return true; }
    segap_log(ESP_LOG_WARN, SEGAP_LOG_NET, "Wi-Fi: %s: %s", what, esp_err_to_name(e));
    if (e != ESP_FAIL) rpc_silent = 0;          // it did answer; ESP_FAIL is ESP-Hosted's "no answer within 5 s"
    else if (++rpc_silent == 4) net_post(NET_MSG_RADIO_LOST, ESP_HOSTED_EVENT_TRANSPORT_FAILURE, 0);
    return false;
}

static void set_country(void) {
    // "01" = channels 1-11, more when the joined network's country allows it
    net_rpc("country", esp_wifi_set_country_code(cfg.up.country[0] ? cfg.up.country : "01", true));
}

static esp_err_t radio_begin(void) {
    wifi_init_config_t wc = WIFI_INIT_CONFIG_DEFAULT();
    // These are for the radio's memory, but their defaults follow the P4's PSRAM: static buffers that the C6 may not have room for
    wc.tx_buf_type = 1;
    wc.static_tx_buf_num = wc.cache_tx_buf_num = 0;
    wc.dynamic_tx_buf_num = 32;
    wc.feature_caps &= ~(uint64_t)CONFIG_FEATURE_CACHE_TX_BUF_BIT;
    esp_err_t e = esp_wifi_init(&wc);
    if (e == ESP_OK) e = esp_wifi_set_storage(WIFI_STORAGE_RAM);
    // The hotspot's settings before the start, also when it stays off: else switching it on later opens a network without
    // a password for a moment.
    if (e == ESP_OK) e = esp_wifi_set_mode(WIFI_MODE_APSTA);
    if (e != ESP_OK) return e;
    set_country();
    if (!cfg.ap.enabled || !net_ap_write(&cfg.ap)) net_ap_write(NULL);
    uint8_t mac[6];
    if ((e = esp_wifi_get_mac(WIFI_IF_AP, mac)) != ESP_OK) return e;
    net_ap_radio(mac);
    if ((e = esp_wifi_get_mac(WIFI_IF_STA, mac)) != ESP_OK) return e;
    esp_netif_set_mac(sta, mac);
    esp_netif_action_start(sta, WIFI_EVENT, WIFI_EVENT_STA_START, NULL);
    // The station stays on for good: ESP-Hosted loses its "connected" when it is started a second time.
    if ((e = esp_wifi_set_mode(WIFI_MODE_STA)) != ESP_OK) return e;
    if ((e = esp_wifi_start()) != ESP_OK) return e;
    net_rpc("power save", esp_wifi_set_ps(WIFI_PS_NONE));
    net_ap_power(cfg.ap.tx_dbm);
    return ESP_OK;
}

static void radio_start(void) {
    if (!segap_board() || !segap_board()->radio) { radio_set(SEGAP_RADIO_NONE, "This board has no Wi-Fi radio"); return; }
    segap_radio_info_t i;
    segap_radio_result_t r = segap_radio_check(&i);
    net_lock();
    strlcpy(radio_version, i.running, sizeof radio_version);
    net_unlock();
    if (i.error[0]) segap_log(ESP_LOG_WARN, SEGAP_LOG_RADIO, "%s", i.error);
    if (r == SEGAP_RADIO_UPDATED) {
        radio_set(SEGAP_RADIO_UPDATING, "The radio has new firmware, the board restarts");
        segap_restart("the radio has new firmware", 8000);      // it restarts by itself a few seconds after the update
        return;
    }
    char why[120];
    if (r == SEGAP_RADIO_DEAD) {
        segap_radio_hold();
        snprintf(why, sizeof why, "The Wi-Fi radio does not work: %.80s", i.error);
        radio_set(SEGAP_RADIO_FAILED, why);
        return;
    }
    net_hosted_mend();
    esp_err_t e = radio_begin();
    if (e == ESP_OK) { rpc_silent = 0; radio_set(SEGAP_RADIO_UP, ""); return; }
    snprintf(why, sizeof why, "Wi-Fi does not start (%s)", esp_err_to_name(e));
    segap_log(ESP_LOG_ERROR, SEGAP_LOG_NET, "%s", why);
    radio_set(SEGAP_RADIO_FAILED, why);
}

static bool lost;       // it worked in this run and stopped

static void radio_lost(void) {
    if (radio != SEGAP_RADIO_UP) return;
    segap_log(ESP_LOG_ERROR, SEGAP_LOG_RADIO, "the radio stopped answering");
    lost = true;
    radio_set(SEGAP_RADIO_FAILED, "The Wi-Fi radio stopped answering. Restart the board to bring it back");
    if (s.netif_up) esp_netif_action_disconnected(sta, WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED, NULL);
    memset(&s, 0, sizeof s);
    net_lock();
    if (scan_running || (int32_t)(scan_want - scan_done) > 0) { scan_done = scan_want; scan_running = scan_ok = false; n_found = 0; }
    net_unlock();
    net_ap_lost();
    segap_radio_hold();
}

// ESP-Hosted can't be started a second time. If nothing else has reached the internet for a minute, a restart of the board is the
// way back. Not for a radio that was dead from the start, and not within the first minutes: that would go on for ever.
static void lost_step(int64_t now) {
    static int64_t alone_at;
    static bool restarting;
    bool other;
    net_uplink_up(&other);
    if (!lost || other) { alone_at = 0; return; }
    if (!alone_at) alone_at = now;
    if (restarting || now < 300000 || now - alone_at < 60000) return;
    restarting = true;
    segap_restart("the Wi-Fi radio stopped answering", 3000);
}

// ---------------------------------------------------------------- scans

static void scan_end(bool ok) {
    uint16_t n = 0;
    wifi_ap_record_t *r = NULL;
    size_t k = 0;
    net_ap_t *list = heap_caps_calloc(FOUND_MAX, sizeof *list, MALLOC_CAP_SPIRAM);
    if (ok && list && net_rpc("scan result", esp_wifi_scan_get_ap_num(&n)) && n) {
        if (n > 60) n = 60;
        r = heap_caps_calloc(n, sizeof *r, MALLOC_CAP_SPIRAM);
        if (!r || !net_rpc("scan result", esp_wifi_scan_get_ap_records(&n, r))) n = 0;
        for (int i = 0; i < n; i++) {
            net_ap_t a = { .rssi = r[i].rssi, .channel = r[i].primary, .open = r[i].authmode == WIFI_AUTH_OPEN };
            memcpy(a.ssid, r[i].ssid, 32);
            memcpy(a.bssid, r[i].bssid, 6);
            k = net_scan_add(list, k, FOUND_MAX, &a);
        }
        net_scan_sort(list, k);
    } else if (ok) esp_wifi_clear_ap_list();
    net_lock();
    if (ok && list) { memcpy(found, list, FOUND_MAX * sizeof *list); n_found = k; }     // else the last result stays
    scan_ok = ok && list;
    scan_running = false;
    scan_done++;
    net_unlock();
    free(r);
    free(list);
}

static void scan_step(int64_t now) {
    if (scan_running) {
        if (now < scan_until) return;
        esp_wifi_scan_stop();
        scan_end(false);
        return;
    }
    net_lock();
    bool want = (int32_t)(scan_want - scan_done) > 0;
    net_unlock();
    if (!want || s.state == STA_JOIN) return;           // the radio refuses a scan while it joins
    // Short stays, and back to the hotspot's channel in between
    wifi_scan_config_t c = { .scan_type = WIFI_SCAN_TYPE_ACTIVE, .scan_time.active = { .min = 40, .max = 100 }, .home_chan_dwell_time = 50 };
    if (!net_rpc("scan", esp_wifi_scan_start(&c, false))) { scan_end(false); return; }
    net_lock();
    scan_running = true;
    net_unlock();
    scan_until = now + 10000;
}

// ---------------------------------------------------------------- joining a network

static const char *sta_name(void) { return cfg.up.wifi[s.net].ssid; }

static void sta_say(const char *problem) { segap_net_uplink_update(sta, false, problem); }

static void sta_pause(int64_t now, int64_t ms) { s.state = STA_PAUSE; s.until = now + ms; }

static void sta_down(void) {
    if (s.netif_up) esp_netif_action_disconnected(sta, WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED, NULL);
    s.netif_up = false;
    net_uplink_wifi("", 0);
}

static void sta_leave(void) {
    if (s.state < STA_JOIN) return;
    sta_down();
    s.leaving = true;
    s.left_at = net_ms();
    s.state = STA_OFF;
    net_rpc("disconnect", esp_wifi_disconnect());
}

static bool gentle(void) {
    bool other;
    net_uplink_up(&other);
    return other && net_ap_clients() > 0;
}

static void sta_failed(int64_t now, const char *problem) {
    segap_log(ESP_LOG_WARN, SEGAP_LOG_NET, "Wi-Fi: %s", problem);
    sta_say(problem);
    net_try_failed(&s.tries[s.net], s.seen, now);
    s.tried = true;
    sta_pause(now, net_search_delay(s.round++, gentle()));
}

static void sta_join(int64_t now, int net, const net_ap_t *ap) {
    s.net = net;
    s.seen = ap != NULL;
    wifi_config_t w = { 0 };
    const char *pass = cfg.up.wifi[net].password;
    memcpy(w.sta.ssid, cfg.up.wifi[net].ssid, strnlen(cfg.up.wifi[net].ssid, 32));
    memcpy(w.sta.password, pass, strnlen(pass, 64));
    w.sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
    w.sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;
    // no WEP or WPA1, and no open network that only has the name of a protected one
    w.sta.threshold.authmode = pass[0] ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;
    w.sta.pmf_cfg.capable = true;
    w.sta.sae_pwe_h2e = WPA3_SAE_PWE_BOTH;
    if (ap) {
        w.sta.scan_method = WIFI_FAST_SCAN;             // starts on its channel: the hotspot is away for a moment only
        w.sta.channel = ap->channel;
        w.sta.bssid_set = s.tries[net].fails % 2 == 0;  // every other try without: networks that steer refuse by name
        memcpy(w.sta.bssid, ap->bssid, 6);
    }
    char text[96];
    snprintf(text, sizeof text, "Joining \"%s\"", sta_name());
    sta_say(text);
    s.state = STA_JOIN;
    s.until = now + 20000;
    bool ok = net_rpc("settings", esp_wifi_set_config(WIFI_IF_STA, &w)) && net_rpc("join", esp_wifi_connect());
    memset(&w, 0, sizeof w);
    if (!ok) { sta_leave(); sta_failed(now, "The radio refused to join the network"); }
}

static void sta_connected(int channel) {
    if (s.state != STA_JOIN) { if (s.state == STA_OFF || s.state == STA_PAUSE) { s.state = STA_JOIN; sta_leave(); } return; }
    s.channel = (uint8_t)channel;
    s.leaving = false;
    esp_wifi_register_if_rxcb(sta_driver, esp_netif_receive, sta);
    esp_netif_action_connected(sta, WIFI_EVENT, WIFI_EVENT_STA_CONNECTED, NULL);
    s.netif_up = true;
    s.state = STA_LEASE;
    s.until = net_ms() + 25000;
    net_uplink_wifi(sta_name(), 0);
    sta_say("Waiting for an address");
    net_ap_channel(s.channel);          // the hotspot moved along
    house_at = 0;
}

static void sta_disconnected(int reason) {
    int64_t now = net_ms();
    if (s.leaving && (reason == WIFI_REASON_ASSOC_LEAVE || s.state != STA_JOIN)) { s.leaving = false; return; }
    sta_state_t was = s.state;
    sta_down();
    if (was < STA_JOIN) return;
    char text[96];
    net_join_problem(reason, sta_name(), text, sizeof text);
    if (was != STA_UP) { sta_failed(now, text); return; }
    segap_log(ESP_LOG_WARN, SEGAP_LOG_NET, "Wi-Fi: %s", text);
    sta_say(text);
    s.round = 0;                        // it worked: look for it at once
    sta_pause(now, 500);
}

static void sta_search(int64_t now) {
    net_ap_t *list = net_room();
    size_t n = net_found(list, FOUND_MAX);
    int ap, net = net_pick_wifi(&cfg.up, s.tries, list, n, now, s.round, &ap);
    if (net >= 0) { sta_join(now, net, ap < 0 ? NULL : &list[ap]); return; }
    s.tried = true;
    sta_pause(now, net_search_delay(s.round++, gentle()));
}

static bool sta_has_ip(void) {
    esp_netif_ip_info_t ip;
    return s.netif_up && esp_netif_get_ip_info(sta, &ip) == ESP_OK && ip.ip.addr;
}

static void sta_step(int64_t now) {
    bool want = cfg.up.n_wifi && memchr(cfg.up.order, NET_WIFI, cfg.up.n_order);
    if (!want) {
        if (s.state != STA_OFF) { sta_leave(); s.state = STA_OFF; }
        if (!cfg.up.n_wifi) sta_say("No Wi-Fi network is saved");
        return;
    }
    if (s.leaving && now - s.left_at > 2000) s.leaving = false;
    switch (s.state) {
    case STA_OFF:
        sta_pause(now, 0);
        break;
    case STA_PAUSE:
        if (now < s.until || s.leaving) break;
        s.scan = net_scan_ask();
        s.state = STA_SCAN;
        break;
    case STA_SCAN:
        if (net_scan_done(s.scan, NULL)) sta_search(now);
        break;
    case STA_JOIN:
        if (now < s.until) break;
        sta_leave();
        sta_failed(now, "The network does not answer");
        break;
    case STA_LEASE:
        if (sta_has_ip()) {
            s.state = STA_UP;
            s.round = 0;
            s.tried = true;
            s.tries[s.net] = (net_try_t){ 0 };
            segap_log(ESP_LOG_INFO, SEGAP_LOG_NET, "Wi-Fi: joined \"%s\" on channel %d", sta_name(), s.channel);
            segap_net_uplink_update(sta, true, NULL);
        } else if (now >= s.until) {
            char text[96];
            snprintf(text, sizeof text, "\"%s\" gives no address", sta_name());
            sta_leave();
            sta_failed(now, text);
        }
        break;
    case STA_UP:
        if (sta_has_ip()) break;
        s.state = STA_LEASE;
        s.until = now + 25000;
        sta_say("The address was lost");
        break;
    }
}

// Every 10 s: the signal (also shows a lost "disconnected") and the channel.
static void house_step(int64_t now) {
    if (now < house_at || scan_running || s.state == STA_JOIN) return;
    house_at = now + 10000;
    static int no_signal;
    if (s.state >= STA_LEASE) {
        int rssi = 0;
        if (esp_wifi_sta_get_rssi(&rssi) == ESP_OK) { net_uplink_wifi(sta_name(), (int8_t)rssi); no_signal = 0; }
        else no_signal++;
    } else no_signal = 0;
    uint8_t c = 0;
    wifi_second_chan_t second;
    if (net_rpc("channel", esp_wifi_get_channel(&c, &second))) {
        net_ap_channel(c);
        if (s.state >= STA_LEASE) s.channel = c;
        if (no_signal >= 2) { no_signal = 0; sta_disconnected(WIFI_REASON_BEACON_TIMEOUT); }     // the radio answers, but isn't joined
    }
}

// ---------------------------------------------------------------- configuration

static bool still_right(const net_uplink_cfg_t *n) {    // the joined network is in the new configuration as it was
    for (int i = 0; i < n->n_wifi; i++) if (!memcmp(&n->wifi[i], &cfg.up.wifi[s.net], sizeof n->wifi[0])) { s.net = i; return true; }
    return false;
}

static void config_uplinks(const net_uplink_cfg_t *n) {
    bool keep = s.state >= STA_JOIN && still_right(n), country = strcmp(cfg.up.country, n->country);
    if (!keep) sta_leave();
    cfg.up = *n;
    net_uplink_config(n);
    memset(s.tries, 0, sizeof s.tries);
    s.round = 0;
    s.tried = keep && s.state == STA_UP;
    if (!keep) s.state = STA_OFF;
    if (country && radio == SEGAP_RADIO_UP) set_country();
}

static void config_load(void) {
    static net_cfg_t n;
    char rev[SEGAP_REV_SIZE] = "";
    cJSON *doc = segap_cfg_get(rev);
    bool ok = net_cfg_parse(doc, &n);
    cJSON_Delete(doc);
    if (!ok) return;
    for (int i = 0; i < n.up.n_wifi; i++) {
        char *p = n.up.wifi[i].password;
        if (!p[0]) continue;                            // an open network
        memset(p, 0, 65);
        if (segap_cfg_wifi_password(n.up.wifi[i].ssid, p) == ESP_OK && p[0]) {
            memset(p + strnlen(p, 64), 0, 65 - strnlen(p, 64));     // compared byte by byte later
            continue;
        }
        segap_log(ESP_LOG_WARN, SEGAP_LOG_NET, "Wi-Fi: no password is stored for \"%s\"", n.up.wifi[i].ssid);
        memmove(&n.up.wifi[i], &n.up.wifi[i + 1], (size_t)(--n.up.n_wifi - i) * sizeof n.up.wifi[0]);
        memset(&n.up.wifi[n.up.n_wifi], 0, sizeof n.up.wifi[0]);
        i--;
    }
    if (memcmp(&n.up, &cfg.up, sizeof n.up)) config_uplinks(&n.up);
    if (memcmp(&n.ap, &cfg.ap, sizeof n.ap)) { cfg.ap = n.ap; net_ap_config(&cfg.ap); }
    memset(&n, 0, sizeof n);
    net_lock();
    if (strcmp(revs[0], rev)) { memmove(revs[1], revs[0], sizeof revs - sizeof revs[0]); memcpy(revs[0], rev, sizeof rev); }
    net_unlock();
}

// ---------------------------------------------------------------- the task

static void take(const msg_t *m) {
    if (m->kind == NET_MSG_RADIO_LOST) {
        // at the start the radio reports its own start, too
        if (m->id != ESP_HOSTED_EVENT_CP_INIT || (radio == SEGAP_RADIO_UP && net_ms() - radio_since > 5000)) radio_lost();
        return;
    }
    if (m->kind != NET_MSG_WIFI || radio != SEGAP_RADIO_UP) return;
    switch (m->id) {
    case WIFI_EVENT_STA_CONNECTED: sta_connected(m->value); break;
    case WIFI_EVENT_STA_DISCONNECTED: sta_disconnected(m->value); break;
    case WIFI_EVENT_SCAN_DONE: if (scan_running) scan_end(m->value == 0); break;
    case WIFI_EVENT_AP_STACONNECTED: case WIFI_EVENT_AP_STADISCONNECTED: net_ap_device(m->mac, m->id == WIFI_EVENT_AP_STACONNECTED, m->value); break;
    }
}

static void look(void) {
    net_lock();
    uint32_t t = asked;
    bool config = ask_config;
    ask_config = false;
    net_unlock();
    if (config) config_load();
    int64_t now = net_ms();
    if (radio == SEGAP_RADIO_UP) {
        scan_step(now);
        sta_step(now);
        house_step(now);
    } else if (sta && radio != SEGAP_RADIO_STARTING) sta_say(radio_why);
    lost_step(now);
    net_load_tick(now);
    net_ap_step(now, cfg.up.fallback, radio, radio_why);
    bool other, ap_ok, ap = net_ap_settled(&ap_ok), up = net_uplink_up(&other);
    bool search = radio == SEGAP_RADIO_UP && cfg.up.n_wifi && memchr(cfg.up.order, NET_WIFI, cfg.up.n_order);
    net_lock();
    settled = ap && radio != SEGAP_RADIO_STARTING && (!search || s.tried);
    settled_ok = ap_ok && (up || !cfg.up.n_wifi || !memchr(cfg.up.order, NET_WIFI, cfg.up.n_order));
    seen = t;
    net_unlock();
}

static void name_start(void) {
    if (mdns_init() != ESP_OK) { segap_log(ESP_LOG_WARN, SEGAP_LOG_NET, "no name on the local network: mDNS does not start"); return; }
    mdns_hostname_set(segap_ident()->hostname);
    mdns_instance_name_set(segap_ident()->hostname);
    mdns_service_add(NULL, "_http", "_tcp", 80, NULL, 0);
}

static void net_task(void *arg) {
    int watch = segap_watch_add("sg_net", SEGAP_WATCH_S);
    name_start();
    config_load();
    segap_busy(watch, 600);         // the radio's check, and perhaps its update: cut short, that would cost one of its three tries
    radio_start();
    house_at = net_ms() + 5000;
    if (cfg.up.n_wifi == 0 && cfg.ap.channel == 0 && radio == SEGAP_RADIO_UP) net_scan_ask();     // for the quietest channel
    for (;;) {
        msg_t m;
        if (xQueueReceive(queue, &m, pdMS_TO_TICKS(TICK_MS))) do take(&m); while (xQueueReceive(queue, &m, 0));
        look();
        segap_alive(watch);
    }
}

esp_err_t net_wifi_start(void) {
    esp_netif_config_t nc = ESP_NETIF_DEFAULT_WIFI_STA();
    sta = esp_netif_new(&nc);
    sta_driver = esp_wifi_create_if_driver(WIFI_IF_STA);
    queue = xQueueCreate(32, sizeof(msg_t));
    found = heap_caps_calloc(2 * FOUND_MAX, sizeof *found, MALLOC_CAP_SPIRAM);
    if (!sta || !sta_driver || !queue || !found) return ESP_ERR_NO_MEM;
    esp_err_t e = esp_netif_attach(sta, sta_driver);
    if (e != ESP_OK) return e;
    esp_netif_set_hostname(sta, segap_ident()->hostname);
    radio_set(SEGAP_RADIO_STARTING, "");
    if (segap_board() && segap_board()->radio) segap_net_uplink_add("wifi", "Wi-Fi", sta);
    if (e == ESP_OK) e = esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL);
    if (e == ESP_OK) e = esp_event_handler_register(IP_EVENT, ESP_EVENT_ANY_ID, on_event, NULL);
    if (e == ESP_OK) e = esp_event_handler_register(ESP_HOSTED_EVENT, ESP_EVENT_ANY_ID, on_event, NULL);
    segap_listen(on_config, NULL);
    if (e == ESP_OK && xTaskCreateWithCaps(net_task, "sg_net", 8192, NULL, 8, NULL, MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT) != pdPASS) e = ESP_ERR_NO_MEM;
    return e;
}
