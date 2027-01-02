// The plan (plan_build.c): what is where, with which addresses. Built by test/suites/cfg.sh.
#include <arpa/inet.h>
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "channels.h"
#include "plan_build.h"
#include "text.h"

#define MASK "\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2"
static cJSON *J(const char *t) { cJSON *v = cJSON_Parse(t); if (!v) { printf("not JSON: %s\n", t); abort(); } return v; }
static bool is(esp_ip4_addr_t a, const char *text) {
    struct in_addr x = { a.addr };
    if (!strcmp(inet_ntoa(x), text)) return true;
    printf("is %s, not %s\n", inet_ntoa(x), text);
    return false;
}
static uint32_t host(esp_ip4_addr_t a) { return ntohl(a.addr); }
static const cfg_ability_t c6 = { .chip = "ESP32-C6", .radio_nets = 1, .usb_main = true, .eth = { 20, 21, 22, 23, 51, -1 } };
static cfg_ability_t able = { .chip = "ESP32-C6", .radio_nets = 1, .usb_main = true, .eth = { 20, 21, 22, 23, 51, -1 } };
static plan_mem_t mem;
static plan_env_t env = { .able = &able, .mac_last = 2 };
static segap_plan_t p;

// The document of a good store: prepared, and without a problem
static cJSON *stored(const cJSON *d, cJSON **pw) {
    cJSON *n = cfg_rules_prepare(d, NULL, NULL, pw), *problems = cJSON_CreateArray(), *later = cJSON_CreateObject();
    cfg_rules_check(n, *pw, NULL, problems, later);
    if (cJSON_GetArraySize(problems)) { printf("%s\n", cJSON_Print(problems)); abort(); }
    cJSON_Delete(problems); cJSON_Delete(later);
    return n;
}
static void build(const cJSON *d) {
    cJSON *pw, *n = stored(d, &pw);
    plan_build(&p, n, pw, &env, &mem);
    cJSON_Delete(n); cJSON_Delete(pw);
}
static const segap_plan_seg_t *seg(const char *on) { int i = segap_plan_seg_by_name(&p, on); return i < 0 ? NULL : &p.seg[i]; }

#define NET(id, name, pass, net, on) "{\"id\":\"" id "\",\"name\":\"" name "\",\"password\":\"" pass "\",\"gateway\":\"" net ".1\",\"prefix\":24,\"dhcpStart\":\"" net ".100\",\"dhcpEnd\":\"" net ".199\"" on "}"
#define LINK(id, name, serial, net, more) "{\"id\":\"" id "\",\"name\":\"" name "\",\"serial\":\"" serial "\",\"mode\":\"PHONE_ROUTER\",\"gateway\":\"10.48." net ".1\",\"peerIp\":\"10.48." net ".2\"" more "}"
#define SOURCE(id, name, serial, more) "{\"id\":\"" id "\",\"name\":\"" name "\",\"serial\":\"" serial "\",\"internetSource\":true" more "}"
#define ONE_NET(on) "\"groups\":[" NET("g1", "Home", "home-pass-1", "192.168.4", on) "]"
#define RIG "\"usbLinks\":[" SOURCE("u1", "XIAO", "0E5EA1000001", ",\"halow\":{\"mode\":\"sta\",\"ssid\":\"Field\",\"password\":\"field-pass\",\"bases\":[\"0E:5E:A1:00:00:77\"]}") "," \
    LINK("u2", "RC32 A", "0E5EA1000002", "1", ",\"shareBoard\":true,\"halow\":{\"mode\":\"ap\"}") "," LINK("u3", "RC32 B", "0E5EA1000003", "2", ",\"halow\":{\"mode\":\"ap\",\"channel\":12,\"bw\":8}") "," \
    LINK("u4", "RC32 C", "0E5EA1000004", "3", ",\"halow\":{\"mode\":\"mesh_gw\"},\"canReach\":[\"g1\"],\"remoteSubnets\":[\"192.168.150.0/24\"]") "]"

// A document of 0.2 means the same as before
static void test_old(void) {
    memset(&mem, 0, sizeof mem);
    cJSON *d = cfg_rules_default("SegAP-0001", "test-pass-1");
    build(d);
    assert(p.n_net == 1 && p.n_seg == 1 && p.n_link == 0 && p.n_uplink == 2 && !strcmp(p.uplink[0].name, "wifi") && !strcmp(p.uplink[1].name, "eth"));
    const segap_plan_seg_t *s = &p.seg[0];
    assert(s->on == SEGAP_ON_RADIO0 && s->first && s->link == -1 && !strcmp(s->name, "radio0") && !strcmp(s->ssid, "SegAP-0001") && s->channel == 6 && !s->band5 && s->width == 20 && s->max_clients == 10);
    assert(is(s->ip, "192.168.4.1") && is(s->mask, "255.255.255.0") && is(s->dhcp_first, "192.168.4.100") && is(s->dhcp_last, "192.168.4.199"));
    assert(!strcmp(p.net[0].password, "test-pass-1") && p.net[0].internet && !p.net[0].tailscale && !p.net[0].isolate && p.net[0].lease_min == 720 && is(p.net[0].dns2, "8.8.8.8") && !p.net[0].uplink[0]);
    assert(p.usbport.use == SEGAP_PORT_CONSOLE && p.gps.mode == SEGAP_GPS_OFF && !p.storage.enabled && !p.eth.module[0] && p.eth.addr.dhcp && !strcmp(p.profile_id, "p1") && p.security == 0 && mem.n == 0);
    assert(p.failback_s == 60 && p.probe.every_s == 5 && p.probe.fail_n == 3 && p.probe.ok_n == 2 && is(p.probe.host[0], "1.1.1.1") && is(p.probe.host[1], "8.8.8.8") && p.gps.use_boards && p.gps.share && p.gps.rx == -1);
    cJSON_Delete(d);
    // 0.2's only source of internet is the uplink "usb"; what the link doesn't say about HaLow stays as it is on the board
    d = J("{\"ssid\":\"S\"," ONE_NET("") ",\"usbLinks\":[" LINK("u2", "A", "0E5EA1000002", "1", ",\"internetSource\":true") "," SOURCE("u1", "X", "0E5EA1000001", "") "]}");
    build(d);
    assert(p.n_link == 2 && p.n_uplink == 3 && !strcmp(p.uplink[0].name, "usb:u1") && !p.link[0].source && p.link[1].source && p.link[1].router && p.link[1].halow.mode == SEGAP_HALOW_KEEP);
    assert(is(p.link[0].ip, "10.48.1.1") && is(p.link[0].peer, "10.48.1.2") && is(p.link[0].mask, "255.255.255.0") && is(p.link[0].dns1, "1.1.1.1") && is(p.link[0].dns2, "8.8.8.8") && p.link[0].internet);
    cJSON_Delete(d);
}

static void test_rig(void) {
    memset(&mem, 0, sizeof mem);
    const char *text = "{\"ssid\":\"SegAP\",\"activeProfile\":\"p1\",\"hidden\":true,\"maxClients\":7,\"groups\":["
        NET("g1", "Home", "home-pass-1", "10.192.8", ",\"on\":[\"halow:u3\",\"wifi:u2\",\"radio0\",\"halow:u2\",\"wifi:u3\"],\"canReach\":[\"g2\",\"u4\"],\"uplink\":\"usb.u1\",\"uplinkStrict\":true") ","
        NET("g2", "Cameras", "cams-pass-2", "10.192.9", ",\"on\":[\"halow:u4\"],\"internet\":false,\"uplink\":\"auto\"") "],"
        "\"profiles\":[{\"id\":\"p1\",\"name\":\"D\",\"radios\":{\"wifi:u2\":{\"channel\":3,\"maxClients\":4,\"hidden\":false,\"txPower\":11},\"wifi:u3\":{\"channel\":9}}}],"
        RIG ",\"addressing\":{\"block\":\"10.192.8.0/21\"},\"blockedMacs\":[\"0E-5E-A1-00-00-0A\"],\"staticLeases\":[{\"mac\":\"0e:5e:a1:00:00:09\",\"groupId\":\"g1\",\"ip\":\"10.192.8.20\"}],"
        "\"location\":{\"lat\":1.5,\"lon\":-2},"
        "\"esp32\":{\"halowRegion\":\"US\",\"uplinks\":[\"usb:u1\",\"wifi\",\"usbeth\"],\"uplinkCheck\":{\"usb\":\"gateway\"},\"wifi\":[{\"ssid\":\"Office\",\"password\":\"secret-1\"},{\"ssid\":\"Open\",\"password\":\"\"}],"
        "\"usbPort\":{\"use\":\"boards\",\"offerGateway\":false},\"eth\":{\"module\":\"w5500\",\"pins\":{\"cs\":5}},\"usbeth\":{\"mac\":\"0e:5e:a1:00:00:10\",\"address\":{\"ip\":\"192.168.1.9\",\"gateway\":\"192.168.1.1\"}},"
        "\"gps\":{\"mode\":\"uart\",\"rx\":32,\"baud\":9600,\"precisionM\":100,\"prefer\":\"fixed\"},\"storage\":{\"enabled\":true,\"logDays\":7}}}";
    cJSON *d = J(text);
    build(d);
    assert(p.n_net == 2 && p.n_seg == 6 && p.n_link == 4 && p.n_uplink == 3);
    static const char *const order[] = { "radio0", "wifi:u2", "halow:u2", "wifi:u3", "halow:u3", "halow:u4" };
    for (int i = 0; i < 6; i++) assert(!strcmp(p.seg[i].name, order[i]) && p.seg[i].first == (i == 0 || i == 5) && p.seg[i].net == (i == 5));
    // from the top of the block downwards
    assert(is(seg("radio0")->ip, "10.192.8.1") && is(seg("wifi:u2")->ip, "10.192.15.193") && is(seg("halow:u2")->ip, "10.192.15.129") && is(seg("wifi:u3")->ip, "10.192.15.65") && is(seg("halow:u3")->ip, "10.192.15.1"));
    assert(is(seg("wifi:u2")->mask, "255.255.255.192") && is(seg("wifi:u2")->dhcp_first, "10.192.15.202") && is(seg("wifi:u2")->dhcp_last, "10.192.15.252") && is(seg("halow:u4")->ip, "10.192.9.1"));
    assert(is(p.block, "10.192.8.0") && is(p.block_mask, "255.255.248.0"));
    const segap_plan_seg_t *a = seg("wifi:u2"), *b = seg("wifi:u3");
    assert(a->on == SEGAP_ON_BOARD_WIFI && a->link == 1 && a->channel == 3 && a->max_clients == 4 && !a->hidden && a->tx_dbm == 11 && b->channel == 9 && b->max_clients == 7 && b->hidden && !strcmp(b->ssid, "SegAP"));
    // HaLow: what the link doesn't say comes from the network that is there
    assert(!strcmp(p.link[1].halow.ssid, "SegAP-HaLow") && !strcmp(p.link[1].halow.password, "home-pass-1") && !strcmp(p.link[1].halow.region, "US") && p.link[1].halow.mode == SEGAP_HALOW_AP && !strcmp(seg("halow:u2")->ssid, "SegAP-HaLow"));
    assert(p.link[2].halow.channel == 12 && p.link[2].halow.bw == 8 && seg("halow:u3")->channel == 12 && seg("halow:u3")->width == 8);
    assert(!strcmp(p.link[3].halow.ssid, "SegAP Cameras-HaLow") && !strcmp(p.link[3].halow.password, "cams-pass-2") && p.link[3].halow.mode == SEGAP_HALOW_MESH_GW);
    assert(!strcmp(p.link[0].halow.ssid, "Field") && !strcmp(p.link[0].halow.password, "field-pass") && p.link[0].halow.n_bases == 1 && p.link[0].halow.bases[0][5] == 0x77 && p.link[1].share);
    assert(p.net[0].reach_nets == 2 && p.net[0].reach_links == 8 && !strcmp(p.net[0].uplink, "usb:u1") && p.net[0].strict && !p.net[1].internet && !p.net[1].uplink[0]);
    assert(p.link[3].reach_nets == 1 && p.link[3].n_behind == 1 && is(p.link[3].behind[0].ip, "192.168.150.0"));
    assert(!strcmp(p.uplink[0].name, "usb:u1") && p.uplink[0].gateway_check && !p.uplink[1].gateway_check && !strcmp(p.uplink[2].name, "usbeth"));
    assert(p.n_wifi == 2 && !strcmp(p.wifi[0].password, "secret-1") && !p.wifi[1].password[0] && p.n_blocked == 1 && p.blocked[0][5] == 0x0A && p.n_fixed == 1 && is(p.fixed[0].ip, "10.192.8.20"));
    assert(p.usbport.use == SEGAP_PORT_BOARDS && !p.usbport.offer_gateway && !strcmp(p.eth.module, "w5500") && p.eth.cs == 5 && p.eth.sclk == 20 && p.eth.irq == 51 && p.eth.rst == -1 && p.usbeth.mac[5] == 0x10 && !p.usbeth.addr.dhcp && is(p.usbeth.addr.ip, "192.168.1.9"));
    assert(p.gps.mode == SEGAP_GPS_UART && p.gps.rx == 32 && p.gps.baud == 9600 && p.gps.precision_m == 100 && p.gps.prefer_fixed && p.storage.enabled && p.storage.log_days == 7 && p.has_location && p.lat == 1.5 && p.lon == -2);
    // the order of "on" means nothing
    static segap_plan_t before;
    before = p;
    cJSON *on = cJSON_GetObjectItem(cJSON_GetArrayItem(cJSON_GetObjectItem(d, "groups"), 0), "on");
    for (int i = 0; i < 5; i++) { cJSON_AddItemToArray(on, cJSON_DetachItemFromArray(on, i % 3)); build(d); assert(!memcmp(&before, &p, sizeof p)); }
    // a radio switched off in the profile, a link switched off: nothing else moves
    cJSON *radios = cJSON_GetObjectItem(cJSON_GetArrayItem(cJSON_GetObjectItem(d, "profiles"), 0), "radios");
    cJSON_AddFalseToObject(cJSON_GetObjectItem(radios, "wifi:u2"), "on");
    cJSON_AddFalseToObject(cJSON_GetArrayItem(cJSON_GetObjectItem(d, "usbLinks"), 2), "enabled");
    build(d);
    assert(p.n_seg == 3 && !seg("wifi:u2") && !seg("halow:u3") && is(seg("halow:u2")->ip, "10.192.15.129") && !p.link[2].enabled);
    // the network of a board goes: its HaLow goes off with it
    cJSON_ReplaceItemInObject(cJSON_GetArrayItem(cJSON_GetObjectItem(d, "groups"), 1), "on", J("[]"));
    build(d);
    assert(p.link[3].halow.mode == SEGAP_HALOW_OFF && !p.link[3].halow.ssid[0] && p.link[1].halow.mode == SEGAP_HALOW_AP);
    cJSON_Delete(d);
    // strings that are cut: the ending always fits
    d = J("{\"ssid\":\"1234567890123456789012345678901\xC3\xA9\"," ONE_NET(",\"on\":[\"halow:u2\"]") "," RIG "}");
    cJSON_GetObjectItem(d, "ssid")->valuestring[30] = 0;
    build(d);
    assert(!strcmp(p.link[1].halow.ssid, "12345678901234567890123456-HaLow") && strlen(p.link[1].halow.ssid) == 32 && p.seg[0].first);
    cJSON_Delete(d);
}

// MQTT with its password from the private part, the rtl433 app's part; the defaults without them
static void test_mqtt(void) {
    cJSON *d = cfg_rules_default("SegAP-0001", "test-pass-1");
    build(d);
    assert(!p.mqtt.enabled && p.mqtt.port == 1883 && !strcmp(p.mqtt.topic, "segap") && !strcmp(p.mqtt.prefix, "homeassistant") && p.mqtt.discovery && !p.mqtt.location && !p.mqtt.tls && !p.mqtt.commands);
    assert(p.rtl433.events && !p.rtl433.undecoded && p.rtl433.discovery && p.rtl433.min_seen == 2 && p.rtl433.max_devices == 50);
    cJSON_AddItemToObject(cJSON_GetObjectItem(d, "esp32"), "mqtt", J("{\"enabled\":true,\"host\":\"ha.lan\",\"tls\":true,\"username\":\"u\",\"password\":\"broker-pw\",\"topic\":\"t/x\",\"discovery\":false,\"commands\":true}"));
    cJSON_AddItemToObject(cJSON_GetObjectItem(d, "esp32"), "rtl433", J("{\"mqtt\":{\"undecoded\":true,\"minSeen\":1,\"maxDevices\":7}}"));
    build(d);
    assert(p.mqtt.enabled && p.mqtt.tls && p.mqtt.port == 8883 && !strcmp(p.mqtt.host, "ha.lan") && !strcmp(p.mqtt.password, "broker-pw") && !strcmp(p.mqtt.username, "u") && !strcmp(p.mqtt.topic, "t/x") && !p.mqtt.discovery && p.mqtt.commands);
    assert(p.rtl433.undecoded && p.rtl433.min_seen == 1 && p.rtl433.max_devices == 7);
    cJSON_AddNumberToObject(cJSON_GetObjectItem(cJSON_GetObjectItem(d, "esp32"), "mqtt"), "port", 1884);
    build(d);
    assert(p.mqtt.port == 1884);
    cJSON_Delete(d);
}

// esp32.update
static void test_update(void) {
    cJSON *d = cfg_rules_default("SegAP-0001", "test-pass-1");
    build(d);
    assert(p.update.by == SEGAP_AUTO_OFF && p.update.check_h == 24 && p.update.from_min == -1 && p.update.to_min == -1 && !p.update.pre);
    cJSON_AddItemToObject(cJSON_GetObjectItem(d, "esp32"), "update", J("{\"auto\":\"github\",\"checkH\":6,\"window\":{\"from\":\"23:00\",\"to\":\"04:30\"},\"pre\":true}"));
    build(d);
    assert(p.update.by == SEGAP_AUTO_GITHUB && p.update.check_h == 6 && p.update.from_min == 1380 && p.update.to_min == 270 && p.update.pre);
    cJSON_Delete(d);
}

static void test_radio(void) {
    memset(&mem, 0, sizeof mem);
    cJSON *d = J("{\"ssid\":\"S\",\"channel\":11,\"bandwidth40\":true,\"channel5\":44,\"width5\":40,\"bands\":[\"5g\"],\"groups\":[" NET("g1", "A", "a-pass-11", "192.168.4", ",\"on\":[\"radio0\"]") "," NET("g2", "B", "b-pass-22", "192.168.5", ",\"on\":[\"radio0\"]") "]}");
    build(d);           // a chip without 5 GHz, one network: the first one, on 2.4 GHz
    assert(p.n_net == 2 && p.n_seg == 1 && p.seg[0].net == 0 && !p.seg[0].band5 && p.seg[0].channel == 11 && p.seg[0].width == 40);
    able.band5 = true; able.radio_nets = 8;
    build(d);
    assert(p.n_seg == 2 && p.seg[0].band5 && p.seg[0].channel == 44 && p.seg[0].width == 40 && p.seg[1].net == 1 && p.seg[1].first && is(p.seg[1].ip, "192.168.5.1") && !strcmp(p.seg[1].ssid, "S"));
    able = c6;
    cJSON_Delete(d);
    uint8_t c[20];
    assert(segap_channel_list(true, "", c, 20) == 4 && c[0] == 36 && c[3] == 48 && segap_channel_list(true, "US", c, 20) == 9 && c[8] == 165 && segap_channel_list(true, "JP", c, 20) == 4 && segap_channel_list(true, "XX", c, 20) == 4);
    assert(segap_channel_list(false, NULL, c, 20) == 11 && segap_channel_list(false, "DE", c, 20) == 13 && segap_channel_list(false, "US", c, 20) == 11 && segap_channel_list(false, "DE", c, 3) == 3);
}

static bool clash(uint32_t a, uint32_t am, uint32_t b, uint32_t bm) { return !((a ^ b) & am & bm); }
static void no_clash(void) {
    for (int i = 0; i < p.n_seg; i++) {
        uint32_t ip = host(p.seg[i].ip), m = host(p.seg[i].mask);
        assert(ip && m);
        for (int k = 0; k < i; k++) assert(!clash(ip, m, host(p.seg[k].ip), host(p.seg[k].mask)));
        for (int k = 0; k < p.n_link; k++) if (!p.link[k].router && !p.seg[i].first) assert(!clash(ip, m, host(p.link[k].ip), host(p.link[k].mask)));
    }
}

static void test_subnets(void) {
    memset(&mem, 0, sizeof mem);
#define THREE "{\"ssid\":\"S\"," ONE_NET(",\"on\":[\"radio0\",\"wifi:u2\",\"wifi:u3\"]") "," RIG "%s}"
    char text[3000];
    snprintf(text, sizeof text, THREE, "");
    cJSON *d = J(text);
    build(d);           // M = 128 + 2
    assert(is(seg("wifi:u2")->ip, "10.49.130.193") && is(seg("wifi:u3")->ip, "10.49.130.129"));
    // a lost memory gives the same; a radio taken out and put back too, whatever else came meanwhile
    memset(&mem, 0, sizeof mem);
    build(d);
    assert(is(seg("wifi:u2")->ip, "10.49.130.193"));
    cJSON *on = cJSON_GetObjectItem(cJSON_GetArrayItem(cJSON_GetObjectItem(d, "groups"), 0), "on");
    cJSON_DeleteItemFromArray(on, 1);
    cJSON_AddItemToArray(on, cJSON_CreateString("halow:u3"));
    build(d);
    assert(is(seg("halow:u3")->ip, "10.49.130.65") && is(seg("wifi:u3")->ip, "10.49.130.129"));
    cJSON_AddItemToArray(on, cJSON_CreateString("wifi:u2"));
    build(d);
    assert(is(seg("wifi:u2")->ip, "10.49.130.193") && is(seg("halow:u3")->ip, "10.49.130.65") && is(seg("radio0")->ip, "192.168.4.1"));
    // the own radio out: the first board gets the network's own subnet; and back
    cJSON_DeleteItemFromArray(on, 0);
    build(d);
    assert(seg("wifi:u2")->first && is(seg("wifi:u2")->ip, "192.168.4.1") && is(seg("wifi:u3")->ip, "10.49.130.129"));
    cJSON_AddItemToArray(on, cJSON_CreateString("radio0"));
    build(d);
    assert(seg("radio0")->first && is(seg("wifi:u2")->ip, "10.49.130.193"));

    // an uplink has the addresses: it moves, away from the uplink's, and stays there
    env.taken[0].ip = 0x0A318205; env.taken[0].mask = 0xFFFFFF00; env.n_taken = 1;     // 10.49.130.5/24
    build(d);
    assert(is(seg("wifi:u2")->ip, "10.49.130.193"));                    // not by itself: moving restarts a board
    assert(plan_move(&mem, "wifi:u2", "g1") && !plan_move(&mem, "radio0", "g1"));
    build(d);
    assert(is(seg("wifi:u2")->ip, "10.49.129.193") && is(seg("wifi:u3")->ip, "10.49.130.129"));
    env.n_taken = 0;
    build(d);
    assert(is(seg("wifi:u2")->ip, "10.49.129.193"));
    // the document takes the place of one
    cJSON *links = cJSON_GetObjectItem(d, "usbLinks");
    cJSON_ReplaceItemInObject(cJSON_GetArrayItem(links, 3), "remoteSubnets", J("[\"10.49.130.0/24\"]"));
    build(d);
    assert(is(seg("wifi:u2")->ip, "10.49.129.193") && is(seg("wifi:u3")->ip, "10.49.129.129") && is(seg("halow:u3")->ip, "10.49.129.65"));
    // the server sets a block: what lies outside moves once
    cJSON_AddItemToObject(d, "addressing", J("{\"block\":\"10.192.8.0/21\"}"));
    build(d);
    assert(is(seg("wifi:u2")->ip, "10.192.15.193") && is(seg("wifi:u3")->ip, "10.192.15.129") && is(seg("halow:u3")->ip, "10.192.15.65"));
    plan_mem_t m = mem;
    build(d);
    assert(!memcmp(&m, &mem, sizeof m));
    // the whole block is an uplink's: outside, and it stays there
    env.taken[0].ip = 0x0AC00001; env.taken[0].mask = 0xFFFF0000; env.n_taken = 1;
    assert(plan_move(&mem, "wifi:u2", "g1"));
    build(d);
    assert(is(seg("wifi:u2")->ip, "10.49.129.193") || is(seg("wifi:u2")->ip, "10.49.128.193") || (host(seg("wifi:u2")->ip) >> 16) == 0x0A31);
    uint32_t there = seg("wifi:u2")->ip.addr;
    env.n_taken = 0;
    build(d); build(d);
    assert(seg("wifi:u2")->ip.addr == there);
    // a block that is full
    cJSON_ReplaceItemInObject(d, "addressing", J("{\"block\":\"10.192.8.0/26\"}"));
    build(d);
    no_clash();
    assert(is(seg("wifi:u2")->ip, "10.192.8.1") && host(seg("wifi:u3")->ip) >> 16 == 0x0A31);
    m = mem;
    build(d);
    assert(!memcmp(&m, &mem, sizeof m));
    cJSON_Delete(d);

    // as many as there can be: 8 networks on the own radio, two ports, eight radios of boards
    able.radio_nets = 8;
    memset(&mem, 0, sizeof mem);
    size_t n = (size_t)snprintf(text, sizeof text, "{\"ssid\":\"S\",\"esp32\":{\"uplinks\":[\"wifi\"],\"usbPort\":{\"use\":\"network\"}},\"usbLinks\":["
        LINK("u1", "1", "0E5EA1000001", "1", "") "," LINK("u2", "2", "0E5EA1000002", "2", "") "," LINK("u3", "3", "0E5EA1000003", "3", "") "," LINK("u4", "4", "0E5EA1000004", "4", "") "],\"groups\":[");
    for (int i = 0; i < 8; i++) n += (size_t)snprintf(text + n, sizeof text - n, "%s{\"id\":\"g%d\",\"name\":\"N%d\",\"ssid\":\"W%d\",\"password\":\"pass-word-%d\",\"gateway\":\"10.50.%d.1\",\"dhcpStart\":\"10.50.%d.100\",\"dhcpEnd\":\"10.50.%d.199\",\"on\":[\"radio0\"%s]}",
        i ? "," : "", i, i, i, i, i, i, i, i == 0 ? ",\"eth\",\"usbeth\",\"usbport\",\"wifi:u1\",\"halow:u1\",\"wifi:u2\",\"halow:u2\",\"wifi:u3\",\"halow:u3\",\"wifi:u4\",\"halow:u4\"" : "");
    snprintf(text + n, sizeof text - n, "]}");
    d = J(text);
    cJSON *pw = cJSON_CreateObject();
    plan_build(&p, d, pw, &env, &mem);
    assert(p.n_seg == 19 && mem.n == 11);
    no_clash();
    cJSON_Delete(d); cJSON_Delete(pw);
    able = c6;
}

// Random documents, most of them wrong: never a crash, never two segments with one address
// An uplink that has all of 10.x: the other range; uplinks that have both: the subnet stays, whatever is asked for. Never back and forth.
static void test_no_room(void) {
    cJSON *d = J("{\"ssid\":\"S\"," ONE_NET(",\"on\":[\"radio0\",\"wifi:u2\"]") ",\"usbLinks\":[" LINK("u2", "A", "0E5EA1000002", "1", "") "]}");
    const plan_env_t none = env;
    for (int both = 0; both < 2; both++) {
        memset(&mem, 0, sizeof mem);
        env = none;
        build(d);
        const uint32_t was = host(seg("wifi:u2")->ip);
        assert(was >> 16 == (10 << 8 | 49));
        env.taken[0].ip = 0x0A00008B; env.taken[0].mask = 0xFF000000;
        env.taken[1].ip = 0xAC100001; env.taken[1].mask = 0xFFF00000;
        env.n_taken = both ? 2 : 1;
        for (int k = 0; k < (both ? 6 : 1); k++) {
            assert(plan_move(&mem, "wifi:u2", "g1"));
            build(d);
            const uint32_t ip = host(seg("wifi:u2")->ip);
            assert(both ? ip == was : ip >> 16 == (172 << 8 | 29));
        }
    }
    env = none;
    cJSON_Delete(d);
}

static void test_noise(void) {
    static const char *const radios[] = { "\"radio0\"", "\"eth\"", "\"usbeth\"", "\"usbport\"", "\"wifi:u1\"", "\"wifi:u2\"", "\"wifi:u3\"", "\"halow:u2\"", "\"halow:u3\"", "\"halow:u4\"", "\"wifi:u9\"", "\"x\"", "7", "null", "\"" MASK MASK MASK "\"" };
    static const char *const values[] = { "null", "0", "-1", "1e99", "\"\"", "\"x\"", "true", "[]", "{}", "[null]", "[{}]", "\"g1\"", "300", "\"10.49.130.0/23\"", "\"10.0.0.0/8\"", "\"10.49.130.1\"", "[\"10.49.0.0/16\"]", "16", "30",
        "\"a text that is much longer than every field of the plan could ever be, and then some more of it, and more\"" };
    memset(&mem, 0, sizeof mem);
    int segs = 0;
    for (int it = 0; it < 2000; it++) {
        char text[4000];
        size_t n = (size_t)snprintf(text, sizeof text, "{\"ssid\":\"S\",\"channel\":6,\"bands\":[\"2g\"]," RIG ",\"esp32\":{\"uplinks\":[\"usb\",\"wifi\",\"eth\"],\"eth\":{\"module\":\"auto\",\"pins\":{},\"address\":null},\"gps\":{\"mode\":\"auto\"},\"storage\":{},"
            "\"uplinkProbe\":{\"hosts\":[]},\"wifi\":[{\"ssid\":\"A\",\"password\":\"\"}],\"uplinkCheck\":{}},\"addressing\":{\"block\":\"%s\"},\"location\":{\"lat\":1,\"lon\":2},\"staticLeases\":[{\"mac\":\"0e:5e:a1:00:00:09\",\"groupId\":\"g1\",\"ip\":\"10.50.1.20\"}],"
            "\"profiles\":[{\"id\":\"p1\",\"radios\":{\"wifi:u2\":{\"channel\":3}}}],\"activeProfile\":\"p1\",\"groups\":[", rand() % 3 ? "10.192.8.0/21" : "10.192.8.0/25");
        for (int i = 0; i < 3; i++) {
            n += (size_t)snprintf(text + n, sizeof text - n, "%s{\"id\":\"g%d\",\"name\":\"N%d\",\"password\":\"pass-word-%d\",\"gateway\":\"10.%d.%d.1\",\"on\":[", i ? "," : "", i, i, i, rand() % 2 ? 50 : 49, 128 + i);
            for (int k = rand() % 6, first = 1; k > 0; k--, first = 0) n += (size_t)snprintf(text + n, sizeof text - n, "%s%s", first ? "" : ",", radios[rand() % 15]);
            n += (size_t)snprintf(text + n, sizeof text - n, "]}");
        }
        snprintf(text + n, sizeof text - n, "]}");
        cJSON *d = J(text), *pw = J("{\"A\":5}");
        for (int k = rand() % 4; k > 0; k--) {
            cJSON *o = d;
            for (int depth = rand() % 5; depth > 0 && cJSON_GetArraySize(o); depth--) { cJSON *c = cJSON_GetArrayItem(o, rand() % cJSON_GetArraySize(o)); if (cJSON_IsObject(c) || cJSON_IsArray(c)) o = c; }
            if (!cJSON_GetArraySize(o)) continue;
            cJSON *victim = cJSON_GetArrayItem(o, rand() % cJSON_GetArraySize(o)), *v = J(values[rand() % (sizeof values / sizeof *values)]);
            if (cJSON_IsObject(o)) { char *key = strdup(victim->string); cJSON_ReplaceItemInObjectCaseSensitive(o, key, v); free(key); } else cJSON_ReplaceItemViaPointer(o, victim, v);
        }
        if (rand() % 10 == 0) memset((uint8_t *)&mem + rand() % (sizeof mem - 60), rand(), 40);    // damage that the mark doesn't show
        for (uint32_t i = 0; i < PLAN_MEM_MAX; i++) mem.e[i].net[16] = mem.e[i].on[SEGAP_NAME - 1] = 0;
        if (rand() % 5 == 0) plan_move(&mem, "wifi:u2", "g1");
        plan_build(&p, d, pw, &env, &mem);
        assert(p.n_seg <= SEGAP_SEGS && p.n_uplink <= SEGAP_UPLINKS);
        // the networks' own subnets may overlap in a wrong document; those the device chose never do, with anything
        for (int i = 0; i < p.n_seg; i++) if (!p.seg[i].first) for (int k = 0; k < p.n_seg; k++) if (k != i) assert(!clash(host(p.seg[i].ip), host(p.seg[i].mask), host(p.seg[k].ip), host(p.seg[k].mask)));
        segs += p.n_seg;
        plan_mem_t m = mem;
        static segap_plan_t q;
        plan_build(&q, d, pw, &env, &mem);              // and the same again is the same
        assert(!memcmp(&p, &q, sizeof p) && !memcmp(&m, &mem, sizeof m));
        // the rules neither crash on it nor let a name through that is none
        cJSON *problems = cJSON_CreateArray(), *later = cJSON_CreateObject();
        cfg_rules_check(d, pw, &able, problems, later);
        cJSON_Delete(problems); cJSON_Delete(later); cJSON_Delete(d); cJSON_Delete(pw);
    }
    printf("noise: %d segments\n", segs);
    assert(segs > 2000);
}

int main(void) {
    setbuf(stdout, NULL);
    srand(1);
    test_old(); test_rig(); test_mqtt(); test_update(); test_radio(); test_subnets(); test_no_room(); test_noise();
    puts("plan: all good");
}
