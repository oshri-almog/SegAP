# ESP-NOW messages that SegAP understands

For people who build a sensor or switch. A working example for ESP32, ESP32-S3 and ESP32-C6: [apps/now_sender](../../apps/now_sender).

| Format | Good for | Anybody in range can |
|---|---|---|
| `raw` | sketches that send a C struct | read and forge it |
| `json` | the same, without counting bytes | read and forge it |
| `segap` | everything that matters, and all that is to be switched | do neither, without the key |

## For every format
- Send to the address that the page shows under **Devices & sensors**, at 2.4 GHz, without ESP-NOW's own encryption (no PMK, no LMK). A message to
  everybody (`FF:FF:FF:FF:FF:FF`) works too, but nobody confirms it.
- **Channel:** the gateway is where its Wi-Fi is. Try the channels 1 to 13 until a message is confirmed (`ESP_NOW_SEND_SUCCESS`), keep that one, and
  look again when nothing is confirmed any more: a router may change its channel. A gateway nearby also confirms on the channels beside its own:
  take the middle one.
- **Repeat** a message that isn't confirmed 3 to 5 times, with the same bytes. Confirmed means: the gateway's radio has heard it.
- Messages of SegAP have at most 250 bytes; it takes up to 1470 in `raw` and `json`, and 250 in `segap`.
- At most 20 messages a second from one sender.
- A value has a name (letters, digits, `_ - .`, at most 23; anything else becomes `_`), and is a number, yes/no or a text of up to 31 bytes. Up to 16
  values are kept per device. A number named `battery` from 0 to 100 is shown as the battery's charge.
- In `raw` and `json` the same message within one second counts as a repetition.

## raw
The user types the fields on the page: `name:type[/divisor][@offset]`, separated by commas, at most 16.

- Types `u8 i8 u16 i16 u32 i32 f32 bool`, little-endian, as all ESP chips have them.
- One lies behind the other. `@offset` gives a place in the message, in bytes from 0; the next field follows behind it.
- **A C struct has gaps:** `struct { uint8_t a; float t; }` is `a:u8,t:f32@4`. Or use `__attribute__((packed))`.
- `bat:u16/1000` turns 3300 into 3.3.

## json
One object: `{"temp":21.5,"door":true,"air":{"co2":800}}`. An object inside gives `air.co2`; deeper ones, lists and `null` are left out.

## segap
| Byte | | |
|---|---|---|
| 0 | `'S'`, `'G'` | |
| 2 | 1 | version |
| 3 | type | 1 values, 2 command, 3 acknowledgement |
| 4 | the sender's MAC (station), 6 bytes | the same one as in the air |
| 10 | counter, u32 little-endian | |
| 14 | the contents, encrypted | at most 228 bytes |
| end | tag, 8 bytes | |

AES-128-CCM. Nonce, 13 bytes: MAC, type, counter as above, two zeros. The first 14 bytes are authenticated, not encrypted. The key has 16 bytes and
belongs to one device; the page makes it.

**Counter.** It rises with every new message of a sender, whatever the type, and no number may ever be used twice with one key: that would give away
the contents. So keep a number in flash that is 1000 ahead of the one in use, start with it after a restart, and never erase it while the key stays.
A device whose flash was erased needs a new key. A repetition of a message has the same counter and the same bytes; finish it before the next one.

**Values**, one behind the other:

| | |
|---|---|
| kind | 1 byte: 0 f32, 1 yes/no, 2 text, 3 i32 |
| name | length (1 byte), bytes |
| unit | length (1 byte, at most 7), bytes, UTF-8: `°C` |
| value | f32 and i32: 4 bytes, little-endian. Yes/no: 1 byte. Text: length (1 byte), bytes |

**Command** (gateway to device): exactly one value. The device
1. checks key and type,
2. ignores it when the counter is lower than that of the last command; when it is the same, goes on at 4,
3. stores the counter in flash, then does what the command says,
4. answers with an **acknowledgement**: its contents are the command's counter, 4 bytes; its own counter is a new one of the device.

The gateway repeats a command for up to 4.5 seconds until it has that answer. A device that sleeps doesn't hear commands.

**What the gateway does.** It takes a message only when the counter is higher than the last one. That one is stored every five minutes: after a power
cut of the gateway somebody could repeat the messages of the last minutes before it, until the device sends again. They are old values, never commands.

**Test.** Key `000102030405060708090a0b0c0d0e0f`, sender `0e:5e:a1:00:00:51`, counter 1000, values `temp` 21.5 °C (f32) and `battery` 88 % (i32):
```
contents 000474656d7003c2b0430000ac41030762617474657279012558000000
message  534701010e5ea1000051e803000082f5c65cfda216d4400c03b534487d4e8d37534457f333378f326fba8b07c383fe6d142f13
```
The code that the gateway and the example use, without anything of SegAP: [src/now_seal.c](src/now_seal.c).

## SegAP as client
It sends the values chosen in the settings as `segap` or `json`, several messages when one is too short. A value `project.level` is sent as `level`.
Another SegAP as gateway lists it like a sensor; the key is typed on both devices.
