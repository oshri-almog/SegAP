// What esp32/radio/main/segap_now_cp.c needs of ESP-IDF, for test_now_cp.c: one thread, and a clock that only waiting moves.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_NO_MEM 0x101
#define ESP_ERR_INVALID_SIZE 0x104
#define ESP_ERR_TIMEOUT 0x107
#define ESP_ERR_WIFI_NOT_STARTED 0x3002
#define ESP_ERR_ESPNOW_NOT_INIT 0x3065
#define ESP_LOGI(tag, ...) ((void)(tag), (void)snprintf(log_line, sizeof log_line, __VA_ARGS__))
#define ESP_LOGE ESP_LOGI
#include <stdio.h>
extern char log_line[200];
const char *esp_err_to_name(esp_err_t e);
int64_t esp_timer_get_time(void);

typedef const char *esp_event_base_t;
extern esp_event_base_t WIFI_EVENT;
#define ESP_EVENT_ANY_ID -1
typedef void (*esp_event_handler_t)(void *, esp_event_base_t, int32_t, void *);
esp_err_t esp_event_handler_register(esp_event_base_t base, int32_t id, esp_event_handler_t fn, void *arg);

enum { WIFI_EVENT_STA_START = 2, WIFI_EVENT_STA_STOP, WIFI_EVENT_STA_CONNECTED };
typedef enum { WIFI_IF_STA, WIFI_IF_AP } wifi_interface_t;
typedef int wifi_second_chan_t;
enum { WIFI_PHY_MODE_LR = 7, WIFI_PHY_MODE_11B = 1, WIFI_PHY_RATE_LORA_250K = 0x29, WIFI_PHY_RATE_1M_L = 0 };
esp_err_t esp_wifi_get_channel(uint8_t *c, wifi_second_chan_t *second);
esp_err_t esp_wifi_get_mac(wifi_interface_t i, uint8_t mac[6]);

#define ESP_NOW_MAX_DATA_LEN 250
#define ESP_NOW_MAX_DATA_LEN_V2 1470
#define ESP_NOW_MAX_TOTAL_PEER_NUM 20
typedef struct { int rssi; } wifi_pkt_rx_ctrl_t;
typedef struct { uint8_t *src_addr, *des_addr; wifi_pkt_rx_ctrl_t *rx_ctrl; } esp_now_recv_info_t;
typedef struct { uint8_t *des_addr; } esp_now_send_info_t;
typedef enum { ESP_NOW_SEND_SUCCESS, ESP_NOW_SEND_FAIL } esp_now_send_status_t;
typedef struct { uint8_t peer_addr[6], lmk[16], channel; wifi_interface_t ifidx; bool encrypt; void *priv; } esp_now_peer_info_t;
typedef struct { int phymode, rate; } esp_now_rate_config_t;
typedef void (*esp_now_recv_cb_t)(const esp_now_recv_info_t *, const uint8_t *, int);
typedef void (*esp_now_send_cb_t)(const esp_now_send_info_t *, esp_now_send_status_t);
esp_err_t esp_now_init(void);
esp_err_t esp_now_deinit(void);
esp_err_t esp_now_get_version(uint32_t *v);
esp_err_t esp_now_register_recv_cb(esp_now_recv_cb_t cb);
esp_err_t esp_now_register_send_cb(esp_now_send_cb_t cb);
esp_err_t esp_now_add_peer(const esp_now_peer_info_t *p);
esp_err_t esp_now_del_peer(const uint8_t *mac);
esp_err_t esp_now_set_peer_rate_config(const uint8_t *mac, esp_now_rate_config_t *r);
esp_err_t esp_now_send(const uint8_t *mac, const uint8_t *data, size_t n);

#define pdTRUE 1
#define pdPASS 1
#define pdMS_TO_TICKS(ms) ((uint32_t)(ms))
#define CONFIG_ESP_HOSTED_DEFAULT_TASK_PRIORITY 22
typedef struct pc_task *TaskHandle_t;
typedef struct pc_queue *QueueHandle_t;
typedef int portMUX_TYPE;
#define portMUX_INITIALIZER_UNLOCKED 0
void taskENTER_CRITICAL(portMUX_TYPE *m);
void taskEXIT_CRITICAL(portMUX_TYPE *m);
int xTaskCreate(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *out);
void xTaskNotifyGive(TaskHandle_t t);
uint32_t ulTaskNotifyTake(int clear, uint32_t ms);
QueueHandle_t xQueueCreate(int n, size_t size);
int xQueueSend(QueueHandle_t q, const void *item, uint32_t ms);
int xQueueReceive(QueueHandle_t q, void *item, uint32_t ms);
