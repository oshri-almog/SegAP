// The coordinator: forms a network, lists what joins, switches, reads and asks for reports. For testing a SegAP that joins as a client.
#include <inttypes.h>
#include <stdlib.h>
#include <string.h>
#include "esp_zigbee.h"
#include "ezbee/zha.h"
#include "partner.h"

#define DEVICES 16
#define EPS 8

typedef struct { uint8_t id; uint8_t in, out; uint16_t profile, device; uint16_t *clusters; } ep_t;      // clusters: first "in" (it has), then "out" (it uses)
typedef struct { bool used; uint16_t addr; ezb_extaddr_t ext; uint8_t capability, eps, asked; uint8_t ids[EPS]; ep_t ep[EPS]; } dev_t;

static dev_t s_dev[DEVICES];

// Reports to ask for with "watch": what Zigbee devices usually report
static const struct { uint16_t cluster, attr; uint8_t type; uint16_t min, max; int32_t change; } WATCH[] = {
    { 0x0006, 0x0000, 0x10, 0, 300, 0 },   { 0x0008, 0x0000, 0x20, 1, 300, 1 },    { 0x0402, 0x0000, 0x29, 5, 300, 20 }, { 0x0405, 0x0000, 0x21, 5, 300, 100 },
    { 0x0001, 0x0021, 0x20, 30, 3600, 2 }, { 0x000F, 0x0055, 0x10, 0, 300, 0 },    { 0x000C, 0x0055, 0x39, 1, 300, 1 },  { 0x0403, 0x0000, 0x29, 5, 300, 5 },
    { 0x0400, 0x0000, 0x21, 5, 300, 500 }, { 0x0406, 0x0000, 0x18, 0, 300, 0 },
};

void *coord_endpoint(void) {
    ezb_af_ep_config_t c = { .ep_id = EP, .app_profile_id = EZB_AF_HA_PROFILE_ID, .app_device_id = EZB_ZHA_HOME_GATEWAY_DEVICE_ID };
    ezb_af_ep_desc_t ep = ezb_af_create_gateway_endpoint(&c);       // takes and sends every cluster, whether it is listed here or not
    int e = ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_basic_create_cluster_desc(NULL, EZB_ZCL_CLUSTER_SERVER));
    e |= ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_identify_create_cluster_desc(NULL, EZB_ZCL_CLUSTER_CLIENT));
    e |= ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_on_off_create_cluster_desc(NULL, EZB_ZCL_CLUSTER_CLIENT));
    e |= ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_level_create_cluster_desc(NULL, EZB_ZCL_CLUSTER_CLIENT));
    e |= ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_binary_input_create_cluster_desc(NULL, EZB_ZCL_CLUSTER_CLIENT));
    e |= ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_analog_input_create_cluster_desc(NULL, EZB_ZCL_CLUSTER_CLIENT));
    e |= ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_temperature_measurement_create_cluster_desc(NULL, EZB_ZCL_CLUSTER_CLIENT));
    e |= ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_rel_humidity_measurement_create_cluster_desc(NULL, EZB_ZCL_CLUSTER_CLIENT));
    if (e) say("building the coordinator FAILED, error 0x%x", e);
    return ep;
}

static void forget(dev_t *d) {
    for (int i = 0; i < EPS; i++) free(d->ep[i].clusters);
    memset(d, 0, sizeof *d);
}

static void show(const dev_t *d) {
    say("device %d: 0x%04x, %016" PRIx64 ", %s, %s, %u endpoints", (int)(d - s_dev) + 1, d->addr, d->ext.u64, d->capability & 2 ? "router" : "end device",
        d->capability & 8 ? "always listening" : "sleeps", d->eps);
    for (int i = 0; i < d->asked && i < d->eps; i++) {
        const ep_t *e = &d->ep[i];
        say("  endpoint %u: profile 0x%04x, type 0x%04x", e->id, e->profile, e->device);
        for (int k = 0; k < e->in + e->out; k++)
            say("    %s 0x%04x %s", k < e->in ? "has " : "uses", e->clusters[k], zb_cluster(e->clusters[k]));
    }
}

// ---- asking a new device: endpoints, then each one's clusters, then its maker and model
static void ask_endpoint(dev_t *d);

static void read_attrs(uint16_t addr, uint8_t ep, uint16_t cluster, uint16_t *attrs, int n) {
    ezb_zcl_read_attr_cmd_t q = {
        .cmd_ctrl = { .dst_addr = EZB_ADDRESS_SHORT(addr), .dst_ep = ep, .src_ep = EP, .cluster_id = cluster },
        .payload = { .attr_number = n, .attr_field = attrs },
    };
    ezb_err_t e = ezb_zcl_read_attr_cmd_req(&q);
    if (e) say("read refused, error 0x%x", e);
}

static void asked_all(dev_t *d) {
    show(d);
    for (int i = 0; i < d->eps; i++) for (int k = 0; k < d->ep[i].in; k++) if (d->ep[i].clusters[k] == 0) {
        uint16_t a[] = { 4, 5 };
        read_attrs(d->addr, d->ep[i].id, 0, a, 2);
        return;
    }
}

static void on_simple(const ezb_zdo_simple_desc_req_result_t *r, void *ctx) {
    dev_t *d = ctx;
    if (!d->used || d->asked >= d->eps) return;
    ep_t *e = &d->ep[d->asked];
    e->id = d->ids[d->asked];
    if (r->error || !r->rsp || r->rsp->status) say("0x%04x endpoint %u: no description (error 0x%x)", d->addr, e->id, r->error);
    else {
        const ezb_af_simple_desc_t *s = &r->rsp->desc;
        int n = s->app_input_cluster_count + s->app_output_cluster_count;
        free(e->clusters);
        e->in = e->out = 0;
        e->profile = s->app_profile_id;
        e->device = s->app_device_id;
        e->clusters = n ? malloc(n * 2) : NULL;
        if (e->clusters) {
            memcpy(e->clusters, s->app_cluster_list, n * 2);
            e->in = s->app_input_cluster_count;
            e->out = s->app_output_cluster_count;
        }
    }
    if (++d->asked < d->eps) ask_endpoint(d); else asked_all(d);
}

static void ask_endpoint(dev_t *d) {
    ezb_zdo_simple_desc_req_t q = { .dst_nwk_addr = d->addr, .field = { .nwk_addr_of_interest = d->addr, .endpoint = d->ids[d->asked] }, .cb = on_simple, .user_ctx = d };
    ezb_err_t e = ezb_zdo_simple_desc_req(&q);
    if (e) say("asking endpoint %u refused, error 0x%x", d->ids[d->asked], e);
}

static void on_eps(const ezb_zdo_active_ep_req_result_t *r, void *ctx) {
    dev_t *d = ctx;
    if (!d->used) return;
    if (r->error || !r->rsp || r->rsp->status) {
        say("0x%04x doesn't name its endpoints (error 0x%x). Type: info %d", d->addr, r->error, (int)(d - s_dev) + 1);
        return;
    }
    d->eps = r->rsp->active_ep_count < EPS ? r->rsp->active_ep_count : EPS;
    memcpy(d->ids, r->rsp->active_ep_list, d->eps);
    d->asked = 0;
    if (d->eps) ask_endpoint(d); else say("0x%04x has no endpoints", d->addr);
}

static void ask(uint32_t i) {
    dev_t *d = &s_dev[i];
    if (!d->used) return;
    ezb_zdo_active_ep_req_t q = { .dst_nwk_addr = d->addr, .field = { .nwk_addr_of_interest = d->addr }, .cb = on_eps, .user_ctx = d };
    ezb_err_t e = ezb_zdo_active_ep_req(&q);
    if (e) say("asking refused, error 0x%x", e);
}

static dev_t *add(uint16_t addr, const ezb_extaddr_t *ext, uint8_t capability) {
    dev_t *d = NULL;
    for (int i = 0; i < DEVICES && !d; i++) if (s_dev[i].used && s_dev[i].ext.u64 == ext->u64) d = &s_dev[i];
    for (int i = 0; i < DEVICES && !d; i++) if (!s_dev[i].used) d = &s_dev[i];
    if (!d) { say("more than %d devices: not listed", DEVICES); return NULL; }
    d->used = true;
    d->addr = addr;
    d->ext = *ext;
    d->capability = capability;
    return d;
}

void coord_announced(uint16_t addr, const void *ext, uint8_t capability) {
    dev_t *d = add(addr, ext, capability);
    if (!d) return;
    say("JOINED (or is back): device %d, 0x%04x", (int)(d - s_dev) + 1, addr);
    zb_later(ask, d - s_dev, 1500);       // first let it finish its exchange of keys
}

void coord_left(const void *ext) {
    for (int i = 0; i < DEVICES; i++) if (s_dev[i].used && s_dev[i].ext.u64 == ((const ezb_extaddr_t *)ext)->u64) {
        say("device %d is taken off the list", i + 1);
        forget(&s_dev[i]);
    }
}

// "3": the third of the list. "0x1a2b": an address.
bool coord_device(const char *s, uint16_t *addr) {
    long a;
    if (!strncmp(s, "0x", 2)) {
        if (!number(s, 0, 0xFFF7, &a)) return false;
        *addr = a;
        return true;
    }
    if (!number(s, 1, DEVICES, &a)) return false;
    if (!s_dev[a - 1].used) { say("there is no device %ld", a); return false; }
    *addr = s_dev[a - 1].addr;
    return true;
}

// ---- reports: bind, then configure, one after the other
typedef struct { uint16_t addr, cluster, attr, min, max; uint8_t ep, type; int32_t change; } job_t;
static job_t s_job[32];
static int s_jobs, s_at;

static void next_job(uint32_t unused);

static void on_bound(const ezb_zdp_bind_req_result_t *r, void *ctx) {
    if (s_at >= s_jobs) return;
    job_t *j = &s_job[s_at++];
    if (r->error || !r->rsp || r->rsp->status) {
        say("0x%04x ep %u %s: bind FAILED (error 0x%x, status 0x%02x)", j->addr, j->ep, zb_cluster(j->cluster), r->error, r->rsp ? r->rsp->status : 0);
        zb_later(next_job, 0, 200);
        return;
    }
    ezb_zcl_config_report_record_t rec = { .direction = EZB_ZCL_REPORTING_SEND, .attr_id = j->attr, .client = { .attr_type = j->type, .min_interval = j->min, .max_interval = j->max } };
    if (j->type == 0x39) rec.client.reportable_change.f32 = j->change;
    else rec.client.reportable_change.s32 = j->change;                 // little-endian: right for the shorter types too
    ezb_zcl_config_report_cmd_t q = {
        .cmd_ctrl = { .dst_addr = EZB_ADDRESS_SHORT(j->addr), .dst_ep = j->ep, .src_ep = EP, .cluster_id = j->cluster },
        .payload = { .record_number = 1, .record_field = &rec },
    };
    ezb_err_t e = ezb_zcl_config_report_cmd_req(&q);
    say("0x%04x ep %u %s: bound, reports asked for (%u to %u s)%s", j->addr, j->ep, zb_cluster(j->cluster), j->min, j->max, e ? " - REFUSED by the stack" : "");
    zb_later(next_job, 0, 500);
}

static void next_job(uint32_t unused) {
    if (s_at >= s_jobs) {
        if (s_jobs) say("all asked");
        s_jobs = s_at = 0;
        return;
    }
    job_t *j = &s_job[s_at];
    ezb_zdo_bind_req_t q = { .dst_nwk_addr = j->addr, .cb = on_bound,
        .field = { .src_ep = j->ep, .cluster_id = j->cluster, .dst_addr_mode = EZB_ADDR_MODE_EXT, .dst_ep = EP } };
    ezb_nwk_get_extended_address(&q.field.dst_addr.extended_addr);
    ezb_err_t e = ezb_address_extended_by_short(j->addr, &q.field.src_addr);
    if (!e) e = ezb_zdo_bind_req(&q);
    if (e) {
        say("0x%04x ep %u %s: bind refused, error 0x%x", j->addr, j->ep, zb_cluster(j->cluster), e);
        s_at++;
        zb_later(next_job, 0, 200);
    }
}

static bool add_job(job_t j) {
    if (s_jobs == sizeof s_job / sizeof *s_job) { say("too many at once"); return false; }
    s_job[s_jobs++] = j;
    return true;
}

// ---- what arrives
void coord_action(uint32_t id, void *message) {
    char t[80];
    if (id == EZB_ZCL_CORE_REPORT_ATTR_CB_ID) {
        const ezb_zcl_cmd_report_attr_message_t *m = message;
        for (const ezb_zcl_report_attr_variable_t *v = m->in.variables; v; v = v->next) {
            zb_value(v->attr_type, v->attr_value, t, sizeof t);
            say("REPORT 0x%04x ep %u %s (0x%04x) attribute 0x%04x = %s", m->in.header->src_addr.u.short_addr, m->in.header->src_ep, zb_cluster(m->info.cluster_id),
                m->info.cluster_id, v->attr_id, t);
        }
    } else if (id == EZB_ZCL_CORE_READ_ATTR_RSP_CB_ID) {
        const ezb_zcl_cmd_read_attr_rsp_message_t *m = message;
        for (const ezb_zcl_read_attr_rsp_variable_t *v = m->in.variables; v; v = v->next) {
            if (v->status) snprintf(t, sizeof t, "no value, status 0x%02x%s", v->status, v->status == 0x86 ? " (it has no such attribute)" : "");
            else zb_value(v->attr_type, v->attr_value, t, sizeof t);
            say("VALUE 0x%04x ep %u %s (0x%04x) attribute 0x%04x = %s", m->in.header->src_addr.u.short_addr, m->in.header->src_ep, zb_cluster(m->info.cluster_id),
                m->info.cluster_id, v->attr_id, t);
        }
    } else if (id == EZB_ZCL_CORE_CONFIG_REPORT_RSP_CB_ID) {
        const ezb_zcl_cmd_config_report_rsp_message_t *m = message;
        for (const ezb_zcl_config_report_rsp_variable_t *v = m->in.variables; v; v = v->next)
            say("0x%04x %s: reports %s (status 0x%02x)", m->in.header->src_addr.u.short_addr, zb_cluster(m->info.cluster_id), v->status ? "REFUSED" : "accepted", v->status);
    } else if (id == EZB_ZCL_CORE_DEFAULT_RSP_CB_ID) {
        const ezb_zcl_cmd_default_rsp_message_t *m = message;
        say("ANSWER 0x%04x ep %u %s: command 0x%02x %s (status 0x%02x)", m->in.header->src_addr.u.short_addr, m->in.header->src_ep, zb_cluster(m->info.cluster_id),
            m->in.rsp_to_cmd, m->in.status_code ? "REFUSED" : "done", m->in.status_code);
    } else say("message %" PRIu32 " of the library, not shown", id);
}

static void on_confirm(ezb_af_user_cnf_t *c, void *ctx) {
    if (c->status) say("0x%04x: NOT delivered, status 0x%02x", c->dst_addr.u.short_addr, c->status);
}

// ---- commands
static int cmd_open(int n, char **v) {
    long s = 180;
    if (!zb_ready() || (n > 1 && !number(v[1], 1, 254, &s))) return 0;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    ezb_err_t e = ezb_bdb_dev_joined() ? ezb_bdb_open_network(s) : EZB_ERR_INV_STATE;
    esp_zigbee_lock_release();
    if (e) say("not opened, error 0x%x. Is there a network (form)?", e);
    return 0;
}

static int cmd_close(int n, char **v) {
    if (!zb_ready()) return 0;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    ezb_err_t e = ezb_bdb_close_network();
    esp_zigbee_lock_release();
    if (e) say("not closed, error 0x%x", e);
    return 0;
}

static int cmd_devices(int n, char **v) {
    if (!zb_ready()) return 0;
    int found = 0;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    // after a restart the list is empty, but the stack knows its neighbours
    ezb_nwk_info_iterator_t it = EZB_NWK_INFO_ITERATOR_INIT;
    ezb_nwk_neighbor_info_t b;
    while (ezb_nwk_get_next_neighbor(&it, &b) == EZB_ERR_NONE) {
        bool known = false;
        for (int i = 0; i < DEVICES; i++) known |= s_dev[i].used && s_dev[i].ext.u64 == b.ieee_addr.u64;
        dev_t *d = known ? NULL : add(b.short_addr, &b.ieee_addr, (b.device_type == EZB_NWK_DEVICE_TYPE_ROUTER ? 2 : 0) | (b.rx_on_when_idle ? 8 : 0));
        if (d) ask(d - s_dev);
    }
    for (int i = 0; i < DEVICES; i++) if (s_dev[i].used) { show(&s_dev[i]); found++; }
    esp_zigbee_lock_release();
    if (!found) say("no devices");
    return 0;
}

static int cmd_info(int n, char **v) {
    uint16_t a;
    if (!zb_ready() || n < 2 || !coord_device(v[1], &a)) return 0;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    ezb_extaddr_t x;
    dev_t *d = NULL;
    for (int i = 0; i < DEVICES; i++) if (s_dev[i].used && s_dev[i].addr == a) d = &s_dev[i];
    if (!d && ezb_address_extended_by_short(a, &x) == EZB_ERR_NONE) d = add(a, &x, 0);
    if (d) ask(d - s_dev); else say("0x%04x isn't known to the stack", a);
    esp_zigbee_lock_release();
    return 0;
}

static int cmd_switch(int n, char **v) {
    uint16_t a;
    long ep, level = 0, time = 0;
    bool lv = !strcmp(v[0], "level");
    if (!zb_ready()) return 0;
    if (n < (lv ? 4 : 3)) { say("%s <device> <endpoint>%s", v[0], lv ? " <0-254> [0.1 s]" : ""); return 0; }
    if (!coord_device(v[1], &a) || !number(v[2], 1, 240, &ep) || (lv && !number(v[3], 0, 254, &level)) || (lv && n > 4 && !number(v[4], 0, 6000, &time))) return 0;
    ezb_zcl_cluster_cmd_ctrl_t c = { .dst_addr = EZB_ADDRESS_SHORT(a), .dst_ep = ep, .src_ep = EP, .cnf_ctx = { .cb = on_confirm } };
    ezb_err_t e;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    if (lv) {
        ezb_zcl_level_move_to_level_cmd_t q = { .cmd_ctrl = c, .payload = { .level = level, .transition_time = time } };
        e = ezb_zcl_level_move_to_level_with_on_off_cmd_req(&q);
    } else {
        ezb_zcl_on_off_cmd_t q = { .cmd_ctrl = c };
        e = !strcmp(v[0], "on") ? ezb_zcl_on_off_on_cmd_req(&q) : !strcmp(v[0], "off") ? ezb_zcl_on_off_off_cmd_req(&q) : ezb_zcl_on_off_toggle_cmd_req(&q);
    }
    esp_zigbee_lock_release();
    if (e) say("not sent, error 0x%x", e); else say("sent %s to 0x%04x ep %ld", v[0], a, ep);
    return 0;
}

static int cmd_read(int n, char **v) {
    uint16_t a, attr[8];
    long ep, c, x;
    if (!zb_ready()) return 0;
    if (n < 5 || n > 12) { say("read <device> <endpoint> <cluster> <attribute>... (up to 8), e.g. read 1 1 0x0402 0"); return 0; }
    if (!coord_device(v[1], &a) || !number(v[2], 1, 240, &ep) || !number(v[3], 0, 0xFFFF, &c)) return 0;
    for (int i = 4; i < n; i++) {
        if (!number(v[i], 0, 0xFFFF, &x)) return 0;
        attr[i - 4] = x;
    }
    esp_zigbee_lock_acquire(portMAX_DELAY);
    read_attrs(a, ep, c, attr, n - 4);
    esp_zigbee_lock_release();
    return 0;
}

static int cmd_report(int n, char **v) {
    uint16_t a;
    long ep, c, at, ty, lo, hi, ch = 0;
    if (!zb_ready()) return 0;
    if (n < 8) { say("report <device> <endpoint> <cluster> <attribute> <type> <min s> <max s> [change], e.g. report 1 1 0x0402 0 0x29 5 60 20"); return 0; }
    if (!coord_device(v[1], &a) || !number(v[2], 1, 240, &ep) || !number(v[3], 0, 0xFFFF, &c) || !number(v[4], 0, 0xFFFF, &at) || !number(v[5], 0, 0xFF, &ty)
        || !number(v[6], 0, 0xFFFF, &lo) || !number(v[7], 0, 0xFFFF, &hi) || (n > 8 && !number(v[8], 0, 1000000, &ch))) return 0;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    bool idle = !s_jobs;
    if (add_job((job_t){ .addr = a, .ep = ep, .cluster = c, .attr = at, .type = ty, .min = lo, .max = hi, .change = ch }) && idle) next_job(0);
    esp_zigbee_lock_release();
    return 0;
}

static int cmd_watch(int n, char **v) {
    uint16_t a;
    if (!zb_ready() || n < 2 || !coord_device(v[1], &a)) return 0;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    bool idle = !s_jobs;
    int before = s_jobs;
    for (int i = 0; i < DEVICES; i++) if (s_dev[i].used && s_dev[i].addr == a)
        for (int e = 0; e < s_dev[i].eps; e++) for (int k = 0; k < s_dev[i].ep[e].in; k++) for (size_t w = 0; w < sizeof WATCH / sizeof *WATCH; w++)
            if (WATCH[w].cluster == s_dev[i].ep[e].clusters[k])
                add_job((job_t){ .addr = a, .ep = s_dev[i].ep[e].id, .cluster = WATCH[w].cluster, .attr = WATCH[w].attr, .type = WATCH[w].type, .min = WATCH[w].min,
                    .max = WATCH[w].max, .change = WATCH[w].change });
    if (s_jobs == before) say("nothing known to report there. First: info %s", v[1]);
    else if (idle) next_job(0);
    esp_zigbee_lock_release();
    return 0;
}

static void on_removed(const ezb_zdo_nwk_mgmt_leave_req_result_t *r, void *ctx) {
    if (r->error || !r->rsp || r->rsp->status) say("it didn't agree to leave (error 0x%x, status 0x%02x)", r->error, r->rsp ? r->rsp->status : 0);
    else say("it leaves");
}

static int cmd_remove(int n, char **v) {
    uint16_t a;
    if (!zb_ready() || n < 2 || !coord_device(v[1], &a)) return 0;
    esp_zigbee_lock_acquire(portMAX_DELAY);
    ezb_zdo_nwk_mgmt_leave_req_t q = { .dst_nwk_addr = a, .cb = on_removed };
    ezb_err_t e = ezb_address_extended_by_short(a, &q.field.device_addr);
    if (!e) e = ezb_zdo_nwk_mgmt_leave_req(&q);
    esp_zigbee_lock_release();
    if (e) say("not sent, error 0x%x", e);
    return 0;
}

void coord_commands(void) {
    command("open", "open [seconds, 1-254]: let devices join, 180 s if not said", cmd_open);
    command("close", "no more devices", cmd_close);
    command("devices", "the list with endpoints and clusters", cmd_devices);
    command("info", "info <device>: ask it again for endpoints, clusters, maker and model", cmd_info);
    command("on", "on <device> <endpoint>", cmd_switch);
    command("off", "off <device> <endpoint>", cmd_switch);
    command("toggle", "toggle <device> <endpoint>", cmd_switch);
    command("level", "level <device> <endpoint> <0-254> [0.1 s]", cmd_switch);
    command("read", "read <device> <endpoint> <cluster> <attribute>...", cmd_read);
    command("watch", "watch <device>: bind and ask for reports of everything known", cmd_watch);
    command("report", "report <device> <endpoint> <cluster> <attribute> <type> <min s> <max s> [change]: bind and ask for one report", cmd_report);
    command("remove", "remove <device>: tell it to leave", cmd_remove);
}
