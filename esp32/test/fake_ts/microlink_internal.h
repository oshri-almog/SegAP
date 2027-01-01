// What segap_ts/src/ts.c needs of MicroLink's inside, for test_ts.c. The public header and ml_routes.[ch] are the real ones.
#pragma once
#include "microlink.h"
#include "ml_routes.h"
struct microlink_s {
    ml_route_t routes[ML_MAX_ROUTES];
    uint8_t route_count;
    microlink_state_t state;
    bool running;
};
enum { ML_PEER_REQ_HANDSHAKE };
bool ml_wg_mgr_peer_is_up(microlink_t *ml, uint32_t vpn_ip);
esp_err_t ml_wg_mgr_post_request(microlink_t *ml, int action, uint32_t vpn_ip);
