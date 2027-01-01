// The factory reset: components/segap/src/flash.c, included as a whole, against a pretended NVS. It removes everything, also after a power
// cut, and never ends in a board that removes its configuration at every start.
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
#include "flash.c"

// ---------------------------------------------------------------- NVS

static struct { char space[16], key[16], value[600]; } entry[40];
static struct { char name[16]; bool writes; } space[40];
static int spaces;
static bool full;                       // no room for another namespace
static const char *broken;              // this one can't be erased
static int writes_left = -1;            // then the power goes off

static bool power(void) { return writes_left < 0 || writes_left-- > 0; }
esp_err_t nvs_open(const char *name, int mode, nvs_handle_t *h) {
    if (!*name || strlen(name) > 15) return 0x1107;         // ESP_ERR_NVS_INVALID_NAME
    int i = 0;
    while (i < spaces && strcmp(space[i].name, name)) i++;
    if (i == spaces) {
        if (mode == NVS_READONLY) return ESP_ERR_NVS_NOT_FOUND;
        if (full) return 0x1105;                            // ESP_ERR_NVS_NOT_ENOUGH_SPACE
        assert(spaces < 40);
        strcpy(space[spaces++].name, name);
    }
    space[i].writes = mode == NVS_READWRITE;
    *h = i;
    return ESP_OK;
}
void nvs_close(nvs_handle_t h) { (void)h; }
esp_err_t nvs_commit(nvs_handle_t h) { (void)h; return ESP_OK; }
static int find(nvs_handle_t h, const char *key) {
    for (int i = 0; i < 40; i++) if (!strcmp(entry[i].space, space[h].name) && !strcmp(entry[i].key, key)) return i;
    return -1;
}
esp_err_t nvs_get_str(nvs_handle_t h, const char *key, char *out, size_t *n) {
    int i = find(h, key);
    if (i < 0) return ESP_ERR_NVS_NOT_FOUND;
    if (strlen(entry[i].value) >= *n) return ESP_ERR_NVS_INVALID_LENGTH;
    strcpy(out, entry[i].value);
    return ESP_OK;
}
esp_err_t nvs_set_str(nvs_handle_t h, const char *key, const char *value) {
    assert(space[h].writes && strlen(key) < 16);
    int i = find(h, key);
    if (!power()) return ESP_FAIL;
    for (int k = 0; i < 0; k++) { assert(k < 40); if (!entry[k].space[0]) i = k; }
    strcpy(entry[i].space, space[h].name); strcpy(entry[i].key, key); strcpy(entry[i].value, value);
    return ESP_OK;
}
esp_err_t nvs_erase_key(nvs_handle_t h, const char *key) {
    int i = find(h, key);
    if (i < 0) return ESP_ERR_NVS_NOT_FOUND;
    if (!power()) return ESP_FAIL;
    memset(&entry[i], 0, sizeof entry[i]);
    return ESP_OK;
}
esp_err_t nvs_erase_all(nvs_handle_t h) {
    assert(space[h].writes);
    if (broken && !strcmp(space[h].name, broken)) return ESP_FAIL;
    if (!power()) return ESP_FAIL;
    for (int i = 0; i < 40; i++) if (!strcmp(entry[i].space, space[h].name)) memset(&entry[i], 0, sizeof entry[i]);
    return ESP_OK;
}
esp_err_t nvs_flash_init(void) { return ESP_OK; }
esp_err_t nvs_flash_erase(void) { memset(entry, 0, sizeof entry); return ESP_OK; }
static int entries(void) { int n = 0; for (int i = 0; i < 40; i++) n += entry[i].space[0] != 0; return n; }

// ---------------------------------------------------------------- the rest of the board

static struct pc_task *me = (struct pc_task *)&spaces;
TaskHandle_t xTaskGetCurrentTaskHandle(void) { return me; }
BaseType_t xTaskCreate(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *out) { (void)fn; (void)name; (void)stack; (void)arg; (void)prio; *out = me; return pdPASS; }
QueueHandle_t xQueueCreate(int n, size_t size) { (void)n; (void)size; return (QueueHandle_t)me; }
BaseType_t xQueueSend(QueueHandle_t q, const void *item, uint32_t ms) { (void)q; (void)item; (void)ms; abort(); }
BaseType_t xQueueReceive(QueueHandle_t q, void *item, uint32_t ms) { (void)q; (void)item; (void)ms; abort(); }
SemaphoreHandle_t xSemaphoreCreateBinaryStatic(StaticSemaphore_t *s) { (void)s; return NULL; }
void xSemaphoreGive(SemaphoreHandle_t s) { (void)s; }
void vSemaphoreDelete(SemaphoreHandle_t s) { (void)s; }
void *heap_caps_malloc(size_t n, int caps) { (void)caps; return malloc(n); }
int64_t esp_timer_get_time(void) { return 0; }
const char *esp_err_to_name(esp_err_t e) { static char t[12]; snprintf(t, sizeof t, "0x%x", e); return t; }
static char said[200];
void segap_log(esp_log_level_t level, const char *tag, const char *format, ...) { va_list a; (void)level; (void)tag; va_start(a, format); vsnprintf(said, sizeof said, format, a); va_end(a); }
static int forgot;
void core_guard_forget(void) { forgot++; }
void core_log_forget(void) { }
esp_err_t segap_crash_erase(void) { return ESP_OK; }

// ---------------------------------------------------------------- the test

static int resets;                      // starts that removed the configuration
static void start(void) {               // as segap.c: start_storage()
    memset(more, 0, sizeof more);
    writes_left = -1;
    if (core_reset_asked()) { resets++; core_reset_done(); }
}
static void put(const char *name, const char *key) { nvs_handle_t h; assert(nvs_open(name, NVS_READWRITE, &h) == ESP_OK && nvs_set_str(h, key, "x") == ESP_OK); }
static void used_board(void) {
    memset(entry, 0, sizeof entry); memset(space, 0, sizeof space);
    spaces = resets = 0;
    broken = NULL;
    full = false;
    put("segap_ts", "key"); put("segap_agent", "server"); put("later", "a"); put("somebody", "else");
    assert(segap_secret_set("srv.token", "secret") == ESP_OK);
    memset(more, 0, sizeof more);
}

int main(void) {
    assert(core_flash_start() == ESP_OK);
    used_board();
    // names: an NVS namespace has 15 characters, a file may be longer
    assert(segap_on_reset("later") == ESP_OK && segap_on_reset("fifteen_letters") == ESP_OK && segap_on_reset("/sg/a_file_with_a_longer_name") == ESP_OK);
    assert(segap_on_reset("sixteen_letters_") == ESP_ERR_INVALID_ARG && segap_on_reset("/etc/x") == ESP_ERR_INVALID_ARG && segap_on_reset("/sg/a_file_with_a_name_that_is_too_long") == ESP_ERR_INVALID_ARG);
    start();
    assert(!resets && entries() == 5);
    // everything but what belongs to somebody else; names that were never used are no fault, and nothing is made for them
    strcpy(more, "later\nnever\n");
    assert(core_reset_ask() == ESP_OK);
    full = true;
    start();
    assert(resets == 1 && entries() == 1 && !strcmp(said, "reset to a new device"));
    start();
    assert(resets == 1);
    // the power goes off after every single write: the next start does all of it
    for (int n = 0; n < 12; n++) {
        used_board();
        strcpy(more, "later\n");
        assert(core_reset_ask() == ESP_OK);
        memset(more, 0, sizeof more);
        if (core_reset_asked()) { writes_left = n; wipe_all(NULL); }
        start(); start();
        assert(entries() == 1);
    }
    // one part can't be removed: once more, then never again, and the login for the server is gone in any case
    used_board();
    assert(core_reset_ask() == ESP_OK);
    broken = "segap_ts";
    start();
    assert(resets == 1 && strstr(said, "tried again"));
    start();
    assert(resets == 2 && strstr(said, "what is left stays"));
    for (int i = 0; i < 5; i++) start();
    char v[10];
    assert(resets == 2 && segap_secret_get("srv.token", v, sizeof v) == ESP_ERR_NOT_FOUND);
    puts("reset: all good");
}
