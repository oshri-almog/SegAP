// The console's commands that show networks, uplinks, ports, boards, pins and the card, and the few that act on them.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "core_int.h"
#include "lane_wire.h"
#include "pin_rules.h"

static const char *const up_words[] = { "down", "checking", "standby", "in use", "failed", "refused" };
static const char *const role_words[] = { "off", "WAN", "LAN" };
static const char *const login_words[] = { "ok", "unknown", "refused", "asked the server", "locked" };
static const char *const port_words[] = { "console", "console, because a computer is plugged in", "HaLow boards", "network adapter, waiting for a computer",
    "network adapter", "network adapter, the computer sleeps", "error" };
static const char *const eth_words[] = { "off", "looking for the module", "no module found", "running", "the module doesn't answer any more" };
static const char *const card_words[] = { "switched off", "no card", "ready", "can't be read", "exFAT: format it as FAT32", "full", "write-protected", "ejected" };
static const char *const halow_words[] = { "as the board has it", "off", "client", "access point", "mesh gateway", "mesh point" };
static const char *const radio_words[] = { "none", "starting", "gets new firmware", "up", "doesn't work" };
static const char *const lane_words[] = { "off", "no radio", "the radio is starting", "the radio's firmware is too old for it: only Wi-Fi works", "up", "the radio doesn't answer on it" };
static const char *const faults[] = { "none", "link", "gateway", "internet" };
#define WORD(list, i) ((size_t)(i) < sizeof list / sizeof *list ? list[i] : "?")

static bool is(int n, char **w, int at, const char *word) { return n > at && !strcmp(w[at], word); }
static void said(esp_err_t e, const segap_why_t *why, const char *fine) { printf("%s\n", e == ESP_OK ? fine : why->text[0] ? why->text : esp_err_to_name(e)); }

static char *cidr(char t[24], esp_ip4_addr_t ip, esp_ip4_addr_t mask) {
    snprintf(t, 24, IPSTR "/%d", IP2STR(&ip), __builtin_popcount(mask.addr));
    return t;
}

// ---------------------------------------------------------------- networks

static void show_uplinks(void) {
    segap_uplink_t *u = core_psram(SEGAP_UPLINKS * sizeof *u);
    size_t n = u ? segap_net_uplinks(u, SEGAP_UPLINKS) : 0;
    char t[24];
    for (size_t i = 0; i < n; i++) {
        printf("uplink %-12s %-8s %s", u[i].name, WORD(up_words, u[i].state), u[i].label);
        if (u[i].ip.addr) printf(", %s %s, gateway " IPSTR, u[i].device, cidr(t, u[i].ip, u[i].mask), IP2STR(&u[i].gateway));
        printf(", internet %s", u[i].internet < 0 ? "not checked" : u[i].internet ? "yes" : "no");
        if (u[i].rtt_ms) printf(", %u ms", u[i].rtt_ms);
        if (u[i].ssid[0]) printf(", \"%s\" %d dBm", u[i].ssid, u[i].rssi);
        if (u[i].pinned) printf(", chosen by hand");
        if (u[i].back_in_s) printf(", takes over again in %lu s", (unsigned long)u[i].back_in_s);
        printf(", %llu KB in, %llu KB out%s%s\n", (unsigned long long)u[i].rx / 1024, (unsigned long long)u[i].tx / 1024, u[i].problem[0] ? ": " : "", u[i].problem);
    }
    free(u);
}

static void show_segments(void) {
    segap_segment_t *s = core_psram(SEGAP_SEGS * sizeof *s);
    size_t n = s ? segap_net_segments(s, SEGAP_SEGS) : 0;
    char t[24];
    for (size_t i = 0; i < n; i++) {
        printf("network %-11s %-4s %s, %s", s[i].on, s[i].up ? "up" : "down", s[i].net_id, cidr(t, s[i].ip, s[i].mask));
        if (s[i].ssid[0]) printf(", \"%s\"", s[i].ssid);
        if (s[i].channel) printf(", channel %u%s", s[i].channel, s[i].shared ? " (shared with the uplink)" : "");
        printf(", %u devices%s%s\n", s[i].clients, s[i].problem[0] ? ": " : "", s[i].problem);
    }
    free(s);
}

static void show_devices(void) {
    segap_client_t *c = core_psram(SEGAP_CLIENTS * sizeof *c);
    size_t n = c ? segap_net_clients(c, SEGAP_CLIENTS) : 0;
    for (size_t i = 0; i < n; i++) {
        const uint8_t *m = c[i].mac;
        printf("  %02x:%02x:%02x:%02x:%02x:%02x " IPSTR " on %s", m[0], m[1], m[2], m[3], m[4], m[5], IP2STR(&c[i].ip), c[i].on[0] ? c[i].on : "radio0");
        if (c[i].rssi) printf(", %d dBm", c[i].rssi);
        printf(", %lu s %s\n", (unsigned long)c[i].connected_s, c[i].hostname);
    }
    free(c);
}

void core_cmd_ts(int n, char **w) {
    segap_ts_status_t s;
    segap_ts_status(&s);
    char *t = core_psram(800);
    if (!t) return;
    segap_ts_server_text(t, 800);
    printf("%s " IPSTR " %s, relay %s, %d machines %s\nserver: %s\n", s.state == SEGAP_TS_UP ? "connected" : "not connected", IP2STR(&s.ip), s.name, s.relay, s.peers, s.error, t);
    free(t);
}

void core_cmd_net(int n, char **w) {
    segap_hotspot_t h;
    segap_radio_t r = { 0 };
    esp_ip4_addr_t dns[2];
    segap_why_t why = { "" };
    show_uplinks();
    segap_net_dns(dns);
    printf("DNS " IPSTR ", " IPSTR "\n", IP2STR(&dns[0]), IP2STR(&dns[1]));
    segap_net_radio_info(&r, &why);
    printf("radio %s %s, %s, %u networks%s%s\n", r.chip_name[0] ? r.chip_name : "unknown", r.version, r.band5 ? "2.4 and 5 GHz" : "2.4 GHz", r.nets, why.text[0] ? ": " : "", why.text);
    segap_net_hotspot(&h);
    printf("hotspot \"%s\" channel %u%s, " IPSTR " %s\n", h.ssid, h.channel, h.shared ? " (shared with the uplink)" : "", IP2STR(&h.ip), h.reason);
    show_segments();
    show_devices();
}

static void show_link(const segap_plan_link_t *l) {
    char t[24];
    printf("board %s \"%s\" %s, %s%s", l->id, l->name, l->serial, l->enabled ? "" : "switched off, ",
           l->router ? l->source ? "gives internet" : "is a router, but not an uplink" : "gets internet from this device");
    if (!l->router) printf(", " IPSTR " behind %s", IP2STR(&l->peer), cidr(t, l->ip, l->mask));
    for (int i = 0; i < l->n_behind; i++) printf(", leads to %s", cidr(t, l->behind[i].ip, l->behind[i].mask));
    printf(", HaLow %s", WORD(halow_words, l->halow.mode));
    if (l->halow.ssid[0]) printf(" \"%s\"", l->halow.ssid);
    printf("\n");
}

// What the configuration means, resolved. No passwords: it also runs from a distance.
void core_cmd_plan(int n, char **w) {
    segap_plan_t *p = segap_plan_get();
    char t[24];
    if (!p) { printf("There is no plan: the configuration was not read, or there is no memory.\n"); return; }
    printf("Plan %lu of revision %.8s, profile %s, %s%s\n", (unsigned long)p->number, p->rev, p->profile_id, p->country[0] ? "country " : "no country", p->country);
    for (int i = 0; i < p->n_net; i++) printf("network %s \"%s\", internet %s by %s%s%s%s%s\n", p->net[i].id, p->net[i].name, p->net[i].internet ? "yes" : "no",
        p->net[i].uplink[0] ? p->net[i].uplink : "auto", p->net[i].strict ? " only" : "", p->net[i].tailscale ? ", may reach the tailnet" : "",
        p->net[i].share ? ", shared with the tailnet" : "", p->net[i].isolate ? ", devices apart" : "");
    for (int i = 0; i < p->n_seg; i++) {
        const segap_plan_seg_t *s = &p->seg[i];
        printf("  %-14s %s %s, DHCP " IPSTR " to " IPSTR, s->name, p->net[s->net].id, cidr(t, s->ip, s->mask), IP2STR(&s->dhcp_first), IP2STR(&s->dhcp_last));
        if (s->ssid[0]) printf(", \"%s\" channel %u", s->ssid, s->channel);
        printf("%s\n", s->first ? ", the network's own addresses" : "");
    }
    for (int i = 0; i < p->n_link; i++) show_link(&p->link[i]);
    printf("uplinks");
    for (int i = 0; i < p->n_uplink; i++) printf("%s %s%s", i ? "," : "", p->uplink[i].name, p->uplink[i].gateway_check ? " (checks the gateway only)" : "");
    printf("; back after %u s; %d Wi-Fi networks; %d blocked, %d fixed addresses\n", p->failback_s, p->n_wifi, p->n_blocked, p->n_fixed);
    if (p->espnow.mode == SEGAP_NOW_GATEWAY) printf("ESP-NOW gateway, hears %s%s\n", p->espnow.accept_all ? "everybody" : "the devices of the list", p->espnow.long_range ? ", long range too" : "");
    if (p->espnow.mode == SEGAP_NOW_CLIENT) printf("ESP-NOW client, sends %u values every %u s as %s\n", p->espnow.n_fields ? p->espnow.n_fields : 4, p->espnow.every_s, p->espnow.format == SEGAP_NOW_AS_JSON ? "json" : "segap");
    if (p->update.mode != SEGAP_UPDATE_BY_HAND) printf("updates by themselves from %s, at %u o'clock\n", p->update.mode == SEGAP_UPDATE_FROM_GITHUB ? "GitHub" : "the management server", p->update.hour);
    segap_plan_free(p);
}

// ---------------------------------------------------------------- uplinks, ports

void core_cmd_uplink(int n, char **w) {
    segap_why_t why = { "" };
    if (n == 1) { show_uplinks(); core_usage("uplink"); return; }
    if (n == 3 && is(n, w, 1, "use")) {
        said(segap_net_uplink_use(w[2], &why), &why, !strcmp(w[2], "auto") ? "Chosen by the order of the settings again." : "In use as long as it works, until the next restart. \"uplink use auto\" ends it.");
        return;
    }
    int f = -1, seconds = n == 5 ? atoi(w[4]) : 60;
    for (int i = 0; (n == 4 || n == 5) && is(n, w, 1, "fault") && i < 4; i++) if (!strcmp(w[3], faults[i])) f = i;
    if (f < 0) { core_usage("uplink"); return; }
    if (segap_net_uplink_fault(w[2], (segap_fault_t)f, (uint32_t)(seconds < 0 ? 0 : seconds), &why) != ESP_OK) printf("%s\n", why.text);
    else if (f) printf("%s fails for %d s from now on.\n", w[2], seconds);
    else printf("%s is itself again.\n", w[2]);
}

void core_cmd_ports(int n, char **w) {
    if (is(n, w, 1, "look")) { segap_eth_look(); printf("Looking for the Ethernet module. Type \"ports\" in a few seconds.\n"); return; }
    if (n != 1) { core_usage("ports"); return; }
    segap_port_t *p = core_psram(3 * sizeof *p);
    size_t k = p ? segap_net_ports(p, 3) : 0;
    char t[24], model[16] = "";
    for (size_t i = 0; i < k; i++) {
        printf("%-8s %s %s, %s", p[i].name, WORD(role_words, p[i].role), p[i].model, !p[i].present ? "not there" : p[i].up ? "up" : "no cable");
        if (p[i].mbit) printf(", %u Mbit/s", p[i].mbit);
        if (p[i].ip.addr) printf(", %s", cidr(t, p[i].ip, p[i].mask));
        if (p[i].net_id[0]) printf(", network %s, %u devices", p[i].net_id, p[i].clients);
        printf(", %llu KB in, %llu KB out%s%s\n", (unsigned long long)p[i].rx / 1024, (unsigned long long)p[i].tx / 1024, p[i].problem[0] ? ": " : "", p[i].problem);
    }
    free(p);
    segap_why_t why = { "" };
    segap_usbport_state_t u = segap_usbport_state(&why);
    printf("main USB port: %s%s%s\n", WORD(port_words, u), why.text[0] ? ": " : "", why.text);
    why.text[0] = 0;
    segap_eth_state_t e = segap_eth_state(model, &why);
    printf("Ethernet: %s %s%s%s\n", WORD(eth_words, e), model, why.text[0] ? ": " : "", why.text);
}

void core_cmd_survey(int n, char **w) {
    size_t k = 40;
    segap_channel_t *c = core_psram(k * sizeof *c);
    segap_why_t why = { "" };
    bool band5 = is(n, w, 1, "5g");
    if (!c || (n > 1 && !band5)) { free(c); core_usage("survey"); return; }
    esp_err_t e = segap_net_survey(band5, c, &k, &why);
    if (e != ESP_OK) { said(e, &why, ""); k = 0; }
    for (size_t i = 0; i < k; i++) {
        printf("channel %3u: %2u networks", c[i].channel, c[i].networks);
        if (c[i].networks) printf(", the strongest %d dBm", c[i].strongest);
        printf("%s\n", c[i].best ? "   <- best" : "");
    }
    free(c);
}

// ---------------------------------------------------------------- boards

void core_cmd_usb(int n, char **w) {
    if ((n == 2 || n == 3) && is(n, w, 1, "again")) {
        segap_usb_try_again(n == 3 ? w[2] : NULL);
        printf("Settings that failed are sent once more.\n");
        return;
    }
    if (n != 1) { core_usage("usb"); return; }
    segap_usb_board_t *b = core_psram(SEGAP_USB_BOARDS * sizeof *b);
    segap_why_t why = { "" };
    size_t k = b ? segap_usb_boards(b, SEGAP_USB_BOARDS) : 0;
    for (size_t i = 0; i < k; i++) {
        printf("%s \"%s\" on %s, link %s, %s %s, mode %s, address " IPSTR ", ours " IPSTR ", %s %s\n", b[i].serial, b[i].name, b[i].where[0] ? b[i].where : "?", b[i].link_id[0] ? b[i].link_id : "-",
               b[i].board, b[i].fw, b[i].mode, IP2STR(&b[i].ip), IP2STR(&b[i].own_ip), b[i].up ? "up" : "not up", b[i].error);
        printf("  login %s%s%s%s", WORD(login_words, b[i].login), b[i].factory_login ? " (the factory one)" : "", b[i].login_why[0] ? ": " : "", b[i].login_why);
        if (b[i].halow[0]) printf("; HaLow %s %s, %lu kHz, %d dBm", b[i].halow, b[i].halow_up ? "up" : "down", (unsigned long)b[i].halow_khz, b[i].halow_rssi);
        printf("; settings %s%s%s%s%s%s%s%s%s%s\n", b[i].pending ? "wait to be changed" : b[i].failed[0] ? "failed: " : "as wanted", b[i].pending ? "" : b[i].failed, b[i].owns[0][0] ? "; SegAP decides " : "", b[i].owns[0],
               b[i].owns[1][0] ? ", " : "", b[i].owns[1], b[i].owns[2][0] ? ", " : "", b[i].owns[2], b[i].owns[3][0] ? ", " : "", b[i].owns[3]);
    }
    if (!k) printf("No board.\n");
    if (segap_usb_problem(&why)) printf("%s\n", why.text);
    free(b);
    segap_usb_show();
}

// ---------------------------------------------------------------- settings on trial

void core_cmd_settings(int n, char **w) {
    static const struct { uint32_t bit; const char *what; } steps[] = { { SEGAP_STEP_NET, "the network" }, { SEGAP_STEP_BOARDS, "the HaLow boards" },
        { SEGAP_STEP_TAILNET, "Tailscale" }, { SEGAP_STEP_RESTART, "the restart" }, { SEGAP_STEP_RADIO, "ESP-NOW" } };
    if (n == 2 && is(n, w, 1, "keep")) {
        esp_err_t e = segap_cfg_keep();
        printf(e == ESP_OK ? "Kept.\n" : e == ESP_ERR_INVALID_STATE ? "Not yet: the change is still being carried out.\n" : "Nothing is on trial.\n");
        return;
    }
    if (n == 2 && is(n, w, 1, "undo")) {
        if (!segap_cfg_trial_left()) { printf("Nothing is on trial.\n"); return; }
        segap_cfg_undo("asked for on the console");
        printf("The settings before the last change come back.\n");
        return;
    }
    if (n != 1) { core_usage("settings"); return; }
    char rev[SEGAP_REV_SIZE];
    segap_cfg_rev(rev);
    printf("Revision %.8s", rev);
    uint32_t left = segap_cfg_trial_left(), open = segap_cfg_steps();
    if (left) printf(", changed by the %s, on trial for another %lu s", segap_cfg_trial_by() == SEGAP_BY_SERVER ? "server" : "setup page", (unsigned long)left);
    printf("\n");
    for (size_t i = 0; i < sizeof steps / sizeof *steps; i++) if (open & steps[i].bit) printf("Waiting for %s.\n", steps[i].what);
}

// ---------------------------------------------------------------- pins, card

void core_cmd_pins(int n, char **w) {
    for (int i = 0; i < PINS; i++) {
        const char *user = segap_pin_user(i);
        if (user || segap_pin_ok(i, false, NULL)) printf("GPIO%-2d %s\n", i, user ? user : "free");
    }
}

static void list_card(const char *dir) {
    segap_why_t why = { "" };
    cJSON *l = segap_store_list(dir, 0, 200, &why);
    const cJSON *f;
    if (!l) printf("%s\n", why.text[0] ? why.text : "The card can't be read.");
    else if (!cJSON_GetArraySize(l)) printf("Nothing there.\n");
    cJSON_ArrayForEach(f, l) {
        const cJSON *name = cJSON_GetObjectItemCaseSensitive(f, "name"), *size = cJSON_GetObjectItemCaseSensitive(f, "size");
        printf("%10.0f  %s\n", cJSON_IsNumber(size) ? size->valuedouble : 0, cJSON_IsString(name) ? name->valuestring : "");
    }
    cJSON_Delete(l);
}

void core_cmd_card(int n, char **w) {
    segap_why_t why = { "" };
    segap_store_state_t s;
    if (n == 2 && is(n, w, 1, "eject")) { said(segap_store_eject(&why), &why, "The card can be taken out."); return; }
    if (n == 2 && is(n, w, 1, "mount")) { segap_store_mount(); printf("Looking for the card. Type \"card\" in a few seconds.\n"); return; }
    if ((n == 2 || n == 3) && is(n, w, 1, "list")) { list_card(n == 3 ? w[2] : "logs"); return; }
    if (n != 1) { core_usage("card"); return; }
    segap_store_state(&s);
    printf("SD card: %s", WORD(card_words, s.state));
    if (s.total_mb) printf(", \"%s\", %lu of %lu MB free", s.name, (unsigned long)s.free_mb, (unsigned long)s.total_mb);
    printf("%s%s\n", s.error[0] ? ": " : "", s.error);
}

// ---------------------------------------------------------------- the radio, sensors, updates

static void echo(int n, char **w) {
    int bytes = n > 2 ? atoi(w[2]) : 50, count = n > 3 ? atoi(w[3]) : 100;
    if (n > 4 || bytes < 1 || bytes > LANE_BODY_MAX || count < 1 || count > 1000) { core_usage("radio"); return; }
    segap_lane_echo_t r = { 0 };
    segap_why_t why = { "" };
    esp_err_t e = segap_lane_echo((uint32_t)bytes, (uint32_t)count, &r, &why);
    if (e != ESP_OK) { said(e, &why, ""); return; }
    printf("%lu of %lu messages of %d bytes came back, %lu of them damaged", (unsigned long)r.received, (unsigned long)r.sent, bytes, (unsigned long)r.damaged);
    if (r.received) printf("; %lu us at least, %lu on average, %lu at most", (unsigned long)r.min_us, (unsigned long)r.avg_us, (unsigned long)r.max_us);
    printf("\n");
}

void core_cmd_radio(int n, char **w) {
    segap_why_t why = { "" };
    if (n == 2 && is(n, w, 1, "load")) {
        const segap_updates_pick_t p = { .from = SEGAP_FROM_GITHUB, .what = SEGAP_FW_RADIO };
        said(segap_updates_install(&p, &why), &why, "The radio's firmware is being loaded, then the device restarts. \"update\" shows how far it is.");
        return;
    }
    if (is(n, w, 1, "echo")) { echo(n, w); return; }
    if (n != 1) { core_usage("radio"); return; }
    segap_radio_t r = { 0 };
    segap_radio_fw_t f = { 0 };
    segap_lane_status_t l = { 0 };
    segap_radio_state_t s = segap_net_radio_info(&r, &why);
    segap_radio_fw(&f);
    segap_lane_status(&l);
    printf("radio %s: %s%s%s\n", r.chip_name[0] ? r.chip_name : "unknown", WORD(radio_words, s), why.text[0] ? ": " : "", why.text);
    printf("firmware %s, build %lu (stored %lu, wanted %lu)%s%s%s\n", r.version[0] ? r.version : "unknown", (unsigned long)f.running, (unsigned long)f.stored, (unsigned long)f.wanted,
           f.needed ? ": it needs newer firmware, type \"radio load\"" : "", f.problem[0] ? "; " : "", f.problem);
    printf("link for other functions: %s%s; %lu sent, %lu received, lost %lu out, %lu in; the radio has started %lu times%s", WORD(lane_words, l.state), l.abilities & LANE_CAN_ESPNOW ? ", with ESP-NOW" : "",
           (unsigned long)l.sent, (unsigned long)l.received, (unsigned long)l.lost_out, (unsigned long)l.lost_in, (unsigned long)l.starts, l.echo_us ? "" : "\n");
    if (l.echo_us) printf("; last answer after %lu us\n", (unsigned long)l.echo_us);
    if (!l.known) return;
    printf("its memory: %lu KB free, lowest %lu, largest block %lu; chip v%u.%u, %lu MB flash, channel %u, up %lu s; lost there %lu in, %lu out\n", (unsigned long)l.heap_free / 1024, (unsigned long)l.heap_lowest / 1024,
           (unsigned long)l.heap_block / 1024, l.chip_revision / 100, l.chip_revision % 100, (unsigned long)(l.flash_size >> 20), l.wifi_channel, (unsigned long)l.uptime_s, (unsigned long)l.radio_lost_in, (unsigned long)l.radio_lost_out);
}

static const cJSON *get(const cJSON *o, const char *key) { return cJSON_GetObjectItemCaseSensitive(o, key); }
static const char *str(const cJSON *o, const char *key) { const char *t = cJSON_GetStringValue(get(o, key)); return t ? t : ""; }
static double num(const cJSON *o, const char *key) { const cJSON *v = get(o, key); return cJSON_IsNumber(v) ? v->valuedouble : 0; }

void core_cmd_things(int n, char **w) {
    if (n != 1) { core_usage("things"); return; }
    cJSON *t = segap_things_json(SEGAP_THINGS, true);
    const cJSON *x, *v;
    cJSON_ArrayForEach(x, get(t, "services")) {
        printf("%s: %s, %s%s%s", str(x, "title"), str(x, "mode"), str(x, "state"), *str(x, "why") ? ": " : "", str(x, "why"));
        if (*str(x, "mac")) printf("; address %s, channel %.0f; heard %.0f, sent %.0f, failed %.0f", str(x, "mac"), num(x, "channel"), num(x, "heard"), num(x, "sent"), num(x, "failed"));
        printf("\n");
    }
    cJSON_ArrayForEach(x, get(t, "devices")) {
        printf("  %s \"%s\" %s%s, %.0f dBm, heard %.0f s ago%s%s%s\n", str(x, "id"), str(x, "name"), str(x, "format"), cJSON_IsTrue(get(x, "listed")) ? "" : ", not in the list", num(x, "rssi"), num(x, "lastS"),
               cJSON_IsTrue(get(x, "silent")) ? ", SILENT" : "", *str(x, "why") ? ": " : "", str(x, "why"));
        cJSON_ArrayForEach(v, get(x, "values")) {
            const cJSON *value = get(v, "value");
            printf("    %s = ", str(v, "name"));
            if (cJSON_IsNumber(value)) printf("%.10g", value->valuedouble);
            else printf("%s", cJSON_IsBool(value) ? cJSON_IsTrue(value) ? "yes" : "no" : str(v, "value"));
            printf(" %s (%.0f s)\n", str(v, "unit"), num(v, "ageS"));
        }
    }
    if (!cJSON_GetArraySize(get(t, "devices"))) printf("No device.\n");
    cJSON_Delete(t);
}

static void show_source(const cJSON *u, const char *key, const char *title) {
    const cJSON *s = get(u, key), *offer = get(s, "device");        // GitHub tells it in "newer", the server in its offer
    if (!cJSON_IsObject(s)) return;
    if (cJSON_IsFalse(get(s, "possible")) && !strcmp(key, "github")) { printf("%s: this firmware has no releases there\n", title); return; }
    const char *newer = cJSON_IsTrue(get(offer, "newer")) ? str(offer, "version") : str(s, "newer");
    printf("%s: %s%s%s%s\n", title, *newer ? "has " : cJSON_IsNumber(get(s, "checkedAt")) ? "nothing newer" : "not asked yet", newer, *str(s, "error") ? "; " : "", str(s, "error"));
}

void core_cmd_update(int n, char **w) {
    segap_why_t why = { "" };
    const bool check = is(n, w, 1, "check"), install = is(n, w, 1, "install"), server = is(n, w, 2, "server");
    if (n > 3 || (n > 1 && !check && !install) || (n == 3 && !server && !is(n, w, 2, "github"))) { core_usage("update"); return; }
    const segap_from_t from = server ? SEGAP_FROM_SERVER : SEGAP_FROM_GITHUB;
    if (check) { said(segap_updates_check(from, &why), &why, "Looking. Type \"update\" in a few seconds."); return; }
    if (install) {
        const segap_updates_pick_t p = { .from = from, .what = SEGAP_FW_DEVICE };
        said(segap_updates_install(&p, &why), &why, "The newest firmware is being loaded, then the device restarts. \"update\" shows how far it is.");
        return;
    }
    cJSON *u = segap_updates_json(true);
    const cJSON *now = get(u, "now"), *last = get(u, "last"), *automatic = get(u, "auto");
    if (!u) { printf("No state yet.\n"); return; }
    printf("firmware %s%s\n", str(get(u, "running"), "version"), cJSON_IsTrue(get(get(u, "running"), "trial")) ? ", on trial" : "");
    printf("now: %s %s %s", str(now, "state"), str(now, "version"), str(now, "message"));
    if (num(now, "size") > 0) printf(" (%.0f of %.0f KB)", num(now, "done") / 1024, num(now, "size") / 1024);
    printf("\n");
    show_source(u, "github", "GitHub");
    show_source(u, "server", "management server");
    printf("by itself: %s", str(automatic, "mode"));
    if (strcmp(str(automatic, "mode"), "off")) printf(", at %.0f o'clock (%s), %s", num(automatic, "hour"), str(automatic, "zone"), cJSON_IsTrue(get(automatic, "test")) ? "also test versions" : "no test versions");
    printf("%s%s\n", *str(automatic, "blocked") ? ": " : "", str(automatic, "blocked"));
    if (cJSON_IsObject(last)) printf("last: %s from %s to %s: %s %s\n", str(last, "what"), str(last, "from"), str(last, "to"), cJSON_IsTrue(get(last, "ok")) ? "ok" : "failed", str(last, "message"));
    cJSON_Delete(u);
}
