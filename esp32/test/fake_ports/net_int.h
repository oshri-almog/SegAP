// What segap_net's other files and SegAP's core are for ports.c; the types are the real ones (segap/net.h, segap/plan.h).
#pragma once
#include <arpa/inet.h>
#include "esp_netif.h"
#include "net_rules.h"
#include "segap/net.h"
#define lwip_htonl htonl
#define lwip_ntohl ntohl
typedef struct { const char *hostname; } segap_ident_t;
const segap_ident_t *segap_ident(void);
enum { ESP_LOG_ERROR = 1, ESP_LOG_WARN, ESP_LOG_INFO };
enum { SEGAP_LOG_NET };
enum { SEGAP_EVENT_PORT };
void segap_log(int level, int tag, const char *format, ...) __attribute__((format(printf, 3, 4)));
void segap_emit(int id, const char *text, uint32_t flags, bool local);
int64_t net_ms(void);
void net_lock(void);
void net_unlock(void);
void net_uplink_look(void);
typedef enum { NET_MSG_LOOK } net_msg_kind_t;
void net_post(net_msg_kind_t kind, int id, int value);
esp_err_t net_lan_up(esp_netif_t *netif, const segap_plan_t *p, int seg);
void net_lan_down(esp_netif_t *netif);
esp_err_t net_ports_start(void);
void net_ports_plan(const segap_plan_t *p);
void net_ports_tick(int64_t now);
void net_fwd_lan(const char *on, const char *net_id, esp_netif_t *netif);
void net_client_name(const uint8_t mac[6], char name[33]);
