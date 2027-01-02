// The radio's end of the lane (../lane_wire.h): messages between our code in the radio and the ESP32-P4, beside ESP-Hosted's own.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "lane_wire.h"

// ---------------------------------------------------------------- for our own parts
// Called in ESP-Hosted's receiving task, which also carries the Wi-Fi data: copy and leave. body: without the head, n up to LANE_BODY_MAX.
typedef void (*lane_cp_fn)(uint8_t kind, const uint8_t *body, size_t n);
void lane_cp_listen(uint8_t channel, lane_cp_fn fn);            // one for each channel but the control one
// Copies. May wait for a place in the SDIO queue, so only from a task of ours. false: lost, and counted
bool lane_cp_send(uint8_t channel, uint8_t kind, const void *body, size_t n);

// ---------------------------------------------------------------- for the places in ESP-Hosted that patches/ changes
void segap_lane_cp_start(void);                                 // once, before the first announcement and with the event loop there
size_t segap_lane_cp_announce(uint8_t *at);                     // writes the entry of the start message, returns its length
void segap_lane_cp_frame(const uint8_t *payload, size_t n);     // a frame of the type HCI; its first byte stands before the payload

// segap_now_cp.c: ESP-NOW. Called once by segap_lane_cp_start()
void segap_now_cp_start(void);

// segap_rcp_cp.c: the 802.15.4 radio for Zigbee and Thread, whose stacks run on the ESP32-P4. OpenThread's RCP, its stream over the lane
void segap_rcp_cp_start(void);                  // once, by segap_lane_cp_start(). Takes no memory: that comes with the first `true` below
uint8_t segap_rcp_cp_ability(void);             // LANE_CAN_RCP or LANE_CAN_RCP_MULTI, for the announcement
lane_rcp_answer_t segap_rcp_cp_switch(bool on); // waits until it is done, so not from ESP-Hosted's tasks. One task only
void segap_rcp_cp_status(lane_status_rcp_t *s);
