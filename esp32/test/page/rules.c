// rules <file>: every document that the page makes (docs.js, a line of JSON each: { name, doc }) goes through the device's own rules, as in a PUT config.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "config_rules.h"

static cJSON *masked(const cJSON *doc) {
    cJSON *c = cJSON_Duplicate(doc, true);
    cfg_rules_mask(c);
    return c;
}

int main(int argc, char **argv) {
    FILE *f = argc > 1 ? fopen(argv[1], "rb") : NULL;
    static char line[200000];
    int n = 0, bad = 0;
    // The rig's radio and boards: a C6, an XIAO with HaLow client only
    cfg_ability_t a = { .chip = "ESP32-C6", .radio_nets = 1, .usb_main = true, .eth = { 20, 21, 22, 23, 51, -1 }, .card = { -1, -1, -1, -1, -1, -1, -1, -1 } };
    // Nobody's password is known here: the stored ones are made up, one per place where the document has the mask
    cJSON *pw = cJSON_CreateObject();
    cJSON_AddStringToObject(pw, "Office", "office-password");
    for (int i = 1; i <= 4; i++) {
        char name[64];
        snprintf(name, sizeof name, CFG_PW_HALOW "u%d", i);
        cJSON_AddStringToObject(pw, name, "halow-password");
    }
    while (f && fgets(line, sizeof line, f)) {
        cJSON *j = cJSON_Parse(line), *doc = cJSON_GetObjectItem(j, "doc"), *own = NULL, *problems = cJSON_CreateArray(), *later = cJSON_CreateObject();
        if (!doc) { printf("line %d isn't JSON\n", n + 1); return 1; }
        cJSON *sent = masked(doc), *store = cfg_rules_readable(sent, problems) ? cfg_rules_prepare(sent, doc, pw, &own) : NULL;
        if (store) cfg_rules_check(store, own, &a, problems, later);
        n++;
        if (!store || cJSON_GetArraySize(problems) || cJSON_GetArraySize(later)) {
            char *p = cJSON_PrintUnformatted(problems), *l = cJSON_PrintUnformatted(later);
            if (bad++ < 12) printf("%s: refused %s %s\n", cJSON_GetStringValue(cJSON_GetObjectItem(j, "name")), p, l);
            cJSON_free(p); cJSON_free(l);
        }
        cJSON_Delete(j); cJSON_Delete(own); cJSON_Delete(problems); cJSON_Delete(later); cJSON_Delete(sent); cJSON_Delete(store);
    }
    if (f) fclose(f);
    cJSON_Delete(pw);
    printf("page's documents: %d through the device's rules, %d refused\n", n, bad);
    return !n || bad;
}
