// The web server and the setup page. Rules: segap_int.h.
#pragma once
#include "segap/core.h"

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t segap_web_start(void);    // [start]

// A page or API call of another component. uri: as for httpd_register_uri_handler (copied; the texts must stay valid).
// login: only with the setup page's password; without it the answer is a 401 and the handler isn't called. POST requests
// from other sites are refused in any case. Before segap_web_start() it is kept until then. At most 16. The handler runs in the
// web server's task: longer than 1 s of work belongs elsewhere. [any]
esp_err_t segap_web_register(const httpd_uri_t *uri, bool login);

// An entry in the setup page's menu that leads to a page of the project ("/sensor"). The texts must stay valid. At most 4. [any]
esp_err_t segap_web_link(const char *title, const char *uri);

// The setup page has no password yet. While that is so, segap_net can let DNS on the hotspot lead every name to the board: phones
// then open the setup page by themselves. [any]
bool segap_web_in_setup(void);

#ifdef __cplusplus
}
#endif
