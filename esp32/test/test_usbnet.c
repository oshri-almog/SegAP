// test/run.sh usbnet: the main port's network adapter: usbnet.c (included) and our copy of TinyUSB, with a played USB controller and a
// computer that does what Windows does.
#include <setjmp.h>
#include <stdarg.h>
#include <sys/wait.h>
#include <unistd.h>
#include "../../src/usbnet.c"
#include "device/dcd.h"

int64_t fake_us = 1000000;
int fake_heap = -1, USB_WRAP;
size_t fake_free = 150000;
static int console_task, lwip_task, usb_task, other_task;
TaskHandle_t fake_task = &usb_task;
static shutdown_handler_t at_restart;
esp_err_t esp_register_shutdown_handler(shutdown_handler_t h) { at_restart = h; return ESP_OK; }
static jmp_buf forever;
static void (*meanwhile)(void);
static void pass(TickType_t t) { if (t == portMAX_DELAY) longjmp(forever, 1); fake_us += t * 1000; if (meanwhile) meanwhile(); }
void (*fake_wait)(TickType_t) = pass;
static esp_err_t phy_result;
esp_err_t usb_new_phy(const usb_phy_config_t *c, usb_phy_handle_t *to) { assert(c->otg_mode == USB_OTG_MODE_DEVICE); *to = NULL; return phy_result; }

// ---- SegAP
static segap_plan_t plan = { .n_net = 1, .n_seg = 1, .net[0].lease_min = 60, .seg[0] = { .on = SEGAP_ON_USBPORT, .name = "usbport", .ip = { 0x0101a8c0 } }, .usbport.offer_gateway = true };
static const segap_ident_t ident = { .version = "0.3.12", .mac = { 2, 0, 0, 0, 0xab, 0xcd }, .suffix = "abcd" };
static segap_port_driver_t driver;
static bool net_up, port_there;
static int links, otg, console, marked, restarts, got;
static uint8_t *frames[64];
static size_t frame_n[64];
static uint32_t steps;
static const segap_console_io_t *io;
const segap_ident_t *segap_ident(void) { return &ident; }
segap_plan_t *segap_plan_get(void) { segap_plan_t *p = malloc(sizeof *p); *p = plan; return p; }
void segap_plan_free(segap_plan_t *p) { free(p); }
int segap_plan_seg_by_name(const segap_plan_t *p, const char *on) { return p->n_seg && !strcmp(p->seg[0].name, on) ? 0 : -1; }
uint32_t segap_cfg_steps(void) { return steps; }
void segap_mac(segap_mac_t kind, int n, uint8_t to[6]) { (void)n; memcpy(to, (uint8_t[]){ kind == SEGAP_MAC_PORT ? 2 : 0, 0, 0, 0xab, 0xcd, kind == SEGAP_MAC_PORT ? 0x50 : 0x60 }, 6); }
int segap_net_port_add(const segap_port_driver_t *d) { driver = *d; port_there = true; return 2; }
void segap_net_port_gone(int p) { assert(p == 2); port_there = false; }
void segap_net_port_link(int p, bool up, uint16_t mbit) { assert(p == 2 && mbit == 12 && up != net_up); net_up = up; links++; }
void segap_net_port_input(int p, void *f, size_t n) { assert(p == 2 && got < 64); frames[got] = f; frame_n[got++] = n; }
void segap_main_port_otg(void) { otg++; console = 0; }
void segap_main_port_console(void) { console++; }
void segap_console_io(const segap_console_io_t *i) { io = i; }
int segap_watch_add(const char *t, uint32_t s) { (void)t; (void)s; return -1; }
void segap_alive(int n) { (void)n; }
void usbport_mark_flash(void) { marked++; }
void segap_restart(const char *w, uint32_t d) { (void)w; (void)d; assert(marked); restarts++; }
void segap_log(esp_log_level_t l, const char *tag, const char *format, ...) { (void)l; (void)tag; (void)format; }
esp_err_t segap_fail(segap_why_t *w, esp_err_t e, const char *format, ...) {
    va_list a;
    va_start(a, format);
    if (w) vsnprintf(w->text, sizeof w->text, format, a);
    va_end(a);
    return e;
}

// ---- the controller
typedef struct { uint8_t *buf; uint16_t n, size; bool open, armed, stalled; } ep_t;
static ep_t eps[16][2];                 // [number][in]
static bool pulled_up, dcd_fails;
static int disconnects;
#define EP(a) (&eps[(a) & 15][(a) >> 7])
bool dcd_init(uint8_t r, const tusb_rhport_init_t *h) { (void)h; assert(r == 0); if (dcd_fails) return false; EP(0)->open = EP(0x80)->open = true; EP(0)->size = EP(0x80)->size = 64; pulled_up = true; return true; }
void dcd_int_handler(uint8_t r) { (void)r; }
void dcd_int_enable(uint8_t r) { (void)r; }
void dcd_int_disable(uint8_t r) { (void)r; }
bool dcd_edpt_xfer(uint8_t r, uint8_t a, uint8_t *buf, uint16_t n, bool isr) { (void)r; (void)isr; ep_t *e = EP(a); assert(e->open && !e->armed); *e = (ep_t){ buf, n, e->size, true, true, false }; return true; }
void dcd_set_address(uint8_t r, uint8_t a) { (void)a; dcd_edpt_xfer(r, 0x80, NULL, 0, false); }
void dcd_remote_wakeup(uint8_t r) { (void)r; }
void dcd_connect(uint8_t r) { (void)r; pulled_up = true; }
void dcd_disconnect(uint8_t r) { (void)r; pulled_up = false; disconnects++; }
void dcd_sof_enable(uint8_t r, bool on) { (void)r; (void)on; }
bool dcd_edpt_open(uint8_t r, tusb_desc_endpoint_t const *d) { (void)r; ep_t *e = EP(d->bEndpointAddress); assert(!e->open); *e = (ep_t){ .open = true, .size = tu_edpt_packet_size(d) }; return true; }
void dcd_edpt_close_all(uint8_t r) { (void)r; memset(&eps[1], 0, sizeof eps - sizeof eps[0]); }
void dcd_edpt_stall(uint8_t r, uint8_t a) { (void)r; EP(a)->stalled = true; EP(a)->armed = false; }
void dcd_edpt_clear_stall(uint8_t r, uint8_t a) { (void)r; EP(a)->stalled = false; }
bool dcd_edpt_iso_alloc(uint8_t r, uint8_t a, uint16_t n) { (void)r; (void)a; (void)n; return false; }
bool dcd_edpt_iso_activate(uint8_t r, tusb_desc_endpoint_t const *d) { (void)r; (void)d; return false; }
void tusb_time_delay_ms_api(uint32_t t) { fake_us += t * 1000; }
uint32_t tusb_time_millis_api(void) { return (uint32_t)(fake_us / 1000); }

// ---- the computer
static uint8_t data[4096];

static void rounds(int n, uint32_t each_ms) { while (n--) { fake_us += each_ms * 1000; once(); } }

// The computer takes what an IN endpoint offers: its length, -1 = nothing there
static int take(uint8_t a) {
    ep_t *e = EP(a);
    if (!e->armed) return -1;
    int n = e->n;
    assert((size_t)n <= sizeof data);
    if (n) memcpy(data, e->buf, (size_t)n);
    e->armed = false;
    dcd_event_xfer_complete(0, a, (uint32_t)n, XFER_RESULT_SUCCESS, false);
    return n;
}
static void give(uint8_t a, const void *p, uint16_t n) {
    ep_t *e = EP(a);
    assert(e->armed && n <= e->n);
    if (n) memcpy(e->buf, p, n);
    e->armed = false;
    dcd_event_xfer_complete(0, a, n, XFER_RESULT_SUCCESS, false);
}

// A control transfer; -1 = refused, else the bytes that came (in data)
static int control(uint8_t type, uint8_t request, uint16_t value, uint16_t index, uint16_t length, const void *to) {
    uint8_t s[8] = { type, request, (uint8_t)value, (uint8_t)(value >> 8), (uint8_t)index, (uint8_t)(index >> 8), (uint8_t)length, (uint8_t)(length >> 8) };
    static uint8_t all[1024];
    int n = 0;
    EP(0)->stalled = EP(0x80)->stalled = EP(0)->armed = EP(0x80)->armed = false;
    dcd_event_setup_received(0, s, false);
    for (;;) {
        once();
        if (EP(0)->stalled || EP(0x80)->stalled) return -1;
        if (EP(0x80)->armed) { int k = take(0x80); memcpy(all + n, data, (size_t)k); n += k; }
        else if (EP(0)->armed) { uint16_t k = EP(0)->n; give(0, to, k); to = to ? (const uint8_t *)to + k : NULL; }
        else break;
    }
    memcpy(data, all, (size_t)n);
    return n;
}

static int get16(const uint8_t *p) { return p[0] | p[1] << 8; }
static void put16(uint8_t *p, int v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }

static void text_is(int index, const char *want) {
    int n = control(0x80, 6, (uint16_t)(0x0300 | index), 0x0409, 255, NULL);
    assert(n == 2 + 2 * (int)strlen(want) && data[0] == n && data[1] == 3);
    for (int i = 0; want[i]; i++) assert(get16(data + 2 + 2 * i) == want[i]);
}

static void descriptors(void) {
    assert(control(0x80, 6, 0x0100, 0, 64, NULL) == 18 && get16(data + 2) == 0x0201);
    assert(get16(data + 8) == 0x303a && get16(data + 10) != 0x1001 && get16(data + 10) != 0x4071 && get16(data + 12) == 0x0032);
    int maker = data[14], product = data[15], sn = data[16];
    text_is(maker, "SegAP");
    text_is(product, "SegAP abcd");
    text_is(sn, "02000000ABCD");

    assert(control(0x80, 6, 0x0200, 0, 9, NULL) == 9);
    int total = get16(data + 2), in_ = 1, n_itf = data[4], seen = 0, mac = 0;
    assert(control(0x80, 6, 0x0200, 0, (uint16_t)total, NULL) == total);
    uint8_t c[256];
    memcpy(c, data, (size_t)total);
    bool used[256] = { 0 };
    int at = 0;
    for (; at < total; at += c[at]) {
        assert(c[at] >= 2 && at + c[at] <= total);
        if (c[at + 1] == 4 && c[at + 3] == 0) assert(c[at + 2] == seen++);
        if (c[at + 1] == 5) { assert(!used[c[at + 2]] && get16(c + at + 4) <= 64); used[c[at + 2]] = true; in_ += c[at + 2] >> 7; }
        if (c[at + 1] == 0x24 && c[at + 2] == 15) { mac = c[at + 3]; assert(get16(c + at + 8) == 1514); }
    }
    assert(at == total && seen == n_itf && n_itf == 4);
    assert(in_ == 5);                   // all that OTG_FS has
    text_is(mac, "000000ABCD60");

    // Windows 10: BOS, then the set it points to
    assert(control(0x80, 6, 0x0f00, 0, 5, NULL) == 5);
    total = get16(data + 2);
    assert(control(0x80, 6, 0x0f00, 0, (uint16_t)total, NULL) == total && data[4] == 1 && 5 + data[5] == total);
    static const uint8_t guid[16] = { 0xDF, 0x60, 0xDD, 0xD8, 0x89, 0x45, 0xC7, 0x4C, 0x9C, 0xD2, 0x65, 0x9D, 0x9E, 0x64, 0x8A, 0x9F };
    assert(!memcmp(data + 9, guid, 16));
    int len = get16(data + 29), code = data[31];
    assert(control(0xC0, (uint8_t)code, 0, 7, (uint16_t)len, NULL) == len && get16(data + 8) == len);
    assert(get16(data + 16) == len - 10 && data[22] == 2 && get16(data + 24) == len - 18 && !memcmp(data + 30, "WINNCM\0\0", 8));
    assert(control(0xC0, 9, 0, 7, 10, NULL) == -1);
}

static void connect_computer(void) {
    dcd_edpt_close_all(0);              // the controller does that by itself
    dcd_event_bus_reset(0, TUSB_SPEED_FULL, false);
    once();
    assert(control(0x00, 5, 7, 0, 0, NULL) == 0);       // address
    assert(control(0x00, 9, 1, 0, 0, NULL) == 0);       // configuration
}

static void notice(int kind, int value) {
    int n = take(0x83);
    assert(n >= 8 && data[0] == 0xA1 && data[1] == kind && (value < 0 || get16(data + 2) == value) && get16(data + 4) == 2);
    once();
}

static void use_network(void) {
    assert(!net_up);
    assert(control(0x21, 0x86, 0, 2, 4, (uint8_t[]){ 0, 8, 0, 0 }) == 0);      // blocks of 2048 to the computer
    assert(control(0x01, 11, 1, 3, 0, NULL) == 0);
    once();
    assert(net_up && usbnet_state(NULL) == SEGAP_USBPORT_RUNNING);
    assert(EP(0x83)->armed && EP(0x83)->n == 16 && get16(EP(0x83)->buf + 8) == 12000000 % 65536);
    notice(0x2a, -1);
    notice(0x00, 1);
}

static void parameters(void) {
    assert(control(0xA1, 0x80, 0, 2, 28, NULL) == 28 && get16(data) == 28);
    int in_div = get16(data + 8), out_div = get16(data + 20);
    assert(in_div >= 4 && !(in_div & (in_div - 1)) && out_div >= 4 && !(out_div & (out_div - 1)));     // what Windows demands
}

static uint8_t pattern(int k, int i) { return (uint8_t)(k * 31 + i); }

static void from_computer(void) {
    for (int round = 0; round < 200; round++) {
        uint8_t b[3200] = { 'N', 'C', 'M', 'H', 12 };
        int n = 1 + round % 3, at = 12 + 8 + 4 * (n + 1), size[3];
        put16(b + 6, round);
        put16(b + 10, 12);
        memcpy(b + 12, "NCM0", 4);
        put16(b + 16, 8 + 4 * (n + 1));
        for (int k = 0; k < n; k++) {
            size[k] = 14 + (round * 37 + k * 211) % 1000;
            at = (at + 3) & ~3;
            put16(b + 20 + 4 * k, at);
            put16(b + 22 + 4 * k, size[k]);
            for (int i = 0; i < size[k]; i++) b[at++] = pattern(k, i);
        }
        put16(b + 8, at);
        got = 0;
        give(0x04, b, (uint16_t)at);
        once();
        assert(got == n);
        for (int k = 0; k < n; k++) {
            assert((int)frame_n[k] == size[k]);
            for (int i = 0; i < size[k]; i++) assert(((uint8_t *)frames[k])[i] == pattern(k, i));
            free(frames[k]);
        }
    }
    got = 0;
    uint8_t bad[64];
    srand(3);
    for (int i = 0; i < 2000; i++) {    // nonsense does no harm
        for (size_t k = 0; k < sizeof bad; k++) bad[k] = (uint8_t)rand();
        if (i & 1) memcpy(bad, (uint8_t[]){ 'N', 'C', 'M', 'H', 12, 0, 0, 0, 64, 0, 12, 0, 'N', 'C', 'M', '0', 16, 0, 0, 0 }, 20);
        give(0x04, bad, sizeof bad);
        once();
        while (got) free(frames[--got]);
    }
    fake_heap = 0;                      // no memory for a frame: it is lost, and the next ones come
    uint8_t one[46] = { 'N', 'C', 'M', 'H', 12, 0, 0, 0, 46, 0, 12, 0, 'N', 'C', 'M', '0', 16, 0, 0, 0, 28, 0, 18 };
    give(0x04, one, sizeof one);
    once();
    assert(got == 0);
    fake_heap = -1;
    give(0x04, one, sizeof one);
    once();
    assert(got == 1);
    free(frames[--got]);
}

static esp_err_t lwip_sends(int k, int n) {
    uint8_t f[1600];
    for (int i = 0; i < n; i++) f[i] = pattern(k, i);
    fake_task = &lwip_task;
    esp_err_t e = driver.send(driver.arg, f, (size_t)n);
    fake_task = &usb_task;
    return e;
}

// Takes blocks until nothing comes; checks the frames from number k on
static int computer_reads(int k, int (*size)(int)) {
    int n;
    for (once(); (n = take(0x84)) >= 0; once()) {
        if (!n) continue;
        assert(n <= 2048 && !memcmp(data, "NCMH", 4) && get16(data + 8) == n);
        const uint8_t *d = data + get16(data + 10);
        assert(!memcmp(d, "NCM0", 4));
        for (d += 8; get16(d); d += 4, k++) {
            assert(get16(d + 2) == size(k) && get16(d) + get16(d + 2) <= n);
            for (int i = 0; i < size(k); i++) assert(data[get16(d) + i] == pattern(k, i));
        }
        if (n % 64 == 0) { once(); assert(EP(0x84)->armed && EP(0x84)->n == 0); }     // the end of a block that fills its packets
    }
    return k;
}
static int mixed(int k) { return k % 3 ? 60 + k * 7 % 1400 : 1514; }

static void to_computer(void) {
    assert(lwip_sends(0, 1515) == ESP_ERR_INVALID_SIZE && lwip_sends(0, 0) == ESP_ERR_INVALID_SIZE);
    int k = 0, next = 0;
    for (int i = 0; i < 300; i++) {
        for (int j = 0; j <= i % 20; j++, k++) assert(lwip_sends(k, mixed(k)) == ESP_OK);
        next = computer_reads(next, mixed);
        assert(next == k);
    }
    int room = 0;                       // the computer doesn't read: the queue fills, nobody waits
    while (lwip_sends(k + room, mixed(k + room)) == ESP_OK) room++;
    assert(room == TX_FRAMES && lwip_sends(0, 100) == ESP_ERR_NO_MEM);
    assert(computer_reads(k, mixed) == k + room);
    fake_heap = 0;
    assert(lwip_sends(0, 100) == ESP_ERR_NO_MEM);
    fake_heap = -1;
}

static void stuck(void) {
    int before = disconnects, l = links;
    for (int i = 0; i < 20; i++) lwip_sends(i, 1500);
    rounds(40, 20);
    assert(disconnects == before);
    rounds(20, 20);
    assert(disconnects == before + 1 && !pulled_up && !net_up && links == l + 1);
    assert(lwip_sends(0, 100) == ESP_ERR_INVALID_STATE && !uxQueueMessagesWaiting(tx));
    rounds(45, 20);
    assert(pulled_up && !net_up);       // what TinyUSB still believes doesn't count
    connect_computer();
    use_network();
    assert(lwip_sends(0, 300) == ESP_OK && take(0x84) < 0);
    once();
    assert(take(0x84) > 300);
    once();
}

static void sleeps(void) {
    segap_why_t w = { 0 };
    dcd_event_bus_signal(0, DCD_EVENT_SUSPEND, false);
    once();
    assert(!net_up && usbnet_state(&w) == SEGAP_USBPORT_ASLEEP && w.text[0]);
    dcd_event_bus_signal(0, DCD_EVENT_RESUME, false);
    once();
    assert(net_up);
}

static void lines_(bool dtr, bool rts) { assert(control(0x21, 0x22, (uint16_t)(dtr | rts << 1), 0, 0, NULL) == 0); }

static char seen[20000];
static int seen_n;
static void terminal_reads(void) {
    for (int n; once(), (n = take(0x82)) >= 0; ) { memcpy(seen + seen_n, data, (size_t)n); seen_n += n; }
    seen[seen_n] = 0;
}
static void terminal_reads_on(void) {   // while the console's task waits
    TaskHandle_t was = fake_task;
    fake_task = &usb_task;
    terminal_reads();
    fake_task = was;
}

static void console_(void) {
    char b[64], *big = malloc(16001);
    fake_task = &console_task;
    assert(io && io->read(b, sizeof b, 100) == 0);
    fake_task = &usb_task;
    give(0x02, "status\r", 7);
    once();
    fake_task = &console_task;
    assert(io->read(b, sizeof b, 100) == 7 && !memcmp(b, "status\r", 7));
    for (int i = 0; i < 16000; i++) big[i] = (char)('a' + i % 23);
    lines_(true, true);
    terminal_reads();
    seen_n = 0;
    fake_task = &console_task;          // a long answer isn't cut, while the terminal reads
    meanwhile = terminal_reads_on;
    io->write(big, 16000);
    meanwhile = NULL;
    fake_task = &usb_task;
    terminal_reads();
    assert(seen_n == 16000 && !memcmp(seen, big, 16000));
    lines_(false, false);
    fake_task = &other_task;            // the log of a device that nobody looks at: never waits, the newest stays
    int64_t t = fake_us;
    for (int i = 0; i < 2000; i++) { char l[32]; io->write(l, (size_t)snprintf(l, sizeof l, "line %d\n", i)); }
    assert(fake_us == t);
    fake_task = &console_task;          // and the console's task waits only a moment
    io->write(big, 9000);
    assert(fake_us - t < 200000);
    fake_task = &other_task;
    io->write("the end\n", 8);
    fake_task = &usb_task;
    seen_n = 0;
    terminal_reads();
    assert(seen_n >= 8192 && !strcmp(seen + seen_n - 8, "the end\n"));
    memset(big, '#', 64);
    for (int i = 0; i < 40 && EP(0x02)->armed; i++) { give(0x02, big, 64); once(); }
    assert(count(&in) == 1024);         // typed ahead: kept, and the computer waits
    int n = 0;
    for (int k = 1; k > 0; n += k) {
        fake_task = &console_task;
        k = io->read(b, sizeof b, 0);
        fake_task = &usb_task;
        once();
    }
    assert(n >= 2048);
    free(big);
}

static void new_addresses(void) {
    usbnet_replan();
    rounds(200, 20);
    assert(!EP(0x83)->armed);           // nothing the computer would notice
    plan.seg[0].ip.addr++;
    steps = SEGAP_STEP_NET;             // not before our side has the new ones
    usbnet_replan();
    rounds(100, 20);
    assert(!EP(0x83)->armed);
    steps = 0;
    rounds(2, 20);
    notice(0x2a, -1);
    notice(0x00, 0);
    rounds(90, 20);
    assert(!EP(0x83)->armed && net_up);
    rounds(20, 20);
    notice(0x2a, -1);
    notice(0x00, 1);
    plan.n_seg = 0;                     // LAN to WAN; and a step that never closes
    steps = SEGAP_STEP_NET;
    usbnet_replan();
    rounds(740, 20);
    assert(!EP(0x83)->armed);
    rounds(20, 20);
    notice(0x2a, -1);
    notice(0x00, 0);
    rounds(110, 20);
    notice(0x2a, -1);
    notice(0x00, 1);
}

static void flash(void) {
    uint8_t coding[7] = { 0x00, 0xc2, 0x01, 0, 0, 0, 8 };
    assert(control(0x21, 0x20, 0, 0, 7, coding) == 0);
    lines_(true, true);
    lines_(false, false);
    assert(!marked);
    if (!setjmp(forever)) {             // esptool
        lines_(false, true);
        fake_us += 100000;
        lines_(true, false);
        fake_us += 50000;
        lines_(false, false);
        assert(!"still here");
    }
    assert(marked == 1 && restarts == 1 && !pulled_up);
    at_restart();
}

int main(void) {
    segap_why_t w = { 0 };
    for (fake_heap = 0; usbnet_start(&w) == ESP_ERR_NO_MEM; ) {        // whatever is missing: nothing is switched over
        assert(!otg && !port_there && strstr(w.text, "stays the console"));
        static int have;
        fake_heap = ++have;
        phy_result = ESP_FAIL;
        assert(have < 20);
    }
    assert(!otg && !port_there);
    fake_heap = -1;
    phy_result = ESP_OK;
    int result = 1;
    if (!fork()) {                      // TinyUSB begins only once per start
        dcd_fails = true;
        assert(usbnet_start(&w) == ESP_FAIL && otg == 1 && console == 1 && !io && !port_there);
        _exit(0);
    }
    wait(&result);
    assert(!result);
    assert(usbnet_start(&w) == ESP_OK && otg == 1 && !console && io && port_there && at_restart && driver.mac[0] == 2);
    w.text[0] = 0;
    assert(usbnet_state(&w) == SEGAP_USBPORT_WAITING && strstr(w.text, "No computer"));
    assert(lwip_sends(0, 100) == ESP_ERR_INVALID_STATE);

    dcd_event_bus_reset(0, TUSB_SPEED_FULL, false);
    descriptors();
    connect_computer();
    w.text[0] = 0;
    assert(usbnet_state(&w) == SEGAP_USBPORT_WAITING && !w.text[0]);
    rounds(600, 20);
    assert(usbnet_state(&w) == SEGAP_USBPORT_WAITING && strstr(w.text, "doesn't use"));
    parameters();
    use_network();
    from_computer();
    to_computer();
    sleeps();
    stuck();
    console_();
    new_addresses();
    flash();
    printf("usbnet: descriptors, both ways, a stuck and a sleeping computer, console, new addresses, flashing fine\n");
}
