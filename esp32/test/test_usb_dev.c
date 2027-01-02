// The USB driver (usb_dev.c) on the real USB library (components/usb) and ESP-IDF's real HAL, against a model of the two controllers, a hub,
// HaLow boards and USB Ethernet adapters (fake_usb/model.h). The library's own assertions are part of the test, and the model checks
// what the chip would not forgive: a channel started twice, a reset while one runs, two devices at one address.
// test/run.sh usb_dev          SHOW=1|2|3 <out>/usb_dev/t [only this scenario] shows what happens
#include <sanitizer/lsan_interface.h>
#include <signal.h>
#include <sys/wait.h>
#include <unistd.h>
#include "usb_dev.c"
#include "fake_usb/model.h"

static mdev_t hub = { .kind = M_HUB, .vid = 0x1A40, .pid = 0x0101, .high = true, .ports = 5, .hang_req = -1 };
static mdev_t hub2 = { .kind = M_HUB, .vid = 0x1A40, .pid = 0x0101, .high = true, .ports = 4, .hang_req = -1 };
static mdev_t b[5] = {
#define BOARD(n) { .kind = M_BOARD, .serial = "0E5EA100000" #n, .vid = 0x303A, .pid = PID_BOARD, .hang_req = -1 }
    BOARD(1), BOARD(2), BOARD(3), BOARD(4), BOARD(5) };
static mdev_t lan = { .kind = M_ADAPTER, .serial = "0E5EA1000008", .vid = 0x0BDA, .pid = 0x8153, .high = true, .hang_req = -1 };
static mdev_t odd = { .kind = M_ADAPTER, .serial = "0E5EA1000009", .vid = 0x1234, .pid = 0x5678, .hang_req = -1 };
static mdev_t mouse = { .kind = M_OTHER, .vid = 0x1111, .pid = 0x2222, .hang_req = -1 };
#define T(ms) (fake_now() == t_begin + (ms))
#define AFTER(ms) (fake_now() > t_begin + (ms))
static uint32_t t_begin;

// ---------------------------------------------------------------- SegAP around it

static struct {
    uint32_t id;
    int attached, detached, ups;
    bool net, nif_up, con;
    int cons;                   // conversations that were granted
    size_t printed;
    unsigned in, out;           // frames from it, to it
    usb_frame_t *q[64]; int n;
    char error[100];
} s_[5];
static bool want_net[5] = { true, true, true, true, true };
static struct { bool there, up; unsigned in; uint16_t mbit; char model[20], problem[100]; segap_port_driver_t d; } net_eth;
static bool eth_named = true, main_boards = true;
static segap_event_fn listener;
static uint8_t flash[sizeof configs]; static bool flash_has;

static int of_serial(const char *s) { for (int i = 0; i < 5; i++) if (!strcmp(b[i].serial, s)) return i; assert(!"unknown serial"); return 0; }
static int of_id(uint32_t id) { for (int i = 0; i < 5; i++) if (s_[i].id == id) return i; assert(!"unknown id"); return 0; }

void usb_nif_up(int i, const uint8_t mac[6]) { assert(mac[0] == 0x0E && (mac[5] & 15) == 10); s_[i].nif_up = true; s_[i].ups++; }
void usb_nif_down(int i) { assert(i >= 0); s_[i].nif_up = false; while (s_[i].n) free(s_[i].q[--s_[i].n]); }
usb_frame_t *usb_nif_take(int i) { if (!s_[i].n) return NULL; usb_frame_t *f = s_[i].q[0]; memmove(s_[i].q, s_[i].q + 1, sizeof s_[i].q[0] * (size_t)--s_[i].n); return f; }
void usb_nif_deliver(int i, const uint8_t *f, size_t n) { assert(n >= 14 && f[0] == i); s_[i].in++; }
void usb_boards_wake(void) { }
static bool no_place;
bool board_attached(uint32_t id, const usb_dev_info_t *in) {
    if (no_place) return false;
    int i = of_serial(in->serial);
    assert(in->kind == USB_IS_BOARD && in->console && s_[i].attached == s_[i].detached && in->where[0]);
    s_[i].attached++; s_[i].id = id; s_[i].con = false;
    if (in->net && want_net[i]) usb_dev_net(id, i);
    return true;
}
void board_detached(uint32_t id) { int i = of_id(id); s_[i].detached++; s_[i].net = s_[i].con = false; s_[i].id = 0; }
void board_net(uint32_t id, bool up, const char *e) { int i = of_id(id); s_[i].net = up; snprintf(s_[i].error, sizeof s_[i].error, "%s", e ? e : ""); }
void board_printed(uint32_t id, const uint8_t *d, size_t n) { s_[of_id(id)].printed += n; }
void board_console(uint32_t id, bool open) { int i = of_id(id); s_[i].con = open; if (open) s_[i].cons++; }

void segap_mac(segap_mac_t k, int n, uint8_t m[6]) { memset(m, 2, 6); m[5] = (uint8_t)n; }
bool segap_safe_allows(const char *p) { return true; }
int segap_watch_add(const char *t, uint32_t s) { return 1; }
void segap_alive(int n) { }
esp_err_t segap_flash_run(esp_err_t (*fn)(void *), void *arg) { return fn(arg); }
esp_err_t segap_listen(segap_event_fn fn, void *arg) { listener = fn; return ESP_OK; }
bool segap_usbport_takes_boards(void) { return main_boards; }
segap_plan_t *segap_plan_get(void) {
    if (fake_now() < 50) return NULL;
    segap_plan_t *p = calloc(1, sizeof *p);
    if (eth_named) { p->n_uplink = 1; strcpy(p->uplink[0].name, "usbeth"); }
    return p;
}
void segap_plan_free(segap_plan_t *p) { free(p); }
int segap_net_port_add(const segap_port_driver_t *d) { net_eth.there = true; net_eth.d = *d; snprintf(net_eth.model, sizeof net_eth.model, "%s", d->model); return 1; }
void segap_net_port_link(int p, bool up, uint16_t mbit) { assert(p == 1); net_eth.up = up; net_eth.mbit = mbit; }
void segap_net_port_input(int p, void *f, size_t n) { assert(p == 1 && n >= 14 && net_eth.there); net_eth.in++; free(f); }
void segap_net_port_problem(int p, const char *t) { snprintf(net_eth.problem, sizeof net_eth.problem, "%s", t ? t : ""); }
void segap_net_port_gone(int p) { net_eth.there = net_eth.up = false; }

esp_err_t nvs_open(const char *s, int mode, nvs_handle_t *h) { return ESP_OK; }
void nvs_close(nvs_handle_t h) { }
esp_err_t nvs_commit(nvs_handle_t h) { return ESP_OK; }
esp_err_t nvs_get_blob(nvs_handle_t h, const char *k, void *out, size_t *n) { if (!flash_has) return ESP_ERR_NOT_FOUND; memcpy(out, flash, *n); return ESP_OK; }
esp_err_t nvs_set_blob(nvs_handle_t h, const char *k, const void *in, size_t n) { assert(n == sizeof flash); memcpy(flash, in, n); flash_has = true; return ESP_OK; }

// ---------------------------------------------------------------- traffic

static mdev_t *counting;
static void count_out(void *a, const uint8_t *f, size_t n) { (void)a; (void)f; (void)n; counting->frames++; }
void test_block(mdev_t *d, const uint8_t *data, size_t n) {
    d->blocks++;
    counting = d;
    if (d->kind == M_ADAPTER) { assert(n >= 14 && n <= 1514); d->frames++; }
    else assert(ncm_parse(data, n, count_out, NULL) > 0);
}
static void send(int i, size_t n) {
    if (!s_[i].nif_up || s_[i].n == 64) return;
    usb_frame_t *f = calloc(1, sizeof *f + n);
    f->len = (uint16_t)n; f->data[0] = (uint8_t)i;
    s_[i].q[s_[i].n++] = f;
    s_[i].out++;
    usb_dev_wake();
}
static unsigned blocks_in[5];
static void receive(int i) {       // the board sends a block with two frames
    static uint8_t blk[3200], f[600]; ncm_tx_t t; ncm_params_t p = { .in_max = 3200, .out_max = 3200, .out_divisor = 4, .out_ndp_align = 4, .out_frames = 6 };
    if (b[i].alt != 1 || b[i].in[4].n > 4) return;
    memset(f, 0, sizeof f); f[0] = (uint8_t)i;
    assert(ncm_tx_init(&t, blk, sizeof blk, &p)); ncm_tx_add(&t, f, 600); ncm_tx_add(&t, f, 60);
    md_queue(&b[i], 4, blk, ncm_tx_finish(&t, 64, 3200));
    blocks_in[i]++;
}
static void traffic(int from, int to, int every) { if (fake_now() % (uint32_t)every == 0) for (int i = from; i <= to; i++) { send(i, 60 + rand() % 1400); receive(i); } }

static void say(int i, const char *s) { size_t n = strlen(s); char *t = malloc(n + 1); memcpy(t, s, n + 1); usb_dev_say(s_[i].id, t, n); }

// ---------------------------------------------------------------- running a scenario

static const char *only;
void __sanitizer_print_stack_trace(void);
static void aborted(int sig) { printf("aborted at %u ms\n", (unsigned)fake_now()); fflush(stdout); __sanitizer_print_stack_trace(); _exit(6); }     // the library's abort() says nothing
static int problems_seen(const char *t) { return strstr(problem, t) != NULL; }
static bool well(int i) { return s_[i].attached == s_[i].detached + 1 && s_[i].net && s_[i].nif_up; }
static void rig(int boards) { md_plug(&hub, 0, NULL, 0); for (int i = 0; i < boards; i++) md_plug(&b[i], 0, &hub, i + 1); }

static void show(void) {
    printf("%s: repairs %u replugs %u cycles %u no_channel %u split %u lost %d offs %d %d, \"%s\"\n", only, (unsigned)usb_count.repairs, (unsigned)usb_count.replugs, (unsigned)usb_count.port_cycles,
           (unsigned)usb_count.no_channel, (unsigned)usb_count.split_errors, model.lost_tokens, model.offs[0], model.offs[1], problem);
    for (int i = 0; i < 4; i++) printf("  board %d: came %d went %d, net %d, sent %u got %u, got %u of %u\n", i, s_[i].attached, s_[i].detached, s_[i].net, s_[i].out, b[i].frames, s_[i].in, 2 * blocks_in[i]);
}

static void end_of_all(void) {
    fake_races = false;
    model_script = NULL;
    memset(&model, 0, offsetof(typeof(model), lost_tokens));
    for (int i = 0; i < 5; i++) { b[i].mute = b[i].hang = false; b[i].hang_req = -1; md_unplug(&b[i]); }
    md_unplug(&lan); md_unplug(&odd); md_unplug(&mouse); md_unplug(&hub2); md_unplug(&hub);
    for (int i = 0; i < 15000; i++) rtos_ms();
    for (int s = 0; s < SLOTS; s++) assert(!devs[s].used && "a device is still open");
    usb_host_lib_info_t li;
    usb_host_lib_info(&li);
    assert(!li.num_devices && !model_channels(0) && !model_channels(1) && "the library still holds a device");
    for (int i = 0; i < 5; i++) assert(s_[i].attached == s_[i].detached && !s_[i].n && !s_[i].nif_up);
    assert(!net_eth.there && !eth.q_n && !problem[0]);
    // and everything works as at first
    md_plug(&b[0], 0, NULL, 0);
    for (int i = 0; i < 4000; i++) rtos_ms();
    assert(well(0));
    md_unplug(&b[0]);
    for (int i = 0; i < 3000; i++) rtos_ms();
    assert(!model_channels(0));
    memset(devs, 0, sizeof devs);
    assert(!__lsan_do_recoverable_leak_check());
}

static struct { pid_t p; char name[32]; } running[4];     // that many at a time
static void reap(bool all) {
    for (int n = 0;; n = 0) {
        for (int i = 0; i < 4; i++) n += running[i].p != 0;
        if (n < (all ? 1 : 4)) return;
        int st;
        pid_t p = wait(&st);
        for (int i = 0; i < 4; i++) {
            if (running[i].p != p) continue;
            running[i].p = 0;
            if (st) { printf("FAILED: %s (status %x)\n", running[i].name, st); exit(1); }
            if (fake_show() || only) printf("ok: %s\n", running[i].name);
        }
    }
}

static void scenario(const char *name, uint32_t ms, void (*script)(void), void (*end)(void)) {
    if (only && strcmp(only, name)) return;
    reap(false);
    fflush(stdout);
    pid_t p = fork();
    if (!p) {
        alarm(300);
        signal(SIGABRT, aborted);
        assert(usb_dev_start() == ESP_OK);
        t_begin = fake_now();
        model_script = script;
        while (fake_now() < t_begin + ms) rtos_ms();
        model_script = NULL;
        if (only) show();
        if (end) end();
        end_of_all();
        fflush(stdout);
        _exit(0);
    }
    for (int i = 0; i < 4; i++) if (!running[i].p) { running[i].p = p; snprintf(running[i].name, sizeof running[i].name, "%s", name); break; }
}

// ---- one board, directly on a port: as in 0.2

static void s_normal(void) {
    if (T(100)) md_plug(&b[0], 0, NULL, 0);
    if (T(1500)) { assert(well(0) && s_[0].attached == 1 && !b[0].dtr && model_channels(0) == 3); usb_dev_console(s_[0].id, true); say(0, "\nstatus\n"); }
    if (T(1600)) { assert(s_[0].cons == 1 && b[0].dtr && model_channels(0) == 5); for (int i = 0; i < 5; i++) md_queue(&b[0], 2, "[1] log line\r\n", 14); }
    if (AFTER(2000) && !AFTER(2500)) traffic(0, 0, 5);
    if (T(3000)) usb_dev_console(s_[0].id, false);
    if (T(7000)) assert(b[0].dtr);
    if (T(8300)) assert(!b[0].dtr && model_channels(0) == 3);
}
static void e_normal(void) {
    assert(s_[0].printed == 70 && s_[0].in == 2 * blocks_in[0] && b[0].frames == s_[0].out && s_[0].out == 100);
    assert(b[0].con_n == 8 && !memcmp(b[0].con, "\nstatus\n", 8) && !model.offs[0] && !usb_count.repairs && !usb_count.replugs);
}

static void s_long(void) {
    static char t[6003];
    if (T(100)) { md_plug(&b[0], 1, NULL, 0); memset(t, 'c', 6002); }      // the main port
    if (T(2000)) { usb_dev_console(s_[0].id, true); say(0, t); say(0, "second"); }
    if (T(5000)) say(0, "third");
    if (T(6000)) { usb_dev_console(s_[0].id, false); usb_dev_console(s_[0].id, true); say(0, "4"); }
}
static void e_long(void) { assert(b[0].con_n == 6008 && !memcmp(b[0].con + 6002, "third4", 6) && s_[0].cons == 2); }     // the second was refused: one at a time

static void s_jtag(void) {          // it starts as 303a:1001, its console is listened to
    if (T(100)) { b[0].kind = M_JTAG; b[0].pid = PID_JTAG; md_plug(&b[0], 0, NULL, 0); }
    if (T(1500)) md_queue(&b[0], 2, "ESP-ROM", 7);
    if (T(1600)) { assert(s_[0].attached == 1 && s_[0].printed == 7); usb_dev_console(s_[0].id, true); say(0, "status\n"); }
    if (T(8000)) { assert(b[0].con_n == 7 && !s_[0].net); md_unplug(&b[0]); }
    if (T(9000)) { b[0].kind = M_BOARD; b[0].pid = PID_BOARD; md_plug(&b[0], 0, NULL, 0); }
}
static void e_jtag(void) { assert(s_[0].attached == 2 && s_[0].detached == 1 && well(0) && !model.offs[0]); }

// ---- the rig: hub with three boards, one more on the main port

static void s_rig(void) {
    if (T(1)) { rig(3); md_plug(&b[3], 1, NULL, 0); }
    if (AFTER(6000) && !AFTER(20000)) traffic(0, 3, 7);
    if (T(6000)) for (int i = 0; i < 4; i++) { assert(well(i)); assert(!hub.is_high); }
}
static void e_rig(void) {
    for (int i = 0; i < 4; i++) assert(s_[i].in == 2 * blocks_in[i] && b[i].frames == s_[i].out && s_[i].out > 1500 && s_[i].attached == 1);
    assert(!strcmp(devs[0].info.where, "hub 1") || devs[0].at.root || devs[0].at.port > 1);
    assert(model_channels(0) == 11 && model.chan_max[0] == 11 && model_channels(1) == 3 && !model.lost_tokens && !usb_count.repairs && !usb_count.no_channel);
}

static void s_late_hub(void) {      // boards in any order, a hub behind a hub
    if (T(1)) md_plug(&hub, 0, NULL, 0);
    if (T(900)) md_plug(&b[2], 0, &hub, 3);
    if (T(930)) md_plug(&b[0], 0, &hub, 1);
    if (T(4000)) md_plug(&hub2, 0, &hub, 2);
    if (T(4400)) md_plug(&b[1], 0, &hub2, 4);
    if (T(8000)) { assert(well(0) && well(1) && well(2)); md_unplug(&b[1]); md_unplug(&hub2); }
    if (T(9000)) { assert(well(0) && !well(1)); md_plug(&b[1], 0, &hub, 2); }
}
static void e_late_hub(void) { assert(well(0) && well(1) && well(2) && s_[0].attached == 1 && s_[1].attached == 2 && !model.offs[0]); }

// ---- consoles

static char said[3][20000]; static size_t said_n[3];
static void s_talk(void) {          // a hundred conversations of odd length on three boards: the toggles of both sides never get apart
    static int who = -1, rounds;
    static uint32_t since, sent_at;
    if (T(1)) rig(3);
    if (!AFTER(6000)) return;
    traffic(0, 2, 20);
    if (who < 0 && rounds < 300) { who = rounds++ % 3; usb_dev_console(s_[who].id, true); since = fake_now(); sent_at = 0; s_[who].con = false; }
    if (who >= 0 && !sent_at && s_[who].con) {
        char t[200]; int n = 1 + rand() % 180;
        for (int i = 0; i < n; i++) t[i] = (char)('a' + rand() % 26);
        t[n] = 0;
        memcpy(said[who] + said_n[who], t, (size_t)n); said_n[who] += (size_t)n;
        say(who, t);
        for (int i = rand() % 4; i; i--) md_queue(&b[who], 2, t, (size_t)(1 + rand() % n));
        sent_at = fake_now();
    }
    if (who >= 0 && sent_at && fake_now() - sent_at > 40) { usb_dev_console(s_[who].id, false); who = -1; }
    assert(who < 0 || fake_now() - since < 3000);
}
static void e_talk(void) {
    for (int i = 0; i < 3; i++) assert(b[i].con_n == said_n[i] && said_n[i] > 5000 && !memcmp(b[i].con, said[i], said_n[i]) && s_[i].cons == 100);
    assert(!usb_count.repairs && !model.lost_tokens && model.chan_max[0] <= 16);
}

static void s_idle(void) {          // log lines wait in the board when the console is claimed again. One that sticks by that shows no fault; a replug frees it
    if (T(100)) md_plug(&b[0], 0, NULL, 0);
    if (T(1500)) { usb_dev_console(s_[0].id, true); say(0, "\nstatus\n"); }
    if (T(1600)) md_queue(&b[0], 2, "{\"sys\":{}}\r\n", 12);
    if (T(2000)) usb_dev_console(s_[0].id, false);
    for (uint32_t t = 9000; t <= 29000; t += 10000) {
        if (T(t)) { assert(model_channels(0) == 3); b[0].sticks = t == 19000; for (int i = 0; i < 3; i++) md_queue(&b[0], 2, "[1] log line\r\n", 14); }
        if (T(t + 500)) { s_[0].printed = 0; b[0].con_n = 0; usb_dev_console(s_[0].id, true); say(0, "\ngps\n"); }
        if (T(t + 800)) md_queue(&b[0], 2, "{}\r\n", 4);
        if (T(t + 1500)) { assert(s_[0].printed == (t == 19000 ? 0 : 46) && b[0].con_n == 5 && !usb_count.repairs && (usb_count.replugs == 0) == (t < 29000)); usb_dev_console(s_[0].id, false); }
    }
    if (T(21000)) usb_dev_replug(s_[0].id);
}
static void e_idle(void) { assert(well(0) && s_[0].attached == 2 && usb_count.replugs == 1); }

// ---- channels

static void s_sixteen(void) {       // hub 2, three boards 9, adapter 3, one console 2
    if (T(1)) { rig(3); md_plug(&lan, 0, &hub, 5); }
    if (T(10000)) { assert(net_eth.up && !strcmp(net_eth.model, "RTL8153") && model_channels(0) == 15); usb_dev_console(s_[1].id, true); say(1, "a"); }   // with the cable's notices
    if (T(11000)) { assert(model_channels(0) == 16 && s_[1].cons == 1 && b[1].con_n == 1); usb_dev_console(s_[2].id, true); say(2, "b"); }
    if (T(13900)) { assert(!s_[2].cons && !b[2].con_n); usb_dev_console(s_[1].id, false); }     // one conversation at a time
    if (T(14400)) { assert(s_[2].cons == 1 && b[2].con_n == 1 && b[2].con[0] == 'b' && model_channels(0) == 16); usb_dev_console(s_[2].id, false); }
    if (AFTER(8000)) { traffic(0, 2, 9); if (fake_now() % 9 == 0) { static uint8_t f[1514]; net_eth.d.send(NULL, f, 64 * (1 + rand() % 20)); }; }
}
static void e_sixteen(void) { assert(model.chan_max[0] == 16 && model_channels(0) == 15 && !usb_count.repairs && !usb_count.no_channel && well(0) && well(1) && well(2) && net_eth.up && lan.frames > 1000); }

static void s_crowd(void) {         // a board without a channel waits, and that is no fault
    if (T(1)) { rig(4); md_plug(&lan, 0, &hub, 5); }
    if (T(30000)) {
        assert(problems_seen("Too many devices on the high-speed USB port") && !usb_count.repairs && !usb_count.replugs && !model.offs[0]);
        int n = net_eth.up;
        for (int i = 0; i < 4; i++) n += well(i);
        assert(n == 4);
        md_unplug(&b[0]);
    }
}
static void e_crowd(void) { assert(well(1) && well(2) && well(3) && net_eth.up && !problem[0]); }

// ---- what goes wrong in the library

static void s_hub_status(void) {    // the hub's status transfer fails once, then for good
    if (T(1)) rig(3);
    if (AFTER(6000)) traffic(0, 2, 10);
    if (T(8000)) hub.in[1].errors = 1;
    if (T(9000)) { assert(well(0) && well(1) && well(2) && !model.offs[0]); md_unplug(&b[1]); }
    if (T(10000)) md_plug(&b[1], 0, &hub, 2);       // the hub still reports
    if (T(14000)) { assert(well(1) && s_[0].attached == 1 && !model.offs[0]); hub.in[1].errors = 3; }
    if (T(15000)) assert(model.offs[0] == 1);
}
static void e_hub_status(void) { assert(well(0) && well(1) && well(2) && s_[0].attached == 2 && model.offs[0] == 1 && usb_count.port_cycles == 1); }

static void s_hub_power(void) { if (T(1)) rig(2); if (T(6000)) hub.change = true; if (T(6500)) { assert(!hub.change); md_plug(&b[2], 0, &hub, 3); hub.change = true; } }
static void e_hub_power(void) { assert(well(0) && well(1) && well(2) && !hub.change && s_[0].attached == 1); }

static void s_enum1(void) { if (T(1)) { b[1].fail_enum = 1; rig(3); } if (T(7000)) assert(well(0) && well(1) && well(2) && !problem[0]); }
static void s_enum10(void) {
    if (T(1)) { b[1].fail_enum = 10; rig(3); }
    if (T(12000)) assert(well(0) && !well(1) && well(2) && problems_seen("port 2 of the hub doesn't answer"));
    if (AFTER(7000) && !AFTER(499000)) traffic(0, 0, 10);
    if (T(500000)) assert(b[0].frames == s_[0].out && s_[0].attached == 1);
}
static void e_enum(void) { assert(well(0) && well(1) && well(2) && s_[1].attached == 1 && !problem[0] && !model.offs[0]); }

static void s_enum_root(void) { if (T(1)) { b[0].fail_enum = 3; md_plug(&b[0], 1, NULL, 0); } if (T(10000)) assert(problems_seen("Something on the main USB port doesn't answer")); }
static void e_enum_root(void) { assert(well(0) && model.offs[1] == 3 && !model.offs[0] && !problem[0]); }

static void s_enum_hangs(void) {    // one that says "not now" for ever doesn't keep the others
    if (T(1)) { b[0].hang = true; rig(3); md_plug(&b[3], 1, NULL, 0); }
    if (T(14000)) assert(!well(0) && well(1) && well(2) && well(3));
    if (T(60000)) b[0].hang = false;
}
static void e_enum_hangs(void) { assert(well(0) && s_[1].attached == 1 && !model.offs[0]); }

static void s_mute_root(void) { if (T(1)) { b[0].mute = true; md_plug(&b[0], 0, NULL, 0); } if (T(20000)) b[0].mute = false; }
static void e_root(void) { assert(well(0)); }

// ---- boards that hang, go and come back while others work

static unsigned went[3];
static void s_hangs(void) {
    if (T(1)) rig(3);
    if (AFTER(6000)) traffic(1, 2, 10);
    if (T(8000)) { b[0].hang = true; b[0].in[4].mute = b[0].out[4].mute = true; usb_dev_net_restart(s_[0].id); }
    if (T(40000)) { assert(!well(0) && usb_count.replugs >= 1); b[0].hang = false; }
    if (T(120000)) { assert(well(0)); went[0] = s_[0].attached; md_unplug(&b[0]); }
    if (T(121000)) md_plug(&b[0], 0, &hub, 1);
    if (T(125000)) { assert(well(0)); usb_dev_replug(s_[0].id); }
    if (T(125080)) assert(!well(0));
    if (T(130000)) for (int i = 1; i < 3; i++) assert(well(i) && s_[i].attached == 1 && b[i].frames + 10 > s_[i].out && s_[i].ups == 1);
}
static void e_hangs(void) { assert(well(0) && s_[0].attached >= 4 && !model.offs[0] && !problem[0]); }

static void s_restarts(void) {      // boards restart at any time, for 20 ms to 3 s; the others go on
    static uint32_t back[3];
    if (T(1)) rig(3);
    if (!AFTER(6000)) return;
    traffic(0, 2, 10);
    for (int i = 0; i < 2; i++) {
        if (!back[i] && rand() % 4000 == 0 && !AFTER(180000)) { md_unplug(&b[i]); back[i] = fake_now() + 20 + (uint32_t)rand() % (rand() % 2 ? 300 : 3000); }
        if (back[i] && fake_now() >= back[i]) { back[i] = 0; md_plug(&b[i], 0, &hub, i + 1); }
    }
}
static void e_restarts(void) { assert(well(0) && well(1) && well(2) && s_[2].attached == 1 && s_[0].attached > 15 && !model.offs[0] && b[2].frames + 3 > s_[2].out); }

static void s_crossing(void) {      // one goes, at any moment of another one's enumeration: that one comes up as if nothing had happened
    if (T(1)) { md_plug(&hub, 0, NULL, 0); md_plug(&b[0], 0, &hub, 1); md_plug(&b[3], 1, NULL, 0); }
    if (!AFTER(5999)) return;
    uint32_t t = (fake_now() - t_begin) % 3000, k = (fake_now() - t_begin) / 3000;
    if (t == 0) md_unplug(&b[0]);
    if (t == 500) { assert(!well(0) && well(3)); md_plug(&b[0], 0, &hub, 1); }
    if (t == 500 + k * 3) md_unplug(&b[3]);
    if (t == 900) assert(well(0) && !well(3));
    if (t == 1000) md_plug(&b[3], 1, NULL, 0);
}

static void s_hub_pulled(void) {
    if (T(1)) { rig(3); md_plug(&b[3], 1, NULL, 0); }
    if (AFTER(6000)) traffic(0, 3, 10);
    if (T(8000)) md_unplug(&hub);
    if (T(9000)) { assert(well(3) && !well(0) && !problem[0]); md_plug(&hub, 0, NULL, 0); }
    if (T(15000)) { assert(well(0) && well(1) && well(2)); md_unplug(&b[0]); md_unplug(&hub); }       // the board first, the hub before it is closed
    if (T(15400)) { md_plug(&hub, 0, NULL, 0); md_plug(&b[0], 0, &hub, 1); }
}
static void e_hub_pulled(void) { assert(well(0) && well(1) && well(2) && well(3) && s_[3].attached == 1 && !usb_count.port_cycles); }

static void s_hub_silent(void) {    // the hub drops everything without a word, and comes back with a new start of its port
    if (T(1)) rig(3);
    if (T(8000)) for (int i = 0; i < 3; i++) { md_unplug(&b[i]); hub.p[i + 1].c_conn = true; }
    if (T(20000)) assert(!model.offs[0]);
    if (T(24500)) { assert(model.offs[0] == 1); for (int i = 0; i < 3; i++) md_plug(&b[i], 0, &hub, i + 1); }
}
static void e_three(void) { assert(well(0) && well(1) && well(2)); }

static void s_broken(void) {        // the data never works: replugs at growing pauses, then the hub's port, since nothing else is there
    if (T(1)) { md_plug(&hub, 0, NULL, 0); md_plug(&b[0], 0, &hub, 1); }
    if (b[0].config && !b[0].in[4].errors) b[0].in[4].errors = 1;
}
static void e_broken(void) { assert(usb_count.replugs >= 5 && usb_count.replugs < 15 && usb_count.port_cycles >= 1 && usb_count.port_cycles <= 2 && problems_seen("hangs")); }

static void s_error(void) {
    if (T(100)) md_plug(&b[0], 0, NULL, 0);
    if (T(2000)) { for (int i = 0; i < 4; i++) receive(0); b[0].in[4].errors = 1; }
    if (T(10000)) b[0].out[4].errors = 1;
    if (AFTER(9999) && !AFTER(12000)) traffic(0, 0, 10);
    if (T(20000)) { usb_dev_console(s_[0].id, true); }
    if (T(20100)) b[0].in[2].stall = true;
    if (T(22000)) md_queue(&b[0], 2, "x", 1);
}
static void e_error(void) { assert(!model.offs[0] && usb_count.repairs == 3 && b[0].frames > 100 && s_[0].printed == 1 && well(0) && s_[0].attached == 1); }

// ---- error and "channel halted" apart, and halts without an answer

static void s_split(void) {
    if (T(1)) rig(3);
    if (!AFTER(6000)) return;
    traffic(0, 2, 10);
    if (fake_now() % 20000 == 0 && !AFTER(200000)) { model.split = 1; model.split_ms = rand() % 5; model.split_how = rand() % 3; b[rand() % 2].in[4].errors = 1; }
    if (fake_now() % 20000 == 3) usb_dev_net_restart(s_[rand() % 2].id);        // the driver halts just then
}
static void e_split(void) { assert(well(0) && well(1) && well(2) && usb_count.split_errors >= 8 && !model.offs[0] && s_[2].attached == 1); }

static void s_halt_error(void) {
    if (T(1)) rig(3);
    if (!AFTER(6000)) return;
    traffic(0, 2, 10);
    if (fake_now() % 2000 == 0) { model.halt_error = 1 + rand() % 3; usb_dev_net_restart(s_[rand() % 2].id); }
}
static void e_halt_error(void) { assert(well(0) && well(1) && well(2) && !usb_count.replugs && !usb_count.repairs && s_[0].attached == 1); }

static void s_stuck(void) {         // a channel that never stops: the wait ends, its device is replugged
    if (T(1)) rig(3);
    if (AFTER(6000)) traffic(1, 2, 10);
    if (T(8000)) { model.stuck = 1; usb_dev_net_restart(s_[0].id); }
}
static void e_stuck(void) { assert(well(0) && well(1) && well(2) && s_[1].attached == 1 && s_[0].attached >= 2); }

// ---- release while transfers are under way

static void s_release(void) {
    static bool on[3] = { true, true, true };
    if (T(1)) rig(3);
    if (!AFTER(6000)) return;
    traffic(0, 2, 3);
    int i = rand() % 3;
    if (rand() % 300 == 0 && !AFTER(100000)) { on[i] = !on[i]; usb_dev_net(s_[i].id, on[i] ? i : -1); }
    if (rand() % 300 == 0 && !AFTER(100000)) { usb_dev_console(s_[i].id, rand() % 2); say(i, "abc"); }
    if (T(100001)) for (i = 0; i < 3; i++) { usb_dev_net(s_[i].id, i); usb_dev_console(s_[i].id, false); }
    if (T(99000)) for (i = 0; i < 3; i++) s_[i].in = 0;
}
static void e_release(void) { assert(well(0) && well(1) && well(2) && s_[0].attached == 1 && !usb_count.repairs && !model.lost_tokens && model_channels(0) == 11); }

// ---- adapters

static void s_adapter(void) {
    static const uint8_t out[8] = { 0xA1, 0, 0, 0, 0, 0, 0, 0 }, in[8] = { 0xA1, 0, 1, 0, 0, 0, 0, 0 }, speed[16] = { 0xA1, 0x2A, 0, 0, 0, 0, 8, 0, 0, 0xE1, 0xF5, 5, 0, 0xE1, 0xF5, 5 };
    static uint8_t f[1514];
    if (T(1)) md_plug(&odd, 0, NULL, 0);           // unknown, its network in the second configuration
    if (T(6000)) { assert(net_eth.up && odd.config == 2 && flash_has && odd.filter == 14); md_queue(&odd, 3, out, 8); md_queue(&odd, 3, speed, 16); }
    if (T(6200)) { assert(!net_eth.up); md_queue(&odd, 3, in, 8); }
    if (T(6400)) assert(net_eth.up && net_eth.mbit == 100);
    if (AFTER(6500) && !AFTER(6900) && fake_now() % 4 == 0) { md_queue(&odd, 4, f, fake_now() % 8 ? 1024 : 777); net_eth.d.send(NULL, f, 14 + rand() % 1501); net_eth.d.send(NULL, f, 128); }
    if (T(7000)) { assert(net_eth.in > 50 && odd.frames == 200); md_unplug(&odd); }
    if (T(7500)) { assert(!net_eth.there && odd.enumerations == 2); md_plug(&odd, 0, NULL, 0); }
    if (T(11000)) { assert(net_eth.up && odd.enumerations == 3); eth_named = false; listener(&(segap_event_info_t){ SEGAP_EVENT_CONFIG }, NULL); }    // remembered
    if (T(13000)) { assert(net_eth.there && !net_eth.up && model_channels(0) == 1); eth_named = true; listener(&(segap_event_info_t){ SEGAP_EVENT_CONFIG }, NULL); }
}
static void e_adapter(void) { assert(net_eth.up && model_channels(0) == 4 && !usb_count.repairs); }

// Too much current on a port: with the port still on, switched off by the hub, and a short circuit that lasts
static void s_over(void) {
    if (T(1)) rig(2);
    if (T(6000)) { assert(well(0) && well(1)); md_over_current(&hub, 1, false); }
    if (T(7000)) { assert(!hub.p[1].c_over && well(0) && s_[0].attached == 1); md_plug(&b[2], 0, &hub, 3); }       // and the hub still reports
    if (T(11000)) { assert(well(2)); md_over_current(&hub, 1, true); }
    if (T(16000)) { assert(well(0) && s_[0].attached == 2 && s_[1].attached == 1); md_unplug(&b[0]); hub.p[1].shorted = true; md_over_current(&hub, 1, true); }
    if (AFTER(17000) && !AFTER(137000)) { static int ons, was; ons += hub.p[1].c_over && !was; was = hub.p[1].c_over; if (T(136999)) assert(ons >= 3 && ons <= 6); }
    if (T(137000)) { assert(problems_seen("Something on port 1 of the hub doesn't answer")); hub.p[1].shorted = false; }
    if (T(200000)) { assert(hub.p[1].power && !problem[0]); md_plug(&b[0], 0, &hub, 1); }
}
static void e_over(void) { assert(well(0) && well(1) && well(2) && s_[1].attached == 1 && s_[2].attached == 1 && !model.offs[0]); }

// A plug that bounces at any moment after it was put in: the library's own assertions are the test
static int gap_;
static void s_bounce(void) {
    if (T(1)) { hub.stubborn_reset = gap_ & 1; rig(2); }
    if (!AFTER(5999)) return;
    const uint32_t t = (fake_now() - t_begin) % 4000, k = (fake_now() - t_begin) / 4000;
    if (t == 0) md_unplug(&b[0]);
    if (t == 500 || t == 500 + k + (uint32_t)gap_ / 2) md_plug(&b[0], 0, &hub, 1);
    if (t == 500 + k) md_unplug(&b[0]);
    if (t == 3990) assert(well(0) && well(1) && s_[1].attached == 1);
}

static void s_emptied(void) {       // pulling everything out on purpose is no fault of the hub, also when it happens again
    if (T(1)) rig(1);
    if (T(10000) || T(100000)) md_unplug(&b[0]);
    if (T(70000) || T(250000)) md_plug(&b[0], 0, &hub, 1);
    assert(!problems_seen("stopped working"));
}
static void s_hub_twice(void) {     // a hub that fails again and again keeps its boards out for seconds, not for ten minutes
    if (T(1)) rig(2);
    if (T(6000) || T(20000) || T(40000)) hub.in[1].errors = 3;
    if (T(19000) || T(39000)) assert(well(0) && well(1));
}
static void e_three2(void) { assert(well(0) && well(1) && model.offs[0] == 3); }
static void s_room_again(void) {    // eight channels: hub 2, two boards 6. The adapter gets its place as soon as a board is gone
    if (T(1)) { md_plug(&hub, 1, NULL, 0); md_plug(&b[0], 0, &hub, 1); md_plug(&b[1], 0, &hub, 2); }
    if (T(9000)) md_plug(&lan, 0, &hub, 3);
    if (T(40000)) { assert(well(0) && well(1) && !net_eth.up && problems_seen("Too many devices on the main USB port")); md_unplug(&b[0]); }
}
static void e_room_again(void) { assert(well(1) && net_eth.up && !problem[0] && !model.offs[1]); }

static void s_other(void) {
    if (T(1)) md_plug(&mouse, 0, NULL, 0);
    if (T(3000)) { assert(problems_seen("1111:2222) is neither")); md_unplug(&mouse); }
    if (T(4000)) { assert(!problem[0]); lan.pid = 0x772B; lan.vid = 0x0B95; lan.kind = M_OTHER; md_plug(&lan, 0, NULL, 0); }
    if (T(7000)) { assert(problems_seen("0b95:772b) is not supported")); }
}

// ---- random mixtures, with interrupts at any point

static void s_random(void) {
    static uint32_t quiet_at;
    if (T(1)) { rig(3); md_plug(&b[3], 1, NULL, 0); fake_races = true; }
    if (!quiet_at) quiet_at = 1200000;
    if (AFTER(quiet_at)) {              // then all is well again
        if (T(quiet_at + 1)) {
            memset(&model, 0, offsetof(typeof(model), lost_tokens));
            for (int i = 0; i < 4; i++) { b[i].mute = b[i].hang = false; b[i].hang_req = -1; b[i].fail_enum = 0; for (int k = 0; k < 5; k++) b[i].in[k].mute = b[i].out[k].mute = false; }
            hub.in[1].errors = 0;
            if (!hub.plugged) md_plug(&hub, 0, NULL, 0);
            for (int i = 0; i < 4; i++) { if (!b[i].plugged) md_plug(&b[i], i == 3, i < 3 ? &hub : NULL, i < 3 ? i + 1 : 0); if (s_[i].id) usb_dev_net(s_[i].id, i); }
        }
        return;
    }
    traffic(0, 3, 30);
    if (rand() % 400) return;
    int i = rand() % 4, r = rand() % 60;
    mdev_t *d = &b[i];
    if (r < 8) { if (d->plugged) md_unplug(d); }
    else if (r < 24) { if (!d->plugged && (i == 3 || hub.plugged)) { int at = i == 3 ? 0 : i + 1; md_plug(d, i == 3, i == 3 ? NULL : &hub, at); } }
    else if (r == 24) md_unplug(&hub);
    else if (r < 28) { if (!hub.plugged) { for (int k = 1; k < 4; k++) hub.p[k].d = b[k - 1].plugged ? &b[k - 1] : NULL; md_plug(&hub, 0, NULL, 0); } }
    else if (r == 28) d->hang = true;
    else if (r == 29) d->hang_req = "\x0B\x80\x01\x06\x22\x43"[rand() % 6];
    else if (r < 33) { d->hang = d->mute = false; d->hang_req = -1; }
    else if (r == 33) d->mute = rand() % 2;
    else if (r == 34) d->fail_enum = rand() % 3;
    else if (r < 38) d->in[rand() % 5].errors = 1;
    else if (r < 40) d->out[2 + 2 * (rand() % 2)].errors = 1;
    else if (r == 40) d->in[2 + 2 * (rand() % 2)].stall = true;
    else if (r == 41) hub.in[1].errors = rand() % 4;
    else if (r == 42) hub.change = true;
    else if (r < 45) { model.split = 1; model.split_ms = rand() % 4; model.split_how = rand() % 3; }
    else if (r == 45) { if (rand() % 4) model.halt_error = 1; else model.stuck = 1; }
    else if (!s_[i].id) return;
    else if (r < 48) usb_dev_net(s_[i].id, rand() % 2 ? i : -1);
    else if (r == 48) usb_dev_net_restart(s_[i].id);
    else if (r == 49) usb_dev_replug(s_[i].id);
    else { usb_dev_console(s_[i].id, rand() % 2); say(i, "config set {}\n"); d->con_n = 0; }
}
static void e_random(void) { for (int i = 0; i < 4; i++) if (!well(i)) { printf("board %d: %d %d net %d, \"%s\"\n", i, s_[i].attached, s_[i].detached, s_[i].net, problem); abort(); } }

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    only = argc > 1 && atoi(argv[1]) == 0 ? argv[1] : NULL;
    scenario("normal", 9000, s_normal, e_normal);
    scenario("long command", 8000, s_long, e_long);
    scenario("jtag first", 12000, s_jtag, e_jtag);
    scenario("the rig", 21000, s_rig, e_rig);
    scenario("any order", 13000, s_late_hub, e_late_hub);
    scenario("conversations", 60000, s_talk, e_talk);
    scenario("idle console", 32000, s_idle, e_idle);
    scenario("sixteen", 25000, s_sixteen, e_sixteen);
    scenario("crowd", 40000, s_crowd, e_crowd);
    scenario("hub status", 30000, s_hub_status, e_hub_status);
    scenario("hub power", 12000, s_hub_power, e_hub_power);
    scenario("enumeration fails once", 7000, s_enum1, e_enum);
    scenario("enumeration fails ten times", 560000, s_enum10, e_enum);
    scenario("enumeration fails, direct", 40000, s_enum_root, e_enum_root);
    scenario("enumeration hangs", 140000, s_enum_hangs, e_enum_hangs);
    scenario("mute, direct", 100000, s_mute_root, e_root);
    scenario("one hangs", 140000, s_hangs, e_hangs);
    scenario("restarts", 200000, s_restarts, e_restarts);
    scenario("crossing", 290000, s_crossing, NULL);
    scenario("hub pulled", 24000, s_hub_pulled, e_hub_pulled);
    scenario("hub silent", 34000, s_hub_silent, e_three);
    scenario("always broken", 900000, s_broken, e_broken);
    scenario("single errors", 30000, s_error, e_error);
    scenario("split errors", 230000, s_split, e_split);
    scenario("halt meets error", 60000, s_halt_error, e_halt_error);
    scenario("stuck channel", 40000, s_stuck, e_stuck);
    scenario("release under way", 110000, s_release, e_release);
    scenario("adapter", 17000, s_adapter, e_adapter);
    scenario("other devices", 8000, s_other, NULL);
    scenario("over-current", 205000, s_over, e_over);
    for (gap_ = 2; gap_ <= 25; gap_ += gap_ < 8 ? 1 : 8) { char n[32]; snprintf(n, sizeof n, "bounce %d", gap_); scenario(n, 4000 * 142, s_bounce, NULL); }
    scenario("emptied", 255000, s_emptied, NULL);
    scenario("hub fails again", 75000, s_hub_twice, e_three2);
    scenario("room again", 46000, s_room_again, e_room_again);
    int seeds = argc > 1 && atoi(argv[1]) ? atoi(argv[1]) : only ? 400 : 8;
    for (int i = 1; i <= seeds; i++) { char n[32]; snprintf(n, sizeof n, "random %d", i); srand((unsigned)i); scenario(n, 1900000, s_random, e_random); }
    reap(true);
    printf("usb_dev: all scenarios passed (%d random ones, %d h of bus time)\n", seeds, seeds * 1900 / 3600);
}
