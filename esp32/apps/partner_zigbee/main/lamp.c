// A dimmable lamp without a lamp: it prints what it is told.
#include <string.h>
#include "esp_timer.h"
#include "esp_zigbee.h"
#include "ezbee/zha.h"
#include "partner.h"

static uint8_t s_on, s_level = 254;
static esp_timer_handle_t s_quiet;      // a level moves in many small steps: shown when it stands still

static void show(void *arg) { say("lamp: %s, level %u (%u %%)", s_on ? "ON" : "OFF", s_level, (s_level * 100 + 127) / 254); }

void *lamp_endpoint(void) {
    ezb_zha_dimmable_light_config_t c = EZB_ZHA_DIMMABLE_LIGHT_CONFIG();
    c.basic_cfg.power_source = EZB_ZCL_BASIC_POWER_SOURCE_SINGLE_PHASE_MAINS;
    c.level_cfg.current_level = s_level;
    esp_timer_create_args_t a = { .callback = show, .name = "lamp" };
    ESP_ERROR_CHECK(esp_timer_create(&a, &s_quiet));
    return ezb_zha_create_dimmable_light(EP, &c);
}

static void soon(void) {
    esp_timer_stop(s_quiet);
    esp_timer_start_once(s_quiet, 300000);
}

void lamp_attribute(uint16_t cluster, uint16_t attr, const void *value) {
    if (cluster == EZB_ZCL_CLUSTER_ID_ON_OFF && attr == EZB_ZCL_ATTR_ON_OFF_ON_OFF_ID) s_on = *(const uint8_t *)value;
    else if (cluster == EZB_ZCL_CLUSTER_ID_LEVEL && attr == EZB_ZCL_ATTR_LEVEL_CURRENT_LEVEL_ID) s_level = *(const uint8_t *)value;
    else {
        say("set: %s (0x%04x) attribute 0x%04x", zb_cluster(cluster), cluster, attr);
        return;
    }
    soon();
}

static void set(uint16_t cluster, uint16_t attr, uint8_t value) {
    esp_zigbee_lock_acquire(portMAX_DELAY);
    ezb_zcl_status_t e = ezb_zcl_set_attr_value(EP, cluster, EZB_ZCL_CLUSTER_SERVER, attr, EZB_ZCL_STD_MANUF_CODE, &value, false);
    if (!e) lamp_attribute(cluster, attr, &value);
    esp_zigbee_lock_release();
    if (e) say("not set, status 0x%02x", e);
}

// The switch on the lamp itself: to see whether the gateway gets the change as a report.
static int cmd_lamp(int n, char **v) {
    long l;
    if (!zb_ready()) return 0;
    if (n > 1 && !strcmp(v[1], "on")) set(EZB_ZCL_CLUSTER_ID_ON_OFF, EZB_ZCL_ATTR_ON_OFF_ON_OFF_ID, 1);
    else if (n > 1 && !strcmp(v[1], "off")) set(EZB_ZCL_CLUSTER_ID_ON_OFF, EZB_ZCL_ATTR_ON_OFF_ON_OFF_ID, 0);
    else if (n > 2 && !strcmp(v[1], "level")) { if (number(v[2], 1, 254, &l)) set(EZB_ZCL_CLUSTER_ID_LEVEL, EZB_ZCL_ATTR_LEVEL_CURRENT_LEVEL_ID, l); }
    else show(NULL);
    return 0;
}

void lamp_commands(void) { command("lamp", "lamp [on | off | level <1-254>]: show it, or switch it by hand", cmd_lamp); }
