#pragma once

#include "rf_trace.h"  // RF timing trace hooks used inside the channel namespaces

// Public boundary for the 4 independent CC1101 receiver channels. See
// channel1_ook315.cpp for why this is plain functions rather than exposing
// each channel's namespaced rtl_433_ESP object directly.

// chN_register(): describe the channel to the signal hub (frequency,
// modulation, live state) - called at boot, before any radio starts.
void ch1_register();
void ch2_register();
void ch3_register();
void ch4_register();

void ch1_setup(void (*callback)(char* message), char* messageBuffer, int bufferSize); // OOK 315.00
void ch1_loop();

void ch2_setup(void (*callback)(char* message), char* messageBuffer, int bufferSize); // OOK 433.92
void ch2_loop();

void ch3_setup(void (*callback)(char* message), char* messageBuffer, int bufferSize); // FSK 433.92
void ch3_loop();

void ch4_setup(void (*callback)(char* message), char* messageBuffer, int bufferSize); // FSK 315.00
void ch4_loop();
