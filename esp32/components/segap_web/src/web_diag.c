// Numbers for whoever looks after the board: memory, the reserves of the tasks' stacks, sockets. Read only when asked.
#include <fcntl.h>
#include "esp_heap_caps.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lwip/sockets.h"
#include "sdkconfig.h"
#include "web_int.h"

static void add_memory(cJSON *o, const char *name, uint32_t caps) {
    cJSON *m = cJSON_AddObjectToObject(o, name);
    cJSON_AddNumberToObject(m, "free", heap_caps_get_free_size(caps));
    cJSON_AddNumberToObject(m, "lowest", heap_caps_get_minimum_free_size(caps));
    cJSON_AddNumberToObject(m, "largest", heap_caps_get_largest_free_block(caps));
}

// Tasks that live until the restart: the handle of one that ends meanwhile would be left pointing at nothing. Two may end, and are taken all
// the same for the sake of their stacks: sg_port some seconds after the start, sg_store when the card is switched off.
static const char *const tasks[] = { "segap", "sg_flash", "sg_event", "sg_project", "sg_net", "sg_check", "sg_usb", "sg_usbhost", "sg_board", "sg_poll0", "sg_poll1",
    "sg_poll2", "sg_poll3", "sg_eth", "sg_port", "sg_gps", "sg_store", "sg_card",
    "sg_console", "sg_ts", "sg_agent", "sg_ops", "sg_relay", "sg_relay2", "sg_upload", "sg_arms", "sg_web", "httpd", "tiT", "sys_evt", "esp_timer" };

static void add_stacks(cJSON *o) {
    cJSON *list = cJSON_AddArrayToObject(o, "stacks");
    for (size_t i = 0; i < sizeof tasks / sizeof *tasks; i++) {
        TaskHandle_t t = xTaskGetHandle(tasks[i]);
        if (!t) continue;
        cJSON *x = cJSON_CreateObject();
        cJSON_AddStringToObject(x, "task", tasks[i]);
        cJSON_AddNumberToObject(x, "neverUsed", uxTaskGetStackHighWaterMark(t));    // bytes, since the start
        cJSON_AddItemToArray(list, x);
    }
}

static int sockets_used(void) {
    int n = 0;
    for (int fd = LWIP_SOCKET_OFFSET; fd < LWIP_SOCKET_OFFSET + CONFIG_LWIP_MAX_SOCKETS; fd++) if (fcntl(fd, F_GETFL, 0) >= 0) n++;
    return n;
}

cJSON *web_diag_json(void) {
    cJSON *o = cJSON_CreateObject(), *m = cJSON_AddObjectToObject(o, "memory"), *s;
    add_memory(m, "internal", MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    add_memory(m, "dma", MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA);
    add_memory(m, "extra", MALLOC_CAP_SPIRAM);
    add_stacks(o);
    s = cJSON_AddObjectToObject(o, "sockets");
    cJSON_AddNumberToObject(s, "used", sockets_used());
    cJSON_AddNumberToObject(s, "most", CONFIG_LWIP_MAX_SOCKETS);
    cJSON_AddStringToObject(o, "lastStart", segap_last_start());
    char radio[20] = "";
    segap_net_radio(radio, NULL);
    cJSON_AddStringToObject(o, "radioFirmware", radio);
    if (s) return o;
    cJSON_Delete(o);
    return NULL;
}
