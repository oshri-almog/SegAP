// Settings of OpenThread that ESP-IDF has no option for (CONFIG_OPENTHREAD_HEADER_CUSTOM). These buffers are fixed memory, also while the RCP is off.
#pragma once
#define OPENTHREAD_CONFIG_NCP_HDLC_TX_CHUNK_SIZE 512    // of 2048: what goes out at once. The lane takes it away immediately, a longer frame goes in pieces
#define OPENTHREAD_CONFIG_NCP_TX_BUFFER_SIZE     1536   // of 2048: about 9 of the longest Zigbee frames that wait for the lane
