# Forwarding, translation, DNS and DHCP names
t_dns() { plain dns "" $C/segap_net/src/dns_rules.[ch]; }
t_lwip() { IDF=$IDF bash $C/segap_net/test_lwip/run.sh; }
