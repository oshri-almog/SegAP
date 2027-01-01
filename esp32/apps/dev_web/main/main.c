// For building segap_web on its own (and trying it on a board): the setup page plus one page of a project's with a login.
#include "esp_log.h"
#include "segap.h"
#include "segap/web.h"

static esp_err_t hello(httpd_req_t *r) { return httpd_resp_sendstr(r, "Hello from the project"); }

void app_main(void) {
    segap_config_t c = SEGAP_CONFIG_DEFAULT();
    c.product = "dev-web";
    segap_web_register(&(httpd_uri_t){ .uri = "/hello*", .method = HTTP_GET, .handler = hello }, true);
    ESP_ERROR_CHECK(segap_start(&c));
}
