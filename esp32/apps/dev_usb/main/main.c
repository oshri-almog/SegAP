// Runs SegAP and prints what the USB component sees, every 5 s: for tests of components/segap_usb on a board.
#include <stdio.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "segap_int.h"

static void show(const segap_usb_board_t *b) {
    static const char *const states[] = { "starting", "ready", "no lease", "console", "busy", "off", "error" };
    printf("USB %s \"%s\": %s%s, mode %s, fw %s, link %s, board " IPSTR ", own " IPSTR "%s%s\n", b->serial, b->name, states[b->state], b->up ? " (up)" : "",
           b->mode, b->fw, b->link_id, IP2STR(&b->ip), IP2STR(&b->own_ip), b->error[0] ? ": " : "", b->error);
    segap_usb_board_t way;
    printf("USB   this board is %s; the board's address leads %s\n", strcmp(b->mode, "wan") ? "its client" : "its router", segap_usb_way(b->ip, &way, NULL) ? "to it" : "nowhere");
    for (int what = 0; what < 2; what++) {
        uint32_t age = 0;
        cJSON *j = segap_usb_board_json(b->serial, what, &age);
        if (j) printf("USB   %s: %lu ms old, %d keys\n", what == SEGAP_BOARD_STATUS ? "status" : "clients", (unsigned long)age, cJSON_GetArraySize(j));
        cJSON_Delete(j);
    }
}

void app_main(void) {
    segap_config_t c = SEGAP_CONFIG_DEFAULT();
    c.product = "segap-devusb";
    ESP_ERROR_CHECK(segap_start(&c));
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(5000));
        segap_why_t why;
        static segap_usb_board_t b[SEGAP_USB_BOARDS];
        size_t n = segap_usb_boards(b, SEGAP_USB_BOARDS);
        printf("USB: %u boards%s%s\n", (unsigned)n, segap_usb_problem(&why) ? ", " : "", segap_usb_problem(&why) ? why.text : "");
        for (size_t i = 0; i < n; i++) show(&b[i]);
        segap_uplink_t u;
        if (segap_net_current(&u)) printf("USB: the uplink in use is %s\n", u.name);
    }
}
