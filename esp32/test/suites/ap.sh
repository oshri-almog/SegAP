# Wi-Fi, hotspot, ports
t_wifi() { plain wifi "" $C/segap_net/src/{wifi_rules,net_old,net_rules}.[ch]; }
t_hosted_fix() { plain hosted_fix "-DCONFIG_ESP_HOSTED_SDIO_TX_Q_SIZE=20" test/fake_hosted/*.h $C/segap_net/src/hosted_fix.c; }
