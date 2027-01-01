// From HaLowRouter's usbnet.cpp: the same composite device, which Windows 11 and Android accept.
#include "sdkconfig.h"
#if CONFIG_SEGAP_USBPORT_NETWORK
#include "port_desc.h"
#include <stdio.h>
#include <string.h>
#include "tusb.h"

enum { ITF_CDC, ITF_CDC_DATA, ITF_NCM, ITF_NCM_DATA, ITF_TOTAL };
enum { STR_LANGUAGE, STR_MAKER, STR_PRODUCT, STR_SERIAL, STR_CDC, STR_NCM, STR_MAC };
#define MS_CODE 1                       // Microsoft's vendor request

// OTG_FS has five IN endpoints, endpoint 0 among them: this is all of them
#define CONFIG_LEN (TUD_CONFIG_DESC_LEN + TUD_CDC_DESC_LEN + TUD_CDC_NCM_DESC_LEN)
static const uint8_t config[] = {
    TUD_CONFIG_DESCRIPTOR(1, ITF_TOTAL, 0, CONFIG_LEN, 0, 500),
    TUD_CDC_DESCRIPTOR(ITF_CDC, STR_CDC, 0x81, 8, 0x02, 0x82, 64),
    TUD_CDC_NCM_DESCRIPTOR(ITF_NCM, STR_NCM, STR_MAC, 0x83, 64, 0x04, 0x84, 64, CFG_TUD_NET_MTU, 50,
                           (uint8_t)((uint8_t)NCM_NETWORK_CAPS_ETH_FILTER | (uint8_t)NCM_NETWORK_CAPS_NTB_INPUT_SIZE)),
};
_Static_assert(sizeof config == CONFIG_LEN, "length of the configuration");

// Windows 10 doesn't choose its network driver by the class: it wants the compatible ID "WINNCM" (Microsoft OS 2.0 descriptors)
#define MS_LEN (10 + 8 + 8 + 20)
#define BOS_LEN (TUD_BOS_DESC_LEN + TUD_BOS_MICROSOFT_OS_DESC_LEN)
static const uint8_t bos[] = { TUD_BOS_DESCRIPTOR(BOS_LEN, 1), TUD_BOS_MS_OS_20_DESCRIPTOR(MS_LEN, MS_CODE) };
_Static_assert(sizeof bos == BOS_LEN, "length of the BOS");

static const uint8_t ms_set[] = {
    // the set: length, type, Windows 8.1 or later, length of all
    U16_TO_U8S_LE(10), U16_TO_U8S_LE(MS_OS_20_SET_HEADER_DESCRIPTOR), U32_TO_U8S_LE(0x06030000), U16_TO_U8S_LE(MS_LEN),
    // for configuration 0
    U16_TO_U8S_LE(8), U16_TO_U8S_LE(MS_OS_20_SUBSET_HEADER_CONFIGURATION), 0, 0, U16_TO_U8S_LE(MS_LEN - 10),
    // for the function that begins with ITF_NCM
    U16_TO_U8S_LE(8), U16_TO_U8S_LE(MS_OS_20_SUBSET_HEADER_FUNCTION), ITF_NCM, 0, U16_TO_U8S_LE(8 + 20),
    U16_TO_U8S_LE(20), U16_TO_U8S_LE(MS_OS_20_FEATURE_COMPATBLE_ID), 'W', 'I', 'N', 'N', 'C', 'M', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
};
_Static_assert(sizeof ms_set == MS_LEN, "length of Microsoft's set");

static tusb_desc_device_t device = {
    .bLength = sizeof(tusb_desc_device_t), .bDescriptorType = TUSB_DESC_DEVICE,
    .bcdUSB = 0x0201,                   // from 2.01 on a computer asks for the BOS
    .bDeviceClass = TUSB_CLASS_MISC, .bDeviceSubClass = MISC_SUBCLASS_COMMON, .bDeviceProtocol = MISC_PROTOCOL_IAD,
    .bMaxPacketSize0 = CFG_TUD_ENDPOINT0_SIZE, .idVendor = PORT_VID, .idProduct = PORT_PID,
    .iManufacturer = STR_MAKER, .iProduct = STR_PRODUCT, .iSerialNumber = STR_SERIAL, .bNumConfigurations = 1,
};
static char serial[13], product[33];
uint8_t tud_network_mac_address[6];

void port_desc_init(const char *sn, const char *name, const char *version, const uint8_t mac[6]) {
    int v[3] = { 0 };
    sscanf(version, "%d.%d.%d", &v[0], &v[1], &v[2]);
    device.bcdDevice = (uint16_t)(v[0] / 10 % 10 << 12 | v[0] % 10 << 8 | v[1] % 10 << 4 | v[2] % 10);
    snprintf(serial, sizeof serial, "%s", sn);
    snprintf(product, sizeof product, "SegAP %.26s", name);
    memcpy(tud_network_mac_address, mac, 6);
}

uint8_t const *tud_descriptor_device_cb(void) { return (const uint8_t *)&device; }
uint8_t const *tud_descriptor_configuration_cb(uint8_t index) { (void)index; return config; }
uint8_t const *tud_descriptor_bos_cb(void) { return bos; }

uint16_t const *tud_descriptor_string_cb(uint8_t index, uint16_t language) {
    (void)language;
    static uint16_t out[33];
    char mac[13];
    const uint8_t *m = tud_network_mac_address;
    const char *s;
    switch (index) {
    case STR_LANGUAGE: out[0] = TUSB_DESC_STRING << 8 | 4; out[1] = 0x0409; return out;
    case STR_MAKER: s = "SegAP"; break;
    case STR_PRODUCT: s = product; break;
    case STR_SERIAL: s = serial; break;
    case STR_CDC: s = "SegAP console"; break;
    case STR_NCM: s = "SegAP USB network"; break;
    case STR_MAC: snprintf(mac, sizeof mac, "%02X%02X%02X%02X%02X%02X", m[0], m[1], m[2], m[3], m[4], m[5]); s = mac; break;
    default: return NULL;
    }
    size_t n = 0;
    for (; s[n] && n < 32; n++) out[1 + n] = (uint8_t)s[n];
    out[0] = (uint16_t)(TUSB_DESC_STRING << 8 | (2 * n + 2));
    return out;
}

bool tud_vendor_control_xfer_cb(uint8_t rhport, uint8_t stage, tusb_control_request_t const *r) {
    if (stage != CONTROL_STAGE_SETUP) return true;
    if (r->bmRequestType_bit.type != TUSB_REQ_TYPE_VENDOR || r->bRequest != MS_CODE || r->wIndex != 7) return false;
    return tud_control_xfer(rhport, r, (void *)(uintptr_t)ms_set, sizeof ms_set);
}
#endif
