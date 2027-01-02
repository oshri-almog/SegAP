// The parts of the contract that came with 0.4, faked, for test_agent.c and run.c: the lane, sensors, updates.

static atomic_bool lane_up;
bool segap_lane_can(uint8_t ability) { assert(ability == LANE_CAN_ESPNOW); return lane_up; }

// ---- sensors and switches
#define SENSOR(id, values) "{\"id\":\"" id "\",\"via\":\"espnow\",\"name\":\"Garden\",\"listed\":true,\"format\":\"segap\",\"fields\":\"\",\"secure\":true,\"key\":true,\"send\":false," \
    "\"everyMin\":10,\"silent\":false,\"why\":null,\"rssi\":-61,\"battery\":null,\"lastS\":12,\"heard\":120,\"lost\":1,\"values\":[" values "],\"raw\":\"0102\"}"
#define SERVICE "{\"via\":\"espnow\",\"title\":\"ESP-NOW\",\"mode\":\"gateway\",\"state\":\"running\",\"why\":null,\"pairingS\":0,\"mac\":\"0e:5e:a1:00:00:01\",\"channel\":6," \
    "\"formats\":[\"raw\",\"json\",\"segap\"],\"heard\":1200,\"lost\":2,\"sent\":4,\"failed\":0,\"clientKey\":false}"
#define THINGS(devices) "{\"services\":[" SERVICE "],\"devices\":[" devices "],\"more\":false}"
static const char *things_text = "{\"services\":[],\"devices\":[],\"more\":false}";
static atomic_int things_asked;             // max, negative: without values
cJSON *segap_things_json(size_t max, bool values) {
    things_asked = values ? (int)max : -(int)max;
    cJSON *o = cJSON_Parse(things_text), *d;
    cJSON_ArrayForEach(d, cJSON_GetObjectItem(o, "devices")) if (!values) {
        cJSON_DeleteItemFromObject(d, "values");
        cJSON_DeleteItemFromObject(d, "raw");
    }
    return o;
}
static char things_done[300];
esp_err_t segap_things_do(const char *what, const cJSON *args, bool by_server, segap_why_t *why) {
    char *t = cJSON_PrintUnformatted(args);
    assert(by_server);
    snprintf(things_done, sizeof things_done, "%s %s", what, t);
    free(t);
    return fail_next(why);
}

// ---- updates
static atomic_bool server_fw;               // the switch "Firmware from the management server"
static segap_updates_pick_t picked;
static int looked = -1, picks;
cJSON *segap_updates_json(bool all) {        // the example of segap_web/API.md
    assert(all);
    return cJSON_Parse("{ \"running\": { \"version\": \"0.4.0-1\", \"board\": \"osptek-p4c5-rev1\", \"trial\": false },"
        "\"radio\": { \"chip\": \"esp32c5\", \"version\": \"2.13.1\", \"running\": 1, \"stored\": 1, \"wanted\": 1, \"needed\": false, \"problem\": null },"
        "\"now\": { \"state\": \"NONE\", \"what\": \"device\", \"source\": \"github\", \"automatic\": false, \"version\": \"\", \"build\": 0, \"done\": 0, \"size\": 0, \"message\": \"\" },"
        "\"auto\": { \"mode\": \"off\", \"hour\": 4, \"test\": false, \"zone\": \"utc\", \"utcOffsetMin\": 0, \"nextAt\": null, \"blocked\": null },"
        "\"github\": { \"possible\": true, \"checkedAt\": null, \"error\": null, \"newer\": null,"
        "\"versions\": [ { \"version\": \"0.4.1-1\", \"name\": \"SegAP 0.4.1\", \"test\": true, \"published\": \"2027-01-10T10:00:00Z\", \"url\": \"https://github.com/example/x\", \"newer\": true, \"givenUp\": false } ] },"
        "\"server\": { \"possible\": true, \"allowed\": false, \"checkedAt\": null, \"error\": null, \"device\": { \"version\": \"0.4.1-1\", \"test\": false, \"size\": 2400000, \"notes\": \"\", \"newer\": true }, \"radio\": { \"build\": 1, \"version\": \"2.13.1\", \"size\": 1100000 } },"
        "\"last\": { \"at\": 1767340800000, \"ok\": true, \"automatic\": true, \"what\": \"device\", \"source\": \"github\", \"from\": \"0.4.0-1\", \"to\": \"0.4.1-1\", \"message\": \"\" }, \"givenUp\": [] }");
}
esp_err_t segap_updates_check(segap_from_t from, segap_why_t *why) { looked = from; return fail_next(why); }
esp_err_t segap_updates_install(const segap_updates_pick_t *p, segap_why_t *why) {
    picked = *p;
    picks++;
    if (p->from == SEGAP_FROM_SERVER && p->by_server && !server_fw) return segap_fail(why, ESP_ERR_NOT_ALLOWED, "Firmware from the management server is switched off on the device's own setup page");
    return fail_next(why);
}

static atomic_int upd_session, upd_sessions, upd_forgets, upd_events;     // session: 1 connected, 2 the server has the feature
static char upd_offer[300], upd_image[300];
void updater_session(bool connected, bool features) { upd_session = connected + 2 * features; upd_sessions++; if (connected && features) upd_events = 1; }
bool updater_event(char kind[32], cJSON **data) {
    if (upd_events <= 0) return false;
    bool look = upd_events == 1;
    strcpy(kind, look ? "updates.look" : "updates.wanted");
    *data = cJSON_Parse(look ? "{\"board\":\"osptek-p4c5-rev1\",\"project\":\"segap\",\"version\":\"0.4.0-1\",\"test\":false,\"radio\":{\"chip\":\"esp32c5\",\"build\":0,\"wanted\":1}}"
        : "{\"what\":\"radio\",\"sha256\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\",\"automatic\":true}");
    upd_events = 0;
    return true;
}
static cJSON *updater_answer(const cJSON *args, char out[300], esp_err_t *e, segap_why_t *why) {
    char *t = cJSON_PrintUnformatted(args);
    snprintf(out, 300, "%s", t);
    free(t);
    return (*e = fail_next(why)) == ESP_OK ? cJSON_CreateObject() : NULL;
}
cJSON *updater_offer(const cJSON *args, esp_err_t *e, segap_why_t *why) { return updater_answer(args, upd_offer, e, why); }
static void (*while_installing)(void);
cJSON *updater_image(const cJSON *args, esp_err_t *e, segap_why_t *why) {
    if (while_installing) while_installing();
    const char *id = ag_json_str(args, "blobId");
    blob_t *b = *id ? blob_take(id, why) : NULL;
    if (*id && !b) { *e = ESP_ERR_INVALID_ARG; return NULL; }
    blob_release(b);
    return updater_answer(args, upd_image, e, why);
}
void updater_forget(void) { upd_forgets++; server_fw = false; }
cJSON *updater_tel(void) {
    return cJSON_Parse("{\"board\":\"osptek-p4c5-rev1\",\"radio\":{\"chip\":\"esp32c5\",\"build\":1,\"wanted\":1,\"needed\":false,\"problem\":null},\"auto\":\"off\",\"serverAllowed\":false,"
        "\"blocked\":null,\"newer\":\"0.4.1-1\",\"last\":{\"at\":1767340800000,\"ok\":true,\"automatic\":true,\"what\":\"device\",\"source\":\"github\",\"from\":\"0.4.0-1\",\"to\":\"0.4.1-1\",\"message\":\"\"}}");
}
