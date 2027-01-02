// segap_rcp_cp.c: on, off, the stream both ways, and what happens without memory. Everything runs in one thread: what is posted to OpenThread's task
// runs when openthread() is called, or at once while somebody waits for it.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "fake_rcp.h"
#include "segap_lane_cp.h"

#define CHECK(x) do { if (!(x)) { printf("%s:%d: %s\n", __FILE__, __LINE__, #x); exit(1); } n_checks++; } while (0)
static int n_checks;

static struct { esp_openthread_task_t fn; void *arg; } jobs[8];
static int n_jobs, posts;
static bool stuck;                      // OpenThread's task doesn't get to its queue
static void openthread(void) { for (int i = 0; i < n_jobs; i++) jobs[i].fn(jobs[i].arg); n_jobs = 0; }
esp_err_t esp_openthread_task_queue_post(esp_openthread_task_t fn, void *arg) {
    CHECK(n_jobs < 8);
    posts++;
    jobs[n_jobs].fn = fn;
    jobs[n_jobs++].arg = arg;
    return ESP_OK;
}

struct sem { bool given; };
SemaphoreHandle_t xSemaphoreCreateBinary(void) { static struct sem s; return &s; }
int xSemaphoreGive(SemaphoreHandle_t s) { s->given = true; return pdTRUE; }
int xSemaphoreTake(SemaphoreHandle_t s, uint32_t ticks) {
    if (ticks && !s->given && !stuck) openthread();
    bool was = s->given;
    CHECK(was || ticks != portMAX_DELAY);
    s->given = false;
    return was;
}
struct stream { uint8_t d[4096]; size_t n, size; };
static int streams;
StreamBufferHandle_t xStreamBufferCreate(size_t n, size_t trigger) { static struct stream s; CHECK(n <= sizeof s.d && trigger == 1); s.size = n; streams++; return &s; }
size_t xStreamBufferSpacesAvailable(StreamBufferHandle_t s) { return s->size - s->n; }
size_t xStreamBufferSend(StreamBufferHandle_t s, const void *d, size_t n, uint32_t ticks) { CHECK(!ticks && n <= s->size - s->n); memcpy(s->d + s->n, d, n); s->n += n; return n; }
size_t xStreamBufferReceive(StreamBufferHandle_t s, void *d, size_t n, uint32_t ticks) {
    CHECK(!ticks);
    if (n > s->n) n = s->n;
    memcpy(d, s->d, n);
    memmove(s->d, s->d + n, s->n -= n);
    return n;
}
static uint32_t heap_free = 60000, block = 40000;
uint32_t esp_get_free_heap_size(void) { return heap_free; }
size_t heap_caps_get_largest_free_block(int caps) { return block; }
static int tasks, loops;
int xTaskCreate(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *handle) {
    CHECK(prio == 18 && stack >= 5120);
    *handle = (TaskHandle_t)&tasks;
    tasks++;
    heap_free -= 9000;
    fn(arg);
    return pdPASS;
}
void vTaskDelete(void *t) {}
uint32_t uxTaskGetStackHighWaterMark(TaskHandle_t t) { CHECK(t == (TaskHandle_t)&tasks); return 1300; }
static int fds;
esp_err_t esp_vfs_eventfd_register(const esp_vfs_eventfd_config_t *c) { CHECK(!fds && c->max_fds == 2); fds++; return ESP_OK; }
static int coex, coex_on, sleeps, resets, inits;
esp_err_t esp_coex_wifi_i154_enable(void) { coex++; coex_on = 1; return ESP_OK; }
void esp_coex_ieee802154_status_enable(void) { coex_on = 1; }
void esp_coex_ieee802154_status_disable(void) { coex_on = 0; }
esp_err_t esp_ieee802154_sleep(void) { sleeps++; return ESP_OK; }

static esp_err_t init_error;
esp_err_t esp_openthread_init(const esp_openthread_platform_config_t *c) { CHECK(c->host_config.host_connection_mode == HOST_CONNECTION_MODE_NONE); inits++; return init_error; }
static int locked;
bool esp_openthread_lock_acquire(uint32_t ticks) { CHECK(!locked++); return true; }
void esp_openthread_lock_release(void) { CHECK(!--locked); }
void esp_openthread_ncp_app_init(otInstance *i) { CHECK(locked && i); }
otInstance *esp_openthread_get_instance(void) { return (otInstance *)&inits; }
esp_err_t esp_openthread_launch_mainloop(void) { loops++; return ESP_OK; }
void otInstanceResetRadioStack(otInstance *i) { CHECK(i); resets++; }
static uint8_t got[20000];
static size_t n_got;
void otPlatUartReceived(const uint8_t *b, uint16_t n) { CHECK(n && n_got + n <= sizeof got); memcpy(got + n_got, b, n); n_got += n; }
static int send_done;
void otPlatUartSendDone(void) { send_done++; }

static lane_cp_fn on_lane;
void lane_cp_listen(uint8_t channel, lane_cp_fn fn) { CHECK(channel == LANE_CH_SPINEL); on_lane = fn; }
static uint8_t sent[20000];
static size_t n_sent;
static int pieces, lose;
bool lane_cp_send(uint8_t channel, uint8_t kind, const void *body, size_t n) {
    CHECK(channel == LANE_CH_SPINEL && kind == LANE_SPINEL_DATA && n && n <= LANE_SPINEL_MAX);
    if (++pieces == lose) return false;
    memcpy(sent + n_sent, body, n);
    n_sent += n;
    return true;
}
otError __wrap_otPlatUartSend(const uint8_t *b, uint16_t n);

static lane_status_rcp_t st;
static lane_status_rcp_t *status(void) { segap_rcp_cp_status(&st); return &st; }
static bool is(lane_rcp_answer_t a, int state, int reason) { return a.state == state && a.reason == reason && status()->state == state && st.reason == reason; }

int main(void) {
    uint8_t b[5000];
    for (size_t i = 0; i < sizeof b; i++) b[i] = i * 7 + i / 256;
    segap_rcp_cp_start();
    CHECK(on_lane && segap_rcp_cp_ability() == LANE_CAN_RCP && !tasks && !streams && !fds);

    // off from the start: nothing is there, everything is swallowed
    CHECK(is(segap_rcp_cp_switch(false), LANE_RCP_OFF, 0) && !tasks);
    on_lane(LANE_SPINEL_DATA, b, 100);
    CHECK(status()->lost_in == 100 && !st.in && !posts && !st.starts && !st.heap && !st.stack_left);

    // too little memory: tried again at the next asking
    heap_free = 15000;
    CHECK(is(segap_rcp_cp_switch(true), LANE_RCP_FAILED, LANE_RCP_NO_MEMORY) && !tasks && !streams);
    heap_free = 60000; block = 3000;
    CHECK(is(segap_rcp_cp_switch(true), LANE_RCP_FAILED, LANE_RCP_NO_MEMORY) && !tasks);
    block = 40000;
    init_error = ESP_FAIL;
    CHECK(is(segap_rcp_cp_switch(true), LANE_RCP_FAILED, LANE_RCP_NO_START) && tasks == 1 && !loops && !coex);
    CHECK(is(segap_rcp_cp_switch(false), LANE_RCP_OFF, 0) && !sleeps);      // nothing there that could sleep
    init_error = ESP_OK;
    CHECK(is(segap_rcp_cp_switch(true), LANE_RCP_RUNNING, 0) && tasks == 2 && loops == 1 && coex == 1 && streams == 1 && fds == 1 && st.starts == 1 && st.heap == 9000 && st.stack_left == 1300);
    CHECK(is(segap_rcp_cp_switch(true), LANE_RCP_RUNNING, 0) && tasks == 2 && st.starts == 1);

    // in: in order, one job however many pieces
    st.lost_in = status()->lost_in;
    on_lane(LANE_SPINEL_DATA, b, 1000);
    on_lane(LANE_SPINEL_DATA, b + 1000, 1);
    on_lane(LANE_SPINEL_DATA, b + 1001, 999);
    CHECK(posts == 1 && !n_got);
    openthread();
    CHECK(n_got == 2000 && !memcmp(got, b, 2000) && status()->in == 2000 && st.lost_in == 100);
    on_lane(LANE_SPINEL_DATA, b, LANE_SPINEL_MAX);
    on_lane(LANE_SPINEL_DATA, b, LANE_SPINEL_MAX);
    on_lane(LANE_SPINEL_DATA, b, 1);            // full: left out as a whole
    on_lane(LANE_SPINEL_DATA, b, LANE_SPINEL_MAX + 1);
    on_lane(2, b, 10);
    on_lane(LANE_SPINEL_DATA, b, 0);
    CHECK(posts == 2);
    openthread();
    CHECK(n_got == 2000 + 2 * LANE_SPINEL_MAX && status()->lost_in == 100 + 1 + LANE_SPINEL_MAX + 1 + 10);

    // out: cut into pieces; a lost one doesn't stop it
    CHECK(__wrap_otPlatUartSend(b, 2500) == OT_ERROR_NONE && pieces == 3 && n_sent == 2500 && !memcmp(sent, b, 2500) && send_done == 1);
    lose = 5;
    __wrap_otPlatUartSend(b, 2500);
    CHECK(pieces == 6 && n_sent == 2500 + 1476 && send_done == 2 && status()->out == 3976 && st.lost_out == 1024);

    // off: what waits is dropped, the radio sleeps, OpenThread's sending is swallowed but acknowledged
    on_lane(LANE_SPINEL_DATA, b, 50);
    uint32_t lost = status()->lost_in;
    size_t before = n_got;
    CHECK(is(segap_rcp_cp_switch(false), LANE_RCP_OFF, 0) && sleeps == 1 && resets == 1 && !coex_on && n_got == before && st.lost_in == lost + 50);
    __wrap_otPlatUartSend(b, 10);
    CHECK(pieces == 6 && send_done == 3);
    on_lane(LANE_SPINEL_DATA, b, 50);
    CHECK(status()->lost_in == lost + 100);
    // and on again, without a second start
    CHECK(is(segap_rcp_cp_switch(true), LANE_RCP_RUNNING, 0) && tasks == 2 && inits == 2 && coex == 1 && coex_on && st.starts == 2);
    on_lane(LANE_SPINEL_DATA, b, 50);
    openthread();
    CHECK(n_got == before + 50);

    // OpenThread's task hangs: said, not waited for
    stuck = true;
    CHECK(is(segap_rcp_cp_switch(false), LANE_RCP_FAILED, LANE_RCP_NO_START));
    stuck = false;
    CHECK(is(segap_rcp_cp_switch(true), LANE_RCP_RUNNING, 0) && coex_on);

    srand(1);
    for (int i = 0; i < 20000; i++) {
        n_got = n_sent = 0;
        size_t n = rand() % 1600;
        uint8_t *d = malloc(n ? n : 1);
        memset(d, i, n);
        on_lane(rand() % 8 ? LANE_SPINEL_DATA : rand(), d, n);
        free(d);
        if (rand() % 3 == 0) openthread();
        if (rand() % 50 == 0) segap_rcp_cp_switch(rand() % 2);
        if (rand() % 4 == 0) __wrap_otPlatUartSend(b, rand() % 2049);
    }
    printf("the RCP on the radio: %d checks\n", n_checks);
    return 0;
}
