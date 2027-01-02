// The radio's own firmware and the lane to it: messages of ours beside ESP-Hosted's Wi-Fi (esp32/radio/lane_wire.h: frames, kinds, bodies).
// Implemented by segap_lane. Rules: segap_int.h.
#pragma once
#include "segap/core.h"

#ifdef __cplusplus
extern "C" {
#endif

// Returns at once; the radio announces itself later, or never. Creates its task only then. Name for the boot guard: "lane". [start]
esp_err_t segap_lane_start(void);

typedef enum {
    SEGAP_LANE_OFF,             // safe mode, or the boot guard left it out
    SEGAP_LANE_NO_RADIO,        // this device has none, or it is dead
    SEGAP_LANE_WAITING,         // the radio still starts
    SEGAP_LANE_OLD,             // it runs, but its firmware has no lane: Wi-Fi works, nothing else
    SEGAP_LANE_UP,
    SEGAP_LANE_SILENT,          // it was up, and the last three questions had no answer
} segap_lane_state_t;

typedef struct {
    segap_lane_state_t state;
    uint8_t version, abilities;     // of the radio's announcement: LANE_CAN_...
    uint16_t idf;                   // 0x0555
    uint32_t starts;                // how often the radio has announced itself: another number = it has restarted and knows nothing any more
    uint32_t sent, received;        // frames, all channels
    uint32_t lost_out, lost_in;     // no room on our side, or a gap in the numbers
    uint32_t echo_us;               // of the last answer to a question, 0 = none yet
    bool known;                     // what follows was told within the last minute
    uint32_t uptime_s, heap_free, heap_lowest, heap_block, flash_size, radio_lost_in, radio_lost_out;
    uint16_t chip_revision;
    uint8_t wifi_channel;
} segap_lane_status_t;
void segap_lane_status(segap_lane_status_t *out);       // [any]
bool segap_lane_can(uint8_t ability);                   // the radio has announced it: LANE_CAN_ESPNOW. Stays true while it is SILENT [any]
uint32_t segap_lane_starts(void);                       // segap_lane_status_t.starts alone [any]

// Copies and queues; the order within a channel stays. ESP_ERR_NOT_SUPPORTED: no lane now. ESP_ERR_NO_MEM: the queue is full, nothing was
// queued. ESP_ERR_INVALID_SIZE: more than LANE_BODY_MAX. [any]
esp_err_t segap_lane_send(uint8_t channel, uint8_t kind, const void *body, size_t n);
// The next message of a channel, for its one reader. Each channel but the control one has a buffer of 8 KB in PSRAM, filled only once
// somebody has read from it. ESP_ERR_TIMEOUT: none came. n: room in body, then the length; a longer one is cut. [waits: timeout_ms]
esp_err_t segap_lane_read(uint8_t channel, uint8_t *kind, void *body, size_t *n, uint32_t timeout_ms);

// A test of the link: count times (1-1000) bytes (1-1500) there and back, one after the other. Times in microseconds. Doesn't disturb Wi-Fi
// more than a download of the same size. received: came back within 500 ms; damaged: of these, not as they were sent. One test at a time
// (ESP_ERR_INVALID_STATE). ESP_ERR_NOT_SUPPORTED: no lane. [waits: up to 30 s, then sent is less than count]
typedef struct { uint32_t sent, received, damaged, min_us, avg_us, max_us; } segap_lane_echo_t;
esp_err_t segap_lane_echo(uint32_t bytes, uint32_t count, segap_lane_echo_t *out, segap_why_t *why);

// ---------------------------------------------------------------- the radio's firmware

typedef struct {
    bool possible;              // this device can write its radio's firmware: partition, radio, a chip that releases have files for
    char chip[10];              // as in the files' names: "esp32c5", "esp32c6"; "" = unknown yet
    char version[20];           // ESP-Hosted's, of the running one, "" = unknown yet
    uint32_t running;           // our build; 0 = other firmware than ours
    uint32_t stored;            // in the partition; 0 = none, or one without a number
    uint32_t wanted;            // LANE_RADIO_BUILD of this firmware
    bool needed;                // running < wanted. False while the radio hasn't said yet what it runs
    char problem[120];          // the radio didn't take what is stored: why. It isn't loaded a second time then. "" = nothing
} segap_radio_fw_t;
void segap_radio_fw(segap_radio_fw_t *out);             // [any]
// What is stored is given to the radio with the next start, in segap_radio_check(), when its version or build isn't the running one's; then
// the device restarts once more. How it gets into the partition: segap/update.h.

#ifdef __cplusplus
}
#endif
