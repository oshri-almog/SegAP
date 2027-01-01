// CDC-ECM: USB Ethernet adapters that send one frame per transfer, and what CDC network adapters report about their
// cable. Plain C, tested on a PC (test/test_ecm.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define ECM_MAX_FRAME 1514
#define ECM_IN_SIZE   1536      // a multiple of every packet size (64, 512): the frame's short end closes the transfer

// Whether a received transfer is a frame that lwIP could take.
static inline bool ecm_frame_ok(size_t n) { return n >= 14 && n <= ECM_MAX_FRAME; }

// From the interrupt endpoint, for ECM and NCM: NETWORK_CONNECTION, CONNECTION_SPEED_CHANGE (USB CDC 1.2, chapter 6.3). Returns whether
// something changed.
typedef struct {
    bool told, up;                  // told: the adapter has said something about its cable
    uint16_t mbit;
    uint8_t part[16], part_n;       // of a notice that comes in several packets
} cable_t;
bool cable_notice(cable_t *c, const uint8_t *d, size_t n);
bool cable_packet(cable_t *c, const uint8_t *d, size_t n, size_t mps);      // one packet of the endpoint, mps: its packet size
