# MQTT and Home Assistant

`segap_mqtt` connects the device to an MQTT broker with ESP-IDF's esp-mqtt: its own state, Home Assistant's discovery of it, and whatever the
project publishes (`segap/mqtt.h`; the radio signals of the example project [rtl433_p4_4ch](https://github.com/oshri-almog/rtl433_p4_4ch)). Nothing of it runs until
`esp32.mqtt.enabled`: then its task starts, the change goes on trial like every other, and the boot guard leaves it out after three crashes with it
(`mqtt`, DESIGN.md 11). Setup page: **MQTT / Home Assistant**. Console: `mqtt`.

## Settings: `esp32.mqtt`

| Key | Default | Meaning | Refused with |
|---|---|---|---|
| `enabled` | false | connect to a broker | |
| `host` | `""` | its name or address, at most 64 characters of letters, digits, `.`, `-` and `_`. A name that can be a machine of the device's tailnet (`name` or `name.<tailnet>.ts.net`) is looked up among the Tailscale peers first, then by DNS (below) | `MQTT: type the broker's name or address` (switched on without one), `MQTT: the broker's name is longer than 64 characters`, `MQTT: '{x}' is not a name or an address` |
| `port` | 0 | 0 = 1883, with `tls` 8883 | `MQTT: port must be 0-65535` |
| `tls` | false | TLS; the broker's certificate is checked against ESP-IDF's bundle of authorities, and by the date (the device waits for its clock) | |
| `username` | `""` | at most 64 characters | `MQTT: the user name is longer than 64 characters` |
| `password` | `""` | a secret: kept beside the document like the Wi-Fi passwords (`esp32.mqtt.password of the broker`), never logged, six dots in every document given out; the dots sent back keep it, for the same `host` only | `MQTT: the password is longer than 64 characters`, `MQTT: type the password` (the dots, but none is stored) |
| `clientId` | `""` | `""` = the device's name | `MQTT: the client id is longer than 64 characters` |
| `topic` | `"segap"` | the base topic `<B>`: 1-64 letters, digits, `-`, `_`, `/`, not at the ends | `MQTT: the topic must be 1-64 letters, digits, - _ or /, and can't begin or end with /` |
| `discovery` | true | Home Assistant's MQTT discovery | |
| `discoveryPrefix` | `"homeassistant"` | 1-32, as the topic | `MQTT: the discovery prefix must be 1-32 letters, digits, - _ or /, and can't begin or end with /` |
| `location` | false | the position for a device tracker, only while `esp32.gps.share` is on, made coarse to `esp32.gps.precisionM` as in the server's telemetry (`segap_location_public`) | warning `MQTT: the position isn't published while "Share my position" is off` |
| `commands` | false | the firmware's command topics (`segap_mqtt_subscribe`) are subscribed: whoever may write to the broker can then act on the device | |

A change of any of them (and of `esp32.rtl433.mqtt`) is the flag `SEGAP_CFG_MQTT`: on trial, and a new connection.

## Topics

`<B>` base topic, `<D>` the device's name in lower case (its host name, `rtl433-p4-0001`): what isn't `a-z 0-9 - _` becomes `_`.

| Topic | Retained | Payload |
|---|---|---|
| `<B>/<D>/status` | yes | `online` after each connection, `offline` before the device stops it and as the last will: Home Assistant's availability |
| `<B>/<D>/state` | no | every 60 s, and after an uplink changed, went or came, and a change of the SD card: `{"uptime_s","version","uplink","ip","wifi_rssi","heap_free","card_free_mb","gps_state","gps_sats"}` plus the project's (`signals`, `decoded`); a key is left out when it isn't known |
| `<B>/<D>/location` | no | `{"latitude","longitude","gps_accuracy"}` with `location`, while there is a live fix: every 60 s, after a new one at most every 10 s |
| `<prefix>/status` | (subscribed) | `online` from Home Assistant: every discovery config is sent again |
| `<B>/<D>/<app>/...` | as the app says | each part of the firmware that registered (`segap_mqtt_app`, at most 4) has its subtree: `rtl433` in the example project [rtl433_p4_4ch](https://github.com/oshri-almog/rtl433_p4_4ch) |
| `<B>/<D>/<command topic>` | (subscribed with `commands`) | what the firmware takes as commands (`segap_mqtt_subscribe`, at most 8, wildcards allowed, QoS 0 or 1); nothing by default |

`heap_free` is the internal memory DMA can use, as `status.memory.internalFree`. A message is at most 2 KB: a longer JSON object is cut at the end of
its last whole field. QoS 0, the status and the last will QoS 1. The client id, user and password go to the broker only.

## Home Assistant

Discovery configs go to `<prefix>/<component>/<node>/<object>/config`, retained, after each connection and when Home Assistant says `online`. Every
entity has `availability_topic` `<B>/<D>/status`. The board is one device: `identifiers ["segap_<mac12>"]`, `name <D>`, `manufacturer SegAP`,
`model` the product (`rtl433-p4`), `hw_version` the board, `sw_version`, `configuration_url` its page at its address on the uplink in use.

| Entity | unique_id | Unit, class |
|---|---|---|
| `sensor` Uptime | `segap_<mac12>_uptime_s` | s, duration, diagnostic |
| `sensor` Uplink | `..._uplink` | diagnostic |
| `sensor` Wi-Fi signal | `..._wifi_rssi` | dBm, signal_strength, diagnostic |
| `sensor` Free memory | `..._heap_free` | B, data_size, diagnostic |
| `sensor` SD card free | `..._card_free_mb` | MB, data_size, diagnostic |
| `sensor` GPS satellites | `..._gps_sats` | diagnostic |
| the project's fields (`segap_mqtt_app_t.fields`): rtl433's Signals, Decoded messages | `..._signals`, `..._decoded` | total_increasing |
| `device_tracker` Location | `..._location` | `json_attributes_topic <B>/<D>/location`, `source_type gps`; with `location` off an empty config takes it back |

Each reads `state_topic <B>/<D>/state` with `value_template {{ value_json.<key> }}`.

## How it runs

- The task `sg_mqtt` (8 KB of PSRAM, priority 4) starts with the first configuration that switches MQTT on, and stays. It reads the plan, finds the
  broker (`mqtt_find()`, tested on a PC), starts
  esp-mqtt's client, sends the queue, the state and the discovery, and runs each app's `tick` every 200 ms while connected. Watched like the others
  (`segap_watch_add`).
- **Finding the broker.** An address as it is; one of the tailnet (100.64.0.0/10) gets `segap_ts_warm()` first, since the first packets are lost
  while WireGuard's session comes up. A name that can be a tailnet machine's, while Tailscale runs: the peers first (`segap_ts_resolve`, as MagicDNS
  would: a LAN's DNS may still know the name from an old DHCP lease and lead elsewhere), as it is, with and without the root's trailing dot, and by its
  first label; found, its address is given to every connection by that name (`segap_net_host_set`), so TLS checks the name. While Tailscale starts,
  such a name waits for it (every 5 s, at most until 120 s after the start); then, and for every other name, DNS. After 3 connections in a row
  that failed in the transport (and not for an address), the client is stopped and the name looked up again: esp-mqtt would go on with the address
  it found first.
- Commands: esp-mqtt's task copies a message below `<B>/<D>/` (whole, at most 2 KB) into a queue of 8; `sg_mqtt` hands it to every callback whose topic
  matches. A new subscription, or `commands` switched on or off, makes a new client.
- esp-mqtt's own task `mqtt_task` connects, reads and tells its events. Its stack (8 KB) is in PSRAM too: `psram/mqtt_psram.h` is forced into
  esp-mqtt's sources (CMakeLists.txt) and turns its `xTaskCreate` into `xTaskCreatePinnedToCoreWithCaps` and its `vTaskDelete` into
  `vTaskDeleteWithCaps`. Its buffers (2.3 KB each way) are over 1 KB, so in PSRAM; TLS's are in PSRAM by `CONFIG_MBEDTLS_EXTERNAL_MEM_ALLOC`.
- `segap_mqtt_publish()` copies into a queue of 64 messages in PSRAM and returns at once, from any task; a full queue drops its oldest. Only
  `sg_mqtt` calls esp-mqtt, so a radio task or an interrupt-like hurry never waits for the network. Messages are sent only while connected:
  what comes while the broker is away is dropped and counted.
- Reconnects: esp-mqtt's own, every 10 s; keepalive 60 s; 5 s for each write. A configuration that changes anything of it stops the client
  (after `offline` retained: a clean end sends no last will) and starts a new one.
- esp-mqtt's and esp-tls' own log lines are switched off once MQTT runs: a broker that is away would fill SegAP's log every 10 s. What went wrong
  stands in `status.mqtt.error`, in words: refused login, unknown name, no answer, a certificate that isn't trusted.
- Internal memory: the task's control blocks, the client's small structures and lwIP's socket, about 2 KB when connected (estimated, not measured).
  Nothing while it is off. The image grows by about 60 KB (esp-mqtt, this component).

## Status

`status.mqtt` (setup page, `segap_status_json()`, the server's telemetry `router.mqtt`): `{ enabled, state: OFF|WAITING|CONNECTING|CONNECTED,
broker: "host:port"|null, tls, error|null, sinceS, published, dropped, connects, queued, topic: "<B>/<D>"|null, discovery }`.

## For a project, or another part of the firmware

Up to four register (`segap_mqtt_app`), each with its name (its subtree `<B>/<D>/<name>/`), its values in the board's state and their sensors, a
`discovery` callback (after each connection and when Home Assistant comes back: its own devices' configs) and a `tick`:

```c
#include "segap/mqtt.h"
static void state(cJSON *s, void *arg) { cJSON_AddNumberToObject(s, "litres", litres); }
static const segap_mqtt_field_t fields[] = { { "litres", "Water", "L", "water", "total_increasing", false } };
static void tick(void *arg) { if (pressed) segap_mqtt_publish("meter/button", "{\"pressed\":true}", false); }
static void valve(const char *topic, const char *payload, size_t len, void *arg) { open_valve(!strcmp(payload, "ON")); }
segap_mqtt_app(&(segap_mqtt_app_t){ .name = "meter", .state = state, .fields = fields, .n_fields = 1, .tick = tick });
segap_mqtt_subscribe("meter/valve/set", 1, valve, NULL);      // only with esp32.mqtt.commands
```

`segap_mqtt_names()` gives `<B>`, `<D>`, the prefix and the board's node for discovery configs of the project's own devices
(`via_device segap_<mac12>`). Tests: `test/run.sh mqtt` (names, topics, cutting, state, the board's discovery, command topics and their matching).
