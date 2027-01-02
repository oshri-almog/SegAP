// The format "segap" of ESP-NOW messages (../FORMAT.md): values, commands and acknowledgements that nobody without the key can read or make.
// Needs only mbedtls and nothing of SegAP: the sensor's program (apps/now_sender) is built from the same file.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define SEAL_MAX     250        // of a message: what every ESP-NOW device takes
#define SEAL_HEAD    14
#define SEAL_TAG     8
#define SEAL_INSIDE  (SEAL_MAX - SEAL_HEAD - SEAL_TAG)
#define SEAL_AHEAD   1000       // a sender's counter is stored this much ahead
enum { SEAL_VALUES = 1, SEAL_COMMAND = 2, SEAL_ACK = 3 };
enum { SEAL_F32, SEAL_BOOL, SEAL_TEXT, SEAL_I32 };

typedef struct { uint8_t type, mac[6]; uint32_t counter; } seal_head_t;     // mac: of the sender
bool seal_head(const uint8_t *m, size_t n, seal_head_t *h);     // false: another format, version or length. Nothing is proven yet
// Returns the message's length, 0 = too long or the encryption failed. counter: never the same twice with one key
size_t seal_close(const uint8_t key[16], const seal_head_t *h, const uint8_t *inside, size_t n, uint8_t out[SEAL_MAX]);
int seal_open(const uint8_t key[16], const uint8_t *m, size_t n, uint8_t inside[SEAL_INSIDE]);      // its length, -1 = not made with this key

typedef struct { uint8_t kind; char name[24], unit[8], text[32]; float f32; int32_t i32; bool yes; } seal_value_t;
size_t seal_put(uint8_t *out, size_t room, const seal_value_t *v);      // bytes written, 0 = no room
size_t seal_get(const uint8_t *in, size_t n, seal_value_t *v);          // bytes read, 0 = damaged, or a kind of a later version
uint32_t seal_u32(const uint8_t *p);
void seal_wipe(void *p, size_t n);
