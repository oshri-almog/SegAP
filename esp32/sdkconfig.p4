# Settings every SegAP firmware for the ESP32-P4 shares (chips before v3.0: one image can't serve both families)
CONFIG_IDF_TARGET="esp32p4"
CONFIG_ESP32P4_SELECTS_REV_LESS_V3=y
CONFIG_ESP32P4_REV_MIN_100=y
CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_360=y
CONFIG_ESPTOOLPY_FLASHSIZE_16MB=y
CONFIG_ESPTOOLPY_FLASHFREQ_80M=y
CONFIG_PARTITION_TABLE_CUSTOM=y
CONFIG_PARTITION_TABLE_CUSTOM_FILENAME="../../partitions_16MB.csv"
CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE=y
CONFIG_FREERTOS_HZ=1000
# 64-byte cache lines: esp-hosted-mcu issues 219 and 252
CONFIG_CACHE_L2_CACHE_256KB=y
CONFIG_CACHE_L2_CACHE_LINE_64B=y
CONFIG_SPIRAM=y
CONFIG_SPIRAM_SPEED_200M=y
CONFIG_SPIRAM_USE_MALLOC=y
# Anything larger from a plain malloc() lies in PSRAM: above all the frames that Ethernet's driver and ESP-Hosted copy into one
# malloc() each. What must be internal or reachable by DMA asks for that by name.
CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL=1024
CONFIG_SPIRAM_MALLOC_RESERVE_INTERNAL=65536
CONFIG_FREERTOS_TASK_CREATE_ALLOW_EXT_MEM=y
# lwIP's buffers and connections in PSRAM: under load they would take the internal memory that USB and the radio need. Both
# copy each frame, so nothing there has to be reachable by DMA.
CONFIG_SPIRAM_TRY_ALLOCATE_WIFI_LWIP=y
# What is marked EXT_RAM_BSS_ATTR lies in PSRAM: about 50 KB of internal memory
CONFIG_SPIRAM_ALLOW_BSS_SEG_EXTERNAL_MEMORY=y
# Code that needn't lie in internal memory: 11 KB. While flash is written, the card and an Ethernet module wait
CONFIG_SPI_MASTER_ISR_IN_IRAM=n
CONFIG_RINGBUF_PLACE_FUNCTIONS_INTO_FLASH=y
CONFIG_MBEDTLS_EXTERNAL_MEM_ALLOC=y
CONFIG_MBEDTLS_CERTIFICATE_BUNDLE=y
# An expired certificate is refused (off by default). Every TLS connection waits for the clock first.
CONFIG_MBEDTLS_HAVE_TIME_DATE=y
CONFIG_MBEDTLS_HKDF_C=y
CONFIG_MBEDTLS_CHACHA20_C=y
CONFIG_MBEDTLS_POLY1305_C=y
CONFIG_MBEDTLS_CHACHAPOLY_C=y
CONFIG_LWIP_IP_FORWARD=y
CONFIG_LWIP_IPV4_NAPT=y
CONFIG_LWIP_IPV4_NAPT_PORTMAP=y
CONFIG_LWIP_IP4_REASSEMBLY=y
CONFIG_LWIP_TCPIP_RECVMBOX_SIZE=64
# The board's own connections (firmware, setup page, server) and Tailscale's UDP socket: 4 segments and 6 datagrams by default,
# which is about 1.5 Mbit/s at 30 ms. The data lies in PSRAM; internal memory pays 4 bytes per place and socket.
CONFIG_LWIP_TCP_WND_DEFAULT=23040
CONFIG_LWIP_TCP_SND_BUF_DEFAULT=23040
CONFIG_LWIP_TCP_RECVMBOX_SIZE=20
CONFIG_LWIP_TCP_SACK_OUT=y
CONFIG_LWIP_UDP_RECVMBOX_SIZE=32
# Forwarding, address translation, WireGuard's encryption and our log's line buffer all run on this stack (default 3072)
CONFIG_LWIP_TCPIP_TASK_STACK_SIZE=6144
CONFIG_ESP_SYSTEM_EVENT_TASK_STACK_SIZE=3584
CONFIG_USB_HOST_CONTROL_TRANSFER_MAX_SIZE=1024
CONFIG_USB_HOST_HUBS_SUPPORTED=y
# The configuration of an adapter with several is chosen by us (segap_usb/src/usb_desc.c)
CONFIG_USB_HOST_ENABLE_ENUM_FILTER_CALLBACK=y
# About 20 KB of internal memory less per HaLow board
CONFIG_USB_HOST_DWC_DMA_CAP_MEMORY_IN_PSRAM=y
CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG=y
# The worst case counted is about 20 TCP connections and 36 sockets: the web server, Tailscale, the agent with its workers, and the HaLow
# boards at the same time. The default of 16 connections is a real limit: the 17th is refused.
CONFIG_LWIP_MAX_SOCKETS=48
CONFIG_LWIP_MAX_ACTIVE_TCP=40
# A crash leaves a dump in the partition "coredump": the 16 most important tasks (all 40 with their stacks don't fit, and one that doesn't
# fit isn't written at all). Without the component's own texts, which would take 5 KB of internal memory.
CONFIG_ESP_COREDUMP_ENABLE_TO_FLASH=y
CONFIG_ESP_COREDUMP_DATA_FORMAT_ELF=y
CONFIG_ESP_COREDUMP_CHECKSUM_CRC32=y
CONFIG_ESP_COREDUMP_MAX_TASKS_NUM=16
CONFIG_ESP_COREDUMP_LOGS=n
# as many digits of the ELF file's hash in the dump: they find the .elf that belongs to it
CONFIG_APP_RETRIEVE_LEN_ELF_SHA=16
# The load of each task, for the console's "tasks"
CONFIG_FREERTOS_USE_TRACE_FACILITY=y
CONFIG_FREERTOS_GENERATE_RUN_TIME_STATS=y
# DNS servers follow the uplink in use; the management server's name leads to its Tailscale address (segap_net_host_set)
CONFIG_ESP_NETIF_SET_DNS_PER_DEFAULT_NETIF=y
CONFIG_LWIP_HOOK_NETCONN_EXT_RESOLVE_DEFAULT=y
CONFIG_HTTPD_MAX_REQ_HDR_LEN=2048
# MicroLink (Tailscale)
CONFIG_ML_MAX_PEERS=64
CONFIG_ML_NVS_MAX_PEERS=64
CONFIG_ML_PACKET_FILTER_ENFORCE=y
CONFIG_ML_CTRL_TLS=y
# its confirmation of an update writes flash from a stack in PSRAM: ours does that (segap/update.h)
CONFIG_ML_OTA_ROLLBACK=n
CONFIG_ML_ENABLE_CONFIG_HTTPD=n
# 184, its default, doesn't get through an ESP32-C6 behind ESP-Hosted
CONFIG_ML_UDP_TOS=0
# For networks and boards that are shared with the tailnet. With a route MicroLink also switches lwIP's address translation on at the
# tailnet's interface, and lwIP would stop translating towards it: segap_net/src/hooks.c takes that call.
CONFIG_ML_SUBNET_ROUTER=y
# lwIP's DHCP server forgets the oldest device beyond this number (8 by default); the hotspot takes 10 at a time
CONFIG_LWIP_DHCPS_MAX_STATION_NUM=32
# mDNS: the hotspot, Wi-Fi, the ports and the HaLow boards
CONFIG_MDNS_MAX_INTERFACES=9
# The idle task of core 1 isn't watched: it gets no time while flash is written without a break, and ESP-IDF then prints core 1's registers by an
# interrupt with code that lies in flash, which that core can't read at that moment: a crash instead of a warning (seen on 1 January 2027 during an
# update). Our own supervisor watches the tasks that matter.
CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU1=n
# Ethernet modules on the header; W6100 and CH390 are components of their own
CONFIG_ETH_SPI_ETHERNET_W5500=y
CONFIG_ETH_SPI_ETHERNET_DM9051=y
CONFIG_ETH_SPI_ETHERNET_KSZ8851SNL=y
# MQTT (segap_mqtt): over TCP and TLS; WebSockets aren't offered
CONFIG_MQTT_TRANSPORT_WEBSOCKET=n
# The SD card
CONFIG_FATFS_LFN_HEAP=y
CONFIG_FATFS_API_ENCODING_UTF_8=y
CONFIG_FATFS_FS_LOCK=8
CONFIG_FATFS_USE_DYN_BUFFERS=y
# the name the user gave the card
CONFIG_FATFS_USE_LABEL=y
