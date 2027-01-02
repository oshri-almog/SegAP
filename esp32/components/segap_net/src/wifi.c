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
#include "nvs.h"
#include "ap_int.h"
#include "segap_radio.h"

#define FOUND_MAX NET_FOUND_MAX
#define TICK_MS 250
#define WATCH_S 180             // a pass may take several calls to the radio of 5 s each
#define NO_INTERNET_MS 120000   // so long joined without internet: another saved network gets its chance
typedef struct { uint8_t kind; int8_t id; int16_t value; uint8_t mac[6]; } msg_t;     // mac: of a hotspot device

static QueueHandle_t queue;
static esp_netif_t *sta;
static wifi_netif_driver_t sta_driver;
static struct { bool wanted; int n; net_known_t known[NET_KNOWN]; char country[3]; } cfg;     // all zero behind the texts: compared byte by byte

// Shown to others: under net_lock
static segap_radio_state_t radio;
static int64_t radio_since;
static char radio_why[120];
static segap_radio_t info = { .nets = 1 };
static net_ap_t *found;                 // in PSRAM, with net_room() behind it
static size_t n_found;
static net_channel_t air[NET_CHANNELS]; // the same scan, per channel
static size_t n_air;
static bool scanned;                    // there was one
static net_board_t boards[NET_BOARDS];  // hotspots on HaLow boards; chosen 0 = not decided yet
static size_t n_boards;
static uint32_t scan_want, scan_done;   // numbers of scans
static bool scan_running, scan_ok;
static uint32_t asked, seen;            // net_poke
static bool ask_config, settled, settled_ok;
static char revs[4][SEGAP_REV_SIZE];    // the last ones that were in force here, newest first
static uint32_t number;                 // of the plan in force here, 0 = none yet
static char names[SEGAP_SEGS][33];      // of this device's own networks: in a scan they are no neighbours
static int n_names;

typedef enum { STA_OFF, STA_PAUSE, STA_SCAN, STA_JOIN, STA_LEASE, STA_UP } sta_state_t;
static struct {
    sta_state_t state;
    int net;                            // cfg.known[net]
    int64_t until;
    unsigned round;                     // searches without success
    uint32_t scan;
    net_try_t tries[NET_KNOWN];
    bool seen;                          // joining what a scan showed
    bool netif_up, leaving;             // leaving: the radio still owes us the "disconnected" of our own esp_wifi_disconnect
    int64_t left_at;
    uint8_t channel;
    int64_t dead_at;                    // joined, and no internet since; 0 = it has
    uint32_t second;                    // the scan that looks for another network then
    bool tried;                         // one search came to its end since the last change of the configuration
    int64_t searched_at;                // the last search for a network to join, 0 = none since that change
} s;
// For ESP-NOW (segap/espnow.h). wanted: asked once in each pass; only_24, long_range: how the radio is set
static struct { bool wanted, cfg_long, long_range, only_24; uint8_t channel; int64_t retry_at; } now_;
static int64_t scan_until, house_at;
static int rpc_silent;

esp_netif_t *net_sta(void) { return sta; }
net_ap_t *net_room(void) { return found + FOUND_MAX; }
uint8_t net_sta_channel(void) { return s.state >= STA_LEASE ? s.channel : 0; }
bool net_radio_band5(void) { return info.band5; }
bool net_radio_only24(void) { return now_.only_24; }
static bool both_bands(void) { return info.band5 && !now_.only_24; }

segap_plan_t *net_plan_copy(const segap_plan_t *p) {
    segap_plan_t *n = heap_caps_malloc(sizeof *n, MALLOC_CAP_SPIRAM);
    if (n) memcpy(n, p, sizeof *n);
    return n;
}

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
    bool ok;
    if (!settled_with(rev, end, &ok)) return false;
    while (segap_cfg_steps() & (SEGAP_STEP_NET | SEGAP_STEP_BOARDS | SEGAP_STEP_TAILNET | SEGAP_STEP_RADIO)) {
        if (net_ms() >= end) return false;
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    // The boards may have been the last to follow. Until the route does too, an uplink that the change took away still carries the
    // server's answer, and the change would be kept although it cuts this device off.
    return wait_for(net_uplink_asked, net_uplink_ask(), end) && settled_with(rev, end, &ok) && ok;
}

void segap_net_radio_kill(void);        // 0.2.1 puts it into segap/net.h
void segap_net_radio_kill(void) { segap_radio_hold(); }

segap_radio_state_t segap_net_radio(char version[20], segap_why_t *why) {
    net_lock();
    segap_radio_state_t r = radio;
    if (version) memcpy(version, info.version, sizeof info.version);
    if (why && radio_why[0]) strlcpy(why->text, radio_why, sizeof why->text);
    net_unlock();
    if (r == SEGAP_RADIO_STARTING && segap_radio_updating()) r = SEGAP_RADIO_UPDATING;
    return r;
}

segap_radio_state_t segap_net_radio_info(segap_radio_t *out, segap_why_t *why) {
    net_lock();
    *out = info;
    net_unlock();
    return segap_net_radio(NULL, why);
}

static esp_err_t scan_now(segap_why_t *why) {        // in the caller's task
    segap_why_t because = { 0 };
    segap_radio_state_t r = segap_net_radio(NULL, &because);
    if (r == SEGAP_RADIO_NONE) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This device has no Wi-Fi radio");
    if (r == SEGAP_RADIO_FAILED) return segap_fail(why, ESP_FAIL, "%s", because.text);
    if (r != SEGAP_RADIO_UP) return segap_fail(why, ESP_ERR_INVALID_STATE, "The radio is still starting, try again in a minute");
    uint32_t ticket = net_scan_ask();
    int64_t end = net_ms() + (info.band5 ? 25000 : 15000);
    bool ok = false;
    while (!net_scan_done(ticket, &ok)) {
        if (net_ms() >= end) return segap_fail(why, ESP_ERR_TIMEOUT, "The radio is busy, try again");
        vTaskDelay(pdMS_TO_TICKS(50));
    }
    return ok ? ESP_OK : segap_fail(why, ESP_FAIL, "The radio could not scan, try again");
}

esp_err_t segap_net_scan(segap_ap_t *out, size_t *n, segap_why_t *why) {
    size_t max = *n, k = 0;
    *n = 0;
    esp_err_t e = scan_now(why);
    if (e != ESP_OK) return e;
    net_ap_t *list = heap_caps_malloc(FOUND_MAX * sizeof *list, MALLOC_CAP_SPIRAM);
    if (!list) return segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
    size_t all = net_found(list, FOUND_MAX);
    for (size_t i = 0; i < all && k < max; i++) {
        size_t j = 0;                       // a name on both bands: the stronger one came first
        while (j < k && strcmp(out[j].ssid, list[i].ssid)) j++;
        if (j < k) continue;
        out[k] = (segap_ap_t){ .rssi = list[i].rssi, .channel = list[i].channel, .open = list[i].open };
        strlcpy(out[k++].ssid, list[i].ssid, sizeof out[0].ssid);
    }
    *n = k;
    free(list);
    return ESP_OK;
}

// ---------------------------------------------------------------- channels

size_t net_air(net_channel_t out[NET_CHANNELS], bool *has) {
    net_lock();
    size_t n = n_air;
    memcpy(out, air, n * sizeof *out);
    if (has) *has = scanned;
    net_unlock();
    return n;
}

size_t net_board_channels(uint8_t out[NET_BOARDS]) {
    size_t n = 0;
    net_lock();
    for (size_t i = 0; i < n_boards; i++) if (boards[i].chosen) out[n++] = boards[i].chosen;
    net_unlock();
    return n;
}

size_t segap_net_channels(bool band5, uint8_t *out, size_t max) {
    char country[3];
    net_lock();
    memcpy(country, cfg.country, sizeof country);
    bool can = !band5 || info.band5;
    net_unlock();
    return can ? segap_channel_list(band5, country, out, max) : 0;
}

uint8_t segap_net_auto_channel(const char *on) {        // 0: not decided yet, ask again after the next event HOTSPOT
    uint8_t c = 0;
    net_lock();
    for (size_t i = 0; on && i < n_boards; i++) if (!strcmp(boards[i].name, on)) c = boards[i].chosen;
    net_unlock();
    return c;
}

esp_err_t segap_net_survey(bool band5, segap_channel_t *out, size_t *n, segap_why_t *why) {
    size_t max = *n;
    *n = 0;
    uint8_t may[NET_CHANNELS], others[NET_BOARDS];
    if (band5 && !info.band5) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This device's radio has 2.4 GHz only");
    if (band5 && now_.only_24) return segap_fail(why, ESP_ERR_INVALID_STATE, "ESP-NOW keeps the radio on 2.4 GHz: switch it off to look at 5 GHz");
    size_t n_may = segap_net_channels(band5, may, sizeof may);
    esp_err_t e = scan_now(why);
    if (e != ESP_OK) return e;
    net_channel_t *t = heap_caps_malloc(NET_CHANNELS * sizeof *t, MALLOC_CAP_SPIRAM);
    if (!t) return segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
    size_t n_t = net_air(t, NULL);
    uint8_t best = net_auto_channel(t, n_t, band5, false, may, n_may, others, band5 ? 0 : net_board_channels(others));
    for (size_t i = 0; i < n_may && *n < max; i++) {
        segap_channel_t c = { .channel = may[i], .strongest = -128, .best = may[i] == best };
        for (size_t k = 0; k < n_t; k++) if (t[k].channel == may[i]) { c.networks = t[k].networks; c.strongest = t[k].strongest; }
        out[(*n)++] = c;
    }
    free(t);
    return ESP_OK;
}

#define SPACE "segap_net"
#define NAME "channels"
static esp_err_t boards_read(void *arg) {           // arg: NET_BOARDS of them, zeroed
    nvs_handle_t h;
    size_t n = NET_BOARDS * sizeof(net_board_t);
    esp_err_t e = nvs_open(SPACE, NVS_READONLY, &h);
    if (e != ESP_OK) return e;
    e = nvs_get_blob(h, NAME, arg, &n);
    nvs_close(h);
    return e == ESP_OK && n != NET_BOARDS * sizeof(net_board_t) ? ESP_ERR_INVALID_SIZE : e;
}
static esp_err_t boards_write(void *arg) {
    nvs_handle_t h;
    esp_err_t e = nvs_open(SPACE, NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    e = nvs_set_blob(h, NAME, arg, NET_BOARDS * sizeof(net_board_t));
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    return e;
}

// The channels of the boards' hotspots. They stay until the configuration changes, over a restart too: a board restarts for a new one.
// Waits until this device's own radio has found its channel and there was a scan, or can't.
static bool boards_due;
static void boards_plan(const segap_plan_t *p) {
    static net_board_t next[NET_BOARDS];
    memset(next, 0, sizeof next);
    size_t n = 0;
    for (int i = 0; i < p->n_seg && n < NET_BOARDS; i++) {
        if (p->seg[i].on != SEGAP_ON_BOARD_WIFI) continue;
        strlcpy(next[n].name, p->seg[i].name, sizeof next[n].name);
        next[n++].channel = p->seg[i].channel;
    }
    static net_board_t had[NET_BOARDS];
    static bool loaded;
    if (!loaded) {
        loaded = true;
        segap_flash_run(boards_read, had);          // nothing stored: all zero
        for (size_t i = 0; i < NET_BOARDS; i++) had[i].name[sizeof had[i].name - 1] = 0;
    } else {
        net_lock();
        memcpy(had, boards, sizeof had);
        net_unlock();
    }
    static int own_was = -1;
    int at = segap_plan_seg_by_name(p, "radio0"), own = at < 0 ? 0 : p->seg[at].channel | p->seg[at].band5 << 8;
    bool same = own_was < 0 || own == own_was;
    own_was = own;
    for (size_t i = 0; i < n; i++) {
        size_t k = 0;
        while (k < NET_BOARDS && strcmp(had[k].name, next[i].name)) k++;
        if (k < NET_BOARDS && had[k].channel == next[i].channel) next[i].chosen = had[k].chosen;
        else if (next[i].channel) next[i].chosen = next[i].channel;
        same &= k < NET_BOARDS && had[k].channel == next[i].channel && next[i].chosen;
    }
    net_lock();
    memcpy(boards, next, sizeof boards);
    n_boards = n;
    net_unlock();
    boards_due = !same;
}

static void boards_step(void) {
    if (!boards_due || radio == SEGAP_RADIO_STARTING) return;
    uint8_t own = net_ap_channel_now();
    if (radio == SEGAP_RADIO_UP) {
        bool ok;
        if (!net_ap_settled(&ok) || (cfg.wanted && cfg.n && !s.tried)) return;
        static uint32_t scan;
        if (!scanned && !scan) scan = net_scan_ask();
        if (!scanned && !net_scan_done(scan, NULL)) return;
    }
    boards_due = false;
    static net_board_t next[NET_BOARDS], had[NET_BOARDS];
    static net_channel_t t[NET_CHANNELS];
    size_t n_t = net_air(t, NULL);
    memcpy(next, boards, sizeof next);
    memcpy(had, boards, sizeof had);
    net_spread(next, n_boards, had, n_boards, net_band5(own) ? 0 : own, t, n_t);
    net_lock();
    memcpy(boards, next, sizeof boards);
    net_unlock();
    if (segap_flash_run(boards_write, next) != ESP_OK) segap_log(ESP_LOG_WARN, SEGAP_LOG_NET, "the boards' Wi-Fi channels can't be written to flash");
    for (size_t i = 0; i < n_boards; i++) if (next[i].chosen != had[i].chosen) segap_log(ESP_LOG_INFO, SEGAP_LOG_NET, "%s: channel %u chosen", next[i].name, next[i].chosen);
    segap_emit(SEGAP_EVENT_HOTSPOT, "channels", 0, true);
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
    // ESP-Hosted tells of a new channel without saying which (no data): v stays 0, and the task asks the radio. The others always have data.
    if (id != WIFI_EVENT_HOME_CHANNEL_CHANGE && !data) return;
    if (id == WIFI_EVENT_STA_CONNECTED) v = ((wifi_event_sta_connected_t *)data)->channel;
    else if (id == WIFI_EVENT_STA_DISCONNECTED) v = ((wifi_event_sta_disconnected_t *)data)->reason;
    else if (id == WIFI_EVENT_SCAN_DONE) v = ((wifi_event_sta_scan_done_t *)data)->status ? 1 : 0;
    else if (id == WIFI_EVENT_HOME_CHANNEL_CHANGE) v = data ? ((wifi_event_home_channel_change_t *)data)->new_chan : 0;
    else if (id == WIFI_EVENT_AP_STACONNECTED) mac = ((wifi_event_ap_staconnected_t *)data)->mac;
    else if (id == WIFI_EVENT_AP_STADISCONNECTED) {
        mac = ((wifi_event_ap_stadisconnected_t *)data)->mac;
        v = ((wifi_event_ap_stadisconnected_t *)data)->reason;
    } else return;
    msg_t m = { .kind = NET_MSG_WIFI, .id = (int8_t)id, .value = (int16_t)v };
    if (mac) memcpy(m.mac, mac, 6);
    // The hotspot's devices are asked for regularly anyway: they must not hold up the event task while the radio is slow
    xQueueSend(queue, &m, mac || id == WIFI_EVENT_HOME_CHANNEL_CHANGE ? 0 : pdMS_TO_TICKS(100));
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
    net_rpc("country", esp_wifi_set_country_code(cfg.country[0] ? cfg.country : "01", true));
}

static bool bands_write(bool only_24) {
    if (!net_rpc("bands", esp_wifi_set_band_mode(only_24 ? WIFI_BAND_MODE_2G_ONLY : WIFI_BAND_MODE_AUTO))) return false;      // both: an uplink may be on either
    now_.only_24 = only_24;
    return true;
}

// Long range is heard beside everything else when the interface allows it too
static bool long_write(bool on) {
    const uint16_t b = WIFI_PROTOCOL_11B | WIFI_PROTOCOL_11G | WIFI_PROTOCOL_11N | WIFI_PROTOCOL_11AX | (on ? WIFI_PROTOCOL_LR : 0);
    wifi_protocols_t p = { .ghz_2g = b, .ghz_5g = WIFI_PROTOCOL_11A | WIFI_PROTOCOL_11N | WIFI_PROTOCOL_11AC | WIFI_PROTOCOL_11AX };
    if (!net_rpc("long range", info.band5 ? esp_wifi_set_protocols(WIFI_IF_STA, &p) : esp_wifi_set_protocol(WIFI_IF_STA, (uint8_t)b))) return false;
    now_.long_range = on;
    return true;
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
    net_ap_first();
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
    now_.wanted = segap_espnow_wanted();
    if (info.band5) bands_write(now_.wanted);
    net_ap_power(net_ap_dbm());
    return ESP_OK;
}

static void radio_start(void) {
    if (!segap_board() || !segap_board()->radio) { radio_set(SEGAP_RADIO_NONE, "This device has no Wi-Fi radio"); return; }
    segap_radio_info_t i;
    segap_radio_result_t r = segap_radio_check(&i);
    net_lock();
    info = (segap_radio_t){ .chip = i.chip, .band5 = i.band5, .nets = 1 };      // several networks on it come with 0.3.1
    strlcpy(info.version, i.running, sizeof info.version);
    strlcpy(info.chip_name, i.chip_name, sizeof info.chip_name);
    net_unlock();
    if (i.chip_name[0]) segap_ability_set(&(segap_ability_t){ .chip = i.chip, .has_radio = true, .band5 = i.band5, .radio_nets = 1 });
    if (i.error[0]) segap_log(ESP_LOG_WARN, SEGAP_LOG_RADIO, "%s", i.error);
    if (r == SEGAP_RADIO_UPDATED) {
        radio_set(SEGAP_RADIO_UPDATING, "The radio has new firmware, this device restarts");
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
    radio_set(SEGAP_RADIO_FAILED, "The Wi-Fi radio stopped answering. Restart this device to bring it back");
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
    static net_channel_t t[NET_CHANNELS];
    size_t n_t = 0;
    if (ok && list && net_rpc("scan result", esp_wifi_scan_get_ap_num(&n)) && n) {
        if (n > 60) n = 60;
        r = heap_caps_calloc(n, sizeof *r, MALLOC_CAP_SPIRAM);
        if (!r || !net_rpc("scan result", esp_wifi_scan_get_ap_records(&n, r))) n = 0;
        for (int i = 0; i < n; i++) {
            net_ap_t a = { .rssi = r[i].rssi, .channel = r[i].primary, .open = r[i].authmode == WIFI_AUTH_OPEN };
            memcpy(a.ssid, r[i].ssid, 32);
            memcpy(a.bssid, r[i].bssid, 6);
            k = net_scan_add(list, k, FOUND_MAX, &a);
            bool ours = false;
            for (int j = 0; j < n_names; j++) ours |= !strcmp(names[j], a.ssid);
            if (!ours) n_t = net_channel_add(t, n_t, NET_CHANNELS, a.channel, a.rssi);
        }
        net_scan_sort(list, k);
    } else if (ok) esp_wifi_clear_ap_list();
    net_lock();
    if (ok && list) {                   // else the last result stays
        memcpy(found, list, FOUND_MAX * sizeof *list);
        n_found = k;
        memcpy(air, t, sizeof air);
        n_air = n_t;
        scanned = true;
    }
    scan_ok = ok && list;
    scan_running = false;
    scan_done++;
    net_unlock();
    if (now_.wanted) house_at = 0;      // where does it listen now?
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
    if (both_bands()) c.scan_time.passive = 120;          // the radar channels; 360 ms each by default would take too long
    if (!net_rpc("scan", esp_wifi_scan_start(&c, false))) { scan_end(false); return; }
    net_lock();
    scan_running = true;
    net_unlock();
    scan_until = now + (both_bands() ? 20000 : 10000);
}

// ---------------------------------------------------------------- joining a network

static const char *sta_name(void) { return cfg.known[s.net].ssid; }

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

// Another uplink has internet, and ESP-NOW would be deaf meanwhile
static bool rarely(void) {
    bool other;
    net_uplink_up(&other);
    return other && now_.wanted;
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
    const char *pass = cfg.known[net].password;
    memcpy(w.sta.ssid, cfg.known[net].ssid, strnlen(cfg.known[net].ssid, 32));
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
    int ap, net = net_pick_wifi(cfg.known, cfg.n, s.tries, list, n, now, s.round, net_ap_band5(), &ap);
    if (net >= 0) { sta_join(now, net, ap < 0 ? NULL : &list[ap]); return; }
    s.tried = true;
    sta_pause(now, net_search_delay(s.round++, gentle()));
}

static bool sta_has_ip(void) {
    esp_netif_ip_info_t ip;
    return s.netif_up && esp_netif_get_ip_info(sta, &ip) == ESP_OK && ip.ip.addr;
}

// -1 no, 1 yes, 0 not known
static int sta_internet(void) {
    segap_uplink_t *u = heap_caps_malloc(SEGAP_UPLINKS * sizeof *u, MALLOC_CAP_SPIRAM);
    int yes = 0;
    size_t n = u ? segap_net_uplinks(u, SEGAP_UPLINKS) : 0;
    for (size_t i = 0; i < n; i++) if (!strcmp(u[i].name, "wifi") && u[i].up) yes = u[i].internet < 0 ? 0 : u[i].internet ? 1 : -1;
    free(u);
    return yes;
}

// Joined, but the network has no internet: after two minutes another saved one that is in range gets its chance. This one is tried again
// when that one fails too. Never while devices on the hotspot get their internet over another uplink: the hotspot would move.
static void sta_dead(int64_t now) {
    static int64_t look_at;
    if (s.second) {
        if (!net_scan_done(s.second, NULL)) return;
        s.second = 0;
        net_try_t t[NET_KNOWN];
        memcpy(t, s.tries, sizeof t);
        t[s.net].not_before = t[s.net].blind_before = INT64_MAX;
        net_ap_t *list = net_room();
        int ap, other = net_pick_wifi(cfg.known, cfg.n, t, list, net_found(list, FOUND_MAX), now, 0, net_ap_band5(), &ap);
        if (other < 0 || ap < 0) { s.dead_at = now; return; }       // nothing else there: look again in two minutes
        char text[96];
        snprintf(text, sizeof text, "\"%s\" has no internet: trying \"%s\"", sta_name(), cfg.known[other].ssid);
        segap_log(ESP_LOG_WARN, SEGAP_LOG_NET, "Wi-Fi: %s", text);
        s.tries[s.net].not_before = now + 300000;
        sta_leave();
        sta_say(text);
        s.round = 0;
        sta_pause(now, 0);
        return;
    }
    if (cfg.n < 2 || now < look_at) return;
    look_at = now + 5000;
    int yes = sta_internet();
    if (yes > 0) s.dead_at = 0;
    else if (yes < 0 && !s.dead_at) s.dead_at = now;
    if (!s.dead_at || now - s.dead_at < NO_INTERNET_MS || gentle() || !net_search_due(s.searched_at, now, rarely())) return;
    s.searched_at = now;
    s.second = net_scan_ask();
}

static void sta_step(int64_t now) {
    bool want = cfg.n && cfg.wanted;
    if (s.leaving && now - s.left_at > 2000) s.leaving = false;
    if (!want) {
        if (s.state != STA_OFF) { sta_leave(); s.state = STA_OFF; }
        sta_say(cfg.n ? "Wi-Fi is not among the uplinks" : "No Wi-Fi network is saved");
        return;
    }
    switch (s.state) {
    case STA_OFF:
        sta_pause(now, 0);
        break;
    case STA_PAUSE:
        if (now < s.until || s.leaving || !net_search_due(s.searched_at, now, rarely())) break;
        s.searched_at = now;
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
            s.dead_at = 0;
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
        if (sta_has_ip()) { sta_dead(now); break; }
        s.state = STA_LEASE;
        s.until = now + 25000;
        sta_say("The address was lost");
        break;
    }
}

// ---------------------------------------------------------------- ESP-NOW

static net_now_in_t now_in(void) {
    return (net_now_in_t){ .wanted = now_.wanted, .two_bands = info.band5, .only_24 = now_.only_24, .busy = scan_running || s.leaving || s.state == STA_JOIN,
                           .joined = net_sta_channel(), .hotspot = net_ap_channel_now(), .channel = now_.channel };
}

// It needs 2.4 GHz, and its long range on our side too. The channel: house_step(). An uplink that had to go is looked for again at once.
static void now_step(int64_t now) {
    bool was = now_.wanted;
    now_.wanted = segap_espnow_wanted();
    if (was != now_.wanted) { now_.retry_at = 0; house_at = 0; }
    if (now < now_.retry_at) return;
    net_now_in_t in = now_in();
    bool ok = true;
    switch (net_now_band(&in)) {
    case NET_NOW_LEAVE:
        segap_log(ESP_LOG_INFO, SEGAP_LOG_NET, "Wi-Fi: leaving \"%s\" on channel %u: ESP-NOW needs 2.4 GHz", cfg.known[s.net].ssid, s.channel);
        sta_leave();
        segap_net_uplink_update(sta, false, "ESP-NOW needs 2.4 GHz: joining again there");
        s.tried = false;
        s.round = 0;
        s.searched_at = s.dead_at = 0;
        s.second = 0;
        memset(s.tries, 0, sizeof s.tries);
        return;                     // the bands when it has left
    case NET_NOW_BAND:
        ok = bands_write(now_.wanted);
        if (!ok) break;
        segap_log(ESP_LOG_INFO, SEGAP_LOG_NET, "Wi-Fi: %s", now_.only_24 ? "2.4 GHz only, for ESP-NOW" : "2.4 and 5 GHz again");
        net_ap_bands();
        house_at = 0;
        break;
    case NET_NOW_FINE: break;
    }
    bool far = now_.wanted && now_.cfg_long;
    if (ok && !in.busy && far != now_.long_range) ok = long_write(far);
    if (!ok) now_.retry_at = now + 10000;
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
        if (s.state >= STA_LEASE) s.channel = c;
        const net_now_in_t in = now_in();
        uint8_t own = net_now_channel(&in);     // nobody else decides it, and a search may have moved it
        if (own && own != c && net_rpc("channel", esp_wifi_set_channel(own, WIFI_SECOND_CHAN_NONE))) c = own;
        net_ap_channel(c);
        if (no_signal >= 2) { no_signal = 0; sta_disconnected(WIFI_REASON_BEACON_TIMEOUT); }     // the radio answers, but isn't joined
    }
}

// ---------------------------------------------------------------- configuration

static void wifi_plan(const segap_plan_t *p) {
    static typeof(cfg) n;
    memset(&n, 0, sizeof n);
    for (int i = 0; i < p->n_uplink; i++) n.wanted |= !strcmp(p->uplink[i].name, "wifi");
    for (int i = 0; i < p->n_wifi && n.n < NET_KNOWN; i++) {
        if (!p->wifi[i].ssid[0]) continue;
        strlcpy(n.known[n.n].ssid, p->wifi[i].ssid, sizeof n.known[0].ssid);
        strlcpy(n.known[n.n++].password, p->wifi[i].password, sizeof n.known[0].password);
    }
    strlcpy(n.country, p->country, sizeof n.country);
    if (!memcmp(&n, &cfg, sizeof n)) return;
    bool keep = false, country = strcmp(cfg.country, n.country);
    if (s.state >= STA_JOIN && n.wanted) for (int i = 0; i < n.n && !keep; i++)
        if (!memcmp(&n.known[i], &cfg.known[s.net], sizeof n.known[0])) { s.net = i; keep = true; }        // the joined one is there as it was
    if (!keep) sta_leave();
    net_lock();
    cfg = n;
    net_unlock();
    memset(&n, 0, sizeof n);
    memset(s.tries, 0, sizeof s.tries);
    s.round = 0;
    s.second = 0;
    s.dead_at = s.searched_at = 0;
    s.tried = keep && s.state == STA_UP;
    if (!keep) s.state = STA_OFF;
    if (country && radio == SEGAP_RADIO_UP) set_country();
}

// The one place where segap_net takes over a new plan.
static bool step_open;
static void plan_take(void) {
    segap_plan_t *p = segap_plan_get();
    if (!p) {                                       // no memory, or too early
        vTaskDelay(pdMS_TO_TICKS(100));
        net_lock();
        ask_config = true;
        net_unlock();
        return;
    }
    if (p->number != number) {
        net_ap_plan(p);
        net_ports_plan(p);
        net_uplink_plan(p);
        net_fwd_plan(p);
        net_traffic_plan(p);
        wifi_plan(p);
        if (now_.channel != p->espnow.channel) house_at = 0;
        now_.channel = p->espnow.channel;
        now_.cfg_long = p->espnow.long_range;
        if (strcmp(revs[0], p->rev)) boards_plan(p);        // not when only a segment moved
        n_names = 0;
        for (int i = 0; i < p->n_seg; i++) if (p->seg[i].ssid[0]) strlcpy(names[n_names++], p->seg[i].ssid, sizeof names[0]);
        step_open = true;
    }
    net_lock();
    number = p->number;
    if (strcmp(revs[0], p->rev)) { memmove(revs[1], revs[0], sizeof revs - sizeof revs[0]); strlcpy(revs[0], p->rev, sizeof revs[0]); }
    net_unlock();
    segap_plan_free(p);
}

// Hotspot, ports and Wi-Fi uplink have followed, or can't; then the default route: the step NET is done.
static void step_done(bool ready) {
    static uint32_t route, of;
    if (!step_open) return;
    if (!ready || of != number) { of = number; route = 0; if (!ready) return; }
    if (!route) { route = net_uplink_ask(); return; }
    if (!net_uplink_asked(route)) return;
    step_open = false;
    segap_cfg_step_done(SEGAP_STEP_NET, number);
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
    case WIFI_EVENT_HOME_CHANNEL_CHANGE:
        if (!m->value) { int64_t soon = net_ms() + 500; if (house_at > soon) house_at = soon; break; }
        if (s.state >= STA_LEASE) s.channel = (uint8_t)m->value;
        net_ap_channel((uint8_t)m->value);
        break;
    case WIFI_EVENT_AP_STACONNECTED: case WIFI_EVENT_AP_STADISCONNECTED: net_ap_device(m->mac, m->id == WIFI_EVENT_AP_STACONNECTED, m->value); break;
    }
}

static void look(void) {
    net_lock();
    uint32_t t = asked;
    bool config = ask_config;
    ask_config = false;
    net_unlock();
    if (config) plan_take();
    int64_t now = net_ms();
    if (radio == SEGAP_RADIO_UP) {
        now_step(now);
        scan_step(now);
        sta_step(now);
        house_step(now);
    } else if (sta && radio != SEGAP_RADIO_STARTING) sta_say(radio_why);
    lost_step(now);
    net_load_tick(now);
    net_traffic_tick(now);
    net_lan_tick(now);
    net_ap_step(now, radio, radio_why);
    boards_step();
    bool other, ap_ok, ap = net_ap_settled(&ap_ok), up = net_uplink_up(&other), wifi = cfg.n && cfg.wanted;
    bool ready = number && ap && net_ports_settled(number) && radio != SEGAP_RADIO_STARTING && (!wifi || radio != SEGAP_RADIO_UP || s.tried);
    step_done(ready);
    net_lock();
    settled = ready && !step_open;
    settled_ok = ap_ok && (up || !wifi);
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
    int watch = segap_watch_add("sg_net", WATCH_S);
    name_start();
    plan_take();
    segap_busy(watch, 600);         // the radio's check, and perhaps its update: cut short, that would cost one of its three tries
    radio_start();
    house_at = net_ms() + 5000;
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
    segap_cfg_follower(SEGAP_STEP_NET);
    if (segap_board() && segap_board()->radio) segap_net_uplink_add("wifi", "Wi-Fi", sta);
    if (e == ESP_OK) e = esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL);
    if (e == ESP_OK) e = esp_event_handler_register(IP_EVENT, ESP_EVENT_ANY_ID, on_event, NULL);
    if (e == ESP_OK) e = esp_event_handler_register(ESP_HOSTED_EVENT, ESP_EVENT_ANY_ID, on_event, NULL);
    segap_listen(on_config, NULL);
    if (e == ESP_OK && xTaskCreateWithCaps(net_task, "sg_net", 8192, NULL, 8, NULL, MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT) != pdPASS) e = ESP_ERR_NO_MEM;
    return e;
}
