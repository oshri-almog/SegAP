// Settings of our copy of TinyUSB (../tinyusb): one serial port (CDC-ACM) and one network adapter (CDC-NCM) at full speed on the P4's
// OTG_FS controller, TinyUSB's port 0. The driver copies with the CPU (no DMA), so its buffers may lie in PSRAM.
#pragma once

#ifndef CFG_TUSB_MCU                    // the PC test has its own
#define CFG_TUSB_MCU               OPT_MCU_ESP32P4
#define CFG_TUSB_OS                OPT_OS_FREERTOS
#endif
#define CFG_TUSB_DEBUG             0

#define CFG_TUD_ENABLED            1
#define CFG_TUH_ENABLED            0
#define CFG_TUD_MAX_SPEED          OPT_MODE_FULL_SPEED
#define CFG_TUD_ENDPOINT0_SIZE     64
#define CFG_TUD_DWC2_DMA_ENABLE    0
#define CFG_TUD_DWC2_SLAVE_ENABLE  1
#define CFG_TUD_TASK_QUEUE_SZ      32      // bus events, finished transfers, our wake-ups

// No RNDIS or ECM, no vendor class: Microsoft's vendor request is answered in usbnet.c
#define CFG_TUD_CDC                1
#define CFG_TUD_NCM                1
#define CFG_TUD_ECM_RNDIS          0
#define CFG_TUD_VENDOR             0
#define CFG_TUD_MSC                0
#define CFG_TUD_HID                0
#define CFG_TUD_MIDI               0

#define CFG_TUD_CDC_EP_BUFSIZE     64
#define CFG_TUD_CDC_RX_BUFSIZE     1024
#define CFG_TUD_CDC_TX_BUFSIZE     1024

#define CFG_TUD_NET_MTU                 1514
#define CFG_TUD_NCM_IN_NTB_MAX_SIZE     3200
#define CFG_TUD_NCM_OUT_NTB_MAX_SIZE    3200
#define CFG_TUD_NCM_IN_NTB_N            2
#define CFG_TUD_NCM_OUT_NTB_N           2
// The speed a computer is told stays USB's own 12 Mbit/s: Windows then prefers its Wi-Fi or Ethernet (CFG_TUD_NET_LINK_BITRATE unset)
