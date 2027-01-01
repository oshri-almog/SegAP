// Who may go where, and over which interface: plain C, tested on a PC with IDF's own lwIP (test_lwip). Host byte order.
#pragma once
#include <stdbool.h>
#include <stdint.h>

#define FWD_NETS 12             // 0-7 networks, 8-11 links
#define FWD_ROUTES 80
#define FWD_UPS 10
#define FWD_OWN 24
typedef enum { FWD_IS_OWN_LAN, FWD_IS_LINK, FWD_IS_BEHIND, FWD_IS_ROUTER_LINK, FWD_IS_UPLINK, FWD_IS_TAILNET } fwd_kind_t;
typedef struct {
    uint32_t ip, mask, via;     // ip: ours there (the network's for BEHIND); via: next hop, 0 = on the link
    uint32_t board;             // the HaLow board's own address there, 0 = none; BEHIND: on that radio
    uint8_t ifx, zone;          // zone 255 = none: nothing gets through
    fwd_kind_t kind;
    bool share_board;           // the tailnet may reach `board`
} fwd_route_t;
typedef struct { bool on, internet, tailscale, share, isolate, strict; uint16_t reach; int8_t uplink; } fwd_zone_t;      // reach: bits of zones; uplink: index in up[], -1 = auto, -2 = pinned to one that isn't there
typedef struct {
    int n_route, n_up, current;
    fwd_route_t route[FWD_ROUTES];
    fwd_zone_t zone[FWD_NETS];
    struct { uint8_t ifx; bool internet; } up[FWD_UPS];
    int n_own;
    struct { uint32_t ip; uint8_t ifx, zone; } own[FWD_OWN];    // more addresses of the boards themselves, in networks that aren't ours
} fwd_table_t;

typedef enum { FWD_DROP, FWD_LOCAL, FWD_PASS, FWD_ANSWER, FWD_TRANSLATE } fwd_what_t;   // ANSWER: only if the connection table knows it
typedef struct {
    fwd_what_t what;
    uint8_t out_ifx;
    uint32_t via;               // for the record: interfaces have their next hop as gateway
    bool unreachable;           // tell the sender (ICMP)
    bool may_stay;              // a connection that began on another uplink stays there
} fwd_result_t;
fwd_result_t fwd_decide(const fwd_table_t *t, uint8_t in_ifx, uint32_t src, uint32_t dst);
// Whether `src` may send an ICMP error to `dst` about a packet that went from q_src to q_dst: only about one that came to itself, or to
// its own network where it is. A board also about those behind it.
bool fwd_may_report(const fwd_table_t *t, uint8_t in_ifx, uint32_t src, uint32_t dst, uint32_t q_src, uint32_t q_dst);
// Whether we may ask the internet for this device of ours: it may go there itself, and over the uplink in use
bool fwd_asks_for(const fwd_table_t *t, uint32_t device);
bool fwd_drop_in(const fwd_table_t *t, uint8_t in_ifx, uint32_t dst);        // before translation: nothing from outside aims into a LAN
// A packet of our own: the interface by its destination. 255: none of ours, then the source address or the uplink in use decides.
uint8_t fwd_route_own(const fwd_table_t *t, uint32_t dst);
