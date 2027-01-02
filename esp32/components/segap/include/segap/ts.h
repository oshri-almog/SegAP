// The board's Tailscale node (MicroLink). Rules: segap_int.h.
#pragma once
#include "esp_netif_ip_addr.h"
#include "segap/core.h"

#ifdef __cplusplus
extern "C" {
#endif

// [start] With a login done before, the node comes up by itself once an uplink and the clock are there; else it stays off.
esp_err_t segap_ts_start(void);

// Joins a tailnet as a new node: old keys are removed first. Everything is copied; wipe your copy of the key. It is held in
// memory only and wiped when the node is connected. hostname and server are stored for later starts. Returns at once; follow
// segap_ts_status(). [waits: flash]
typedef struct {
    const char *auth_key;
    const char *hostname;       // one DNS label
    esp_ip4_addr_t server;      // the management server: always keeps its place among the 64 peers
} segap_ts_login_t;
esp_err_t segap_ts_login(const segap_ts_login_t *login, segap_why_t *why);

typedef enum {
    SEGAP_TS_OFF,           // never logged in, or reset
    SEGAP_TS_WAITING,       // for an uplink or the clock
    SEGAP_TS_STARTING,      // connecting to the control server, also after a loss
    SEGAP_TS_UP,
    SEGAP_TS_REFUSED,       // the key was refused or the node was removed: the board must be enrolled again
    SEGAP_TS_FAILED,        // no memory, broken storage: see error
} segap_ts_state_t;

typedef struct {
    segap_ts_state_t state;     // the server's words: NoState, Starting, Starting, Running, NeedsLogin, Stopped
    esp_ip4_addr_t ip;          // 0 until known
    char name[80];              // "p4.example.ts.net", "" until known
    char hostname[64];
    char node_id[32];           // Tailscale's stable ID, "" = unknown (then the server goes by the address)
    char relay[8];              // the home relay's code, "" = none
    uint16_t peers;
    char error[120];            // "" = none
    uint8_t n_routes;
    char routes[8][19];         // what is offered to the tailnet, "10.192.8.0/21"
} segap_ts_status_t;
void segap_ts_status(segap_ts_status_t *out);   // [any]
void segap_ts_server_text(char *out, size_t size);      // how the management server is reached, for the console [any]

// The address of another node of the tailnet by its full name ("mgmt.example.ts.net"). ESP_ERR_NOT_FOUND: not known (yet). [any]
esp_err_t segap_ts_resolve(const char *name, esp_ip4_addr_t *out);

// Whether this tailnet address is a machine that belongs to a person in our own tailnet; login: whose ("ada@example.com"). Not so: tagged
// machines (all SegAP devices, through which their hotspots' devices come too), machines shared from another tailnet, and those the
// control server hasn't confirmed since the start. WireGuard sees to it that nobody else can send from this address. [any]
bool segap_ts_person(esp_ip4_addr_t ip, char login[64]);

// Until there is a session with that node (the first connection to it loses packets otherwise). [waits: timeout_ms]
esp_err_t segap_ts_warm(esp_ip4_addr_t peer, uint32_t timeout_ms);

// Leaves the tailnet: stops the node and removes its keys. The machine stays listed until the server removes it. Returns at
// once. [any]
void segap_ts_reset(void);

// Stops the library and starts it again; keys, name and login stay. This is the call for the supervisor: segap_ts_reset() leaves
// the tailnet for good. [any]
void segap_ts_restart(void);

#ifdef __cplusplus
}
#endif
