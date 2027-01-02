// A sensor without sensors: temperature, humidity, battery and a door, with values that change by themselves.
#include <stdlib.h>
#include <string.h>
#include "esp_timer.h"
#include "esp_zigbee.h"
#include "ezbee/zha.h"
#include "partner.h"

#define CLOSED EZB_ZCL_IAS_ZONE_ZONE_STATUS_RESTORE_NOTIFY      // without this bit the library tells only that the door opens, not that it closes
#define OPEN   (CLOSED | EZB_ZCL_IAS_ZONE_ZONE_STATUS_ALARM1)

static int16_t s_temp = 2000;       // 0.01 C
static uint16_t s_hum = 4500;       // 0.01 %
static uint8_t s_batt = 200;        // 0.5 %
static uint16_t s_zone = CLOSED;
static uint32_t s_every;            // seconds
static bool s_auto, s_direct;
static int s_step;
static esp_timer_handle_t s_tick, s_ias;

void *sensor_endpoint(void) {
    ezb_af_ep_config_t c = { .ep_id = EP, .app_profile_id = EZB_AF_HA_PROFILE_ID, .app_device_id = EZB_ZHA_TEMPERATURE_SENSOR_DEVICE_ID };
    ezb_af_ep_desc_t ep = ezb_af_create_endpoint_desc(&c);
    ezb_zcl_basic_cluster_server_config_t basic = { .zcl_version = EZB_ZCL_BASIC_ZCL_VERSION_DEFAULT_VALUE, .power_source = EZB_ZCL_BASIC_POWER_SOURCE_BATTERY };
    ezb_zcl_temperature_measurement_cluster_server_config_t t = { .measured_value = s_temp, .min_measured_value = -4000, .max_measured_value = 12500 };
    ezb_zcl_rel_humidity_measurement_cluster_server_config_t h = { .measured_value = s_hum, .min_measured_value = 0, .max_measured_value = 10000 };
    ezb_zcl_ias_zone_cluster_server_config_t z = { .zone_state = EZB_ZCL_IAS_ZONE_ZONE_STATE_NOT_ENROLLED, .zone_type = EZB_ZCL_IAS_ZONE_ZONE_TYPE_CONTACT_SWITCH,
        .zone_status = s_zone, .ias_cie_address = 0, .zone_id = 0xFF };
    ezb_zcl_cluster_desc_t power = ezb_zcl_power_config_create_cluster_desc(NULL, EZB_ZCL_CLUSTER_SERVER);
    uint8_t volt = 30;
    int e = ezb_zcl_power_config_cluster_desc_add_attr(power, EZB_ZCL_ATTR_POWER_CONFIG_BATTERY_VOLTAGE_ID, &volt);
    e |= ezb_zcl_power_config_cluster_desc_add_attr(power, EZB_ZCL_ATTR_POWER_CONFIG_BATTERY_PERCENTAGE_REMAINING_ID, &s_batt);
    e |= ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_basic_create_cluster_desc(&basic, EZB_ZCL_CLUSTER_SERVER));
    e |= ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_identify_create_cluster_desc(NULL, EZB_ZCL_CLUSTER_SERVER));
    e |= ezb_af_endpoint_add_cluster_desc(ep, power);
    e |= ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_temperature_measurement_create_cluster_desc(&t, EZB_ZCL_CLUSTER_SERVER));
    e |= ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_rel_humidity_measurement_create_cluster_desc(&h, EZB_ZCL_CLUSTER_SERVER));
    e |= ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_ias_zone_create_cluster_desc(&z, EZB_ZCL_CLUSTER_SERVER));
    if (e) say("building the sensor FAILED, error 0x%x", e);
    return ep;
}

static void get(uint16_t cluster, uint16_t attr, void *value) {
    ezb_zcl_attr_desc_t a = ezb_zcl_get_attr_desc(EP, cluster, EZB_ZCL_CLUSTER_SERVER, attr, EZB_ZCL_STD_MANUF_CODE);
    if (a) ezb_zcl_attr_desc_get_value(a, value);
}

static void set(uint16_t cluster, uint16_t attr, void *value) {
    ezb_zcl_status_t e = ezb_zcl_set_attr_value(EP, cluster, EZB_ZCL_CLUSTER_SERVER, attr, EZB_ZCL_STD_MANUF_CODE, value, false);
    if (e) say("%s: not set, status 0x%02x", zb_cluster(cluster), e);
}

// Straight to the coordinator's endpoint 1, whether it has asked for reports or not.
static void report(uint16_t cluster, uint16_t attr) {
    ezb_zcl_report_attr_cmd_t r = {
        .cmd_ctrl = { .fc.direction = EZB_ZCL_CMD_DIRECTION_TO_CLI, .dst_addr = EZB_ADDRESS_SHORT(0), .dst_ep = 1, .src_ep = EP, .cluster_id = cluster },
        .payload.attr_id = attr,
    };
    ezb_err_t e = ezb_zcl_report_attr_cmd_req(&r);
    if (e) say("%s: report not sent, error 0x%x", zb_cluster(cluster), e);
}

static void report_all(void) {
    report(EZB_ZCL_CLUSTER_ID_TEMPERATURE_MEASUREMENT, EZB_ZCL_ATTR_TEMPERATURE_MEASUREMENT_MEASURED_VALUE_ID);
    report(EZB_ZCL_CLUSTER_ID_REL_HUMIDITY_MEASUREMENT, EZB_ZCL_ATTR_REL_HUMIDITY_MEASUREMENT_MEASURED_VALUE_ID);
    report(EZB_ZCL_CLUSTER_ID_POWER_CONFIG, EZB_ZCL_ATTR_POWER_CONFIG_BATTERY_PERCENTAGE_REMAINING_ID);
}

static void show(const char *what) {
    say("%s: %d.%02d C, %u.%02u %%, battery %u %%, door %s", what, s_temp / 100, abs(s_temp % 100), s_hum / 100, s_hum % 100, s_batt / 2, s_zone & 1 ? "OPEN" : "closed");
}

static void publish(void) {       // with the lock
    set(EZB_ZCL_CLUSTER_ID_TEMPERATURE_MEASUREMENT, EZB_ZCL_ATTR_TEMPERATURE_MEASUREMENT_MEASURED_VALUE_ID, &s_temp);
    set(EZB_ZCL_CLUSTER_ID_REL_HUMIDITY_MEASUREMENT, EZB_ZCL_ATTR_REL_HUMIDITY_MEASUREMENT_MEASURED_VALUE_ID, &s_hum);
    set(EZB_ZCL_CLUSTER_ID_POWER_CONFIG, EZB_ZCL_ATTR_POWER_CONFIG_BATTERY_PERCENTAGE_REMAINING_ID, &s_batt);
    set(EZB_ZCL_CLUSTER_ID_IAS_ZONE, EZB_ZCL_ATTR_IAS_ZONE_ZONE_STATUS_ID, &s_zone);
    if (s_direct) report_all();
}

static void tick(void *arg) {
    if (!s_auto) return;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    if (ezb_bdb_dev_joined()) {
        int k = s_step++ % 16;
        s_temp = 2000 + 50 * (k < 8 ? k : 16 - k);          // 20 to 24 C and back, 0.5 C a step
        s_hum = 4500 + 200 * (k < 8 ? k : 16 - k);          // 45 to 61 %
        s_batt = s_batt > 40 ? s_batt - 2 : 200;            // 1 % less each time
        if (k % 4 == 3) s_zone ^= EZB_ZCL_IAS_ZONE_ZONE_STATUS_ALARM1;
        publish();
        show("values");
    }
    esp_zigbee_lock_release();
}

// Door contacts tell a change only after the gateway has written its address into them and taken them in ("enrolled"). We ask for it until it has.
static void ias(void *arg) {
    static uint8_t was = 0xFF;
    static int wait;
    uint64_t cie = 0;
    uint8_t state = 0;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    get(EZB_ZCL_CLUSTER_ID_IAS_ZONE, EZB_ZCL_ATTR_IAS_ZONE_IAS_CIE_ADDRESS_ID, &cie);
    get(EZB_ZCL_CLUSTER_ID_IAS_ZONE, EZB_ZCL_ATTR_IAS_ZONE_ZONE_STATE_ID, &state);
    uint8_t now = state ? 2 : cie && cie != UINT64_MAX ? 1 : 0;
    if (now != was) say("door contact: %s", now == 2 ? "ENROLLED, changes are told" : now ? "the gateway has written its address" : "no gateway yet, changes are not told");
    if (now != was) wait = 0;
    was = now;
    if (now == 1 && ezb_bdb_dev_joined() && wait-- <= 0) {
        ezb_zcl_ias_zone_enroll_req_cmd_t q = { .cmd_ctrl = { .dst_addr = EZB_ADDRESS_NONE(), .src_ep = EP }, .payload = { .zone_type = EZB_ZCL_IAS_ZONE_ZONE_TYPE_CONTACT_SWITCH } };
        ezb_err_t e = ezb_zcl_ias_zone_enroll_cmd_req(&q);
        say("door contact: asked to be enrolled%s", e ? ", but it was not sent" : "");
        wait = 4;
    }
    esp_zigbee_lock_release();
}

static void clock_set(void) {
    esp_timer_stop(s_tick);
    if (s_every) esp_timer_start_periodic(s_tick, s_every * 1000000ull);
}

void sensor_started(void) {
    if (s_tick) return;
    s_every = saved("every", 30);
    s_direct = saved("direct", 0);
    s_auto = true;
    esp_timer_create_args_t a = { .callback = tick, .name = "tick" }, b = { .callback = ias, .name = "ias" };
    ESP_ERROR_CHECK(esp_timer_create(&a, &s_tick));
    ESP_ERROR_CHECK(esp_timer_create(&b, &s_ias));
    esp_timer_start_periodic(s_ias, 2000000);
    clock_set();
    struct { uint16_t cluster, attr; } R[] = { { 0x0402, 0 }, { 0x0405, 0 }, { 0x0001, 0x21 } };
    for (int i = 0; i < 3; i++) {
        ezb_zcl_attr_desc_t d = ezb_zcl_get_attr_desc(EP, R[i].cluster, EZB_ZCL_CLUSTER_SERVER, R[i].attr, EZB_ZCL_STD_MANUF_CODE);
        if (!d || !ezb_zcl_attr_is_reportable(d)) say("%s can't be reported", zb_cluster(R[i].cluster));
    }
    say("values change every %lu s once joined; direct reports %s", (unsigned long)s_every, s_direct ? "on" : "off");
}

void sensor_action(uint32_t id, void *message) {
    if (id == EZB_ZCL_CORE_IAS_ZONE_ENROLL_RSP_CB_ID) {
        const ezb_zcl_ias_zone_enroll_rsp_message_t *m = message;
        say("door contact: the gateway answered %s, zone %u", m->in.payload.enroll_rsp_code ? "NO" : "yes", m->in.payload.zone_id);
    } else if (id == EZB_ZCL_CORE_DEFAULT_RSP_CB_ID) {
        const ezb_zcl_cmd_default_rsp_message_t *m = message;
        if (m->in.status_code) say("%s: the other side refused command 0x%02x, status 0x%02x", zb_cluster(m->info.cluster_id), m->in.rsp_to_cmd, m->in.status_code);
    }
}

static int cmd_interval(int n, char **v) {
    long s;
    if (!zb_ready() || !s_tick) return 0;
    if (n > 1) {
        if (!number(v[1], 0, 86400, &s)) return 0;
        s_every = s;
        save("every", s);
        clock_set();
        s_auto = true;
    }
    if (s_every) say("values change every %lu s", (unsigned long)s_every);
    else say("values don't change by themselves");
    return 0;
}

static int cmd_set(int n, char **v) {
    long x = 0;
    if (!zb_ready() || !s_tick) return 0;
    if (n < 2) { show("values"); return 0; }
    bool door = !strcmp(v[1], "door") && n > 2;
    if (!door && (n < 3 || (strcmp(v[1], "temp") && strcmp(v[1], "hum") && strcmp(v[1], "battery")))) {
        say("set temp <0.01 C, 2150 = 21.5> | hum <0.01 %%> | battery <%%> | door open|closed");
        return 0;
    }
    if (!door && !number(v[2], *v[1] == 't' ? -4000 : 0, *v[1] == 'b' ? 100 : *v[1] == 't' ? 12500 : 10000, &x)) return 0;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    s_auto = false;
    if (door) s_zone = !strcmp(v[2], "open") ? OPEN : CLOSED;
    else if (*v[1] == 't') s_temp = x;
    else if (*v[1] == 'h') s_hum = x;
    else s_batt = x * 2;
    publish();
    show("values, now fixed (\"auto\" lets them change again)");
    esp_zigbee_lock_release();
    return 0;
}

static int cmd_auto(int n, char **v) {
    s_auto = true;
    say("values change by themselves again");
    return 0;
}

static int cmd_direct(int n, char **v) {
    if (n > 1) {
        s_direct = !strcmp(v[1], "on");
        save("direct", s_direct);
    }
    say("direct reports to 0x0000 endpoint 1: %s", s_direct ? "on, at every change" : "off, only what the gateway has asked for");
    return 0;
}

static int cmd_report(int n, char **v) {
    if (!zb_ready()) return 0;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    if (!ezb_bdb_dev_joined()) say("in no network");
    else {
        report_all();
        show("sent to 0x0000 endpoint 1");
    }
    esp_zigbee_lock_release();
    return 0;
}

void sensor_commands(void) {
    command("interval", "interval [seconds]: how often the values change; 0: never", cmd_interval);
    command("set", "set [temp <0.01 C> | hum <0.01 %> | battery <%> | door open|closed]: fix a value", cmd_set);
    command("auto", "let the values change by themselves again", cmd_auto);
    command("direct", "direct on|off: also report straight to the coordinator at every change", cmd_direct);
    command("report", "report temperature, humidity and battery to the coordinator once, now", cmd_report);
}
