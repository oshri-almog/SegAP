// CDC-NCM transfer blocks (NTB16, USB CDC NCM 1.0 chapter 3). Plain C, tested on a PC.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define NCM_MAX_FRAME 1514

// Calls cb for every Ethernet frame of a received block. Returns the number of frames, or -1 when the block is malformed
// (frames before the fault were delivered). An empty block (a zero-length packet) is 0 frames.
int ncm_parse(const uint8_t *ntb, size_t len, void (*cb)(void *arg, const uint8_t *frame, size_t len), void *arg);

// What the adapter accepts, from GET_NTB_PARAMETERS (28 bytes).
typedef struct {
    uint32_t in_max;        // the largest block it sends
    uint32_t out_max;       // the largest block it takes
    uint16_t out_divisor, out_remainder, out_ndp_align;
    uint16_t out_frames;    // frames in one block it takes, 0 = no limit
} ncm_params_t;
bool ncm_params(const uint8_t *d, size_t len, ncm_params_t *p);

// Builds one block to send. add() returns false when the frame doesn't fit any more: finish, send, begin again.
#define NCM_TX_FRAMES 8
typedef struct {
    uint8_t *buf;
    size_t cap, pos, data0;     // data0: where the first frame goes, behind the table
    uint16_t seq, n, max_n, div, rem, ndp;
    struct { uint16_t off, len; } f[NCM_TX_FRAMES];
} ncm_tx_t;
bool ncm_tx_init(ncm_tx_t *t, uint8_t *buf, size_t cap, const ncm_params_t *p);
void ncm_tx_begin(ncm_tx_t *t);
bool ncm_tx_add(ncm_tx_t *t, const uint8_t *frame, size_t len);
// Returns the block's length. When it would be a multiple of the packet size and shorter than the adapter's maximum, one
// padding byte is added, so the transfer ends with a short packet.
size_t ncm_tx_finish(ncm_tx_t *t, uint16_t packet_size, uint32_t adapter_max);
