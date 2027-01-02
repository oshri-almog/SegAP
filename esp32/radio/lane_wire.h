// The lane: our own messages between the ESP32-P4 and its radio, as frames of ESP-Hosted's type HCI over SDIO. Both sides and the PC tests
// include this file, so it has nothing of ESP-IDF. All numbers are little-endian, as both chips are; no struct has gaps.
// Kinds and channels are only added, never changed. What one side doesn't know it drops and counts.
#pragma once
#include <stdint.h>

#define LANE_VERSION        1
// The number of the radio firmware in this tree, one more with every release of it that differs. The ESP32-P4 asks for this one or a later one.
#define LANE_RADIO_BUILD    1

// ---------------------------------------------------------------- the radio's announcement
// An entry of our own in ESP-Hosted's start message (tag, length, value), sent at every start of the radio. Without it nothing may be sent
// on the lane: a radio with other firmware has Bluetooth on and would take our bytes for its own.
#define LANE_TAG            0x5A
enum {
    LANE_CAN_ESPNOW = 1,
    LANE_CAN_RCP = 2,           // an RCP for one network: Zigbee or Thread, one after the other
    LANE_CAN_RCP_MULTI = 4,     // instead of it: one for both at once, which only ESP-IDF's "multipan" stack on the ESP32-P4 understands
};
typedef struct __attribute__((packed)) {
    char mark[2];               // 'S', 'G'
    uint8_t version;            // LANE_VERSION
    uint8_t abilities;          // LANE_CAN_...
    uint16_t build;             // LANE_RADIO_BUILD
    uint16_t idf;               // its ESP-IDF, 0x0555 = 5.5.5
} lane_announce_t;

// ---------------------------------------------------------------- a frame
// Towards the radio the first byte travels in ESP-Hosted's own header (hci_pkt_type): there it is the byte before the payload, and the
// payload begins with the kind. Towards the ESP32-P4 it is the payload's first byte.
typedef struct __attribute__((packed)) {
    uint8_t channel;            // LANE_CH_...; 1 to 5 stay free for real Bluetooth
    uint8_t kind;               // of the channel; an answer has LANE_ANSWER set
    uint16_t seq;               // per channel and direction, from 0 at the start of the sender: only to count what was lost
} lane_head_t;
#define LANE_BODY_MAX       1500
#define LANE_FRAME_MAX      (sizeof(lane_head_t) + LANE_BODY_MAX)
#define LANE_ANSWER         0x80
enum { LANE_CH_CONTROL = 0xE0, LANE_CH_ESPNOW = 0xE1, LANE_CH_SPINEL = 0xE2 };

// ---------------------------------------------------------------- control
enum {
    LANE_ECHO = 0x01,           // anything; the same bytes come back as LANE_ECHO | LANE_ANSWER
    LANE_STATUS = 0x02,         // no body; answer: lane_status_t
    LANE_RCP = 0x03,            // lane_rcp_t; answer: lane_rcp_answer_t. Only for a radio that has announced LANE_CAN_RCP: others drop and count it
};
typedef struct __attribute__((packed)) {
    uint32_t uptime_s;
    uint32_t heap_free, heap_lowest, heap_block;    // bytes; heap_block: the largest piece
    uint32_t lost_in;           // frames from the ESP32-P4 that never came (a gap in the numbers), found no room, or were not understood
    uint32_t lost_out;          // frames for it that found no room
    uint32_t flash_size;        // bytes
    uint16_t chip_revision;     // 102 = v1.2
    uint8_t wifi_channel;       // 0 = unknown
    uint8_t rcp;                // 1 = an 802.15.4 radio runs for Zigbee or Thread; always 0 in build 1
} lane_status_t;
// Stands behind lane_status_t in the answer of a radio that can LANE_CAN_RCP: the answer then has sizeof(lane_status_t) + sizeof(lane_status_rcp_t) bytes.
// lane_status_t itself stays at 32, so each side understands the other's shorter or longer answer.
typedef struct __attribute__((packed)) {
    uint8_t state, reason;      // as in lane_rcp_answer_t
    uint16_t starts;            // how often it went from off to running since the radio's start
    uint32_t in, out;           // bytes of the stream from and to the ESP32-P4
    uint32_t lost_in, lost_out; // bytes that found no room, or came while it was off
    uint32_t heap;              // bytes of heap that its first start took; 0 = never started
    uint32_t stack_left;        // bytes of its task's stack that were never used; 0 = never started
} lane_status_rcp_t;

// The 802.15.4 radio for Zigbee or Thread: OpenThread's RCP. Its stream (spinel frames in HDLC, as on a UART) goes over LANE_CH_SPINEL. The RCP and
// the stack on the ESP32-P4 must come from the same ESP-IDF: compare lane_announce_t.idf before switching it on.
// Off frees no memory and only puts it to sleep: OpenThread can't end an RCP. A stack that starts again needs no off and on, it resets the RCP itself.
enum { LANE_RCP_OFF, LANE_RCP_RUNNING, LANE_RCP_FAILED };
enum {                          // why LANE_RCP_FAILED
    LANE_RCP_NO_REASON,
    LANE_RCP_NO_MEMORY,
    LANE_RCP_NO_START,          // OpenThread or the 802.15.4 driver refused
    LANE_RCP_BAD_ASK,           // not understood: no body. The state is the one that goes on
};
typedef struct __attribute__((packed)) { uint8_t on; } lane_rcp_t;             // 1 or 0. Asking for what is already so changes nothing and is answered
typedef struct __attribute__((packed)) { uint8_t state, reason; } lane_rcp_answer_t;   // comes when it is done: a start takes up to a second

// ---------------------------------------------------------------- spinel
enum { LANE_SPINEL_DATA = 0x01 };   // both directions: a piece of the raw HDLC byte stream, 1 to LANE_SPINEL_MAX bytes, cut anywhere
#define LANE_SPINEL_MAX     1024

// ---------------------------------------------------------------- ESP-NOW
// The radio only sends and receives. Formats, keys and names are the ESP32-P4's. Band, channel and the long range protocol are set by
// segap_net with the usual Wi-Fi calls; the radio never changes them for ESP-NOW.
enum {
    LANE_NOW_STATE = 0x01,      // lane_now_state_t, then `count` MACs of 6 bytes. The whole wanted state; the radio keeps it and applies it again
                                // whenever Wi-Fi starts
    LANE_NOW_SEND = 0x02,       // lane_now_send_t, then the data
    LANE_NOW_FRAMES = 0x03,     // only as LANE_NOW_FRAMES | LANE_ANSWER: lane_now_frames_t, then per frame lane_now_frame_t and its data
};
enum { LANE_NOW_ON = 1, LANE_NOW_LONG_RANGE = 2, LANE_NOW_ALL = 4 };    // ALL: pass everybody's frames on, not only those of the MACs listed
#define LANE_NOW_MACS       64
#define LANE_NOW_DATA_MAX   1470    // of one frame: ESP-NOW version 2. SegAP itself sends at most LANE_NOW_SEND_MAX, which version 1 understands
#define LANE_NOW_SEND_MAX   250
#define LANE_NOW_UNDER_WAY  4       // LANE_NOW_SEND without its answer, at most
#define LANE_NOW_ANSWER_MS  500     // after that a send has failed
typedef struct __attribute__((packed)) {
    uint16_t number;            // comes back in the answer
    uint8_t flags;              // LANE_NOW_ON, ...
    uint8_t count;              // 0 to LANE_NOW_MACS
} lane_now_state_t;
typedef struct __attribute__((packed)) {        // also sent without being asked when the channel or the error changes, with the last number
    uint16_t number;
    int32_t error;              // esp_err_t, 0 = it is as wanted
    uint8_t version;            // ESP-NOW's, 1 or 2; 0 while it is off
    uint8_t mac[6];             // the radio's own, the one that others send to
    uint8_t channel;
} lane_now_state_answer_t;
typedef struct __attribute__((packed)) {
    uint16_t id;                // comes back in the answer
    uint8_t mac[6];             // all 0xFF = broadcast
} lane_now_send_t;
enum { LANE_SENT_OK, LANE_SENT_NOT_HEARD, LANE_SENT_REFUSED };      // OK: acknowledged, or a broadcast that went out. REFUSED: see error
typedef struct __attribute__((packed)) {
    uint16_t id;
    uint8_t result;             // LANE_SENT_...
    int32_t error;              // esp_err_t of ESP-NOW
} lane_now_sent_t;
typedef struct __attribute__((packed)) {
    uint16_t lost;              // since the last such message: found no room in the ring
    uint16_t limited;           // the same: above the limits for one sender or for all
    uint8_t channel;
    uint8_t count;
} lane_now_frames_t;
enum { LANE_NOW_BROADCAST = 1 };
typedef struct __attribute__((packed)) {
    uint16_t length;            // of the data behind this head
    uint8_t mac[6];             // the sender
    uint8_t flags;              // LANE_NOW_BROADCAST
    int8_t rssi;                // dBm
    uint16_t age_ms;            // since it was heard
} lane_now_frame_t;
// Limits in the radio, before the ring
#define LANE_NOW_PER_SENDER 20      // frames a second
#define LANE_NOW_PER_SECOND 200     // of all senders
#define LANE_NOW_BATCH      1400    // bytes: a message goes out when it has that many, or LANE_NOW_BATCH_MS after its first frame
#define LANE_NOW_BATCH_MS   10

_Static_assert(sizeof(lane_announce_t) == 8 && sizeof(lane_head_t) == 4 && sizeof(lane_status_t) == 32 && sizeof(lane_status_rcp_t) == 28, "the lane's layout");
_Static_assert(sizeof(lane_now_state_t) == 4 && sizeof(lane_now_state_answer_t) == 14 && sizeof(lane_now_send_t) == 8 && sizeof(lane_now_sent_t) == 7, "the lane's layout");
_Static_assert(sizeof(lane_now_frames_t) == 6 && sizeof(lane_now_frame_t) == 12, "the lane's layout");
_Static_assert(sizeof(lane_now_frames_t) + sizeof(lane_now_frame_t) + LANE_NOW_DATA_MAX <= LANE_BODY_MAX, "the largest frame fits");
