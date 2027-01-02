// The RCP's stream over the lane, from ESP-IDF's spinel code down to a pretended radio: the real lane.c and lane_vfs.c under ESP-IDF's real vfs.c,
// and above them OpenThread's real host side (radio_spinel.cpp, spinel_driver.cpp, esp_radio_spinel*.cpp) as Zigbee's stack uses it. The radio here
// answers spinel like an RCP, restarts, goes silent, and remembers what was set.
// "./t once": a second start without dev_zigbee's zb_again.cpp; it has to end in exit(), else that file isn't needed any more.
#include <setjmp.h>
#include "esp_radio_spinel.h"
#include "esp_vfs.h"
#include "lane_wire.h"
#include "lib/spinel/spinel.h"
#include "segap_int.h"
#include "segap_radio.h"

#define CHECK(x) do { if (!(x)) { printf("%s:%d: %s\n", __FILE__, __LINE__, #x); fflush(stdout); _exit(1); } n_checks++; } while (0)
static int n_checks;

// ---------------------------------------------------------------- SegAP and ESP-IDF around it
bool segap_safe_allows(const char *part) { return true; }
void segap_starting(const char *driver) {}
void segap_log(int level, const char *tag, const char *f, ...) {}
const segap_board_t *segap_board(void) { static segap_board_t b = { .radio = true }; return &b; }
esp_err_t segap_fail(segap_why_t *why, esp_err_t e, const char *f, ...) {
    va_list a;
    va_start(a, f);
    if (why) vsnprintf(why->text, sizeof why->text, f, a);
    va_end(a);
    return e;
}
#if !__GLIBC_PREREQ(2, 38)
size_t strlcpy(char *to, const char *from, size_t size) { if (size) snprintf(to, size, "%s", from); return strlen(from); }
#endif
static bool loud;
void fake_log(char level, const char *f, ...) { if (!loud) return; va_list a; va_start(a, f); printf("%c ", level); vprintf(f, a); printf("\n"); va_end(a); }
void fake_fatal(const char *what) { printf("ESP_ERROR_CHECK(%s): the chip would restart here\n", what); fflush(stdout); _exit(1); }
static int drivers;
esp_err_t uart_driver_install(uart_port_t n, int rx, int tx, int q, void *h, int f) { CHECK(n == SEGAP_LANE_UART); return drivers++ ? ESP_FAIL : ESP_OK; }
esp_err_t uart_driver_delete(uart_port_t n) { CHECK(drivers == 1); drivers--; return ESP_OK; }
void uart_vfs_dev_register(void) { CHECK(!"ESP-IDF doesn't see that the path exists"); }
SemaphoreHandle_t xSemaphoreCreateBinary(void) { return xSemaphoreCreateBinaryStatic(malloc(sizeof(StaticSemaphore_t))); }
void vSemaphoreDelete(SemaphoreHandle_t s) { free(s); }      // the address check finds who gives it afterwards

int esp_vfs_open(struct _reent *r, const char *path, int flags, int mode);
int esp_vfs_close(struct _reent *r, int fd);
ssize_t esp_vfs_read(struct _reent *r, int fd, void *to, size_t n);
ssize_t esp_vfs_write(struct _reent *r, int fd, const void *from, size_t n);
int esp_vfs_fcntl_r(struct _reent *r, int fd, int cmd, int arg);
int esp_vfs_access(const char *path, int mode);
int esp_vfs_select(int n, fd_set *r, fd_set *w, fd_set *e, struct timeval *t);
static int selects, opened;
int vfs_open(const char *path, int flags, ...) { opened++; return esp_vfs_open(NULL, path, flags, 0); }
int vfs_close(int fd) { opened--; return esp_vfs_close(NULL, fd); }
ssize_t vfs_read(int fd, void *to, size_t n) { return esp_vfs_read(NULL, fd, to, n); }
ssize_t vfs_write(int fd, const void *from, size_t n) { return esp_vfs_write(NULL, fd, from, n); }
int vfs_access(const char *path, int mode) { return esp_vfs_access(path, mode); }
int vfs_select(int n, fd_set *r, fd_set *w, fd_set *e, struct timeval *t) { selects++; return esp_vfs_select(n, r, w, e, t); }

// ---------------------------------------------------------------- what segap_radio knows
static segap_radio_lane_t ann;
static void (*on_lane)(void);
void segap_radio_known(segap_radio_known_t *out) { *out = (segap_radio_known_t){ .life = SEGAP_RADIO_LIFE_ANSWERS }; }
bool segap_radio_lane(segap_radio_lane_t *out) { if (out) *out = ann; return ann.version; }
void segap_radio_on_lane(void (*fn)(void)) { on_lane = fn; }
bool segap_radio_updating(void) { return false; }

// ---------------------------------------------------------------- the radio
#define KEYS 0x4000             // properties of spinel, with Espressif's own
int hci_rx_handler(uint8_t *buf, size_t len);
static struct {
    bool deaf;                      // answers nothing at all
    bool mute;                      // its RCP takes everything and says nothing
    int refuse;                     // LANE_RCP_NO_... instead of a start
    int slow;                       // ms for the next answer to LANE_RCP
    bool on, fresh;                 // fresh: OpenThread starts for the first time and says so by itself
    int starts, resets, asks;
    uint8_t set[KEYS][8];           // by property: its value
    uint8_t n_set[KEYS];
    size_t stream;                  // bytes that came
} rf;
static uint16_t seq[3];
typedef struct { int64_t at; size_t n; uint8_t d[LANE_FRAME_MAX]; } msg_t;
static msg_t *wire[2][600];         // to the radio, to us
static int n_wire[2];
static StaticSemaphore_t moved;
static int64_t ms(void) { return esp_timer_get_time() / 1000; }

static void put(int to, const uint8_t *d, size_t n, int delay) {
    CHECK(n_wire[to] < 600 && n <= LANE_FRAME_MAX);
    msg_t *m = malloc(sizeof *m);
    m->at = ms() + delay;
    m->n = n;
    memcpy(m->d, d, n);
    wire[to][n_wire[to]++] = m;
    xSemaphoreGive(&moved);
}
static void say(uint8_t channel, uint8_t kind, const void *body, size_t n, int delay) {
    uint8_t d[LANE_FRAME_MAX];
    lane_head_t h = { channel, kind, seq[channel - LANE_CH_CONTROL]++ };
    memcpy(d, &h, sizeof h);
    memcpy(d + sizeof h, body, n);
    put(1, d, sizeof h + n, delay);
}

static uint16_t fcs(const uint8_t *d, size_t n) { uint16_t c = 0xFFFF; while (n--) { c ^= *d++; for (int i = 0; i < 8; i++) c = c & 1 ? c >> 1 ^ 0x8408 : c >> 1; } return c ^ 0xFFFF; }
static size_t hdlc(const uint8_t *d, size_t n, uint8_t *to) {
    uint8_t all[600];
    memcpy(all, d, n);
    uint16_t c = fcs(d, n);
    all[n++] = c; all[n++] = c >> 8;
    size_t k = 0;
    to[k++] = 0x7E;
    for (size_t i = 0; i < n; i++) {
        bool esc = all[i] == 0x7E || all[i] == 0x7D || all[i] == 0x11 || all[i] == 0x13 || all[i] == 0xF8;
        if (esc) to[k++] = 0x7D;
        to[k++] = esc ? all[i] ^ 0x20 : all[i];
    }
    to[k++] = 0x7E;
    return k;
}
static void spinel_out(const uint8_t *d, size_t n) {
    uint8_t h[1300];
    size_t k = hdlc(d, n, h), half = k / 2;
    if (rf.mute) return;
    say(LANE_CH_SPINEL, LANE_SPINEL_DATA, h, half, 1);        // cut anywhere
    say(LANE_CH_SPINEL, LANE_SPINEL_DATA, h + half, k - half, 1);
}
static void was_reset(void) {
    uint8_t b[20];
    spinel_out(b, spinel_datatype_pack(b, sizeof b, "Ciii", 0x80, SPINEL_CMD_PROP_VALUE_IS, SPINEL_PROP_LAST_STATUS, SPINEL_STATUS_RESET_POWER_ON));
}

static void spinel_in(const uint8_t *d, size_t n) {
    uint8_t head, out[400], *value;
    unsigned cmd, key = 0;
    spinel_size_t left = 0;
    CHECK(spinel_datatype_unpack(d, n, "Ci", &head, &cmd) > 0);
    if (cmd == SPINEL_CMD_RESET) { CHECK(n == 3 && d[2] == SPINEL_RESET_STACK); rf.resets++; memset(rf.n_set, 0, sizeof rf.n_set); was_reset(); return; }
    CHECK(spinel_datatype_unpack(d, n, "CiiD", &head, &cmd, &key, &value, &left) > 0 && key < KEYS);
    unsigned answer = cmd == SPINEL_CMD_PROP_VALUE_INSERT ? SPINEL_CMD_PROP_VALUE_INSERTED : cmd == SPINEL_CMD_PROP_VALUE_REMOVE ? SPINEL_CMD_PROP_VALUE_REMOVED : SPINEL_CMD_PROP_VALUE_IS;
    spinel_ssize_t k = spinel_datatype_pack(out, sizeof out, "Cii", head, answer, key);
    static const uint8_t eui[8] = { 0x02, 0, 0, 0, 0, 0, 0, 0x2A };
    if (cmd != SPINEL_CMD_PROP_VALUE_GET) {
        rf.n_set[key] = left < 8 ? left : 8;
        memcpy(rf.set[key], value, rf.n_set[key]);
        memcpy(out + k, value, left);
        k += left;
    } else switch (key) {
    case SPINEL_PROP_PROTOCOL_VERSION: k += spinel_datatype_pack(out + k, sizeof out - k, "ii", SPINEL_PROTOCOL_VERSION_THREAD_MAJOR, SPINEL_PROTOCOL_VERSION_THREAD_MINOR); break;
    case SPINEL_PROP_NCP_VERSION: k += spinel_datatype_pack(out + k, sizeof out - k, "U", "a pretended RCP"); break;
    case SPINEL_PROP_CAPS: k += spinel_datatype_pack(out + k, sizeof out - k, "iiii", SPINEL_CAP_CONFIG_RADIO, SPINEL_CAP_MAC_RAW, SPINEL_CAP_RCP_API_VERSION, SPINEL_CAP_NET_THREAD_1_1); break;
    case SPINEL_PROP_HWADDR: memcpy(out + k, eui, 8); k += 8; break;
    case SPINEL_PROP_RADIO_CAPS: k += spinel_datatype_pack(out + k, sizeof out - k, "i", 0x1FF); break;
    case SPINEL_PROP_RCP_API_VERSION: k += spinel_datatype_pack(out + k, sizeof out - k, "i", SPINEL_RCP_API_VERSION); break;
    default: memset(out + k, 0, 8); k += 8;
    }
    spinel_out(out, k);
}

static void stream_in(const uint8_t *d, size_t n) {
    static uint8_t f[700];
    static size_t k;
    static bool esc;
    for (; n--; d++) {
        if (*d == 0x7E) { if (k > 2 && fcs(f, k - 2) == (f[k - 2] | f[k - 1] << 8)) spinel_in(f, k - 2); k = 0; esc = false; continue; }
        if (*d == 0x7D) { esc = true; continue; }
        CHECK(k < sizeof f);
        f[k++] = esc ? *d ^ 0x20 : *d;
        esc = false;
    }
}

static void radio_takes(const uint8_t *d, size_t n) {
    if (rf.deaf) return;
    lane_head_t h;
    memcpy(&h, d, sizeof h);
    d += sizeof h;
    n -= sizeof h;
    if (h.channel == LANE_CH_SPINEL) { CHECK(h.kind == LANE_SPINEL_DATA && n && n <= LANE_SPINEL_MAX); rf.stream += n; if (rf.on) stream_in(d, n); return; }
    CHECK(h.channel == LANE_CH_CONTROL);
    if (h.kind == LANE_STATUS) {
        struct __attribute__((packed)) { lane_status_t s; lane_status_rcp_t r; } a = { { .uptime_s = 7, .heap_free = 50000 }, { rf.on, 0, rf.starts, 11, 12, 13, 14, 15, 16 } };
        say(LANE_CH_CONTROL, LANE_STATUS | LANE_ANSWER, &a, sizeof a - (ann.abilities & LANE_CAN_RCP ? 0 : sizeof a.r), 1);
    } else if (h.kind == LANE_RCP) {
        CHECK(n == 1 && (ann.abilities & LANE_CAN_RCP));
        rf.asks++;
        int slow = rf.slow;
        rf.slow = 0;
        if (*d && rf.refuse) { say(LANE_CH_CONTROL, LANE_RCP | LANE_ANSWER, (uint8_t[]){ LANE_RCP_FAILED, rf.refuse }, 2, 1); return; }
        if (*d && !rf.on) rf.starts++;
        rf.on = *d;
        say(LANE_CH_CONTROL, LANE_RCP | LANE_ANSWER, (uint8_t[]){ rf.on ? LANE_RCP_RUNNING : LANE_RCP_OFF, 0 }, 2, 1 + slow);
        if (rf.on && rf.fresh) { rf.fresh = false; was_reset(); }
    } else CHECK(!"a kind the radio doesn't know");
}

static void bus(void *arg) {
    for (;;) {
        int64_t first = INT64_MAX;
        for (int to = 0; to < 2; to++) {
            for (int k = 0; k < n_wire[to];) {
                msg_t *m = wire[to][k];
                if (m->at > ms()) { if (m->at < first) first = m->at; k++; continue; }
                memmove(&wire[to][k], &wire[to][k + 1], sizeof m * (--n_wire[to] - k));
                if (to) hci_rx_handler(m->d, m->n); else radio_takes(m->d, m->n);
                free(m);
                k = 0;
            }
        }
        xSemaphoreTake(&moved, first == INT64_MAX ? portMAX_DELAY : first <= ms() ? 0 : first - ms());
    }
}
uint8_t is_transport_tx_ready(void) { return 1; }
int esp_hosted_tx(uint8_t type, uint8_t num, uint8_t *data, uint16_t len, uint8_t zcopy, uint8_t *owner, void (*release)(void *), uint8_t flags) {
    put(0, data, len, 1);
    release(owner);
    return ESP_OK;
}

static void radio_starts(uint8_t abilities, uint16_t idf) {        // and knows nothing any more
    rf.on = false;
    rf.fresh = true;
    rf.deaf = false;
    memset(rf.n_set, 0, sizeof rf.n_set);
    memset(seq, 0, sizeof seq);
    ann = (segap_radio_lane_t){ 1, abilities, 5, idf, ann.starts + 1 };
    on_lane();
}

// ---------------------------------------------------------------- the switch
static segap_why_t why;
static segap_lane_status_t st;
static esp_err_t rcp(bool on) { why.text[0] = 0; return segap_lane_rcp(on, &why); }

static void switching(void) {
    CHECK(segap_lane_start() == ESP_OK && rcp(true) == ESP_ERR_NOT_SUPPORTED && rcp(false) == ESP_ERR_NOT_SUPPORTED);
    radio_starts(LANE_CAN_ESPNOW, 0x555);               // 0.4.0's radio: everything else goes on
    vTaskDelay(20);
    segap_lane_status(&st);
    CHECK(st.state == SEGAP_LANE_UP && st.known && st.heap_free == 50000 && !st.rcp.starts && !segap_lane_can(LANE_CAN_RCP));
    CHECK(rcp(true) == ESP_ERR_NOT_SUPPORTED && strstr(why.text, "needs new firmware") && !rf.asks);
    radio_starts(LANE_CAN_ESPNOW | LANE_CAN_RCP_MULTI, 0x555);
    CHECK(rcp(true) == ESP_ERR_NOT_SUPPORTED && !rf.asks);
    radio_starts(LANE_CAN_ESPNOW | LANE_CAN_RCP, 0x556);
    CHECK(rcp(true) == ESP_ERR_NOT_SUPPORTED && strstr(why.text, "5.5.6, this one with 5.5.5") && !rf.asks);
    CHECK(rcp(false) == ESP_OK);
    radio_starts(LANE_CAN_ESPNOW | LANE_CAN_RCP, 0x555);
    CHECK(rcp(true) == ESP_OK && rf.on && rf.starts == 1);
    vTaskDelay(10);
    segap_lane_status(&st);
    CHECK(st.rcp.state == LANE_RCP_RUNNING && st.rcp.starts == 1 && st.rcp.in == 11 && st.rcp.out == 12 && st.rcp.lost_in == 13 && st.rcp.lost_out == 14 && st.rcp.heap == 15 && st.rcp.stack_left == 16);
    CHECK(rcp(true) == ESP_OK && rf.starts == 1 && rcp(false) == ESP_OK && !rf.on);
    rf.refuse = LANE_RCP_NO_MEMORY;
    CHECK(rcp(true) == ESP_FAIL && strstr(why.text, "too little memory"));
    segap_lane_status(&st);
    CHECK(st.rcp.state == LANE_RCP_FAILED && st.rcp.reason == LANE_RCP_NO_MEMORY);
    rf.refuse = 0;
    rf.slow = 6000;                 // too late; the next question isn't answered by it
    int64_t t = ms();
    CHECK(rcp(true) == ESP_ERR_TIMEOUT && ms() - t == 5000);
    rf.slow = 1500;
    CHECK(rcp(false) == ESP_OK && ms() - t > 6400 && !rf.on);
    radio_starts(LANE_CAN_ESPNOW | LANE_CAN_RCP, 0x555);
    segap_lane_status(&st);
    CHECK(st.rcp.state == LANE_RCP_OFF);
}

// ---------------------------------------------------------------- the device
static int nobody_opens(const char *path, int flags, int mode) { CHECK(!"UART 2 itself is opened"); return -1; }
static int other_access(const char *path, int mode) { errno = EACCES; return -1; }

static int waited;                  // ms
static int wait_for(int fd, int what, int timeout_ms) {        // what: 1 read, 2 write, 4 error
    fd_set r, w, e;
    FD_ZERO(&r); FD_ZERO(&w); FD_ZERO(&e);
    if (what & 1) FD_SET(fd, &r);
    if (what & 2) FD_SET(fd, &w);
    if (what & 4) FD_SET(fd, &e);
    struct timeval t = { timeout_ms / 1000, timeout_ms % 1000 * 1000 };
    int64_t t0 = ms();
    int n = esp_vfs_select(fd + 1, &r, &w, &e, &t), got = (FD_ISSET(fd, &r) ? 1 : 0) | (FD_ISSET(fd, &w) ? 2 : 0) | (FD_ISSET(fd, &e) ? 4 : 0);
    waited = ms() - t0;
    CHECK(n == __builtin_popcount(got));
    return got;
}

static void device(void) {
    static const esp_vfs_dir_ops_t dir = { .access = other_access };
    static const esp_vfs_fs_ops_t others = { .open = nobody_opens, .dir = &dir };
    CHECK(esp_vfs_register_fs("/dev/uart", &others, ESP_VFS_FLAG_STATIC, NULL) == ESP_OK);
    CHECK(vfs_access("/dev/uart/2", F_OK) < 0);
    CHECK(segap_lane_uart_start() == ESP_OK && segap_lane_uart_start() == ESP_OK);
    CHECK(!vfs_access("/dev/uart/2", F_OK) && !vfs_access("/dev/uart/2", R_OK | W_OK) && vfs_access("/dev/uart/2", X_OK) && vfs_access("/dev/uart/1", F_OK));
    say(LANE_CH_SPINEL, LANE_SPINEL_DATA, "before", 6, 1);
    vTaskDelay(5);
    int fd = vfs_open("/dev/uart/2", O_RDWR | O_NONBLOCK);
    uint8_t b[3000];
    CHECK(fd >= 0 && vfs_open("/dev/uart/2", O_RDWR) < 0 && errno == EBUSY && vfs_open("/dev/uart/2/x", O_RDWR) < 0 && errno == ENOENT);
    opened -= 2;
    CHECK(esp_vfs_fcntl_r(NULL, fd, F_GETFL, 0) == (O_RDWR | O_NONBLOCK) && !esp_vfs_fcntl_r(NULL, fd, F_SETFL, O_NONBLOCK) && esp_vfs_fcntl_r(NULL, fd, F_GETFD, 0) < 0);
    errno = 0;
    CHECK(vfs_read(fd, b, 10) == -1 && errno == EAGAIN);                       // what came before nobody had opened it is gone
    CHECK(wait_for(fd, 1, 300) == 0 && waited >= 300 && waited < 303 && wait_for(fd, 1 | 4, 50) == 0 && wait_for(fd, 2 | 4, 50) == 2 && !waited && wait_for(fd, 7, 50) == 2);
    say(LANE_CH_SPINEL, 0x33, "other", 5, 1);                                   // a kind that isn't known
    say(LANE_CH_SPINEL, LANE_SPINEL_DATA, "hello", 5, 20);
    CHECK(wait_for(fd, 1 | 4, 2000) == 1 && waited == 20 && wait_for(fd, 1, 2000) == 1 && !waited);
    CHECK(vfs_read(fd, b, 3) == 3 && vfs_read(fd, b + 3, 10) == 2 && !memcmp(b, "hello", 5) && vfs_read(fd, b, 1) == -1 && vfs_read(fd, b, 0) == 0);

    // more than the ring holds: whole pieces are left out, what is there stays right, also around its end
    segap_lane_uart_t u0, u;
    segap_lane_uart(&u0);
    for (int round = 0; round < 40; round++) {
        uint8_t m[1000];
        for (int i = 0; i < 20; i++) { memset(m, i, sizeof m); say(LANE_CH_SPINEL, LANE_SPINEL_DATA, m, sizeof m, 1); }
        vTaskDelay(3);
        size_t k = 0;
        for (ssize_t n; (n = vfs_read(fd, b, 777)) > 0; k += n) for (ssize_t i = 0; i < n; i++) CHECK(b[i] == (k + i) / 1000);
        CHECK(k == 16000);
    }
    segap_lane_uart(&u);
    CHECK(u.open && u.lost_in - u0.lost_in == 40 * 4000 && u.most == 16000 && u.in - u0.in == 40 * 16000);

    // writing
    rf.stream = 0;
    CHECK(vfs_write(fd, b, 0) == 0 && vfs_write(fd, b, sizeof b) == sizeof b);
    vTaskDelay(5);
    CHECK(rf.stream == sizeof b);
    segap_lane_uart(&u);
    CHECK(u.out - u0.out == sizeof b && u.lost_out == u0.lost_out);
    uint8_t *big = calloc(1, 200000);
    CHECK(vfs_write(fd, big, 200000) == 200000);                                // longer than the lane's queue: it waits for places
    free(big);
    vTaskDelay(5);
    segap_lane_uart(&u);
    CHECK(rf.stream == sizeof b + 200000 && u.lost_out == u0.lost_out);
    segap_radio_lane_t was = ann;
    ann.version = 0;                // no radio
    CHECK(vfs_write(fd, b, sizeof b) == sizeof b && wait_for(fd, 2, 10) == 2);
    segap_lane_uart(&u);
    CHECK(u.lost_out - u0.lost_out == sizeof b);
    ann = was;

    CHECK(!vfs_close(fd));
    say(LANE_CH_SPINEL, LANE_SPINEL_DATA, "late", 4, 1);
    vTaskDelay(3);
    CHECK((fd = vfs_open("/dev/uart/2", O_RDWR | O_NONBLOCK)) >= 0 && vfs_read(fd, b, 9) == -1 && !vfs_close(fd) && !opened);
}

// ---------------------------------------------------------------- OpenThread's host side over it
static int failures, ends, received;
static jmp_buf out;
static void on_failure(void) {
    failures++;
    while (segap_lane_rcp_again(10000, &why) != ESP_OK) { }
}
static void on_end(void) { ends++; longjmp(out, 1); }
static void rx(const uint8_t *f, esp_ieee802154_frame_info_t *i) { received++; }
static void tx_done(const uint8_t *f, const uint8_t *a, esp_ieee802154_frame_info_t *i) {}
static void tx_failed(esp_ieee802154_tx_error_t e) {}
static void energy(int8_t p) {}
static void tx_start(const uint8_t *f) {}
static void switched(bool ok) {}

static const esp_radio_spinel_uart_config_t uart = { .port = SEGAP_LANE_UART, .uart_config = { 460800 }, .rx_pin = -1, .tx_pin = -1 };
#define ZB ESP_RADIO_SPINEL_ZIGBEE

static void stack_starts(void) {    // as esp_zigbee_platform_radio_init() does it
    CHECK(rcp(true) == ESP_OK);
    vTaskDelay(100);
    esp_radio_spinel_register_rcp_failure_handler(on_failure, ZB);
    esp_radio_spinel_set_compatibility_error_callback(on_end);
    esp_radio_spinel_set_coprocessor_reset_failure_callback(on_end);
    esp_radio_spinel_set_callbacks((esp_radio_spinel_callbacks_t){ rx, tx_done, tx_failed, energy, tx_start, switched }, ZB);
    CHECK(esp_radio_spinel_uart_interface_enable(&uart, NULL, NULL, ZB) == ESP_OK);
    esp_radio_spinel_init(ZB);
    CHECK(esp_radio_spinel_enable(ZB) == ESP_OK && esp_radio_spinel_set_promiscuous_mode(false, ZB) == ESP_OK &&
        esp_radio_spinel_set_pending_mode(ESP_IEEE802154_AUTO_PENDING_DISABLE, ZB) == ESP_OK && esp_radio_spinel_sleep(ZB) == ESP_OK);
}
static uint32_t is_set(unsigned key) { uint32_t v = 0; memcpy(&v, rf.set[key], 4); return rf.n_set[key] ? v & (rf.n_set[key] < 4 ? (1u << 8 * rf.n_set[key]) - 1 : ~0u) : 0xDEAD; }
static bool all_set(uint16_t addr) { return is_set(SPINEL_PROP_MAC_15_4_PANID) == 0x1A62 && is_set(SPINEL_PROP_PHY_CHAN) == 15 && is_set(SPINEL_PROP_MAC_15_4_SADDR) == addr && is_set(SPINEL_PROP_PHY_ENABLED) == 1; }

static void stack_works(void) {
    uint8_t eui[8];
    CHECK(esp_radio_spinel_get_eui64(eui, ZB) == ESP_OK && eui[0] == 2 && eui[7] == 0x2A);
    CHECK(esp_radio_spinel_set_panid(0x1A62, ZB) == ESP_OK && esp_radio_spinel_set_short_address(0, ZB) == ESP_OK && esp_radio_spinel_receive(15, ZB) == ESP_OK && all_set(0));
}

static void recovers(void) {
    int64_t t;
    stack_starts();
    CHECK(!failures && rf.resets == 1 && opened == 1);
    stack_works();
    // one answer that is lost: OpenThread asks the RCP to start anew and sets everything again, without us
    rf.mute = true;
    t = ms();
    int resets = rf.resets;
    esp_radio_spinel_set_short_address(0x1111, ZB);                             // hand() gives the radio its voice back after 2 s
    CHECK(ms() - t >= 2000 && !rf.mute && rf.resets == resets + 1 && !failures);
    CHECK(esp_radio_spinel_set_short_address(0x1111, ZB) == ESP_OK && all_set(0x1111));

    // the radio starts again: it has forgotten everything, its RCP is off
    radio_starts(LANE_CAN_ESPNOW | LANE_CAN_RCP, 0x555);
    t = ms();
    esp_radio_spinel_set_short_address(0x2222, ZB);
    CHECK(failures == 1 && rf.on && ms() - t < 5000);
    CHECK(esp_radio_spinel_set_short_address(0x2222, ZB) == ESP_OK && all_set(0x2222) && failures == 1 && opened == 1 && drivers == 1);

    // the same with an RCP that was only switched off: it says nothing by itself when it is on again
    CHECK(rcp(false) == ESP_OK);
    esp_radio_spinel_set_short_address(0x3333, ZB);
    CHECK(failures == 2 && esp_radio_spinel_set_short_address(0x3333, ZB) == ESP_OK && all_set(0x3333));

    // away for a minute
    ann.version = 0;
    rf.deaf = true;
    t = ms();
    esp_radio_spinel_set_short_address(0x4444, ZB);
    CHECK(failures == 3 && ms() - t > 60000 && esp_radio_spinel_set_short_address(0x4444, ZB) == ESP_OK && all_set(0x4444));
    for (int i = 0; i < 20; i++) { radio_starts(LANE_CAN_ESPNOW | LANE_CAN_RCP, 0x555); esp_radio_spinel_set_short_address(i, ZB); CHECK(esp_radio_spinel_set_short_address(i, ZB) == ESP_OK && all_set(i)); }
    CHECK(failures == 23 && opened == 1);
}

static void stack_stops(void) { CHECK(esp_radio_spinel_rcp_deinit(ZB) == ESP_OK && !opened && !drivers); }

// The clock's hand on the radio: what happens while the test itself waits inside OpenThread
static void hand(void *arg) {
    int64_t mute_at = 0, away_at = 0;
    for (;; vTaskDelay(10)) {
        if (!rf.mute) mute_at = ms();
        else if (ms() - mute_at >= 1990 && failures < 90) rf.mute = false;
        if (ann.version) away_at = ms();
        else if (rf.deaf && ms() - away_at >= 62000) radio_starts(LANE_CAN_ESPNOW | LANE_CAN_RCP, 0x555);
    }
}

int main(int argc, char **argv) {
    loud = getenv("LOUD");
    xSemaphoreCreateBinaryStatic(&moved);
    xTaskCreate(bus, "bus", 0, NULL, 30, NULL);
    switching();
    device();
    xTaskCreate(hand, "hand", 0, NULL, 29, NULL);
    if (argc > 1) { stack_starts(); stack_stops(); printf("the second start\n"); fflush(stdout); stack_starts(); return 0; }
    recovers();
    for (int i = 0; i < 5; i++) { stack_stops(); CHECK(rcp(false) == ESP_OK); if (i % 2) CHECK(rcp(true) == ESP_OK); stack_starts(); stack_works(); }
    CHECK(failures == 23);
    // an RCP that never says anything again: the handler once, then the end is told, and not by exit()
    failures = 99;
    rf.mute = true;
    if (!setjmp(out)) { esp_radio_spinel_set_short_address(1, ZB); CHECK(!"it came back"); }
    CHECK(ends == 1 && failures == 100);
    printf("lanevfs: %d checks, %d selects\n", n_checks, selects);
    fflush(stdout);
    _exit(0);
}
