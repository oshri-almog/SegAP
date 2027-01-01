// Ethernet for boards with an IP101 on RMII (segap/board.h), as an uplink as in 0.2. Package ETH: modules over SPI, frames to
// segap_net_port_input(), no interface of its own.
#include "esp_eth.h"
#include "esp_eth_mac_esp.h"
#include "esp_event.h"
#include "segap_int.h"

static esp_netif_t *netif;

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data) {
    // HaLow boards on USB raise the same IP events for their interfaces
    if (base == IP_EVENT && (id == IP_EVENT_ETH_GOT_IP || id == IP_EVENT_ETH_LOST_IP) && ((const ip_event_got_ip_t *)data)->esp_netif != netif) return;
    if (base == ETH_EVENT && id == ETHERNET_EVENT_CONNECTED) segap_net_uplink_update(netif, false, "Waiting for an address");
    else if (base == ETH_EVENT && id == ETHERNET_EVENT_DISCONNECTED) segap_net_uplink_update(netif, false, "No cable");
    else if (base == IP_EVENT && id == IP_EVENT_ETH_GOT_IP) segap_net_uplink_update(netif, true, NULL);
    else if (base == IP_EVENT && id == IP_EVENT_ETH_LOST_IP) segap_net_uplink_update(netif, false, "No address");
}

static esp_err_t driver(const segap_board_t *b, esp_eth_handle_t *h) {
    eth_mac_config_t mc = ETH_MAC_DEFAULT_CONFIG();
    eth_esp32_emac_config_t ec = ETH_ESP32_EMAC_DEFAULT_CONFIG();   // the data pins are the same on all these boards
    ec.smi_gpio.mdc_num = b->eth.mdc;
    ec.smi_gpio.mdio_num = b->eth.mdio;
    ec.clock_config.rmii.clock_mode = EMAC_CLK_EXT_IN;
    ec.clock_config.rmii.clock_gpio = b->eth.clk;
    eth_phy_config_t pc = ETH_PHY_DEFAULT_CONFIG();
    pc.phy_addr = b->eth.address;
    pc.reset_gpio_num = b->eth.reset;
    pc.hw_reset_assert_time_us = 10000;
    pc.post_hw_reset_delay_ms = 10;
    esp_eth_mac_t *mac = esp_eth_mac_new_esp32(&ec, &mc);
    esp_eth_phy_t *phy = esp_eth_phy_new_ip101(&pc);
    esp_eth_config_t c = ETH_DEFAULT_CONFIG(mac, phy);
    esp_err_t e = mac && phy ? esp_eth_driver_install(&c, h) : ESP_ERR_NO_MEM;
    if (e != ESP_OK) {
        if (mac) mac->del(mac);
        if (phy) phy->del(phy);
    }
    return e;
}

// stub: ETH
segap_eth_state_t segap_eth_state(char model[16], segap_why_t *why) { model[0] = 0; return SEGAP_ETH_OFF; }
void segap_eth_look(void) { }

esp_err_t segap_eth_start(void) {
    const segap_board_t *b = segap_board();
    if (!b || b->eth.address < 0) return ESP_OK;
    esp_netif_config_t nc = ESP_NETIF_DEFAULT_ETH();
    netif = esp_netif_new(&nc);
    if (!netif) return ESP_ERR_NO_MEM;
    esp_netif_set_hostname(netif, segap_ident()->hostname);
    segap_net_uplink_add("eth", "Ethernet", netif);
    segap_net_uplink_update(netif, false, "No cable");
    esp_eth_handle_t h = NULL;
    esp_err_t e = driver(b, &h);
    if (e == ESP_OK) e = esp_netif_attach(netif, esp_eth_new_netif_glue(h));
    if (e == ESP_OK) e = esp_event_handler_register(ETH_EVENT, ESP_EVENT_ANY_ID, on_event, NULL);
    if (e == ESP_OK) e = esp_event_handler_register(IP_EVENT, ESP_EVENT_ANY_ID, on_event, NULL);
    if (e == ESP_OK) e = esp_eth_start(h);
    if (e != ESP_OK) {
        segap_log(ESP_LOG_ERROR, SEGAP_LOG_ETH, "Ethernet does not start: %s", esp_err_to_name(e));
        segap_net_uplink_update(netif, false, "Ethernet doesn't start on this board");
    }
    return e;
}
