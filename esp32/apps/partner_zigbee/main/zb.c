// What every Zigbee role shares: start, network, signals, trace, ping.
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "esp_zigbee.h"
#include "partner.h"

#define JOIN_TRIES 20
#define MAKER "\x05" "SegAP"

bool g_trace;
static volatile bool s_ready;      // the stack has started and knows whether it has a network
static int s_tries;                // joining: tries left
static SemaphoreHandle_t s_left, s_pong;
static volatile bool s_pinging;
static uint16_t s_ping_addr;

static bool coordinator(void) { return g_role == ROLE_COORD; }

bool zb_ready(void) {
    if (!s_ready) say("the Zigbee stack isn't ready yet");
    return s_ready;
}

// ---- later: a job once, after some time
typedef struct { zb_job_t fn; uint32_t arg; esp_timer_handle_t t; } later_t;

static void later_run(void *p) {
    later_t *l = p;
    esp_timer_delete(l->t);
    esp_zigbee_lock_acquire(portMAX_DELAY);
    l->fn(l->arg);
    esp_zigbee_lock_release();
    free(l);
}

void zb_later(zb_job_t fn, uint32_t arg, uint32_t ms) {
    later_t *l = malloc(sizeof *l);
    if (!l) return;
    *l = (later_t){ .fn = fn, .arg = arg };
    esp_timer_create_args_t a = { .callback = later_run, .arg = l, .name = "later" };
    if (esp_timer_create(&a, &l->t) != ESP_OK) free(l);
    else if (esp_timer_start_once(l->t, ms * 1000ull) != ESP_OK) { esp_timer_delete(l->t); free(l); }
}

static void commission(uint32_t mode) {
    if (mode == EZB_BDB_MODE_NETWORK_STEERING && !s_tries) return;      // "stop" came in between
    ezb_err_t e = ezb_bdb_start_top_level_commissioning(mode);
    if (e != EZB_ERR_NONE) say("the stack refused to start (mode %" PRIu32 "), error 0x%x", mode, e);
}

// ---- texts
static const struct { uint16_t id; const char *name; } CLUSTERS[] = {
    { 0x0000, "basic" }, { 0x0001, "power" }, { 0x0003, "identify" }, { 0x0004, "groups" }, { 0x0005, "scenes" }, { 0x0006, "on/off" }, { 0x0008, "level" },
    { 0x000A, "time" }, { 0x000C, "analog input" }, { 0x000D, "analog output" }, { 0x000F, "binary input" }, { 0x0010, "binary output" }, { 0x0019, "ota" },
    { 0x0300, "colour" }, { 0x0400, "light level" }, { 0x0402, "temperature" }, { 0x0403, "pressure" }, { 0x0405, "humidity" }, { 0x0406, "occupancy" },
    { 0x0500, "ias zone" }, { 0x0702, "metering" }, { 0x0B04, "electrical" },
};

const char *zb_cluster(uint16_t id) {
    for (size_t i = 0; i < sizeof CLUSTERS / sizeof *CLUSTERS; i++) if (CLUSTERS[i].id == id) return CLUSTERS[i].name;
    return "?";
}

void zb_value(uint8_t type, const void *value, char *out, size_t n) {
    const uint8_t *p = value;
    *out = 0;
    if (!p) return;
    if (type == 0x41 || type == 0x42) {                    // octets, text: the length comes first
        int len = *p == 0xFF ? 0 : *p;
        if (type == 0x42) snprintf(out, n, "\"%.*s\"", len, (const char *)p + 1);
        else snprintf(out, n, "%d octets", len);
        return;
    }
    if (type == 0x39) {
        float f;
        memcpy(&f, p, 4);
        snprintf(out, n, "%.3f", f);
        return;
    }
    int bytes = type == 0x10 || type == 0x30 ? 1 : type == 0x31 || type == 0xE8 || type == 0xE9 ? 2 : type == 0xE2 ? 4 : type == 0xF0 ? 8
              : (type >= 0x08 && type <= 0x0F) || (type >= 0x18 && type <= 0x2F) ? (type & 7) + 1 : 0;
    if (!bytes) {
        snprintf(out, n, "(type 0x%02x)", type);
        return;
    }
    uint64_t u = 0;
    memcpy(&u, p, bytes);                                  // the chip is little-endian like Zigbee
    if (type >= 0x28 && type <= 0x2F) {
        int shift = 64 - 8 * bytes;
        snprintf(out, n, "%lld", (long long)((int64_t)(u << shift) >> shift));
    } else if (type == 0xF0 || (type >= 0x08 && type <= 0x1F && type != 0x10)) snprintf(out, n, "0x%llx", (unsigned long long)u);
    else snprintf(out, n, "%llu", (unsigned long long)u);
}

static const char *kind(uint8_t t) { return t == 0 ? "coordinator" : t == 1 ? "router" : t == 2 ? "end device" : "?"; }

static void network(const char *what) {
    ezb_extpanid_t x;
    ezb_nwk_get_extended_panid(&x);
    say("%s: channel %u, PAN 0x%04x, extended PAN %016" PRIx64 ", my address 0x%04x", what, ezb_nwk_get_current_channel(), ezb_nwk_get_panid(), x.u64,
        ezb_nwk_get_short_address());
}

// ---- what the stack tells
static bool on_signal(const ezb_app_signal_t *sig) {
    ezb_app_signal_type_t type = ezb_app_signal_get_type(sig);
    const void *p = ezb_app_signal_get_params(sig);
    uint8_t status = p ? *(const uint8_t *)p : 0;
    switch (type) {
    case EZB_ZDO_SIGNAL_SKIP_STARTUP:
        commission(EZB_BDB_MODE_INITIALIZATION);
        break;
    case EZB_BDB_SIGNAL_DEVICE_FIRST_START:
    case EZB_BDB_SIGNAL_DEVICE_REBOOT:
        if (status != EZB_BDB_STATUS_SUCCESS) {
            say("start: the old network doesn't answer (status %u), again in 5 s. \"reset\" forgets it", status);
            zb_later(commission, EZB_BDB_MODE_INITIALIZATION, 5000);
            s_ready = true;
            break;
        }
        s_ready = true;
        if (ezb_bdb_is_factory_new()) say("ready, in no network. Type: %s", coordinator() ? "form" : "join");
        else network(coordinator() ? "network is back, closed for new devices" : "back in the network");
        if (g_role == ROLE_SENSOR) sensor_started();
        break;
    case EZB_BDB_SIGNAL_FORMATION:
        if (status == EZB_BDB_STATUS_SUCCESS) network("network formed, closed. Type: open 180");
        else say("forming failed, status %u", status);
        break;
    case EZB_BDB_SIGNAL_STEERING:
        if (status == EZB_BDB_STATUS_SUCCESS) {
            s_tries = 0;
            network("joined");
        } else if (s_tries > 0 && --s_tries > 0) {
            say("not joined (status %u: %s), %d tries left", status, status == EZB_BDB_STATUS_NO_NETWORK ? "no open network found"
                : status == EZB_BDB_STATUS_TCLK_EX_FAILURE ? "key exchange failed" : "see bdb.h", s_tries);
            zb_later(commission, EZB_BDB_MODE_NETWORK_STEERING, 2000);
        } else say("not joined (status %u). Type join to try again", status);
        break;
    case EZB_ZDO_SIGNAL_LEAVE:
        say("left the network%s", status == EZB_ZDO_LEAVE_TYPE_REJOIN ? ", and comes back" : "");
        xSemaphoreGive(s_left);
        break;
    case EZB_ZDO_SIGNAL_LEAVE_INDICATION: {
        const ezb_zdo_signal_leave_indication_params_t *l = p;
        say("0x%04x (%016" PRIx64 ") left the network%s", l->short_addr, l->device_addr.u64, l->leave_type == EZB_ZDO_LEAVE_TYPE_REJOIN ? " and will come back" : "");
        if (coordinator() && l->leave_type != EZB_ZDO_LEAVE_TYPE_REJOIN) coord_left(&l->device_addr);
        break;
    }
    case EZB_ZDO_SIGNAL_DEVICE_ANNCE: {
        const ezb_zdo_signal_device_annce_params_t *a = p;
        if (coordinator()) coord_announced(a->short_addr, &a->device_addr, a->capability);
        else say("new device 0x%04x in the network", a->short_addr);
        break;
    }
    case EZB_ZDO_SIGNAL_DEVICE_AUTHORIZED: {
        const ezb_zdo_signal_device_authorized_params_t *a = p;
        say("0x%04x: keys %s", a->short_addr, a->status == EZB_ZDO_AUTH_STATUS_SUCCESS ? "exchanged" : a->status == EZB_ZDO_AUTH_STATUS_TIMEOUT ? "TIMED OUT" : "FAILED");
        break;
    }
    case EZB_ZDO_SIGNAL_DEVICE_UNAVAILABLE: {
        const ezb_zdo_signal_device_unavailable_params_t *a = p;
        say("0x%04x doesn't answer", a->short_addr);
        break;
    }
    case EZB_ZDO_SIGNAL_PARENT_LOST:
        say("the parent is lost");
        break;
    case EZB_NWK_SIGNAL_PERMIT_JOIN_STATUS:
        if (status) say("the network is OPEN for new devices, %u s", status);
        else say("the network is closed for new devices");
        break;
    default:
        say("signal %s (0x%04x)", ezb_app_signal_to_string(type), type);
    }
    return true;
}

// Every ZCL frame before the stack handles it. Commands are always shown, reads and reports only with "trace on".
static bool on_frame(const ezb_zcl_raw_frame_t *f) {
    const ezb_zcl_cmd_hdr_t *h = f->header;
    bool special = EZB_ZCL_CMD_FC_GET_FRAME_TYPE(h->fc) == EZB_ZCL_FRAME_TYPE_CLUSTER_SPECIFIC;
    if (!special && !g_trace) return false;
    char text[64] = "", hex[3 * 16 + 1] = "";
    const uint8_t *d = f->payload;
    size_t n = d ? f->payload_length : 0;
    for (size_t i = 0; i < n && i < 16; i++) snprintf(hex + 3 * i, 4, "%02x ", d[i]);
    if (special && !EZB_ZCL_CMD_FC_IS_TO_CLI_DIRECTION(h->fc)) {
        if (h->cluster_id == 0x0006) {
            static const char *const T[] = { "OFF", "ON", "TOGGLE" };
            snprintf(text, sizeof text, "%s", h->cmd_id < 3 ? T[h->cmd_id] : h->cmd_id == 0x40 ? "OFF with effect" : h->cmd_id == 0x42 ? "ON for a time" : "?");
        } else if (h->cluster_id == 0x0008) {
            static const char *const T[] = { "MOVE TO LEVEL", "MOVE", "STEP", "STOP" };
            int k = snprintf(text, sizeof text, "%s%s", h->cmd_id < 8 ? T[h->cmd_id & 3] : "?", h->cmd_id >= 4 && h->cmd_id < 8 ? " (with on/off)" : "");
            if (!(h->cmd_id & ~4) && n >= 3) snprintf(text + k, sizeof text - k, " %u in %.1f s", d[0], (d[1] | d[2] << 8) / 10.0);
        } else if (h->cluster_id == 0x0500 && h->cmd_id == 0) snprintf(text, sizeof text, "ENROLL RESPONSE");
    } else if (!special) {
        static const char *const T[] = { "read", "read answer", "write", "write undivided", "write answer", "write, no answer", "configure reporting",
            "configure reporting answer", "read reporting", "read reporting answer", "report", "default answer", "discover", "discover answer" };
        snprintf(text, sizeof text, "%s", h->cmd_id < sizeof T / sizeof *T ? T[h->cmd_id] : "?");
    }
    say("%s from 0x%04x ep %u: %s (0x%04x) %s [cmd 0x%02x] %s(rssi %d)", special ? "command" : "frame", h->src_addr.u.short_addr, h->src_ep, zb_cluster(h->cluster_id),
        h->cluster_id, text, h->cmd_id, hex, h->rssi);
    return false;
}

static void on_action(ezb_zcl_core_action_callback_id_t id, void *message) {
    if (id == EZB_ZCL_CORE_READ_ATTR_RSP_CB_ID && s_pinging) {
        const ezb_zcl_cmd_read_attr_rsp_message_t *m = message;
        if (m->info.cluster_id == 0 && m->in.header->src_addr.u.short_addr == s_ping_addr) {
            xSemaphoreGive(s_pong);
            return;
        }
    }
    if (id == EZB_ZCL_CORE_SET_ATTR_VALUE_CB_ID) {
        const ezb_zcl_set_attr_value_message_t *m = message;
        if (g_role == ROLE_LAMP || g_role == ROLE_LAMP_END) lamp_attribute(m->info.cluster_id, m->in.attribute.id, m->in.attribute.data.value);
        else {
            char v[48];
            zb_value(m->in.attribute.data.type, m->in.attribute.data.value, v, sizeof v);
            say("set: %s (0x%04x) attribute 0x%04x = %s", zb_cluster(m->info.cluster_id), m->info.cluster_id, m->in.attribute.id, v);
        }
    } else if (coordinator()) coord_action(id, message);
    else if (g_role == ROLE_SENSOR) sensor_action(id, message);
}

// ---- commands of all Zigbee roles
static int cmd_status(int n, char **v) {
    if (!zb_ready()) return 0;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    bool in = ezb_bdb_dev_joined();
    ezb_extaddr_t x;
    ezb_nwk_get_extended_address(&x);
    say("%s, IEEE address %016" PRIx64 ", up %lld s, free memory %u, lowest %u", kind(ezb_nwk_get_device_type()), x.u64, esp_timer_get_time() / 1000000,
        (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL), (unsigned)heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL));
    if (in) network("in a network"); else say("in no network");
    ezb_nwk_info_iterator_t it = EZB_NWK_INFO_ITERATOR_INIT;
    ezb_nwk_neighbor_info_t b;
    static const char *const R[] = { "parent", "child", "sibling", "other" };
    while (in && ezb_nwk_get_next_neighbor(&it, &b) == EZB_ERR_NONE)
        say("neighbour 0x%04x (%016" PRIx64 "), %s, %s, lqi %u, rssi %d", b.short_addr, b.ieee_addr.u64, kind(b.device_type), R[b.relationship & 3], b.lqi, b.rssi);
    esp_zigbee_lock_release();
    return 0;
}

static void on_net(ezb_nwk_active_scan_result_t *r, void *ctx) {
    if (!r) { say("search ended"); return; }
    say("network: channel %u, PAN 0x%04x, extended PAN %016" PRIx64 ", router 0x%04x, %s", r->channel_number, r->panid, r->extpanid.u64, r->shortaddr,
        r->permit_join ? "OPEN" : "closed");
}

static int cmd_nets(int n, char **v) {
    long c = 0;
    if (!zb_ready() || (n > 1 && !number(v[1], 11, 26, &c))) return 0;
    ezb_nwk_scan_req_t q = { .scan_type = EZB_NWK_SCAN_TYPE_ACTIVE, .scan_duration = 3, .scan_channels = c ? 1u << c : ALL_CHANNELS, .active_scan_cb = on_net };
    esp_zigbee_lock_acquire(portMAX_DELAY);
    ezb_err_t e = ezb_nwk_scan(&q);
    esp_zigbee_lock_release();
    if (e) say("search refused, error 0x%x", e); else say("searching for Zigbee networks");
    return 0;
}

static int cmd_join(int n, char **v) {
    if (!zb_ready()) return 0;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    if (ezb_bdb_dev_joined()) say("in a network already. Type leave first");
    else if (s_tries) say("joining already");
    else {
        s_tries = JOIN_TRIES;
        say("looking for an open network, %d tries", s_tries);
        commission(EZB_BDB_MODE_NETWORK_STEERING);
    }
    esp_zigbee_lock_release();
    return 0;
}

static int cmd_stop(int n, char **v) {
    if (!zb_ready()) return 0;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    s_tries = 0;
    ezb_bdb_cancel_steering();
    esp_zigbee_lock_release();
    say("joining stopped");
    return 0;
}

static int cmd_form(int n, char **v) {
    if (!zb_ready()) return 0;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    if (ezb_bdb_dev_joined()) say("there is a network already. \"reset\" erases it");
    else {
        say("forming a network");
        commission(EZB_BDB_MODE_NETWORK_FORMATION);
    }
    esp_zigbee_lock_release();
    return 0;
}

void zb_leave(void) {
    if (!s_ready) return;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    bool in = ezb_bdb_dev_joined();
    xSemaphoreTake(s_left, 0);
    s_tries = 0;
    if (in) ezb_bdb_reset_via_local_action();      // keeps the frame counter, so the same network takes us again
    esp_zigbee_lock_release();
    if (!in) say("in no network");
    else if (!xSemaphoreTake(s_left, pdMS_TO_TICKS(5000))) say("no word from the stack that we left");
}

static int cmd_leave(int n, char **v) {
    if (zb_ready()) zb_leave();
    return 0;
}

static int cmd_trace(int n, char **v) {
    if (n > 1) g_trace = !strcmp(v[1], "on");
    say("trace %s", g_trace ? "on: every ZCL frame is shown" : "off: only commands are shown");
    return 0;
}

static int cmd_power(int n, char **v) {
    long p;
    if (!zb_ready()) return 0;
    if (n > 1 && !number(v[1], -15, 20, &p)) return 0;
    int8_t now;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    if (n > 1) ezb_nwk_set_tx_power(p);
    ezb_nwk_get_tx_power(&now);
    esp_zigbee_lock_release();
    say("sending power %d dBm%s", now, n > 1 ? " until the next start" : "");
    return 0;
}

// Reads the other side's ZCLVersion again and again: the way there, its stack, and the way back.
static int cmd_ping(int n, char **v) {
    long addr = 0, count = 10, ep = 1;
    uint16_t a = 0;
    if (!zb_ready()) return 0;
    if (n < 2) { say("ping <address%s> [count] [endpoint]", coordinator() ? " or number of the device" : ", 0x0000 is the coordinator"); return 0; }
    if (coordinator()) { if (!coord_device(v[1], &a)) return 0; }
    else { if (!number(v[1], 0, 0xFFF7, &addr)) return 0; a = addr; }
    if ((n > 2 && !number(v[2], 1, 10000, &count)) || (n > 3 && !number(v[3], 1, 240, &ep))) return 0;
    uint16_t attr = 0;
    ezb_zcl_read_attr_cmd_t q = {
        .cmd_ctrl = { .dst_addr = EZB_ADDRESS_SHORT(a), .dst_ep = ep, .src_ep = EP, .cluster_id = EZB_ZCL_CLUSTER_ID_BASIC },
        .payload = { .attr_number = 1, .attr_field = &attr },
    };
    int ok = 0, lost = 0, refused = 0;
    int64_t sum = 0, lo = INT64_MAX, hi = 0;
    s_ping_addr = a;
    s_pinging = true;
    for (int i = 0; i < count; i++) {
        xSemaphoreTake(s_pong, 0);
        esp_zigbee_lock_acquire(portMAX_DELAY);
        int64_t t = esp_timer_get_time();
        ezb_err_t e = ezb_zcl_read_attr_cmd_req(&q);
        esp_zigbee_lock_release();
        if (e) {
            if (!refused++) say("sending refused, error 0x%x", e);
            vTaskDelay(pdMS_TO_TICKS(100));
        } else if (!xSemaphoreTake(s_pong, pdMS_TO_TICKS(3000))) lost++;
        else {
            t = esp_timer_get_time() - t;
            ok++;
            sum += t;
            if (t < lo) lo = t;
            if (t > hi) hi = t;
            vTaskDelay(pdMS_TO_TICKS(20));
        }
        if (count >= 100 && i % 100 == 99) say("%d sent, %d lost", i + 1, lost);
    }
    s_pinging = false;
    say("ping 0x%04x: %ld sent, %d answered, %d lost, %d refused; %.1f / %.1f / %.1f ms (least / average / most)", a, count, ok, lost, refused,
        ok ? lo / 1000.0 : 0, ok ? sum / 1000.0 / ok : 0, hi / 1000.0);
    return 0;
}

// ---- start
static void must(const char *what, int e) {
    if (e) say("%s FAILED, error 0x%x", what, e);
}

static void zb_task(void *arg) {
    bool end = g_role == ROLE_LAMP_END || g_role == ROLE_SENSOR;
    esp_zigbee_config_t c = {
        .device_config = { .device_type = coordinator() ? EZB_NWK_DEVICE_TYPE_COORDINATOR : end ? EZB_NWK_DEVICE_TYPE_END_DEVICE : EZB_NWK_DEVICE_TYPE_ROUTER },
        .platform_config = { .storage_partition_name = "zbnet", .radio_config = { .radio_mode = ESP_ZIGBEE_RADIO_MODE_NATIVE } },
    };
    if (end) {
        c.device_config.zed_config.ed_timeout = EZB_NWK_ED_TIMEOUT_64MIN;
        c.device_config.zed_config.keep_alive = 4000;
    } else c.device_config.zczr_config.max_children = 10;
    ESP_ERROR_CHECK(esp_zigbee_init(&c));
    if (end) ezb_nwk_set_rx_on_when_idle(true);      // it doesn't sleep: the parent sends to it directly

    ezb_aps_secur_enable_distributed_security(false);
    // auto: first the four channels between Wi-Fi's, then the others (as Zigbee's base device behaviour says)
    uint32_t first = g_channel ? 1u << g_channel : 1u << 11 | 1u << 15 | 1u << 20 | 1u << 25;
    must("first channels", ezb_bdb_set_primary_channel_set(first));
    must("second channels", ezb_bdb_set_secondary_channel_set(g_channel ? first : ALL_CHANNELS & ~first));
    must("signals", ezb_app_signal_add_handler(on_signal));

    ezb_af_ep_desc_t ep = coordinator() ? coord_endpoint() : g_role == ROLE_SENSOR ? sensor_endpoint() : lamp_endpoint();
    ezb_zcl_cluster_desc_t basic = ezb_af_endpoint_get_cluster_desc(ep, EZB_ZCL_CLUSTER_ID_BASIC, EZB_ZCL_CLUSTER_SERVER);
    must("maker", ezb_zcl_basic_cluster_desc_add_attr(basic, EZB_ZCL_ATTR_BASIC_MANUFACTURER_NAME_ID, MAKER));
    must("model", ezb_zcl_basic_cluster_desc_add_attr(basic, EZB_ZCL_ATTR_BASIC_MODEL_IDENTIFIER_ID,
        coordinator() ? "\x0e" "partner-master" : g_role == ROLE_SENSOR ? "\x0e" "partner-sensor" : "\x0c" "partner-lamp"));
    must("basic client", ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_basic_create_cluster_desc(NULL, EZB_ZCL_CLUSTER_CLIENT)));   // for ping
    ezb_af_device_desc_t dev = ezb_af_create_device_desc();
    must("endpoint", ezb_af_device_add_endpoint_desc(dev, ep));
    must("device", ezb_af_device_desc_register(dev));
    ezb_zcl_core_action_handler_register(on_action);
    ezb_zcl_raw_command_handler_register(on_frame);

    ESP_ERROR_CHECK(esp_zigbee_start(false));
    esp_zigbee_launch_mainloop();
    say("the Zigbee stack has ended");
    s_ready = false;
    vTaskDelete(NULL);
}

void zb_start(void) {
    s_left = xSemaphoreCreateBinary();
    s_pong = xSemaphoreCreateBinary();
    command("status", "network, address, neighbours with signal, memory", cmd_status);
    command("nets", "nets [channel]: search for Zigbee networks, open or closed", cmd_nets);
    command("trace", "trace on|off: show every ZCL frame that arrives", cmd_trace);
    command("power", "power [dBm]: sending power", cmd_power);
    command("ping", "ping <address> [count] [endpoint]: times and losses", cmd_ping);
    command("leave", "leave the network (erases its data, keeps role and frame counter)", cmd_leave);
    if (coordinator()) {
        command("form", "form a new network (closed)", cmd_form);
        coord_commands();
    } else {
        command("join", "join an open network", cmd_join);
        command("stop", "stop joining", cmd_stop);
        if (g_role == ROLE_SENSOR) sensor_commands(); else lamp_commands();
    }
    xTaskCreate(zb_task, "zigbee", 8192, NULL, 5, NULL);
}
