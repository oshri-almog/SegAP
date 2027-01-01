// The USB driver (usb_dev.c) against a model of the USB library and of a HaLow board: plugging, unplugging, hanging requests,
// failed transfers, port cycles, and random mixtures. The model aborts where the library would (closing with transfers under
// way, switching the port on before everything is freed), and checks both data toggles.
// S=components/segap_usb/src; F=test/fake_usb; U=apps/segap/managed_components/espressif__usb/include
// gcc -g -fsanitize=address,undefined -Wall -Wextra -Wno-unused-parameter -I $F -I $U -I $S -I <cJSON> test/test_usb_dev.c
//     $S/ncm.c $S/port_cycle.c $S/board_rules.c $S/console_parse.c <cJSON>/cJSON.c -lm
#include <assert.h>
#include <sanitizer/lsan_interface.h>
#include <sys/wait.h>
#include <unistd.h>
#include "usb_dev.c"

// ---------------------------------------------------------------- the board and the library

typedef struct { usb_transfer_t t; bool flying; usb_transfer_status_t end; bool ctrl; } ftrans_t;
typedef struct { bool open; uint8_t addr, itf; bool halted; bool host_fresh, dev_fresh; ftrans_t *q[8]; int n; int errors; bool stall; } fep_t;

static struct {
    uint32_t now, end_at;
    void (*script)(void);       // every ms
    bool plugged, power, enumerated, listed, gone, gone_told, opened, freed_wait;
    int fail_enum, enumerations;
    uint32_t enum_at;
    uint16_t pid;
    uint8_t cfg[160]; size_t cfg_n;
    uint8_t address, alt, cfg_claimed;
    fep_t ep[8];
    ftrans_t *ctrl;             // under way; one at a time
    uint32_t ctrl_at;
    int hang_req;               // this bRequest never ends (once per value set), -1 = none
    bool hang_all;
    int line_requests, allocated, offs, ons;
    uint32_t off_at, pauses[32];
    uint32_t gone_at, late;     // the transfers of a device that is gone come back that much later than the news
    char con_out[8192]; size_t con_n;
    uint8_t in[8][4096]; size_t in_n[8];
    int in_queue[8];
    int net_frames_out;
} m;

static int attached, detached, net_state = -1, frames_in, nif_state = -1;
static size_t printed; static uint32_t last_id; static char net_error[100];
static usb_frame_t *txq[64]; static int txn;

uint32_t fake_now(void) { return m.now; }
static uint8_t rc32_cfg[] = { 9,2,0,0,4,1,0,0x80,250, 8,0x0B,0,2,2,2,0,0, 9,4,0,0,1,2,2,0,0, 5,0x24,0,0x20,1, 7,5,0x81,3,8,0,1,
    9,4,1,0,2,0x0A,0,0,0, 7,5,2,2,64,0,0, 7,5,0x82,2,64,0,0,
    8,0x0B,2,2,2,0x0D,0,0, 9,4,2,0,1,2,0x0D,0,0, 13,0x24,0x0F,6,0,0,0,0,0xEA,5,0,0,0, 7,5,0x83,3,64,0,50,
    9,4,3,0,0,0x0A,0,1,0, 9,4,3,1,2,0x0A,0,1,0, 7,5,0x84,2,64,0,0, 7,5,4,2,64,0,0 };
static uint8_t jtag_cfg[] = { 9,2,0,0,2,1,0,0x80,250, 9,4,0,0,1,2,2,0,0, 7,5,0x82,3,64,0,1, 9,4,1,0,2,0x0A,0,0,0, 7,5,1,2,64,0,0, 7,5,0x81,2,64,0,0 };

static fep_t *ep_of(uint8_t a) { for (int i = 0; i < 8; i++) if (m.ep[i].open && m.ep[i].addr == a) return &m.ep[i]; return NULL; }

static void vanish(void) {      // unplugged or port off
    if (m.enumerated && !m.gone) { m.gone = true; m.gone_at = m.now; }
    m.enum_at = 0;
}
static void plug(uint16_t pid) {
    m.plugged = true; m.pid = pid;
    if (m.power && !m.enumerated) m.enum_at = m.now + 600;
}
static void unplug(void) { m.plugged = false; vanish(); }
static void freed(void) {       // the library let go of the device
    bool all = m.enumerated;
    m.enumerated = m.listed = m.gone = m.gone_told = false;
    if (all) atomic_store(&all_free, true);
    if (m.plugged && m.power) m.enum_at = m.now + 600;
}

esp_err_t usb_host_install(const usb_host_config_t *c) { return ESP_OK; }
esp_err_t usb_host_client_register(const usb_host_client_config_t *c, usb_host_client_handle_t *h) { *h = (void *)&m; return ESP_OK; }
esp_err_t usb_host_client_unblock(usb_host_client_handle_t c) { return ESP_OK; }
esp_err_t usb_host_lib_handle_events(TickType_t t, uint32_t *f) { return ESP_OK; }
esp_err_t usb_host_lib_info(usb_host_lib_info_t *i) { i->num_devices = m.enumerated; return ESP_OK; }
esp_err_t usb_host_device_addr_list_fill(int n, uint8_t *l, int *k) { *k = m.listed; if (m.listed) l[0] = m.address; return ESP_OK; }
esp_err_t usb_host_lib_set_root_port_power(bool on) {
    if (on) {
        assert(!m.power);
        assert(!m.enumerated && "power on before the device was freed: the library aborts");
        assert(m.ons < 31); m.pauses[m.ons++] = m.now - m.off_at;
        m.power = true;
        if (m.plugged) m.enum_at = m.now + 600;
    } else if (m.power) {
        assert(m.enumerated && "power off without a device");
        m.power = false; m.offs++; m.off_at = m.now;
        vanish();
        if (!m.opened) freed();
    }
    return ESP_OK;
}
esp_err_t usb_host_device_open(usb_host_client_handle_t c, uint8_t a, usb_device_handle_t *h) {
    if (!m.listed || a != m.address) return ESP_ERR_NOT_FOUND;
    assert(!m.opened); m.opened = true; *h = (void *)&m; return ESP_OK;
}
esp_err_t usb_host_device_close(usb_host_client_handle_t c, usb_device_handle_t h) {
    assert(m.opened && !m.ctrl && "the library asserts here");
    if (m.cfg_claimed) return ESP_ERR_INVALID_STATE;
    m.opened = false;
    if (m.gone) freed();
    return ESP_OK;
}
static usb_device_desc_t dd;
static struct { uint8_t len, type; uint16_t s[12]; } sn;
esp_err_t usb_host_get_device_descriptor(usb_device_handle_t h, const usb_device_desc_t **d) { dd.idVendor = 0x303A; dd.idProduct = m.pid; *d = &dd; return ESP_OK; }
esp_err_t usb_host_get_active_config_descriptor(usb_device_handle_t h, const usb_config_desc_t **c) { *c = (const usb_config_desc_t *)m.cfg; return ESP_OK; }
esp_err_t usb_host_device_info(usb_device_handle_t h, usb_device_info_t *i) {
    memset(i, 0, sizeof *i); i->speed = USB_SPEED_FULL; sn.len = 26; sn.type = 3;
    for (int k = 0; k < 12; k++) sn.s[k] = "0E5EA1000001"[k];
    i->str_desc_serial_num = (const usb_str_desc_t *)&sn; return ESP_OK;
}
esp_err_t usb_host_interface_claim(usb_host_client_handle_t c, usb_device_handle_t h, uint8_t itf, uint8_t alt) {
    if (m.gone) return ESP_ERR_INVALID_STATE;
    assert(!(m.cfg_claimed & 1 << itf)); m.cfg_claimed |= 1 << itf;
    int now_itf = -1, now_alt = 0;
    for (size_t i = 0; i < m.cfg_n; i += m.cfg[i]) {
        const uint8_t *d = m.cfg + i;
        if (d[1] == 4) { now_itf = d[2]; now_alt = d[3]; }
        if (d[1] != 5 || now_itf != itf || now_alt != alt) continue;
        int k = 0; while (m.ep[k].open) k++;
        m.ep[k] = (fep_t){ .open = true, .addr = d[2], .itf = itf, .host_fresh = true, .dev_fresh = true };
    }
    return ESP_OK;
}
esp_err_t usb_host_interface_release(usb_host_client_handle_t c, usb_device_handle_t h, uint8_t itf) {
    for (int i = 0; i < 8; i++) if (m.ep[i].open && m.ep[i].itf == itf && m.ep[i].n) return ESP_ERR_INVALID_STATE;
    for (int i = 0; i < 8; i++) if (m.ep[i].itf == itf) m.ep[i].open = false;
    m.cfg_claimed &= ~(1 << itf); return ESP_OK;
}
esp_err_t usb_host_transfer_alloc(size_t n, int iso, usb_transfer_t **t) {
    ftrans_t *f = calloc(1, sizeof *f);
    memcpy(&f->t, &(usb_transfer_t){ .data_buffer = malloc(n), .data_buffer_size = n }, sizeof f->t);
    m.allocated++; *t = &f->t; return ESP_OK;
}
esp_err_t usb_host_transfer_free(usb_transfer_t *t) { ftrans_t *f = (ftrans_t *)t; assert(!f->flying); m.allocated--; free(t->data_buffer); free(f); return ESP_OK; }
esp_err_t usb_host_transfer_submit(usb_transfer_t *t) {
    ftrans_t *f = (ftrans_t *)t; fep_t *e = ep_of(t->bEndpointAddress);
    assert(e && !f->flying && m.opened);
    if (m.gone) return ESP_ERR_INVALID_STATE;
    if (t->bEndpointAddress & 0x80) assert(t->num_bytes % 64 == 0 || e->addr == 0x81);
    assert(t->num_bytes > 0 && (size_t)t->num_bytes <= t->data_buffer_size && e->n < 8);
    f->flying = true; f->end = USB_TRANSFER_STATUS_NO_DEVICE; e->q[e->n++] = f; return ESP_OK;
}
esp_err_t usb_host_transfer_submit_control(usb_host_client_handle_t c, usb_transfer_t *t) {
    ftrans_t *f = (ftrans_t *)t; const uint8_t *b = t->data_buffer;
    if (m.gone) return ESP_ERR_INVALID_STATE;
    assert(!m.ctrl && t->num_bytes >= 8 + (b[6] | b[7] << 8));
    f->flying = true; m.ctrl = f; m.ctrl_at = m.now; return ESP_OK;
}
esp_err_t usb_host_endpoint_halt(usb_device_handle_t h, uint8_t a) { fep_t *e = ep_of(a); if (!e) return ESP_ERR_NOT_FOUND; e->halted = true; return ESP_OK; }
esp_err_t usb_host_endpoint_flush(usb_device_handle_t h, uint8_t a) {
    fep_t *e = ep_of(a); if (!e) return ESP_ERR_NOT_FOUND; if (!e->halted) return ESP_ERR_INVALID_STATE;
    for (int i = 0; i < e->n; i++) e->q[i]->end = USB_TRANSFER_STATUS_CANCELED;
    e->errors = -1; return ESP_OK;          // they come back with the next events
}
esp_err_t usb_host_endpoint_reset_data_toggle(usb_device_handle_t h, uint8_t a) { fep_t *e = ep_of(a); if (!e || !e->halted) return ESP_ERR_INVALID_STATE; e->host_fresh = true; return ESP_OK; }
esp_err_t usb_host_endpoint_clear(usb_device_handle_t h, uint8_t a) {
    fep_t *e = ep_of(a); if (!e || !e->halted || m.gone) return ESP_ERR_INVALID_STATE;
    assert(e->host_fresh == e->dev_fresh && "the data toggles of both sides differ");
    e->halted = false; return ESP_OK;
}

// one transfer comes back
static void back(fep_t *e, int i, usb_transfer_status_t s, int n) {
    ftrans_t *f = e->q[i];
    memmove(&e->q[i], &e->q[i + 1], sizeof e->q[0] * (size_t)(--e->n - i));
    f->flying = false; f->t.status = s; f->t.actual_num_bytes = n;
    f->t.callback(&f->t);
}
static void flush(fep_t *e, usb_transfer_status_t first) { int n = e->n; for (int i = 0; i < n; i++) back(e, 0, i ? USB_TRANSFER_STATUS_CANCELED : first, 0); }

static void answer_control(void) {
    ftrans_t *f = m.ctrl; uint8_t *b = f->t.data_buffer; int n = 8 + (b[6] | b[7] << 8);
    usb_transfer_status_t s = USB_TRANSFER_STATUS_COMPLETED;
    if (m.gone) s = USB_TRANSFER_STATUS_NO_DEVICE;
    else if (m.hang_all || (m.hang_req >= 0 && b[1] == m.hang_req)) return;
    else if (b[0] == 0xA1 && b[1] == 0x80) {
        const uint8_t p[28] = { 28,0,1,0, 0x80,0x0C,0,0, 4,0,0,0,4,0,0,0, 0x80,0x0C,0,0, 4,0,0,0,4,0,6,0 };
        assert(m.alt == 0); memcpy(b + 8, p, 28);
    } else if (b[0] == 0x80 && b[1] == 6) {
        n = 8 + 26; b[8] = 26; b[9] = 3; for (int i = 0; i < 12; i++) { b[10 + 2 * i] = "0E5EA1000002"[i]; b[11 + 2 * i] = 0; }
    } else if (b[0] == 1 && b[1] == 0x0B) { m.alt = b[2]; }
    else if (b[0] == 2 && b[1] == 1) { fep_t *e = ep_of(b[4]); assert(e); e->dev_fresh = true; e->stall = false; }
    else if (b[0] == 0x21 && (b[1] == 0x20 || b[1] == 0x22)) { m.line_requests++; if (b[1] == 0x22) assert(b[2] == 3); }
    m.ctrl = NULL; f->flying = false; f->t.status = s; f->t.actual_num_bytes = s ? 0 : n;
    f->t.callback(&f->t);
}

static void count_out(void *a, const uint8_t *f, size_t n) { m.net_frames_out++; }
static void run_ep(fep_t *e) {
    if (m.gone && m.now - m.gone_at < m.late) return;
    if (m.gone) { e->halted = true; flush(e, USB_TRANSFER_STATUS_NO_DEVICE); return; }
    if (e->errors < 0) { e->errors = 0; int n = e->n; for (int i = 0; i < n; i++) back(e, 0, USB_TRANSFER_STATUS_CANCELED, 0); return; }
    if (e->halted || !e->n) return;
    if (e->errors || e->stall) {
        if (e->errors) e->errors--;
        e->halted = true; e->host_fresh = e->dev_fresh = false;
        flush(e, e->stall ? USB_TRANSFER_STATUS_STALL : USB_TRANSFER_STATUS_ERROR);
        return;
    }
    ftrans_t *f = e->q[0]; int k = e->addr & 7;
    if (!(e->addr & 0x80)) {
        int n = f->t.num_bytes; e->host_fresh = e->dev_fresh = false;
        if (e->itf == 1) { assert(m.con_n + (size_t)n < sizeof m.con_out); memcpy(m.con_out + m.con_n, f->t.data_buffer, (size_t)n); m.con_n += (size_t)n; }
        else { assert(m.alt == 1); assert(ncm_parse(f->t.data_buffer, (size_t)n, count_out, NULL) > 0); }
        back(e, 0, USB_TRANSFER_STATUS_COMPLETED, n);
    } else if (m.in_queue[k]) {
        if (e->itf == 3 && m.alt != 1) return;
        m.in_queue[k]--; e->host_fresh = e->dev_fresh = false;
        assert(m.in_n[k] <= (size_t)f->t.num_bytes);
        memcpy(f->t.data_buffer, m.in[k], m.in_n[k]); back(e, 0, USB_TRANSFER_STATUS_COMPLETED, (int)m.in_n[k]);
    }
}

static void model_ms(void) {
    m.now++;
    if (m.now >= m.end_at) { extern void finish(void); finish(); }
    if (m.script) m.script();
    if (m.enum_at && m.now >= m.enum_at && m.plugged && m.power && !m.enumerated) {
        m.enum_at = 0; m.enumerated = true; m.enumerations++; m.alt = 0; m.address++; if (!m.address) m.address = 1;
        const uint8_t *c = m.pid == 0x4071 ? rc32_cfg : jtag_cfg; m.cfg_n = m.pid == 0x4071 ? sizeof rc32_cfg : sizeof jtag_cfg;
        memcpy(m.cfg, c, m.cfg_n); m.cfg[2] = (uint8_t)m.cfg_n;
        if (m.fail_enum) { m.fail_enum--; return; }
        m.listed = true;
        usb_host_client_event_msg_t e = { .event = USB_HOST_CLIENT_EVENT_NEW_DEV, .new_dev.address = m.address };
        on_client(&e, NULL);
    }
    for (int i = 0; i < 8; i++) if (m.ep[i].open) run_ep(&m.ep[i]);
    if (m.ctrl && (m.gone ? m.now - m.gone_at >= m.late : m.now > m.ctrl_at)) answer_control();
    if (m.gone && !m.gone_told) {
        m.gone_told = true;
        if (!m.opened) { freed(); return; }
        usb_host_client_event_msg_t e = { .event = USB_HOST_CLIENT_EVENT_DEV_GONE, .dev_gone.dev_hdl = (void *)&m };
        on_client(&e, NULL);
    }
}
esp_err_t usb_host_client_handle_events(usb_host_client_handle_t c, TickType_t t) { for (TickType_t i = 0; i < (t > 10 ? 10 : t); i++) model_ms(); return ESP_OK; }

// ---------------------------------------------------------------- the other files of the component

void usb_nif_up(int i, const uint8_t mac[6]) { assert(i == 0 && mac[0] == 0x0E && mac[5] == 2); nif_state = 1; }
void usb_nif_down(int i) { assert(i >= 0); nif_state = 0; while (txn) free(txq[--txn]); }
usb_frame_t *usb_nif_take(int i) { if (!txn) return NULL; usb_frame_t *f = txq[0]; memmove(txq, txq + 1, sizeof txq[0] * (size_t)--txn); return f; }
void usb_nif_deliver(int i, const uint8_t *f, size_t n) { frames_in++; }
void usb_boards_wake(void) { }
void board_attached(uint32_t id, const usb_dev_info_t *in) { assert(!strcmp(in->serial, "0E5EA1000001") && in->kind == USB_IS_BOARD && in->console); attached++; last_id = id; if (in->net) usb_dev_net(id, 0); }
void board_detached(uint32_t id) { assert(id == last_id); detached++; net_state = 0; }
void board_net(uint32_t id, bool up, const char *e) { assert(id == last_id); net_state = up; snprintf(net_error, sizeof net_error, "%s", e ? e : ""); }
void board_printed(uint32_t id, const uint8_t *d, size_t n) { assert(id == last_id); printed += n; }
void board_console(uint32_t id, bool open) { (void)id; (void)open; }

static void send_frame(size_t n) { if (nif_state != 1 || txn == 64) return; usb_frame_t *f = calloc(1, sizeof *f + n); f->len = (uint16_t)n; txq[txn++] = f; }
static void give_in(uint8_t ep, const void *d, size_t n, int times) { memcpy(m.in[ep & 7], d, n); m.in_n[ep & 7] = n; m.in_queue[ep & 7] = times; }
static void give_block(int times) {
    static uint8_t b[3200], f[600]; ncm_tx_t t; ncm_params_t p = { .in_max = 3200, .out_max = 3200, .out_divisor = 4, .out_ndp_align = 4, .out_frames = 6 };
    assert(ncm_tx_init(&t, b, sizeof b, &p)); ncm_tx_add(&t, f, 600); ncm_tx_add(&t, f, 60);
    give_in(0x84, b, ncm_tx_finish(&t, 64, 3200), times);
}
static void say(const char *s) { size_t n = strlen(s); char *t = malloc(n + 1); memcpy(t, s, n + 1); usb_dev_say(last_id, t, n); }

// ---------------------------------------------------------------- scenarios

static void (*check)(void);
void finish(void) {
    if (check) check();
    // everything goes away: nothing may be left
    static bool ending;
    if (ending) {
        for (int s = 0; s < SLOTS; s++) assert(!devs[s].used);
        assert(!m.allocated && !m.ctrl && attached == detached && !txn);
        memset(devs, 0, sizeof devs);       // so that what only they still know counts as lost
        assert(!__lsan_do_recoverable_leak_check());
        _exit(0);
    }
    ending = true; check = NULL; m.script = NULL; unplug(); m.end_at = m.now + 3000;
}
static const char *running;
static void scenario(const char *name, uint32_t ms, void (*script)(void), void (*end)(void)) {
    running = name;
    fflush(stdout);
    pid_t p = fork();
    if (!p) {
        m.power = true; m.hang_req = -1; m.end_at = ms; m.script = script; check = end; client = (void *)&m;
        usb_task(NULL);
    }
    int st; waitpid(p, &st, 0);
    if (st) { printf("FAILED: %s\n", name); exit(1); }
}

static void s_normal(void) {
    if (m.now == 100) plug(0x4071);
    if (m.now == 2000) { assert(net_state == 1 && nif_state == 1 && attached == 1 && m.line_requests == 2); say("\nstatus\n"); give_in(0x82, "[1] log line\r\n", 14, 5); give_block(20); }
    if (m.now > 2000 && m.now < 2500 && m.now % 5 == 0) for (int i = 0; i < 3; i++) send_frame(14 + (m.now * 37 + (uint32_t)i * 211) % 1500);
}
static void e_normal(void) { assert(printed == 70 && frames_in == 40 && m.con_n == 8 && !memcmp(m.con_out, "\nstatus\n", 8) && m.net_frames_out == 297 && !m.offs && !usb_count.repairs); }

static void s_long(void) { static char t[6003]; if (m.now == 100) { plug(0x4071); memset(t, 'c', 6002); } if (m.now == 2000) { say(t); say("second"); } if (m.now == 5000) say("third"); }
static void e_long(void) { assert(m.con_n == 6007 && !memcmp(m.con_out + 6002, "third", 5)); }     // the second was refused: one at a time

static void s_jtag(void) {
    if (m.now == 100) plug(0x1001);
    if (m.now == 1000) say("status\n");
    if (m.now == 8000) { assert(attached == 1 && !m.line_requests && m.con_n == 7); unplug(); }
    if (m.now == 9000) plug(0x4071);        // the same board, started
}
static void e_jtag(void) { assert(attached == 2 && detached == 1 && net_state == 1 && !m.offs); }

static void s_enum(void) { if (m.now == 1) m.fail_enum = 3; if (m.now == 100) plug(0x4071); if (m.now == 3000) assert(!problem[0]); if (m.now == 4000) assert(strstr(problem, "doesn't answer")); }
static void e_enum(void) { assert(m.offs == 3 && m.ons == 3 && attached == 1 && net_state == 1 && !problem[0] && m.pauses[2] >= 2000 && m.pauses[0] < 1000); }

static void s_hang(void) { if (m.now == 1) m.hang_req = 0x80; if (m.now == 100) plug(0x4071); if (m.offs) m.hang_req = -1; }
static void e_hang(void) { assert(m.offs == 1 && attached == 2 && detached == 1 && net_state == 1); }

static void s_hang_unplug(void) { if (m.now == 1) { m.hang_all = true; m.late = 200; } if (m.now == 100) plug(0x4071); if (m.now == 2000) unplug(); }
static void e_hang_unplug(void) { assert(!m.offs && attached == 1 && detached == 1); }

static void s_error(void) {
    if (m.now == 100) plug(0x4071);
    if (m.now == 2000) { give_block(10); ep_of(0x84)->errors = 1; }
    if (m.now == 10000) ep_of(4)->errors = 1;
    if (m.now >= 9999 && m.now < 12000 && m.now % 10 == 0) send_frame(1000);
    if (m.now == 20000) { ep_of(0x82)->stall = true; }
    if (m.now == 22000) give_in(0x82, "x", 1, 3);
}
static void e_error(void) { assert(!m.offs && usb_count.repairs == 3 && frames_in == 20 && m.net_frames_out > 100 && printed == 3 && net_state == 1 && attached == 1); }

static void s_broken(void) { if (m.now == 100) plug(0x4071); fep_t *e = ep_of(0x84); if (e && !e->errors) e->errors = 1; }
static void e_broken(void) { assert(m.offs >= 3 && m.offs <= 12 && m.pauses[2] >= 2 * m.pauses[0]); }       // ever longer pauses, no crash

static void s_mute(void) { if (m.now == 100) plug(0x4071); if (m.now == 2000) say("a"); if (m.now > 1999 && m.now < 9000) { fep_t *e = ep_of(2); if (e) for (int i = 0; i < e->n; i++) if (e->addr == 2) e->open = true; } }

static void s_link(void) {
    static const uint8_t down[8] = { 0xA1, 0, 0, 0, 2, 0, 0, 0 }, up[8] = { 0xA1, 0, 1, 0, 2, 0, 0, 0 };
    if (m.now == 100) plug(0x4071);
    if (m.now == 2000) give_in(0x83, down, 8, 1);
    if (m.now == 2100) { assert(net_state == 0 && nif_state == 0); give_in(0x83, up, 8, 1); }
    if (m.now == 2200) { assert(net_state == 1 && nif_state == 1); usb_dev_net(last_id, -1); }
    if (m.now == 2400) { assert(nif_state == 0 && m.alt == 0); usb_dev_net(last_id, 0); }
    if (m.now == 2700) { assert(nif_state == 1 && m.alt == 1); usb_dev_net_restart(last_id); give_in(0x84, "garbage", 7, 1); }
    if (m.now == 4000) { usb_dev_net(last_id + 4, -1); usb_dev_say(last_id + 4, malloc(3), 3); }     // an id of no device
}
static void e_link(void) { assert(net_state == 1 && usb_count.rx_bad == 1 && !usb_count.repairs && !m.offs); }

static void s_random(void) {
    if (m.now > 60000) { m.hang_all = false; m.hang_req = -1; m.fail_enum = 0; if (!m.plugged) plug(0x4071); return; }   // then all is well again
    int r = rand() % 4000;
    if (r == 0) { m.late = (uint32_t)rand() % 2 * ((uint32_t)rand() % 300); unplug(); } else if (r <= 3 && !m.plugged) plug(rand() % 4 ? 0x4071 : 0x1001);
    else if (r == 4) m.hang_req = "\x0B\x80\x01\x06\x22\x43"[rand() % 6]; else if (r <= 6) m.hang_req = -1;
    else if (r == 7) m.hang_all = !m.hang_all && rand() % 2; else if (r <= 9) m.fail_enum = rand() % 3;
    else if (r <= 14) { fep_t *e = &m.ep[rand() % 8]; if (e->open && !e->errors) e->errors = 1; }
    else if (r == 15) { fep_t *e = &m.ep[rand() % 8]; if (e->open) e->stall = true; }
    else if (r <= 30) say("config set {}\n"); else if (r <= 40) give_block(rand() % 5); else if (r == 41) usb_dev_net(last_id, rand() % 3 - 1 > 0 ? -1 : 0);
    else if (r == 42) usb_dev_net_restart(last_id); else if (r <= 45) give_in(0x84, "NCMHxxxxxxxxxxxx", 16, 1); else if (r <= 400) send_frame(14 + (size_t)rand() % 1500);
    m.con_n = 0;
}
static void e_random(void) { assert(m.pid != 0x4071 || atomic_load(&ask[last_id % SLOTS].nif) != 0 || net_state == 1); }

int main(int argc, char **argv) {
    scenario("normal", 5000, s_normal, e_normal);
    scenario("long command", 8000, s_long, e_long);
    scenario("303a:1001, then the board", 12000, s_jtag, e_jtag);
    scenario("no answer at first", 60000, s_enum, e_enum);
    scenario("a request hangs", 30000, s_hang, e_hang);
    scenario("unplugged while a request hangs", 10000, s_hang_unplug, e_hang_unplug);
    scenario("single errors", 100000, s_error, e_error);
    scenario("always broken", 200000, s_broken, e_broken);
    scenario("console", 10000, s_mute, NULL);
    scenario("link", 5000, s_link, e_link);
    int seeds = argc > 1 ? atoi(argv[1]) : 300;
    for (int i = 1; i <= seeds; i++) { char n[32]; snprintf(n, sizeof n, "random %d", i); srand((unsigned)i); scenario(n, 200000, s_random, e_random); }
    printf("usb_dev: all scenarios passed (%d random ones)\n", seeds);
}
