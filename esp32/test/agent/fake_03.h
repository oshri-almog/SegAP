// The parts of the contract that came with 0.3, faked, for test_agent.c and run.c.

// ---- the configuration: plan, trial, steps
static segap_plan_t plan_now;
static bool no_plan;
static atomic_uint steps;
static atomic_int trial_by = SEGAP_BY_SERVER;
segap_plan_t *segap_plan_get(void) {
    segap_plan_t *p = no_plan ? NULL : malloc(sizeof *p);
    if (p) *p = plan_now;
    return p;
}
void segap_plan_free(segap_plan_t *p) { free(p); }
int segap_plan_seg_by_name(const segap_plan_t *p, const char *on) { for (int i = 0; i < p->n_seg; i++) if (!strcmp(p->seg[i].name, on)) return i; return -1; }
static segap_ability_t ability;
void segap_ability_get(segap_ability_t *out) { *out = ability; }
uint32_t segap_cfg_trial_left(void) { return trial; }
segap_by_t segap_cfg_trial_by(void) { return trial_by; }
uint32_t segap_cfg_steps(void) { return steps; }

// ---- network
static segap_segment_t sg[SEGAP_SEGS];
static size_t sg_n;
size_t segap_net_segments(segap_segment_t *out, size_t max) { assert(sg_n <= max); memcpy(out, sg, sg_n * sizeof *sg); return sg_n; }
static segap_port_t pt[3];
static size_t pt_n;
size_t segap_net_ports(segap_port_t *out, size_t max) { assert(pt_n <= max); memcpy(out, pt, pt_n * sizeof *pt); return pt_n; }
static segap_radio_t radio_now = { .chip_name = "ESP32-C6", .version = "2.13.1", .nets = 1 };
segap_radio_state_t segap_net_radio_info(segap_radio_t *out, segap_why_t *why) { (void)why; *out = radio_now; return SEGAP_RADIO_UP; }
static char used[SEGAP_NAME] = "?", faulty[40];
esp_err_t segap_net_uplink_use(const char *name, segap_why_t *why) { strcpy(used, name ? name : "(auto)"); return fail_next(why); }
esp_err_t segap_net_uplink_fault(const char *name, segap_fault_t f, uint32_t s, segap_why_t *why) { snprintf(faulty, sizeof faulty, "%s %d %u", name, f, (unsigned)s); return fail_next(why); }
esp_err_t segap_net_survey(bool band5, segap_channel_t *out, size_t *n, segap_why_t *why) {
    assert(*n >= 13);
    for (*n = 0; *n < (band5 ? 9 : 11); ++*n) out[*n] = (segap_channel_t){ band5 ? 36 + 4 * *n : *n + 1, *n % 3, *n % 3 ? -60 : 0, *n == 3 };
    return fail_next(why);
}
static int eth_looks;
static segap_eth_state_t eth_state = SEGAP_ETH_RUNNING;
void segap_eth_look(void) { eth_looks = 1; }
segap_eth_state_t segap_eth_state(char model[16], segap_why_t *why) {
    strcpy(model, eth_state == SEGAP_ETH_RUNNING ? "W5500" : "");
    if (eth_state == SEGAP_ETH_NONE && why) strcpy(why->text, "No module answers on GPIO 20-23: check its wires");
    return eth_looks && eth_looks++ < 3 ? SEGAP_ETH_LOOKING : eth_state;
}
static segap_usbport_state_t port_state;
segap_usbport_state_t segap_usbport_state(segap_why_t *why) {
    if (port_state == SEGAP_USBPORT_HELD && why) strcpy(why->text, "A computer is plugged into the main USB port");
    return port_state;
}

// ---- location
static segap_location_t place;
static bool has_place;
static const char *gps_text = "{\"state\":\"off\"}";
bool segap_location(segap_location_t *out) { *out = place; return has_place; }
bool segap_location_public(segap_location_t *out) { return segap_location(out); }
cJSON *segap_gps_status(void) { return cJSON_Parse(gps_text); }
static int gps_looks;
void segap_gps_look(void) { gps_looks++; }

// ---- boards
static char tried_again[13], none_told[200];
static atomic_int wanting, server_says;
void segap_usb_try_again(const char *serial) { strcpy(tried_again, serial ? serial : "all"); }
void segap_usb_login_none(const char *serial, const char *code, const char *message) { snprintf(none_told, sizeof none_told, "%s %s %s", serial, code, message); }
bool segap_usb_login_wanted(char serial[13], char tried[8]) {
    if (wanting <= 0) return false;
    strcpy(serial, wanting == 2 ? "0E5EA1000002" : "0E5EA100DD60");
    strcpy(tried, "default");
    wanting--;
    return true;
}
void segap_usb_server(bool connected, bool answers) { server_says = connected + 2 * answers; }

// ---- the SD card: files in memory; it gives at most 7 names at once and 5000 bytes
static struct { char path[128]; uint8_t *data; size_t n; double time; } file[400];
static pthread_mutex_t card_lock = PTHREAD_MUTEX_INITIALIZER;
static segap_store_state_t card;
static atomic_bool card_readonly;
static atomic_int card_puts;
static int file_at(const char *path) { for (int i = 0; i < 400; i++) if (file[i].data && !strcmp(file[i].path, path)) return i; return -1; }
static int files_in(const char *dir) { int n = 0; pthread_mutex_lock(&card_lock); for (int i = 0; i < 400; i++) n += file[i].data && !strncmp(file[i].path, dir, strlen(dir)) && file[i].path[strlen(dir)] == '/'; pthread_mutex_unlock(&card_lock); return n; }
static void name_ok(const char *path) {
    const char *set = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-";
    size_t a = strspn(path, set), b = path[a] ? strspn(path + a + 1, set) : 0;
    if (!a || path[a] != '/' || !b || path[a + 1 + b] || path[0] == '.' || path[a + 1] == '.') { printf("the card was given %s\n", path); abort(); }
}
void segap_store_state(segap_store_state_t *out) { *out = card; }
esp_err_t segap_store_put(const char *path, const void *data, size_t n, segap_why_t *why) {
    name_ok(path);
    if (card.state != SEGAP_CARD_READY || card_readonly) return segap_fail(why, ESP_FAIL, "The card can't be written");
    pthread_mutex_lock(&card_lock);
    static double time = 1798500000;
    int i = file_at(path);
    if (i < 0) for (i = 0; file[i].data; ) { i++; assert(i < 400); }
    free(file[i].data);
    strcpy(file[i].path, path);
    file[i].data = malloc(n + 1);
    memcpy(file[i].data, data, n);
    file[i].n = n;
    file[i].time = time++;
    card_puts++;
    pthread_mutex_unlock(&card_lock);
    return ESP_OK;
}
static void put_text(const char *path, const char *text) { assert(segap_store_put(path, text, strlen(text), NULL) == ESP_OK); }
esp_err_t segap_store_read(const char *path, size_t at, void *buf, size_t *n, segap_why_t *why) {
    name_ok(path);
    pthread_mutex_lock(&card_lock);
    int i = card.state == SEGAP_CARD_READY ? file_at(path) : -1;
    if (i >= 0) {
        if (*n > 5000) *n = 5000;
        if (at >= file[i].n) *n = 0;
        else if (*n > file[i].n - at) *n = file[i].n - at;
        memcpy(buf, file[i].data + at, *n);
    }
    pthread_mutex_unlock(&card_lock);
    return i >= 0 ? ESP_OK : segap_fail(why, ESP_ERR_NOT_FOUND, "There is no file %.100s on the card", path);
}
cJSON *segap_store_list(const char *dir, int from, int max, segap_why_t *why) {
    if (card.state != SEGAP_CARD_READY) { segap_fail(why, ESP_ERR_NOT_FOUND, "There is no card"); return NULL; }
    cJSON *list = cJSON_CreateArray();
    size_t k = strlen(dir);
    pthread_mutex_lock(&card_lock);
    for (int i = 0; i < 400; i++) {
        if (!file[i].data || strncmp(file[i].path, dir, k) || file[i].path[k] != '/' || from-- > 0) continue;
        if (cJSON_GetArraySize(list) >= (max < 7 ? max : 7)) break;
        cJSON *o = cJSON_CreateObject();
        cJSON_AddStringToObject(o, "name", file[i].path + k + 1);
        cJSON_AddNumberToObject(o, "size", file[i].n);
        cJSON_AddNumberToObject(o, "time", file[i].time);
        cJSON_AddItemToArray(list, o);
    }
    pthread_mutex_unlock(&card_lock);
    return list;
}
esp_err_t segap_store_delete(const char *path, segap_why_t *why) {
    name_ok(path);
    if (card_readonly) return segap_fail(why, ESP_FAIL, "The card can't be written");
    pthread_mutex_lock(&card_lock);
    int i = file_at(path);
    if (i >= 0) { free(file[i].data); file[i].data = NULL; }
    pthread_mutex_unlock(&card_lock);
    return i >= 0 ? ESP_OK : segap_fail(why, ESP_ERR_NOT_FOUND, "There is no such file");
}
static int formats, ejects, mounts;
esp_err_t segap_store_format(segap_why_t *why) { formats++; return fail_next(why); }
esp_err_t segap_store_eject(segap_why_t *why) { ejects++; return fail_next(why); }
void segap_store_mount(void) { mounts++; }
