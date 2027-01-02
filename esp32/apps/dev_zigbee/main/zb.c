// The Zigbee stack (esp-zigbee-lib 2.0.5) in one role at a time, the devices around it, and the console's questions to them.
//
// Everything of the stack runs in its own task: the signals, the answers, and tick() once a second. The console's task takes the stack's lock for a
// call, never for longer, and then waits for the answer without it.
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "app.h"
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "esp_zigbee.h"
#include "ezbee/zcl/cluster/basic_desc.h"
#include "ezbee/zcl/cluster/on_off.h"
#include "ezbee/zcl/cluster/on_off_desc.h"
#include "ezbee/zha.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "nvs.h"
#include "zcl_text.h"

#define OUR_EP 1
#define STACK 8192                  // bytes of the stack's task, as in Espressif's gateway example
#define ALL_CHANNELS 0x07FFF800u    // 11 to 26
#define ANSWER_MS 3000
#define INTERNAL (MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA)

typedef enum { STOPPED, STARTING, RUNNING, STOPPING } state_t;
typedef enum { NOTHING, FORM, JOIN } wish_t;       // what to do once the stack has started as new

static _Atomic state_t state;
static ezb_nwk_device_type_t role;
static wish_t wish;
static uint32_t channels = ALL_CHANNELS;
static TaskHandle_t stack_task;
static uint32_t stack_left;         // bytes never used, of the last run
static int64_t started_at;
static uint8_t open_s;
static const char *const role_names[] = { "coordinator", "router", "end device" };

static int64_t ms(void) { return esp_timer_get_time() / 1000; }

static bool take(void) {            // the stack's lock, for the console
    if (zb_radio_broken) printf("zb: broken: %s. Type \"restart\"\n", zb_radio_broken);
    else if (state != RUNNING) printf("zb: the stack isn't running\n");
    else if (esp_zigbee_lock_acquire(pdMS_TO_TICKS(3000))) return true;
    else printf("zb: the stack is busy%s\n", zb_radio_waits ? ": it waits for the radio" : "");
    return false;
}
static void leave(void) { esp_zigbee_lock_release(); }

// ---------------------------------------------------------------- devices. Only under the stack's lock

#define DEVICES 32
#define EPS 8
#define CLUSTERS 24
typedef struct { uint8_t id, n_in, n_out; uint16_t profile, device, cluster[CLUSTERS]; } ep_t;     // cluster: what it has, then what it uses
typedef struct {
    bool used, complete, gone;
    uint16_t addr;
    uint64_t ieee;                  // 0 = unknown
    int8_t rssi;
    uint8_t lqi, capability, tries, n_ep;
    int64_t heard, ask_at;          // ms; ask_at 0 = not to be asked
    ep_t ep[EPS];
    char maker[34], model[34];
} dev_t_;
static EXT_RAM_BSS_ATTR dev_t_ devs[DEVICES];

static dev_t_ *find(uint16_t addr) {
    for (int i = 0; i < DEVICES; i++) if (devs[i].used && devs[i].addr == addr) return &devs[i];
    return NULL;
}

static dev_t_ *add(uint16_t addr, uint64_t ieee) {
    dev_t_ *d = NULL;
    for (int i = 0; i < DEVICES && ieee && !d; i++) if (devs[i].used && devs[i].ieee == ieee) d = &devs[i];    // it may come back with another address
    if (!d) d = find(addr);
    for (int i = 0; i < DEVICES && !d; i++) if (!devs[i].used) { d = &devs[i]; *d = (dev_t_){ .used = true }; }
    if (!d) { printf("zb: the list is full (%d)\n", DEVICES); return NULL; }
    d->addr = addr;
    if (ieee) d->ieee = ieee;
    d->gone = false;
    return d;
}

static void ask_soon(dev_t_ *d, int after_ms) { d->tries = 0; d->complete = false; d->ask_at = ms() + after_ms; }

static const ep_t *ep_with(const dev_t_ *d, uint16_t cluster) {
    for (int e = 0; e < d->n_ep; e++) for (int i = 0; i < d->ep[e].n_in; i++) if (d->ep[e].cluster[i] == cluster) return &d->ep[e];
    return NULL;
}

static void confirmed(ezb_af_user_cnf_t *c, void *arg);
static void *confirm_arg(void);

static ezb_err_t read_attrs(uint16_t addr, uint8_t ep, uint16_t cluster, uint16_t *attrs, int n, bool tell) {
    ezb_zcl_read_attr_cmd_t c = {
        .cmd_ctrl = { .dst_addr = EZB_ADDRESS_SHORT(addr), .dst_ep = ep, .src_ep = OUR_EP, .cluster_id = cluster, .manuf_code = EZB_ZCL_STD_MANUF_CODE,
            .fc.direction = EZB_ZCL_CMD_DIRECTION_TO_SRV, .cnf_ctx = { tell ? confirmed : NULL, tell ? confirm_arg() : NULL } },
        .payload = { .attr_number = n, .attr_field = attrs },
    };
    return ezb_zcl_read_attr_cmd_req(&c);
}

// Its endpoints, then what each of them has, then who made it. Each step is asked for by the answer to the one before
static void ask_next_ep(dev_t_ *d, int i);

static void on_desc(const ezb_zdo_simple_desc_req_result_t *r, void *arg) {
    dev_t_ *d = &devs[(uintptr_t)arg >> 8];
    int i = (uintptr_t)arg & 0xFF;
    if (!d->used || i >= d->n_ep) return;
    if (r && r->error == EZB_ERR_NONE && r->rsp && !r->rsp->status) {
        const ezb_af_simple_desc_t *s = &r->rsp->desc;
        ep_t *e = &d->ep[i];
        e->profile = s->app_profile_id;
        e->device = s->app_device_id;
        int have = s->app_input_cluster_count, use = s->app_output_cluster_count;
        if (!s->app_cluster_list) have = use = 0;
        e->n_in = have < CLUSTERS ? have : CLUSTERS;
        e->n_out = use < CLUSTERS - e->n_in ? use : CLUSTERS - e->n_in;
        for (int k = 0; k < e->n_in; k++) e->cluster[k] = s->app_cluster_list[k];
        for (int k = 0; k < e->n_out; k++) e->cluster[e->n_in + k] = s->app_cluster_list[have + k];
    }
    ask_next_ep(d, i + 1);
}

static void ask_next_ep(dev_t_ *d, int i) {
    if (i < d->n_ep) {
        ezb_zdo_simple_desc_req_t q = { .dst_nwk_addr = d->addr, .field = { .nwk_addr_of_interest = d->addr, .endpoint = d->ep[i].id },
            .cb = on_desc, .user_ctx = (void *)(uintptr_t)((d - devs) << 8 | i) };
        ezb_zdo_simple_desc_req(&q);
        return;
    }
    const ep_t *e = ep_with(d, EZB_ZCL_CLUSTER_ID_BASIC);
    static uint16_t names[] = { EZB_ZCL_ATTR_BASIC_MANUFACTURER_NAME_ID, EZB_ZCL_ATTR_BASIC_MODEL_IDENTIFIER_ID };
    if (e) read_attrs(d->addr, e->id, EZB_ZCL_CLUSTER_ID_BASIC, names, 2, false);
    else { d->complete = true; d->ask_at = 0; }
}

static void on_eps(const ezb_zdo_active_ep_req_result_t *r, void *arg) {
    dev_t_ *d = &devs[(uintptr_t)arg];
    if (!d->used || !r || r->error != EZB_ERR_NONE || !r->rsp || r->rsp->status || !r->rsp->active_ep_list) return;
    d->n_ep = r->rsp->active_ep_count < EPS ? r->rsp->active_ep_count : EPS;
    for (int i = 0; i < d->n_ep; i++) d->ep[i] = (ep_t){ .id = r->rsp->active_ep_list[i] };
    ask_next_ep(d, 0);
}

static void ask(dev_t_ *d) {
    ezb_zdo_active_ep_req_t q = { .dst_nwk_addr = d->addr, .field.nwk_addr_of_interest = d->addr, .cb = on_eps, .user_ctx = (void *)(uintptr_t)(d - devs) };
    ezb_zdo_active_ep_req(&q);
}

static void from_neighbors(void) {      // the list isn't stored: after a start it comes from who is in reach
    ezb_nwk_info_iterator_t it = EZB_NWK_INFO_ITERATOR_INIT;
    ezb_nwk_neighbor_info_t n;
    while (ezb_nwk_get_next_neighbor(&it, &n) == EZB_ERR_NONE) {
        bool known = find(n.short_addr);
        dev_t_ *d = add(n.short_addr, n.ieee_addr.u64);
        if (!d) return;
        d->rssi = n.rssi;
        d->lqi = n.lqi;
        if (!known) ask_soon(d, 0);
    }
}

static void print_device(const dev_t_ *d) {
    printf("0x%04x %016llx  \"%s\" \"%s\"%s%s, %d dBm, quality %d, heard %lld s ago\n", d->addr, d->ieee, d->maker, d->model, d->complete ? "" : ", not all answers yet",
        d->gone ? ", LEFT" : "", d->rssi, d->lqi, d->heard ? (ms() - d->heard) / 1000 : -1);
    for (int e = 0; e < d->n_ep; e++) {
        const ep_t *p = &d->ep[e];
        printf("   endpoint %d, profile 0x%04x, device 0x%04x, has:", p->id, p->profile, p->device);
        for (int i = 0; i < p->n_in + p->n_out; i++) {
            const char *name = zcl_cluster(p->cluster[i]);
            printf("%s 0x%04x%s%s", i == p->n_in ? "; uses:" : "", p->cluster[i], *name ? " " : "", name);
        }
        printf("\n");
    }
}

// ---------------------------------------------------------------- one question from the console at a time

#define OLD 16
#define OLD_MS 4000                 // so late an answer may still come. The numbers begin again after 256 questions, which take longer
static struct {
    atomic_bool waiting;            // whoever sets it to false fills, or drops, the rest
    uint16_t addr, cluster;
    uint8_t command;                // of the answer: 0x01 attributes read, 0x0B default response
    int tsn;                        // the number of the question, -1 = not told yet
    int64_t asked, answered;        // us
    bool acked;
    uint8_t body[128];
    size_t n;
    struct { int tsn; int64_t until; } old[OLD];    // questions that were given up: their late answers don't count for the next
    unsigned n_old, round;
    SemaphoreHandle_t done;
} q;

static void confirmed(ezb_af_user_cnf_t *c, void *arg) {
    if ((uintptr_t)arg != q.round) return;     // of one that was given up
    q.tsn = c->tsn;
    if (!c->status) q.acked = true;
}

static void *confirm_arg(void) { return (void *)(uintptr_t)q.round; }

static void expect(uint16_t addr, uint16_t cluster, uint8_t command) {     // under the lock, before the question goes out
    if (!q.done) q.done = xSemaphoreCreateBinary();
    xSemaphoreTake(q.done, 0);
    q.addr = addr;
    q.cluster = cluster;
    q.command = command;
    q.round++;
    q.tsn = -1;
    q.acked = false;
    q.n = 0;
    q.asked = esp_timer_get_time();
    q.waiting = true;
}

static bool answered(uint32_t wait_ms) {        // without the lock
    if (xSemaphoreTake(q.done, pdMS_TO_TICKS(wait_ms)) == pdTRUE) return true;
    if (!atomic_exchange(&q.waiting, false)) { xSemaphoreTake(q.done, portMAX_DELAY); return true; }     // it came in this moment
    int i = q.n_old++ % OLD;
    q.old[i].tsn = q.tsn;
    q.old[i].until = ms() + OLD_MS;
    return false;
}

static bool given_up(uint8_t tsn) { for (int i = 0; i < OLD; i++) if (q.old[i].tsn == tsn && ms() < q.old[i].until) return true; return false; }

// ---------------------------------------------------------------- what comes in

static void on_name(uint16_t attr, uint8_t status, uint8_t type, const char *text, void *arg) {
    dev_t_ *d = arg;
    char *to = attr == EZB_ZCL_ATTR_BASIC_MANUFACTURER_NAME_ID ? d->maker : attr == EZB_ZCL_ATTR_BASIC_MODEL_IDENTIFIER_ID ? d->model : NULL;
    if (!to || status || type != EZB_ZCL_ATTR_TYPE_STRING) return;
    size_t n = strlen(text);        // in quotes
    if (n >= 2) snprintf(to, sizeof d->maker, "%.*s", (int)(n - 2), text + 1);
}

static void on_report(uint16_t attr, uint8_t status, uint8_t type, const char *text, void *arg) {
    const ezb_zcl_cmd_hdr_t *h = arg;
    printf("zb: 0x%04x endpoint %d reports cluster 0x%04x %s, attribute 0x%04x = %s\n", h->src_addr.u.short_addr, h->src_ep, h->cluster_id, zcl_cluster(h->cluster_id), attr, text);
}

// Every ZCL frame, before the stack looks at it. So answers are seen whatever clusters our own endpoint has
static bool on_frame(const ezb_zcl_raw_frame_t *f) {
    const ezb_zcl_cmd_hdr_t *h = f->header;
    if (h->src_addr.addr_mode != EZB_ADDR_MODE_SHORT) return false;
    uint16_t from = h->src_addr.u.short_addr;
    dev_t_ *d = find(from);
    if (d) { d->heard = ms(); d->rssi = h->rssi; }
    if (EZB_ZCL_CMD_FC_GET_FRAME_TYPE(h->fc) != 0 || EZB_ZCL_CMD_FC_IS_MANUF_SPEC(h->fc)) return false;      // only ZCL's general commands
    size_t n = f->payload ? f->payload_length : 0;
    if (h->cmd_id == 0x01 && h->cluster_id == EZB_ZCL_CLUSTER_ID_BASIC && d && !d->complete) {
        zcl_attrs(f->payload, n, false, on_name, d);
        if (d->maker[0] || d->model[0]) {
            d->complete = true;
            d->ask_at = 0;
            printf("zb: 0x%04x is \"%s\" \"%s\", %d endpoints\n", from, d->maker, d->model, d->n_ep);
        }
    }
    if (h->cmd_id == 0x0A) zcl_attrs(f->payload, n, true, on_report, (void *)h);
    if (h->cmd_id == q.command && from == q.addr && h->cluster_id == q.cluster && (q.tsn < 0 ? !given_up(h->tsn) : q.tsn == h->tsn) && atomic_exchange(&q.waiting, false)) {
        q.answered = esp_timer_get_time();
        q.n = n < sizeof q.body ? n : sizeof q.body;
        memcpy(q.body, f->payload, q.n);
        xSemaphoreGive(q.done);
    }
    return false;
}

static void on_action(ezb_zcl_core_action_callback_id_t id, void *message) {
    if (id != EZB_ZCL_CORE_SET_ATTR_VALUE_CB_ID) return;
    ezb_zcl_set_attr_value_message_t *m = message;
    if (m->info.cluster_id == EZB_ZCL_CLUSTER_ID_ON_OFF && m->in.attribute.data.value)
        printf("zb: somebody switched this device %s\n", *(uint8_t *)m->in.attribute.data.value ? "on" : "off");
}

// ---------------------------------------------------------------- the network

static uint8_t again;               // commissioning mode that failed and is tried once more
static int64_t again_at;
static int tries;

static void retry(uint8_t mode, int after_ms) {
    if (++tries > 20) { printf("zb: given up after 20 tries\n"); return; }
    again = mode;
    again_at = ms() + after_ms;
}

static void print_network(const char *what) {
    ezb_extpanid_t x;
    ezb_nwk_get_extended_panid(&x);
    printf("zb: %s: %s, channel %d, PAN 0x%04x (%016llx), own address 0x%04x\n", what, role_names[role], ezb_nwk_get_current_channel(), ezb_nwk_get_panid(), x.u64, ezb_nwk_get_short_address());
}

static void begin_wish(void) {
    tries = 0;
    if (wish == FORM) { printf("zb: looking for a quiet channel and a free network number\n"); ezb_bdb_start_top_level_commissioning(EZB_BDB_MODE_NETWORK_FORMATION); }
    if (wish == JOIN) { printf("zb: looking for an open network\n"); ezb_bdb_start_top_level_commissioning(EZB_BDB_MODE_NETWORK_STEERING); }
    if (wish == NOTHING) printf("zb: no network yet: \"zb form\", \"zb router\" or \"zb end\"\n");
}

static void on_start(ezb_bdb_comm_status_t s) {
    if (s != EZB_BDB_STATUS_SUCCESS) {
        printf("zb: the network isn't back yet (status 0x%02x), again in 5 s\n", s);
        retry(EZB_BDB_MODE_INITIALIZATION, 5000);
    } else if (ezb_bdb_is_factory_new()) begin_wish();
    else { tries = 0; print_network("the network is back"); from_neighbors(); }
}

static bool on_signal(const ezb_app_signal_t *signal) {
    ezb_app_signal_type_t type = ezb_app_signal_get_type(signal);
    const void *p = ezb_app_signal_get_params(signal);
    uint8_t status = p ? *(const uint8_t *)p : 0;           // of the BDB signals, and the seconds of PERMIT_JOIN
    switch (type) {
    case EZB_ZDO_SIGNAL_SKIP_STARTUP: ezb_bdb_start_top_level_commissioning(EZB_BDB_MODE_INITIALIZATION); break;
    case EZB_BDB_SIGNAL_DEVICE_FIRST_START:
    case EZB_BDB_SIGNAL_DEVICE_REBOOT: on_start(status); break;
    case EZB_BDB_SIGNAL_FORMATION:
        if (status == EZB_BDB_STATUS_SUCCESS) print_network("network formed");
        else { printf("zb: no network formed (status 0x%02x)\n", status); retry(EZB_BDB_MODE_NETWORK_FORMATION, 2000); }
        break;
    case EZB_BDB_SIGNAL_STEERING:
        if (role == EZB_NWK_DEVICE_TYPE_COORDINATOR) break;
        if (status == EZB_BDB_STATUS_SUCCESS) { print_network("joined"); from_neighbors(); }
        else { printf("zb: no open network found or joined (status 0x%02x)\n", status); retry(EZB_BDB_MODE_NETWORK_STEERING, 3000); }
        break;
    case EZB_ZDO_SIGNAL_DEVICE_ANNCE: {
        const ezb_zdo_signal_device_annce_params_t *a = p;
        printf("zb: device 0x%04x (%016llx) has joined, capability 0x%02x\n", a->short_addr, a->device_addr.u64, a->capability);
        dev_t_ *d = add(a->short_addr, a->device_addr.u64);
        if (d) { d->capability = a->capability; d->heard = ms(); ask_soon(d, 3000); }     // after the exchange of its key
        break;
    }
    case EZB_ZDO_SIGNAL_DEVICE_AUTHORIZED: {
        const ezb_zdo_signal_device_authorized_params_t *a = p;
        printf("zb: device 0x%04x: key %s (type %d, status %d)\n", a->short_addr, a->status ? "NOT exchanged" : "exchanged", a->type, a->status);
        break;
    }
    case EZB_ZDO_SIGNAL_LEAVE_INDICATION: {
        const ezb_zdo_signal_leave_indication_params_t *a = p;
        printf("zb: device 0x%04x has left\n", a->short_addr);
        dev_t_ *d = find(a->short_addr);
        if (d) { d->gone = true; d->ask_at = 0; }
        break;
    }
    case EZB_ZDO_SIGNAL_LEAVE: printf("zb: this device has left the network\n"); memset(devs, 0, sizeof devs); wish = NOTHING; break;
    case EZB_NWK_SIGNAL_PERMIT_JOIN_STATUS:
        open_s = status;
        if (status) printf("zb: open for %d s\n", status); else printf("zb: closed, nobody can join\n");
        break;
    case EZB_ZDO_SIGNAL_DEVICE_UPDATE: break;       // said by ANNCE, AUTHORIZED and LEAVE_INDICATION
    default: printf("zb: signal %s (0x%04x)\n", ezb_app_signal_to_string(type), type); break;
    }
    return true;
}

static atomic_bool ticking;

static void tick(void *arg) {       // in the stack's task
    int64_t now = ms();
    ticking = false;
    if (again && now >= again_at) { uint8_t m = again; again = 0; ezb_bdb_start_top_level_commissioning(m); }
    for (int i = 0; i < DEVICES; i++) {
        dev_t_ *d = &devs[i];
        if (!d->used || !d->ask_at || now < d->ask_at) continue;
        d->ask_at = ++d->tries < 4 ? now + 10000 : 0;
        ask(d);
    }
}

void zb_queue_ours(void);        // zb_queue.c

static void every_second(void *arg) {
    if (state == RUNNING && !zb_radio_waits && !atomic_exchange(&ticking, true) && esp_zigbee_task_queue_post(tick, NULL) != ESP_OK) ticking = false;
}

// ---------------------------------------------------------------- start and stop

static ezb_err_t our_device(void) {
    ezb_af_device_desc_t dev = ezb_af_create_device_desc();
    ezb_af_ep_desc_t ep;
    if (role == EZB_NWK_DEVICE_TYPE_COORDINATOR) {
        ezb_zha_custom_gateway_config_t c = EZB_ZHA_CUSTOM_GATEWAY_CONFIG();
        ep = ezb_zha_create_custom_gateway(OUR_EP, &c);
        ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_on_off_create_cluster_desc(NULL, EZB_ZCL_CLUSTER_SERVER));
    } else {
        ezb_zha_on_off_light_config_t c = EZB_ZHA_ON_OFF_LIGHT_CONFIG();        // what every other gateway shows as something to switch
        ep = ezb_zha_create_on_off_light(OUR_EP, &c);
    }
    ezb_zcl_cluster_desc_t basic = ezb_af_endpoint_get_cluster_desc(ep, EZB_ZCL_CLUSTER_ID_BASIC, EZB_ZCL_CLUSTER_SERVER);
    ezb_zcl_basic_cluster_desc_add_attr(basic, EZB_ZCL_ATTR_BASIC_MANUFACTURER_NAME_ID, (void *)"\x05" "SegAP");
    ezb_zcl_basic_cluster_desc_add_attr(basic, EZB_ZCL_ATTR_BASIC_MODEL_IDENTIFIER_ID, (void *)"\x0a" "dev_zigbee");
    ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_basic_create_cluster_desc(NULL, EZB_ZCL_CLUSTER_CLIENT));      // we ask others with these two
    ezb_af_endpoint_add_cluster_desc(ep, ezb_zcl_on_off_create_cluster_desc(NULL, EZB_ZCL_CLUSTER_CLIENT));
    ezb_err_t e = ezb_af_device_add_endpoint_desc(dev, ep);
    return e == EZB_ERR_NONE ? ezb_af_device_desc_register(dev) : e;
}

static void stack(void *arg) {
    esp_zigbee_config_t c = {
        .device_config = { .device_type = role, .install_code_policy = false },
        .platform_config = { .storage_partition_name = "nvs", .radio_config = { .radio_mode = ESP_ZIGBEE_RADIO_MODE_UART_RCP, .radio_uart_config = {
            .port = SEGAP_LANE_UART, .rx_pin = -1, .tx_pin = -1,        // the lane's device stands in front of this UART
            .uart_config = { .baud_rate = 460800, .data_bits = UART_DATA_8_BITS, .parity = UART_PARITY_DISABLE, .stop_bits = UART_STOP_BITS_1,
                .flow_ctrl = UART_HW_FLOWCTRL_DISABLE, .source_clk = UART_SCLK_DEFAULT } } } },
    };
    if (role == EZB_NWK_DEVICE_TYPE_END_DEVICE) {
        c.device_config.zed_config.ed_timeout = EZB_NWK_ED_TIMEOUT_64MIN;
        c.device_config.zed_config.keep_alive = 3000;
    } else c.device_config.zczr_config.max_children = 10;
    zb_radio_task(xTaskGetCurrentTaskHandle());
    int64_t t = ms();
    size_t internal = heap_caps_get_free_size(INTERNAL), psram = heap_caps_get_free_size(MALLOC_CAP_SPIRAM);
    zb_queue_ours();
    esp_err_t e = esp_zigbee_init(&c);
    if (e == ESP_OK) {
        ezb_aps_secur_enable_distributed_security(false);
        ezb_err_t x = ezb_bdb_set_primary_channel_set(channels);
        if (x == EZB_ERR_NONE) x = ezb_bdb_set_secondary_channel_set(channels);
        if (x == EZB_ERR_NONE) x = ezb_app_signal_add_handler(on_signal);
        if (x == EZB_ERR_NONE) x = our_device();
        ezb_zcl_core_action_handler_register(on_action);
        ezb_zcl_raw_command_handler_register(on_frame);
        e = x == EZB_ERR_NONE ? esp_zigbee_start(false) : esp_zigbee_err_to_esp(x);
    }
    if (e == ESP_OK) {
        started_at = ms();
        state = RUNNING;
        printf("zb: the stack runs as %s after %lld ms, memory taken: %d internal, %d PSRAM\n", role_names[role], ms() - t,
            (int)(internal - heap_caps_get_free_size(INTERNAL)), (int)(psram - heap_caps_get_free_size(MALLOC_CAP_SPIRAM)));
        e = esp_zigbee_launch_mainloop();
        ezb_app_signal_remove_handler(on_signal);
    } else printf("zb: the stack doesn't start: %s\n", esp_err_to_name(e));
    esp_zigbee_deinit();
    zb_radio_task(NULL);
    stack_left = uxTaskGetStackHighWaterMark(NULL);
    memset(devs, 0, sizeof devs);
    again = 0;
    printf("zb: the stack has ended (%s), %lu of %d bytes of its stack were never used\n", esp_err_to_name(e), (unsigned long)stack_left, STACK);
    stack_task = NULL;
    state = STOPPED;
    vTaskDeleteWithCaps(NULL);
}

#define OWN "dev_zigbee"            // our own NVS namespace: only the last role. The library's is "zigbee"

static int stored_role(void) {
    nvs_handle_t h;
    uint8_t r = 255;
    if (nvs_open(OWN, NVS_READONLY, &h) == ESP_OK) { nvs_get_u8(h, "role", &r); nvs_close(h); }
    return r < 3 ? r : -1;
}

static void store_role(int r) {
    nvs_handle_t h;
    if (nvs_open(OWN, NVS_READWRITE, &h) != ESP_OK) return;
    nvs_set_u8(h, "role", r);
    nvs_commit(h);
    nvs_close(h);
}

static void erase(const char *space) {
    nvs_handle_t h;
    if (nvs_open(space, NVS_READWRITE, &h) != ESP_OK) return;
    nvs_erase_all(h);
    nvs_commit(h);
    nvs_close(h);
}

static bool stop(void) {
    if (state == STOPPED) return true;
    if (!take()) return false;
    state = STOPPING;
    esp_err_t e = esp_zigbee_stop();
    leave();
    if (e != ESP_OK) { state = RUNNING; printf("zb: %s\n", esp_err_to_name(e)); return false; }
    for (int i = 0; i < 100 && state != STOPPED; i++) vTaskDelay(pdMS_TO_TICKS(100));
    if (state != STOPPED) printf("zb: the stack didn't end within 10 s\n");
    return state == STOPPED;
}

static void start(ezb_nwk_device_type_t r, wish_t w) {
    if (zb_radio_broken) { printf("zb: broken: %s. Type \"restart\"\n", zb_radio_broken); return; }
    if (state == RUNNING && role != r && !stop()) return;
    if (state == STARTING || state == STOPPING) { printf("zb: it is still starting or stopping\n"); return; }
    if (state == RUNNING) {         // the same role: only the network may be missing
        if (!take()) return;
        wish = w;
        if (ezb_bdb_dev_joined()) print_network("there is a network already (\"zb leave\" ends it)");
        else {
            ezb_bdb_set_primary_channel_set(channels);
            ezb_bdb_set_secondary_channel_set(channels);
            begin_wish();
        }
        leave();
        return;
    }
    segap_why_t why = { "" };
    int old = stored_role();
    if (old >= 0 && old != (int)r) { printf("zb: it was a %s before: that network is forgotten\n", role_names[old]); erase("zigbee"); }
    store_role(r);
    if (zb_radio_start(&why) != ESP_OK) { printf("zb: not started: %s\n", why.text); return; }
    role = r;
    wish = w;
    state = STARTING;
    static esp_timer_handle_t timer;
    if (!timer && esp_timer_create(&(esp_timer_create_args_t){ .callback = every_second, .name = "zb" }, &timer) == ESP_OK) esp_timer_start_periodic(timer, 1000000);
    if (xTaskCreateWithCaps(stack, "zigbee", STACK, NULL, 5, &stack_task, INTERNAL) != pdPASS) { state = STOPPED; printf("zb: no memory for its task\n"); }
}

// ---------------------------------------------------------------- commands

static void info(void) {
    static const char *const names[] = { "stopped", "starting", "running", "stopping" };
    printf("zb: stack %s%s%s, role %s\n", names[state], zb_radio_waits ? ", WAITS FOR THE RADIO" : "", zb_radio_broken ? ", BROKEN" : "", state == STOPPED ? "-" : role_names[role]);
    if (state == RUNNING && !zb_radio_broken && take()) {
        ezb_extaddr_t x;
        ezb_nwk_get_extended_address(&x);
        int8_t power = 0;
        ezb_nwk_get_tx_power(&power);
        int n = 0;
        for (int i = 0; i < DEVICES; i++) n += devs[i].used && !devs[i].gone;
        if (ezb_bdb_dev_joined()) print_network("network"); else printf("zb: in no network\n");
        printf("zb: own long address %016llx, sends with %d dBm, %s, %d devices, runs for %lld s, %lu bytes of its stack never used\n", x.u64, power, open_s ? "open" : "closed", n,
            (ms() - started_at) / 1000, (unsigned long)uxTaskGetStackHighWaterMark(stack_task));
        leave();
    }
    nvs_handle_t h;
    size_t used = 0;
    nvs_stats_t s = { 0 };
    if (nvs_open("zigbee", NVS_READONLY, &h) == ESP_OK) { nvs_get_used_entry_count(h, &used); nvs_close(h); }
    nvs_get_stats(NULL, &s);
    printf("memory: internal %u free, %u lowest, %u largest; PSRAM %u free. NVS: Zigbee uses %u entries of 32 bytes, %u of %u are free\n", heap_caps_get_free_size(INTERNAL),
        heap_caps_get_minimum_free_size(INTERNAL), heap_caps_get_largest_free_block(INTERNAL), heap_caps_get_free_size(MALLOC_CAP_SPIRAM), used, s.available_entries, s.total_entries);
}

static void list(void) {
    if (!take()) return;
    from_neighbors();
    int n = 0;
    for (int i = 0; i < DEVICES; i++) if (devs[i].used) { print_device(&devs[i]); n++; }
    leave();
    printf("zb: %d devices\n", n);
}

// The endpoint to talk to: the one given, else the first that has the cluster. 0 = none, and said so
static uint8_t endpoint(uint16_t addr, const char *given, uint16_t cluster) {
    if (given) return atoi(given);
    uint8_t id = 0;
    for (int i = 0; i < 2 && !id; i++) {
        if (!take()) return 0;
        dev_t_ *d = find(addr);
        bool asked = d && !d->complete && d->ask_at;
        if (d) { const ep_t *e = ep_with(d, cluster); if (e) id = e->id; }
        if (!id && !i && !asked && (d || (d = add(addr, 0)))) ask_soon(d, 0);
        leave();
        for (int k = 0; !id && !i && k < 50; k++) {       // up to 5 s for its answers
            vTaskDelay(pdMS_TO_TICKS(100));
            if (!take()) return 0;
            d = find(addr);
            const ep_t *e = d ? ep_with(d, cluster) : NULL;
            if (e) id = e->id;
            leave();
        }
    }
    if (!id) printf("zb: 0x%04x hasn't said which endpoint has cluster 0x%04x: give the endpoint\n", addr, cluster);
    return id;
}

static void switch_it(const char *what, uint16_t addr, const char *ep_text) {
    uint8_t ep = endpoint(addr, ep_text, EZB_ZCL_CLUSTER_ID_ON_OFF);
    if (!ep || !take()) return;
    ezb_zcl_on_off_cmd_t c = { .cmd_ctrl = { .dst_addr = EZB_ADDRESS_SHORT(addr), .dst_ep = ep, .src_ep = OUR_EP } };
    expect(addr, EZB_ZCL_CLUSTER_ID_ON_OFF, 0x0B);
    c.cmd_ctrl.cnf_ctx = (ezb_zcl_cmd_cnf_ctx_t){ confirmed, confirm_arg() };
    ezb_err_t e = !strcmp(what, "on") ? ezb_zcl_on_off_on_cmd_req(&c) : !strcmp(what, "off") ? ezb_zcl_on_off_off_cmd_req(&c) : ezb_zcl_on_off_toggle_cmd_req(&c);
    leave();
    if (e != EZB_ERR_NONE) { q.waiting = false; printf("zb: not sent, error 0x%x\n", e); return; }
    if (!answered(ANSWER_MS)) printf("zb: no answer from 0x%04x, %s\n", addr, q.acked ? "but it has acknowledged the command" : "nor an acknowledgement");
    else printf("zb: 0x%04x %s: %s (status 0x%02x) after %.1f ms\n", addr, what, q.n > 1 ? zcl_status(q.body[1]) : "?", q.n > 1 ? q.body[1] : 0xFF, (q.answered - q.asked) / 1000.0);
}

static void on_value(uint16_t attr, uint8_t status, uint8_t type, const char *text, void *arg) {
    if (status) printf("zb: attribute 0x%04x: %s (status 0x%02x)\n", attr, zcl_status(status), status);
    else printf("zb: attribute 0x%04x, type 0x%02x = %s\n", attr, type, text);
}

static void read_it(uint16_t addr, uint8_t ep, uint16_t cluster, uint16_t attr) {
    if (!take()) return;
    expect(addr, cluster, 0x01);
    ezb_err_t e = read_attrs(addr, ep, cluster, &attr, 1, true);
    leave();
    if (e != EZB_ERR_NONE) { q.waiting = false; printf("zb: not sent, error 0x%x\n", e); return; }
    if (!answered(ANSWER_MS)) { printf("zb: no answer, %s\n", q.acked ? "but the question was acknowledged" : "nor an acknowledgement"); return; }
    printf("zb: answer after %.1f ms\n", (q.answered - q.asked) / 1000.0);
    if (!zcl_attrs(q.body, q.n, false, on_value, NULL)) printf("zb: the answer isn't complete or of a type not known here\n");
}

static int by_size(const void *a, const void *b) { uint32_t x = *(const uint32_t *)a, y = *(const uint32_t *)b; return x < y ? -1 : x > y; }

// n times the ZCL version of its basic cluster: a question with an acknowledgement and an answer, as real commands have them
static void ping(uint16_t addr, int n, const char *ep_text) {
    if (n < 1 || n > 10000) { printf("zb: 1 to 10000 times\n"); return; }
    uint8_t ep = endpoint(addr, ep_text, EZB_ZCL_CLUSTER_ID_BASIC);
    if (!ep) return;
    uint32_t *t = heap_caps_malloc(n * sizeof *t, MALLOC_CAP_SPIRAM);
    if (!t) return;
    int sent = 0, back = 0, acked = 0, refused = 0;
    uint64_t sum = 0;
    int64_t begun = ms();
    uint16_t version = EZB_ZCL_ATTR_BASIC_ZCL_VERSION_ID;
    while (sent < n && !zb_key_pressed()) {
        if (!take()) break;
        expect(addr, EZB_ZCL_CLUSTER_ID_BASIC, 0x01);
        ezb_err_t e = read_attrs(addr, ep, EZB_ZCL_CLUSTER_ID_BASIC, &version, 1, true);
        leave();
        sent++;
        if (e != EZB_ERR_NONE) { q.waiting = false; refused++; vTaskDelay(pdMS_TO_TICKS(100)); }
        else if (answered(ANSWER_MS)) { t[back++] = q.answered - q.asked; sum += q.answered - q.asked; }
        vTaskDelay(pdMS_TO_TICKS(10));         // the acknowledgement may come after the answer
        acked += q.acked;
        if (sent % 100 == 0) printf("zb: %d sent, %d answered\n", sent, back);
    }
    qsort(t, back, sizeof *t, by_size);
    printf("zb: ping 0x%04x endpoint %d: %d sent, %d answered, %d acknowledged, %d not taken by the stack, in %lld s\n", addr, ep, sent, back, acked, refused, (ms() - begun) / 1000);
    if (back) printf("zb: ping min %.1f avg %.1f max %.1f ms; half within %.1f, 99 of 100 within %.1f ms\n", t[0] / 1000.0, sum / 1000.0 / back, t[back - 1] / 1000.0, t[back / 2] / 1000.0,
        t[(back - 1) * 99 / 100] / 1000.0);
    free(t);
}

static void open_for(int s) {
    if (s < 0 || s > 254) { printf("zb: 0 to 254 s\n"); return; }
    if (!take()) return;
    ezb_err_t e = !ezb_bdb_dev_joined() ? EZB_ERR_INV_STATE : s ? ezb_bdb_open_network(s) : ezb_bdb_close_network();
    leave();
    if (e != EZB_ERR_NONE) printf("zb: %s\n", e == EZB_ERR_INV_STATE ? "there is no network" : "the stack refused it");
}

static void leave_network(void) {
    if (!take()) return;
    if (ezb_bdb_dev_joined()) ezb_bdb_reset_via_local_action(); else printf("zb: in no network\n");
    leave();
}

static void ask_again(uint16_t addr) {
    if (!take()) return;
    dev_t_ *d = add(addr, 0);
    if (d) ask_soon(d, 0);
    leave();
    if (d) printf("zb: asked, \"zb list\" in a few seconds\n");
}

static uint16_t number(const char *s) { return strtoul(s, NULL, 0); }

void zb_command(int n, char **w) {
    const char *c = n > 1 ? w[1] : "";
    if (!strcmp(c, "form") && n <= 3) {
        int ch = n > 2 ? atoi(w[2]) : 0;
        if (n > 2 && (ch < 11 || ch > 26)) { printf("zb: channel 11 to 26\n"); return; }
        channels = ch ? 1u << ch : ALL_CHANNELS;
        start(EZB_NWK_DEVICE_TYPE_COORDINATOR, FORM);
    } else if (!strcmp(c, "router") || !strcmp(c, "end")) {
        channels = ALL_CHANNELS;
        start(*c == 'r' ? EZB_NWK_DEVICE_TYPE_ROUTER : EZB_NWK_DEVICE_TYPE_END_DEVICE, JOIN);
    } else if (!strcmp(c, "start")) {
        int r = stored_role();
        if (r < 0) printf("zb: it had no role yet: \"zb form\", \"zb router\" or \"zb end\"\n");
        else if (state == RUNNING) printf("zb: the stack is running\n");
        else start(r, NOTHING);
    } else if (!strcmp(c, "stop")) { if (state == STOPPED) printf("zb: the stack isn't running\n"); else stop(); }
    else if (!strcmp(c, "erase")) {
        if (state != STOPPED) { printf("zb: \"zb stop\" first\n"); return; }
        erase("zigbee");
        erase(OWN);
        printf("zb: role and network are forgotten\n");
    } else if (!strcmp(c, "open") && n == 3) open_for(atoi(w[2]));
    else if (!strcmp(c, "list")) list();
    else if (!strcmp(c, "ask") && n == 3) ask_again(number(w[2]));
    else if ((!strcmp(c, "on") || !strcmp(c, "off") || !strcmp(c, "toggle")) && n >= 3) switch_it(c, number(w[2]), n > 3 ? w[3] : NULL);
    else if (!strcmp(c, "read") && n == 6) read_it(number(w[2]), atoi(w[3]), number(w[4]), number(w[5]));
    else if (!strcmp(c, "ping") && n >= 4) ping(number(w[2]), atoi(w[3]), n > 4 ? w[4] : NULL);
    else if (!strcmp(c, "leave")) leave_network();
    else if (!strcmp(c, "info")) info();
    else printf("see \"help\"\n");
}
