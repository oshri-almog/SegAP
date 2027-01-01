// Ethernet: the rules (eth_rules.c) against models of the five chips on a wire that may be bad, and eth.c from the plan to the port.
#include "eth.c"

static int checks, failed;
#define CHECK(x) do { checks++; if (!(x)) { failed++; printf("%d: %s\n", __LINE__, #x); } } while (0)

// ---------------------------------------------------------------- a module on the wires
enum { DM, CH, KSZ, W61, W55 };         // as in eth_chips
static struct {
    int chip;                           // -1 = none
    int good_mhz, mhz;                  // above good_mhz bits fall over
    uint8_t idle;                       // what the wire reads when nobody drives it
    bool waiting, no_irq, bus_dead, bad_writes;
    uint8_t wiz[2][65536], dav[128], ksz[256];
    unsigned asked, flips;
} m;

static void module_reset(void) {
    memset(m.wiz, 0, sizeof m.wiz);
    memset(m.dav, 0, sizeof m.dav);
    memset(m.ksz, 0, sizeof m.ksz);
    if (m.chip == W55) m.wiz[0][0x39] = 4;
    if (m.chip == W61) { m.wiz[0][0] = 0x61; m.wiz[0][2] = 0x46; m.wiz[0][3] = 0x61; }
    if (m.chip == DM) memcpy(m.dav + 0x28, "\x46\x0A\x51\x90", 4);
    if (m.chip == CH) memcpy(m.dav + 0x28, "\x00\x1C\x51\x91", 4);
    if (m.chip == KSZ) { m.ksz[0xC0] = 0x72; m.ksz[0xC1] = 0x88; }
}
static void module(int chip, int good_mhz) {
    memset(&m, 0, sizeof m);
    m.chip = chip;
    m.good_mhz = good_mhz;
    module_reset();
}

static bool wire(void *arg, const uint8_t *given, uint8_t *in, size_t n) {
    uint8_t out[16];
    m.asked++;
    if (m.bus_dead) return false;
    memcpy(out, given, n);
    memset(in, m.idle, n);
    if (m.chip < 0) return true;
    bool bad = m.mhz > m.good_mhz;
    if (m.bad_writes && out[0] >> 6 == 1) out[n - 1] ^= 4;      // KSZ8851SNL
    if (bad) out[n - 1] ^= (uint8_t)(++m.flips % 3 == 0);
    if (m.chip == W55 || m.chip == W61) {
        m.wiz[1][m.chip == W55 ? 2 : 0x20] = m.waiting ? 4 : 0;
        unsigned at = (unsigned)(out[0] << 8 | out[1]), block = out[2] >> 3;
        bool locked = m.chip == W61 && at >= 0x4120 && at < 0x41F5 && m.wiz[0][0x41F5] != 0x3A;
        for (size_t i = 3; i < n && block < 2; i++, at++) {
            if (!(out[2] & 4)) in[i] = m.wiz[block][at];
            else if (!locked) m.wiz[block][at] = out[i];
        }
    } else if (m.chip == KSZ) {
        m.ksz[0x93] = m.waiting ? 0x20 : 0;
        unsigned w = (unsigned)(out[0] << 8 | out[1]), at = (w >> 4 & 0x3F) << 2, be = w >> 10 & 15;
        if (be == 12) at += 2;
        if (be == 3 || be == 12) for (size_t i = 2; i < n; i++, at++) {
            if (w >> 14 == 0) in[i] = m.ksz[at];
            else if (w >> 14 == 1) m.ksz[at] = out[i];
        }
    } else {
        m.dav[0x7E] = m.waiting ? 1 : 0;
        if (!(out[0] & 0x80)) for (size_t i = 1; i < n; i++) in[i] = m.dav[out[0]];
        else if (n > 1) m.dav[out[0] & 0x7F] = out[1];
    }
    if (bad && m.flips % 2) in[n - 1] ^= 0x10;
    return true;
}

static void test_chips(void) {
    for (int c = 0; c < ETH_CHIPS; c++) {
        module(c, 80);
        CHECK(eth_chip_find(wire, NULL) == c && eth_chip_by_key(eth_chips[c].key) == c);
        CHECK(eth_line_ok(c, wire, NULL));
        CHECK(eth_chip_find(wire, NULL) == c);      // the patterns don't change who it is
        CHECK(!eth_ask(&eth_chips[c].got, wire, NULL));
        m.waiting = true;
        CHECK(eth_ask(&eth_chips[c].got, wire, NULL));
        m.mhz = 100;
        CHECK(!eth_line_ok(c, wire, NULL));
        m.mhz = 5;
        m.bus_dead = true;
        CHECK(eth_chip_find(wire, NULL) == -1 && !eth_line_ok(c, wire, NULL));
    }
    module(-1, 80);
    CHECK(eth_chip_find(wire, NULL) == -1);
    m.idle = 0xFF;
    CHECK(eth_chip_find(wire, NULL) == -1);
    CHECK(eth_chip_by_key("enc28j60") == -1);
    CHECK(eth_mhz_below(40) == 20 && eth_mhz_below(20) == 10 && eth_mhz_below(10) == 5 && !eth_mhz_below(5));
}

// The searching itself must not write: one chip's question is another one's command
static void test_search_only_reads(void) {
    for (int c = 0; c < ETH_CHIPS; c++) {
        module(c, 80);
        static uint8_t wiz[2][65536], dav[128], ksz[256];
        memcpy(wiz, m.wiz, sizeof wiz); memcpy(dav, m.dav, sizeof dav); memcpy(ksz, m.ksz, sizeof ksz);
        for (int i = 0; i < ETH_CHIPS; i++) eth_chip_there(i, wire, NULL);
        CHECK(!memcmp(wiz, m.wiz, sizeof wiz) && !memcmp(dav, m.dav, sizeof dav) && !memcmp(ksz, m.ksz, sizeof ksz));
    }
}

static const eth_phy_t no_phy = { -1, -1, -1, -1, -1 }, ip101 = { 1, 31, 52, 50, 51 };
static const eth_pins_t none = { -1, -1, -1, -1, -1, -1 }, usual = { 20, 21, 22, 23, 51, -1 };

static void test_want(void) {
    int8_t pins[ETH_PINS];
    CHECK(eth_want("", none, true, no_phy, usual).kind == ETH_NOTHING);
    CHECK(eth_want("none", none, true, ip101, none).kind == ETH_NOTHING);
    CHECK(eth_want("", none, false, ip101, none).kind == ETH_NOTHING);
    eth_want_t w = eth_want("", none, true, ip101, none);
    CHECK(w.kind == ETH_PHY && w.own && w.phy.mdio == 52 && eth_want_pins(&w, pins) == 10);
    w = eth_want("rmii", none, true, no_phy, usual);
    CHECK(w.kind == ETH_PHY && !w.own && w.phy.address == -1 && w.phy.clk == 50 && w.phy.reset == -1 && eth_want_pins(&w, pins) == 9);
    w = eth_want("auto", none, false, no_phy, usual);
    CHECK(w.kind == ETH_MODULE && w.chip == -1 && w.pins.sclk == 20 && w.pins.irq == 51 && eth_want_pins(&w, pins) == 5 && pins[4] == 51);
    eth_pins_t mine = { 4, 5, 28, 29, -1, 30 };
    w = eth_want("w5500", mine, false, no_phy, usual);
    CHECK(w.chip == W55 && w.pins.sclk == 4 && w.pins.irq == -1 && eth_want_pins(&w, pins) == 5 && pins[4] == 30);
    CHECK(eth_want("enc28j60", none, true, no_phy, usual).kind == ETH_NOTHING);
    eth_want_t a = eth_want("auto", none, false, no_phy, usual), b = eth_want("auto", none, true, no_phy, usual);
    CHECK(!memcmp(&a, &b, sizeof a));           // a new role of the port doesn't touch the module
}

static void test_rules(void) {
    eth_levels_t follows = { .down_low = true, .up_high = true }, high = { .down_high = true, .up_high = true }, low = { .down_low = true, .up_low = true },
                 moves = { .down_low = true, .down_high = true, .up_high = true }, moves_up = { .down_low = true, .up_low = true, .up_high = true };
    for (int k = 0; k < 4; k++) {
        bool select = k & 1, sure = k & 2;
        CHECK(eth_pin_free(follows, select, sure));
        CHECK(!eth_pin_free(moves, select, sure) && !eth_pin_free(moves_up, select, sure));
        CHECK(eth_pin_free(high, select, sure) == (select || sure));
        CHECK(eth_pin_free(low, select, sure) == sure);
    }
    eth_watch_t w;
    eth_watch_start(&w, 1000);
    CHECK(w.due == 11000);
    CHECK(eth_watch_id(&w, 11000, false, false) == ETH_GO_ON && w.due == 12000);
    CHECK(eth_watch_id(&w, 12000, false, false) == ETH_GO_ON);
    CHECK(eth_watch_id(&w, 13000, true, false) == ETH_GO_ON && w.due == 23000);
    CHECK(eth_watch_id(&w, 23000, false, false) == ETH_GO_ON && eth_watch_id(&w, 24000, false, false) == ETH_GO_ON);
    CHECK(eth_watch_id(&w, 25000, false, false) == ETH_SILENT);
    eth_watch_start(&w, 0);
    CHECK(eth_watch_id(&w, 1, true, true) == ETH_GO_ON && eth_watch_id(&w, 2, true, true) == ETH_GO_ON);
    CHECK(eth_watch_id(&w, 70000, true, true) == ETH_GO_ON);        // long ago: counted anew
    CHECK(eth_watch_id(&w, 70001, true, true) == ETH_GO_ON && eth_watch_id(&w, 70002, true, true) == ETH_RESTART);

    eth_spin_t s = { 0 };
    bool round = false;
    for (int t = 0; t < 1000000; t += 250) round |= eth_spin(&s, t);        // four reads a millisecond, for a second
    CHECK(!round);
    for (int t = 1000000; t < 1100000 && !round; t += 20) round = eth_spin(&s, t);
    CHECK(round);

    char t[48];
    eth_text_pins(t, sizeof t, (const int8_t[]){ 20, 21, 22, 23 }, 4);
    CHECK(!strcmp(t, "GPIO20, 21, 22 and 23"));
    eth_text_pins(t, 10, (const int8_t[]){ 20, 21, 22, 23 }, 4);
    CHECK(!strcmp(t, "GPIO20, 2"));
}

// ---------------------------------------------------------------- the world around eth.c
static int64_t now_ms = 1000;
static uint32_t notes;
size_t fake_free = 100000;
static segap_plan_t plan;
static bool have_plan = true, allowed = true, no_button;
static segap_event_fn listener;
static int taken_by_gps = -1, claims[64];
static int starting, started;
static eth_levels_t levels[64];
static esp_err_t start_error;

static struct {
    int adds, starts, stops, silent_stops, resets, gone, links_up, links_down, frames_in, logs;
    bool bus, driver, poll, present, up;
    uint16_t mbit;
    char model[16], problem[120];
    bool cable, cable_fell;
    uint32_t frames;
} hw;

const char *esp_err_to_name(esp_err_t e) { return e == ESP_ERR_TIMEOUT ? "ESP_ERR_TIMEOUT" : "ESP_FAIL"; }
int64_t esp_timer_get_time(void) { return now_ms * 1000; }
void vTaskDelay(TickType_t t) { now_ms += t; }
void fake_notify(uint32_t bits) { notes |= bits; }
int fake_task(void (*fn)(void *), TaskHandle_t *out) { *out = (void *)fn; return pdPASS; }

segap_plan_t *segap_plan_get(void) {
    segap_plan_t *p = have_plan ? malloc(sizeof *p) : NULL;
    if (p) *p = plan;
    return p;
}
void segap_plan_free(segap_plan_t *p) { free(p); }
static segap_board_t board = { .button = 35, .eth = { -1, -1, -1, -1, -1 }, .eth_spi = { 20, 21, 22, 23, 51, -1 } };
const segap_board_t *segap_board(void) { return &board; }
const segap_ident_t *segap_ident(void) { static segap_ident_t i; i.flags = no_button ? SEGAP_FLAG_NO_BUTTON : 0; return &i; }
bool segap_safe_allows(const char *part) { return allowed; }
segap_safe_t segap_safe_mode(void) { return SEGAP_SAFE_1; }
void segap_starting(const char *d) { if (d) starting++; else started++; }
esp_err_t segap_listen(segap_event_fn fn, void *arg) { listener = fn; return ESP_OK; }
bool segap_pin_ok(int g, bool output, segap_why_t *why) { return g != 34; }
esp_err_t segap_pin_claim(int g, const char *owner, segap_why_t *why) {
    if (g == taken_by_gps) { strcpy(why->text, "GPS uses it"); return ESP_ERR_INVALID_STATE; }
    claims[g]++;
    return ESP_OK;
}
void segap_pin_release(int g, const char *owner) { claims[g]--; }
static int all_claims(void) { int n = 0; for (int i = 0; i < 64; i++) { CHECK(claims[i] == 0 || claims[i] == 1); n += claims[i]; } return n; }
void segap_mac(segap_mac_t kind, int n, uint8_t out[6]) { memcpy(out, "\x0E\x5E\xA1\x00\x00\x01", 6); }
void segap_log(esp_log_level_t l, const char *tag, const char *f, ...) {
    hw.logs++;
    if (!getenv("SHOW")) return;
    va_list a;
    va_start(a, f);
    printf("%8.1f ", now_ms / 1000.0);
    vprintf(f, a);
    puts("");
    va_end(a);
}

int segap_net_port_add(const segap_port_driver_t *d) {
    CHECK(!strcmp(d->name, "eth") && d->send == eth_hw_send && d->mac[1] == 0x5E);
    hw.adds++;
    hw.present = true;
    strcpy(hw.model, d->model);
    return 0;
}
void segap_net_port_link(int p, bool up, uint16_t mbit) { CHECK(!p); *(up ? &hw.links_up : &hw.links_down) += 1; hw.up = up; hw.mbit = mbit; }
void segap_net_port_input(int p, void *f, size_t n) { hw.frames_in++; free(f); }
void segap_net_port_problem(int p, const char *t) { CHECK(!t || strlen(t) < sizeof hw.problem); strlcpy(hw.problem, t ? t : "", sizeof hw.problem); }
void segap_net_port_gone(int p) { hw.gone++; hw.present = false; }

esp_err_t eth_hw_init(void) { return ESP_OK; }
void eth_hw_levels(const int8_t *pins, int n, eth_levels_t *out) { CHECK(!hw.bus); now_ms += 200; for (int i = 0; i < n; i++) out[i] = levels[pins[i]]; }
esp_err_t eth_hw_bus(const eth_pins_t *p) { CHECK(!hw.bus); hw.bus = true; m.mhz = 5; return ESP_OK; }
void eth_hw_reset(void) { CHECK(hw.bus && !hw.driver); hw.resets++; module_reset(); }
esp_err_t eth_hw_rate(int mhz) { CHECK(hw.bus && !hw.driver); m.mhz = mhz; return ESP_OK; }
bool eth_hw_xfer(void *arg, const uint8_t *out, uint8_t *in, size_t n) { CHECK(hw.bus); return wire(arg, out, in, n); }
void eth_hw_bus_end(void) { CHECK(!hw.driver); hw.bus = false; }
esp_err_t eth_hw_start(const eth_want_t *w, int c, bool poll, const uint8_t mac[6]) {
    CHECK(!hw.driver && hw.bus == (w->kind == ETH_MODULE));
    if (start_error) return start_error;
    hw.starts++;
    hw.driver = true;
    hw.poll = poll;
    hw.frames = 0;
    hw.cable = hw.cable_fell = false;
    return ESP_OK;
}
void eth_hw_stop(bool no_answer) { CHECK(hw.driver); hw.driver = false; hw.stops++; hw.silent_stops += no_answer; }
void eth_hw_calm(void) { }
esp_err_t eth_hw_send(void *arg, const void *frame, size_t n) { return ESP_OK; }
bool eth_hw_link(uint16_t *mbit, bool *fell) { *fell = hw.cable_fell; hw.cable_fell = false; *mbit = 100; return hw.cable; }
uint32_t eth_hw_frames(void) { return hw.frames; }
bool eth_hw_irq_idle(void) { return m.no_irq; }

static int64_t wake;
static void run(int64_t t) {        // ms
    for (int64_t end = now_ms + t; now_ms < end;) {
        if (!notes && now_ms < wake) { now_ms = wake < end ? wake : end; continue; }
        uint32_t bits = notes;
        notes = 0;
        int64_t s = work(bits);
        wake = s == NEVER ? INT64_MAX : now_ms + (s < 1 ? 1 : s);
    }
}
static void cable(bool in) { hw.cable = in; if (!in) hw.cable_fell = true; notes |= ETH_NOTE_LINK; }
static segap_eth_state_t state(char *text) {
    char model[16];
    segap_why_t why;
    segap_eth_state_t s = segap_eth_state(model, &why);
    strcpy(text, why.text);
    return s;
}
static void configure(const char *name) {
    strcpy(plan.eth.module, name);
    plan.eth.sclk = plan.eth.mosi = plan.eth.miso = plan.eth.cs = plan.eth.irq = plan.eth.rst = -1;
    listener(&(segap_event_info_t){ .id = SEGAP_EVENT_CONFIG, .flags = SEGAP_CFG_PORTS }, NULL);
    run(5000);
}

static void test_flow(void) {
    char t[200];
    for (int i = 0; i < 64; i++) levels[i] = (eth_levels_t){ .down_low = true, .up_high = true };

    allowed = false;
    CHECK(segap_eth_start() == ESP_OK && !task && state(t) == SEGAP_ETH_OFF && !strcmp(t, "Safe mode"));
    segap_eth_look();               // nobody there: nothing happens
    CHECK(!notes);
    allowed = true;
    have_plan = false;
    CHECK(segap_eth_start() == ESP_OK && task && !starting);
    notes = ETH_NOTE_PLAN;          // the task's first round
    run(1000);
    CHECK(state(t) == SEGAP_ETH_OFF && !hw.adds);
    have_plan = true;
    module(-1, 80);

    // Nothing named: nothing is touched
    configure("");
    CHECK(state(t) == SEGAP_ETH_OFF && !hw.adds && !m.asked && !all_claims());

    // No module: said within 2 s, once; it is looked for quietly
    int64_t from = now_ms;
    strcpy(plan.eth.module, "auto");
    listener(&(segap_event_info_t){ .id = SEGAP_EVENT_CONFIG, .flags = SEGAP_CFG_PORTS }, NULL);
    run(1);
    CHECK(now_ms - from < 2000 && state(t) == SEGAP_ETH_NONE && strstr(t, "GPIO20, 21, 22 and 23") && !strcmp(hw.problem, t) && !hw.present);
    CHECK(all_claims() == 5 && !hw.bus);
    int logs = hw.logs;
    unsigned asked = m.asked;
    run(300000);
    CHECK(hw.logs == logs && m.asked > asked && m.asked < asked * 15 && state(t) == SEGAP_ETH_NONE);

    // It gets its power later, and its wires carry 20 MHz only
    module(W55, 20);
    fake_free = 30000;
    run(31000);
    CHECK(state(t) == SEGAP_ETH_NONE && strstr(t, "Not enough free memory") && !hw.driver);
    fake_free = 100000;
    run(31000);
    CHECK(state(t) == SEGAP_ETH_RUNNING && !t[0] && hw.driver && !hw.poll && m.mhz == 20 && !strcmp(hw.model, "W5500") && hw.present && !hw.problem[0]);
    cable(true);
    run(10);
    CHECK(hw.up && hw.mbit == 100);
    cable(false);
    cable(true);                    // out and in before anybody looked
    run(10);
    CHECK(hw.up && hw.links_down == 1 && hw.links_up == 2);
    eth_frame(malloc(60), 60);
    hw.frames = 1;
    CHECK(hw.frames_in == 1);
    run(3600000);
    CHECK(hw.starts == 1 && hw.driver);
    configure("auto");              // the same again: nothing happens
    CHECK(hw.starts == 1);

    // It can't send
    for (int i = 0; i < 3; i++) { notes |= ETH_NOTE_TROUBLE; run(1000); }
    CHECK(hw.starts == 2 && hw.stops == 1 && !hw.silent_stops && m.mhz == 20 && !hw.up);

    // It sends nonsense but is there: slower
    notes |= ETH_NOTE_STUCK;
    run(1000);
    CHECK(hw.starts == 3 && m.mhz == 10);

    // Pulled out: silent after three questions, looked for every 30 s, and the best rate counts again when it comes
    m.chip = -1;
    m.idle = 0xFF;
    run(20000);
    CHECK(state(t) == SEGAP_ETH_SILENT && hw.silent_stops == 1 && !hw.driver && !hw.bus && !strcmp(hw.problem, t) && strstr(t, "any more"));
    logs = hw.logs;
    run(200000);
    CHECK(hw.logs == logs && state(t) == SEGAP_ETH_SILENT);
    segap_eth_look();
    run(1000);
    CHECK(state(t) == SEGAP_ETH_NONE && strstr(t, "No Ethernet module"));
    module(CH, 80);
    segap_eth_look();
    run(1000);
    CHECK(state(t) == SEGAP_ETH_RUNNING && m.mhz == 40 && !strcmp(hw.model, "CH390") && hw.starts == 4);

    // INT isn't wired: frames wait in the module. With the wire the same look changes nothing
    cable(true);
    run(30000);
    m.waiting = true;
    run(30000);
    CHECK(hw.starts == 4);
    m.no_irq = true;
    run(3000);
    CHECK(hw.starts == 5 && hw.poll && strstr((state(t), t), "INT wire"));
    run(60000);
    CHECK(hw.starts == 5);

    // Another module than the one named
    configure("w5500");
    CHECK(state(t) == SEGAP_ETH_NONE && strstr(t, "is a CH390, not a W5500") && !hw.driver && !hw.bus && all_claims() == 5);
    configure("ch390");
    CHECK(state(t) == SEGAP_ETH_RUNNING && !hw.poll && hw.driver);

    // Wires too bad for any rate; a driver that doesn't start
    module(KSZ, 80);
    m.bad_writes = true;
    configure("none");
    configure("auto");
    CHECK(state(t) == SEGAP_ETH_NONE && strstr(t, "but with errors") && !hw.bus && !hw.driver);
    configure("none");
    CHECK(state(t) == SEGAP_ETH_OFF && !all_claims() && !hw.driver && !hw.problem[0] && !hw.present);
    m.bad_writes = false;
    start_error = ESP_ERR_TIMEOUT;
    configure("auto");
    CHECK(state(t) == SEGAP_ETH_NONE && strstr(t, "KSZ8851SNL") && strstr(t, "doesn't start") && !hw.bus);
    start_error = ESP_OK;
    run(31000);
    CHECK(state(t) == SEGAP_ETH_RUNNING);

    // Somebody else drives a pin; a module's own resistors are fine when it is named
    levels[20] = (eth_levels_t){ .down_low = true, .up_low = true };
    configure("none");
    asked = m.asked;
    configure("auto");
    CHECK(state(t) == SEGAP_ETH_NONE && strstr(t, "drives GPIO20") && m.asked == asked);
    configure("ksz8851snl");
    CHECK(state(t) == SEGAP_ETH_RUNNING);
    levels[20].up_high = true;
    configure("none");
    configure("ksz8851snl");
    CHECK(state(t) == SEGAP_ETH_NONE);
    levels[20] = levels[21];

    // A pin that isn't free, and then is
    taken_by_gps = 51;
    configure("auto");
    CHECK(state(t) == SEGAP_ETH_NONE && !strcmp(t, "Ethernet: GPIO51 can't be used: GPS uses it") && !all_claims());
    run(100000);
    CHECK(!hw.driver);
    taken_by_gps = -1;
    segap_eth_look();
    run(1000);
    CHECK(state(t) == SEGAP_ETH_RUNNING && all_claims() == 5);

    // A PHY on the header: not with the button on its data pin
    int starts = hw.starts;
    strcpy(plan.uplink[0].name, "eth");
    plan.n_uplink = 1;
    configure("rmii");
    CHECK(state(t) == SEGAP_ETH_NONE && strstr(t, "button") && !all_claims() && hw.starts == starts);
    no_button = true;
    segap_eth_look();
    run(1000);
    CHECK(state(t) == SEGAP_ETH_RUNNING && all_claims() == 9 && hw.starts == starts + 1 && !strcmp(hw.model, "RMII PHY"));
    cable(true);
    run(100000);
    CHECK(hw.up);
    start_error = ESP_ERR_TIMEOUT;
    configure("none");
    configure("rmii");
    CHECK(state(t) == SEGAP_ETH_NONE && strstr(t, "GPIO50"));
    start_error = ESP_OK;

    // A board with a PHY of its own: runs as soon as somebody uses it
    board.eth = (typeof(board.eth)){ 1, 31, 52, 50, 51 };
    board.button = -1;
    board.eth_spi.sclk = board.eth_spi.mosi = board.eth_spi.miso = board.eth_spi.cs = -1;
    plan.n_uplink = 0;
    configure("");
    CHECK(state(t) == SEGAP_ETH_OFF);
    plan.n_seg = 1;
    plan.seg[0].on = SEGAP_ON_ETH;
    configure("");
    CHECK(state(t) == SEGAP_ETH_RUNNING && !strcmp(hw.model, "IP101") && all_claims() == 10);
    configure("w5500");
    CHECK(state(t) == SEGAP_ETH_NONE && strstr(t, "choose its pins") && !all_claims() && !hw.driver);

    // The start names the driver to the guard
    CHECK(segap_eth_start() == ESP_OK && starting == 1 && started == 1);
}

int main(void) {
    test_chips();
    test_search_only_reads();
    test_want();
    test_rules();
    test_flow();
    printf("%d checks, %d failed\n", checks, failed);
    return failed != 0;
}
