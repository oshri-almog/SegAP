// test/run.sh usbport: the main port's job at the start, and what it decides. usbport.c is included, usbnet.c is played.
#include <setjmp.h>
#include <stdarg.h>
#include "../../src/usbport.c"

int64_t fake_us;
int fake_heap = -1, USB_WRAP;
size_t fake_free = 150000;
TaskHandle_t fake_task;
static int reason = ESP_RST_SW;
int esp_reset_reason(void) { return reason; }
static int computer_from, computer_to;      // ms after the start in which one is seen
static void pass(TickType_t t) { fake_us += t * 1000; }
void (*fake_wait)(TickType_t) = pass;
static void (*started)(void *);
static bool no_task;
BaseType_t xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *to, uint32_t caps) {
    (void)stack; (void)arg; (void)to;
    assert(!strcmp(name, "sg_port") && prio == 10 && caps == INTERNAL);
    if (no_task) return 0;
    started = fn;
    return pdPASS;
}

// ---- SegAP
static segap_board_t board = { .usb_main = true };
static segap_plan_t plan = { .number = 7 };
static bool no_plan, allowed = true;
static segap_safe_t safe;
static bool usb_runs = true;
bool segap_usb_running(void) { return usb_runs; }
static int done, failed, otg, starts, follower;
static uint32_t done_number;
static char told[200];
static segap_event_fn listener;
static esp_err_t net_result;
static jmp_buf running;
const segap_board_t *segap_board(void) { return &board; }
segap_plan_t *segap_plan_get(void) { if (no_plan) return NULL; segap_plan_t *p = malloc(sizeof *p); *p = plan; return p; }
void segap_plan_free(segap_plan_t *p) { free(p); }
segap_safe_t segap_safe_mode(void) { return safe; }
bool segap_safe_allows(const char *part) { assert(!strcmp(part, "usbport")); return allowed; }
void segap_starting(const char *driver) { if (driver) { assert(!strcmp(driver, "usbport")); starts++; } else starts += 100; }
void segap_cfg_follower(segap_step_t s) { assert(s == SEGAP_STEP_RESTART); follower++; }
void segap_cfg_step_done(segap_step_t s, uint32_t n) { assert(s == SEGAP_STEP_RESTART); done++; done_number = n; }
void segap_cfg_step_failed(segap_step_t s, const char *w) { assert(s == SEGAP_STEP_RESTART); failed++; snprintf(told, sizeof told, "%s", w); }
esp_err_t segap_listen(segap_event_fn fn, void *arg) { assert(!arg); listener = fn; return ESP_OK; }
void segap_main_port_otg(void) { otg++; }
bool segap_main_port_computer(void) { int ms_ = (int)(fake_us / 1000); return ms_ >= computer_from && ms_ < computer_to; }
void segap_log(esp_log_level_t l, const char *tag, const char *format, ...) { (void)l; (void)tag; (void)format; }
esp_err_t segap_fail(segap_why_t *w, esp_err_t e, const char *format, ...) {
    va_list a;
    va_start(a, format);
    if (w) vsnprintf(w->text, sizeof w->text, format, a);
    va_end(a);
    return e;
}
static int replans;
esp_err_t usbnet_start(segap_why_t *w) { return net_result ? segap_fail(w, net_result, "no PHY") : ESP_OK; }
void usbnet_run(void) { longjmp(running, 1); }
segap_usbport_state_t usbnet_state(segap_why_t *w) { (void)w; return SEGAP_USBPORT_WAITING; }
void usbnet_replan(void) { replans++; }
static int flashes, restarts;
void usbnet_flash(void) { flashes++; }
void segap_restart(const char *w, uint32_t delay) { assert(w && delay); restarts++; }

// One start of the device; `note` is what survives it.
static segap_usbport_state_t start(int use) {
    plan.usbport.use = use;
    done = failed = otg = starts = follower = 0;
    told[0] = 0;
    started = NULL;
    listener = NULL;
    boards = false;
    fake_us = 0;
    atomic_store(&job, PORT_CONSOLE);
    atomic_store(&why, NULL);
    segap_usbport_start();
    assert(follower == 1 && listener);
    bool takes = segap_usbport_takes_boards();
    if (started && !setjmp(running)) started(NULL);
    assert(takes == segap_usbport_takes_boards());      // segap_usb asks once
    segap_why_t w = { 0 };
    segap_usbport_state_t s = segap_usbport_state(&w);
    assert(done + failed == 1);
    assert(!failed || told[0]);
    if (s == SEGAP_USBPORT_ERROR || s == SEGAP_USBPORT_HELD) assert(failed && w.text[0]);
    return s;
}

static void starts_(void) {
    assert(start(SEGAP_PORT_CONSOLE) == SEGAP_USBPORT_CONSOLE && done && done_number == 7 && !started);
    no_plan = true;
    segap_usbport_start();
    assert(segap_usbport_state(NULL) == SEGAP_USBPORT_CONSOLE && !started);
    no_plan = false;

    assert(start(SEGAP_PORT_BOARDS) == SEGAP_USBPORT_BOARDS && done && otg == 1 && segap_usbport_takes_boards() && starts == 101);
    assert(fake_us == PORT_WAIT_MS * 1000);
    usb_runs = false;           // nobody would serve it: the wires stay where they are
    assert(start(SEGAP_PORT_BOARDS) == SEGAP_USBPORT_ERROR && !otg && strstr(told, "restart this device"));
    usb_runs = true;
    assert(start(SEGAP_PORT_NETWORK) == SEGAP_USBPORT_WAITING && done && otg == 0 && !segap_usbport_takes_boards() && starts == 101);

    // a computer on the port: it matters for boards only, and only one that is seen in the 4 s
    computer_from = 1500; computer_to = 1800;
    assert(start(SEGAP_PORT_BOARDS) == SEGAP_USBPORT_HELD && !otg && strstr(told, "unplug it, then switch again") && segap_usbport_takes_boards());
    plan.usbport.use = SEGAP_PORT_CONSOLE;      // the trial has gone back: nothing is wrong any more
    listener(&(segap_event_info_t){ .id = SEGAP_EVENT_CONFIG }, NULL);
    segap_why_t w = { 0 };
    assert(segap_usbport_state(&w) == SEGAP_USBPORT_CONSOLE && !w.text[0]);
    assert(start(SEGAP_PORT_NETWORK) == SEGAP_USBPORT_WAITING && done);
    listener(&(segap_event_info_t){ .id = SEGAP_EVENT_CONFIG }, NULL);
    listener(&(segap_event_info_t){ .id = SEGAP_EVENT_ONLINE }, NULL);
    assert(replans == 1);
    computer_from = 4500; computer_to = 9999;
    assert(start(SEGAP_PORT_BOARDS) == SEGAP_USBPORT_BOARDS);
    computer_to = 0;

    board.usb_main = false;
    assert(start(SEGAP_PORT_BOARDS) == SEGAP_USBPORT_ERROR && !started && start(SEGAP_PORT_NETWORK) == SEGAP_USBPORT_ERROR && !started);
    board.usb_main = true;
    allowed = false;
    assert(start(SEGAP_PORT_NETWORK) == SEGAP_USBPORT_ERROR && strstr(told, "crashed three times") && strlen(told) < 199);
    safe = SEGAP_SAFE_1;
    assert(start(SEGAP_PORT_BOARDS) == SEGAP_USBPORT_CONSOLE && failed && !segap_usbport_takes_boards() && strstr(told, "Safe mode"));
    allowed = true;
    assert(start(SEGAP_PORT_BOARDS) == SEGAP_USBPORT_BOARDS);   // the way to the server
    safe = SEGAP_SAFE_NO;
    fake_free = PORT_MIN_FREE - 1;
    assert(start(SEGAP_PORT_NETWORK) == SEGAP_USBPORT_ERROR && strstr(told, "memory") && starts == 0);
    fake_free = 150000;
    net_result = ESP_ERR_NO_MEM;
    assert(start(SEGAP_PORT_NETWORK) == SEGAP_USBPORT_ERROR && !strcmp(told, "no PHY"));
    net_result = ESP_OK;
    no_task = true;
    assert(start(SEGAP_PORT_BOARDS) == SEGAP_USBPORT_ERROR);
    no_task = false;
}

// The plan changed while the port waited
static void change(TickType_t t) { pass(t); if (fake_us == 2000000) plan.number++; }
static void change_use(TickType_t t) { pass(t); if (fake_us == 2000000) { plan.number++; plan.usbport.use = SEGAP_PORT_CONSOLE; } }
static void newer_plan(void) {
    fake_wait = change;
    assert(start(SEGAP_PORT_BOARDS) == SEGAP_USBPORT_BOARDS && done_number == plan.number);
    fake_wait = change_use;             // another job already: this step stays open, the store restarts the device
    done = failed = 0;
    plan.usbport.use = SEGAP_PORT_BOARDS;
    fake_us = 0;
    started = NULL;
    segap_usbport_start();
    started(NULL);
    assert(!done && !failed);
    fake_wait = pass;
}

static void flashing(void) {
    assert(start(SEGAP_PORT_NETWORK) == SEGAP_USBPORT_WAITING);     // the console's command: the adapter says goodbye first
    segap_usbport_flash();
    assert(flashes == 1 && !restarts);
    assert(start(SEGAP_PORT_BOARDS) == SEGAP_USBPORT_BOARDS);
    segap_usbport_flash();
    assert(flashes == 1 && restarts == 1 && start(SEGAP_PORT_BOARDS) == SEGAP_USBPORT_CONSOLE && start(SEGAP_PORT_BOARDS) == SEGAP_USBPORT_BOARDS);
    usbport_mark_flash();
    assert(start(SEGAP_PORT_NETWORK) == SEGAP_USBPORT_CONSOLE && !started && done);     // one start only
    assert(start(SEGAP_PORT_NETWORK) == SEGAP_USBPORT_WAITING);
    usbport_mark_flash();
    assert(start(SEGAP_PORT_BOARDS) == SEGAP_USBPORT_CONSOLE && !segap_usbport_takes_boards());
    usbport_mark_flash();
    reason = ESP_RST_POWERON;
    assert(start(SEGAP_PORT_NETWORK) == SEGAP_USBPORT_WAITING);
    reason = ESP_RST_SW;
    srand(1);
    for (int i = 0; i < 100000; i++) {  // whatever the memory held
        for (size_t k = 0; k < sizeof note; k++) ((uint8_t *)&note)[k] = (uint8_t)rand();
        assert(!port_note_take(&note));
    }
    for (size_t bit = 0; bit < sizeof note * 8; bit++) {
        port_note_set(&note);
        ((uint8_t *)&note)[bit / 8] ^= (uint8_t)(1 << bit % 8);
        assert(!port_note_take(&note));
    }
    memset(&note, 0, sizeof note);
    assert(!port_note_take(&note));
}

static bool moves(const char *steps, uint32_t baud, uint32_t each) {       // "dr dr ...", 0 or 1
    static uint32_t now = 1000;
    port_lines_t l = { .baud = baud };
    bool yes = false;
    for (const char *s = steps; *s; s += s[2] ? 3 : 2, now += each) yes |= port_lines(&l, s[0] == '1', s[1] == '1', now);
    return yes;
}
static void lines(void) {
    assert(moves("01 10 00", 115200, 100) && moves("01 11 10 00", 115200, 50) && moves("00 01 01 11 10 10 00", 921600, 60));
    assert(moves("10 00", 1200, 10) && moves("11 01", 1200, 10));
    assert(!moves("10 00", 115200, 10) && !moves("11 00 11 00", 115200, 10) && !moves("10 11 01 00 10 11 01 00", 9600, 20));
    assert(!moves("01 10 00", 115200, 600));        // a terminal that leaves RTS on, opened again later
    assert(!moves("01 00 10 00", 115200, 50));
}

static void stalls(void) {
    port_stall_t s = { 0 };
    uint32_t now = 5000;
    assert(!port_stall(&s, false, false, now));
    for (int i = 0; i < 1000; i++) assert(!port_stall(&s, true, true, now += 50));
    for (int i = 0; i < 20; i++) assert(!port_stall(&s, true, false, now += 50));
    assert(port_stall(&s, true, false, now += 50) && s.limit == 4000);
    assert(!port_stall(&s, true, false, now + 4000) && port_stall(&s, true, false, now += 4001));
    for (int i = 0; i < 5; i++) port_stall(&s, true, false, now += 60001);
    assert(s.limit == 60000);
    assert(!port_stall(&s, false, false, now += 120001) && s.limit == PORT_STALL_MS);
    now = UINT32_MAX - 300;             // the clock runs over
    port_stall(&s, false, false, now);
    assert(!port_stall(&s, true, false, now + 900) && port_stall(&s, true, false, now + 1100));
}

static void ring(void) {
    uint8_t mem[37], b[64], want = 0, have = 0;
    port_ring_t r = { mem, sizeof mem, 0, 0 }, none = { 0 };
    srand(2);
    for (int i = 0; i < 100000; i++) {
        size_t n = (size_t)rand() % 50;
        for (size_t k = 0; k < n; k++) b[k] = (uint8_t)(want + k);
        size_t put = port_ring_put(&r, b, n);
        assert(put <= n && port_ring_count(&r) <= sizeof mem && (put == n || port_ring_count(&r) == sizeof mem));
        want = (uint8_t)(want + put);
        n = port_ring_get(&r, b, (size_t)rand() % 50);
        for (size_t k = 0; k < n; k++) assert(b[k] == have++);
    }
    r = (port_ring_t){ mem, sizeof mem, 0, 0 };
    port_ring_push(&r, (const uint8_t *)"0123456789", 10);
    port_ring_push(&r, (const uint8_t *)"abcdefghijklmnopqrstuvwxyzABCDEFG", 33);
    size_t n = port_ring_get(&r, b, 64);
    assert(n == 37 && !memcmp(b, "6789abcdefghijklmnopqrstuvwxyzABCDEFG", 37));
    memset(b, 'x', 60);
    b[59] = 'y';
    port_ring_push(&r, b, 60);
    assert(port_ring_get(&r, b, 64) == 37 && b[36] == 'y');
    port_ring_push(&none, b, 5);
    assert(!port_ring_put(&none, b, 5) && !port_ring_get(&none, b, 5));
}

int main(void) {
    starts_();
    newer_plan();
    flashing();
    lines();
    stalls();
    ring();
    printf("usbport: start, held, safe mode, flashing, lines, stall, ring fine\n");
}
