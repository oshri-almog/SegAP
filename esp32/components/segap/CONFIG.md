# The configuration document

One JSON object: the management server's router format, plus the top-level key `esp32`. The server's editor, its config sets
and its history work on it unchanged. `config_rules.c` checks it; the texts below are what the user reads, word for word
(`{x}` = a value). Texts without a mark are the router's own (`segap-lite/src/sg/config.lua`); **ESP** marks this device's. "This device" is
the ESP32-P4, a "board" is a HaLow board (HaLowRouter). What the document comes to (which network is where, with which addresses) is the
*plan*: `segap/plan.h`, made by `plan_build.c`. Nobody else reads the document but the pages and the server.

## 1. Rules for the whole document

- **Refused, never dropped.** What the device can't do is a problem text and nothing is saved. What has no meaning here is kept
  as it came and listed in section 6. Keys this firmware doesn't know are kept, at every level.
- A key that is absent or `null` counts as its default; it is not added to the document.
- A known key of the wrong type: **ESP** `{path} must be a number` / `a text` / `true or false` / `a list` / `an object`
  (path like `groups[0].prefix`; whole numbers only, else `{path} must be a whole number`).
  When there is one of these, only they are reported: the other rules rely on the types.
- A key named twice in an object: the last one counts. Text that isn't UTF-8: **ESP** `The configuration has text that isn't UTF-8`.
- Not an object: `config must be a JSON object`. Stored text over 64 KB, or deeper than 16 levels: **ESP** `The configuration is
  too large (at most 64 KB)`.
- `{name}` is the name, without one the `id`, without that the place (`groups[0]`); cut at 48 bytes.
- All problems are collected (each text once, at most 50), in the order of the sections below.
- What the store changes itself, before the check, and only this:
  1. `esp32` absent or null: the board's current `esp32` stays (an older revision or another board's document must not cut it off).
  2. Passwords equal to the mask `••••••` (six U+2022) mean "as it is": `groups[].password` by the group's `id`,
     `esp32.wifi[].password` by its `ssid` (there an absent password means the same). None stored: **ESP** `{name}: type the password`.
  3. `esp32.wifi[].password` moves into the store's private part; the document keeps the mask (`""` for an open network).
  4. `usbLinks[].serial`: `:` and `-` removed, upper case.
  5. A `PHONE_ROUTER` link with neither `gateway` nor `peerIp` gets a free `10.48.k.0/24`: `gateway` .1, `peerIp` .2,
     `prefix` 24. The search begins at k = the last byte of the board's serial number (0 and 255 become 254 and 1), so that boards on
     different devices, shared with the same tailnet, don't have the same address. Free: no network, other link or network behind an RC32 of this document overlaps it.
  6. Profiles: none = one is made (`p1`, "Default"); `activeProfile` names none = the first; the active one gets a copy of the
     top-level settings (section 2).
  7. `usbLinks[].halow.password` is taken out and masked like 3.
  8. `groups[].ssid`: a network that names its radios (`on` present), has an empty `ssid`, and shares the profile's name with an earlier
     one of the list (switched on or not) on another radio, gets `"<profile's name> <network's name>"`, cut at 32 bytes. Devices would
     else try the wrong password. Once filled in it stays: schedules, moving and deleting never rename a network.
  9. A link that was there and is gone: `usb:<its id>` goes out of `esp32.uplinks` (the last one becomes `usb`), and `groups[].uplink` with
     that name becomes `auto`. Older servers don't know these names.
  10. `esp32.mqtt.password` is taken out and masked like 3 (`esp32.mqtt.password of the broker` in the private part); the mask keeps the stored one
     only while `esp32.mqtt.host` stays the same (another broker: `MQTT: type the password`), `""` means none.
- Stored text: compact JSON, keys sorted in every object, UTF-8, no line end. Its SHA-256 (hex, lower case) is the revision.
  Order of keys is therefore no change, and a put with the same content writes nothing and answers the same revision.
- On flash: two files, each with the text, the private part, a counter, flags and a CRC over all of it. The newest good one counts. Flags: bit 0
  on trial, bit 1 the trial survives the next start (section 7), bits 2-4 whose trial. Private part: Wi-Fi passwords by SSID, HaLow
  passwords as `usbLinks[].halow.password of link ` + the link's id (longer than any SSID), and whatever else a later version keeps there.
  A new password alone changes no revision, but it is written, goes on trial and is reported.
- **Not with this device.** Refusals marked (D) depend on what the radio, the connector or a board can do (`segap_ability_...`, kept in NVS). They
  refuse a change only while the document in force doesn't ask for the same kind already; else they are lines in the log and warnings. So a
  device whose radio was replaced, or which went back from a newer version, can still be managed. An unknown radio counts as 2.4 GHz and
  one network; of an unknown board nothing is refused.

**Why the Wi-Fi passwords are masked.** The server encrypts and masks only `groups[].password`
(`SEGAP_SECRET_PATHS`, `api/src/crypto.ts`). Every other key lies in its database, its history and its web page in clear text.
`groups[].password` must go to the server in clear text (it edits and encrypts it).

## 2. Hotspot settings (top level and each entry of `profiles`)

| Key | Default | Here | Refused with |
|---|---|---|---|
| `ssid` | `""` | 1-32 bytes; the networks' name, as far as they have none of their own | `Network name is empty`, `Network name is longer than 32 bytes`, `Network name can't contain control characters`; **ESP** `The hotspot can't have the name of a Wi-Fi network this device joins ({ssid})` |
| `channel` | 6 | 1-13; 0 = automatic (1, 6 or 11). With a Wi-Fi uplink its channel is used | `Channel must be 1-13`; **ESP** 12 and 13 without `esp32.country`, or with US or CA: `Channel {n} needs a country that allows it (esp32.country)` |
| `hidden` | false | yes | |
| `maxClients` | 10 | 1-10 | `Max devices must be 1-10` |
| `txPower` | 0 | 0 (full), 17, 14, 11, 8, 5 dBm; counts for the Wi-Fi uplink too | `Transmit power {n} dBm isn't one of the choices` |
| `bandwidth40` | false | yes | |
| `keepWidth24` | false | true = 20 MHz, `bandwidth40` isn't used | |
| `bands` | `["2g"]` | `["2g"]` or `["5g"]`, by the radio's chip. Empty or absent: `band5` true means `["5g"]` | **ESP** `Bands must be "2g" or "5g"`, `The own radio serves one band at a time`; (D) `The own radio ({chip}) has 2.4 GHz only` |
| `channel5` | 0 | with 5 GHz only: 0 = automatic, 36-48, and 149-165 as the country allows (`channels.c`) | **ESP** `Channel {c} is reserved for radar: this device may not open a hotspot on it`, `Channel {c} is not allowed in {country}`, `Channels 149 to 165 (5.8 GHz) need a country: choose it first`, `Channel {c} is not a 5 GHz channel`, `5 GHz is not allowed for a hotspot in {country}` |
| `width5` | 0 | with 5 GHz only: 0 = 20, 20 or 40 | **ESP** `5 GHz width must be 20 or 40` |

**`radios`**, only inside a profile: `{ "wifi:<link id>": { "on": true, "channel": 0, "txPower": 0, "hidden": ..., "maxClients": ... } }`, the 2.4 GHz
access points of HaLow boards. `channel` 1-11, 0 = chosen by SegAP; `txPower` as above; `hidden` and `maxClients` (1-10) as the profile's when absent.
Checked in every profile. **ESP** `Profile {name}: '{x}' is not a HaLow board's radio`, `Profile {name}: channel of {x} must be 1-11, or 0 for automatic`,
`Profile {name}: ` + the texts of `txPower` and `maxClients`. An entry for a link that is gone has no effect.

In profiles that are not active only `ssid`, `id`, `name` and `radios` are checked; the rest is checked when one is selected.

## 3. `groups`: the networks

Up to 8 entries, any number of them switched on, at least one.

| Key | Default | Here | Refused with |
|---|---|---|---|
| (list) | | 1-8 | `Add at least one network`, `At most 8 networks` |
| `enabled` | true | at least one | `All networks are switched off - switch one on (Networks tab)` |
| `on` | `["radio0"]` | the radios and ports it is on, see below; `[]` = kept, on none (a warning) | see below |
| `ssid` | `""` | its own Wi-Fi name; `""` = the profile's. Two networks can't have one name on different radios | `{name}: ` + the `ssid` texts of section 2; **ESP** `{a} and {b} have the same Wi-Fi name on different radios: give one of them its own` |
| `id` | | `^[a-z0-9]{1,16}$`, unique, also among `usbLinks` | `{name}: bad internal id`, `Duplicate network id {id}` |
| `name` | | not empty | `{name}: Name is empty` |
| `password` | | 8-63 printable ASCII, no space at the ends, different per network | `{name}: Password must be at least 8 characters`, `... at most 63 characters`, `{name}: Use plain ASCII characters only`, `{name}: Password can't start or end with a space`, `{a} & {b} use the same password - each network needs its own` |
| `gateway`, `prefix` | 24 | private address, /16-/30 | `{name}: Prefix must be between /16 and /30`, `{name}: Gateway is not a valid IPv4 address`, `{name}: Gateway must be a private address (10.x, 172.16-31.x, 192.168.x)`, `{name}: Gateway can't be the network or broadcast address`, `{a} and {b} have overlapping subnets` |
| `dhcpStart`, `dhcpEnd` | | inside the subnet, gateway outside. The device gives out the first 100 addresses at most | `{name}: DHCP range is not valid`, `{name}: DHCP range must be inside {cidr}`, `{name}: DHCP start must be before DHCP end`, `{name}: DHCP range can't include the network or broadcast address`, `{name}: Gateway must be outside the DHCP range` |
| `leaseHours` | 12 | 1-168 | `{name}: Lease time must be 1-168 hours` |
| `dns1`, `dns2` | `1.1.1.1`, `""` | handed to the devices | `{name}: DNS 1 is not a valid IPv4 address`, `{name}: DNS 2 is not a valid IPv4 address` |
| `internet` | true | true: the internet and the networks behind the uplink. false: devices reach only this device and what `canReach` names | |
| `tailscale` | false | true: devices reach the tailnet, with this device's address, also those on boards and ports. False: `100.64.0.0/10` is blocked for them | |
| `devicesSeeEachOther` | true | false only on `eth`, `usbeth`, `usbport`, and on `radio0` when the radio can (0.3.1) | **ESP** `{name}: devices on {x} can always reach each other - switch "Devices see each other" on`, for `radio0` (D) |
| `canReach` | `[]` | ids of networks, and of `usbLinks`: the board and its subnet | `{name}: allowed to reach a network that no longer exists` |
| `exitNodeIp` | `""` | empty | **ESP** `{name}: this device can't use an exit node` |
| `shareSubnet` | false | true: the tailnet reaches the network | (D) `{name}: this firmware can't share networks with the tailnet: switch "Share with tailnet" off` (built without `CONFIG_ML_SUBNET_ROUTER`) |
| `uplink` | `"auto"` | `""`, `auto`, or a name of `esp32.uplinks`; `usb` = the first board that gives internet | **ESP** `{name}: '{x}' is not an uplink of this device`, `... : a network is on it`, `{name}: the USB link {l} is not an internet source` |
| `uplinkStrict` | false | true: without that uplink no internet | |

The rules for a network that is switched off are the same, except that `on` and everything from `devicesSeeEachOther` down are not checked for it.

### `on`: radios and ports

| Name | What | By |
|---|---|---|
| `radio0` | this device's own radio | the profile |
| `eth`, `usbeth`, `usbport` | Ethernet, a USB Ethernet adapter, the main USB-C port as a network adapter | `esp32` |
| `wifi:<link id>` | the 2.4 GHz access point of a HaLow board | `profiles[].radios` |
| `halow:<link id>` | its HaLow access point or mesh gateway | `usbLinks[].halow` |

- A port named here is a LAN, in `esp32.uplinks` a WAN, nowhere off. There is no other switch for it.
- **ESP** `{name}: '{x}' is not a radio or port of this device`, `{name}: {x} is named twice`, `{a} and {b} are both on {x}: one radio or port carries one
  network`, `{name}: {x} needs the USB link {l} to get its internet from this device`, `{name}: {x} is an uplink: take it out of the uplinks first`, `{name}: {x} is
  switched off: choose "Access point" or "Mesh gateway" for it, or take it out`, (D) `{name}: {l} can't be an access point: {board} has HaLow client only`. Here
  `{x}` is a word for the user: "this device's own radio", "Ethernet", "the USB Ethernet adapter", "the main USB port", "Wi-Fi of RC32 A", "HaLow of RC32 A".
- `radio0` with several networks (one name, a password each) needs a radio that can (0.3.1) and `security` `wpa2`: (D) `{a} and {b} are both on this device's own radio:
  it carries one network (several come with version 0.3.1)`, **ESP** `Several networks on the own radio need WPA2`.
- HaLowRouter's access point is WPA2 only: **ESP** `{name}: RC32 boards can do WPA2 only: set security to WPA2 + WPA3, or take {x} out`.
- A board's radio whose link is gone is left out with a warning, never refused.

**The subnets.** The order of `on` means nothing. The first one in the order `radio0`, `eth`, `usbeth`, `usbport`, then for each link `wifi:`, `halow:` has the network's own
`gateway`, `prefix` and DHCP range; it stays the first when it is only switched off in the profile. Every further one gets a `/26` of its own: gateway = its first address, DHCP
= the 10th to the 60th. Taken from the top downwards: of `addressing.block` when the server set one, else from `10.49.M.0/24`, `10.49.(M-1).0/24`, ... with M = 128 + (last MAC byte mod
127). Skipped: every network, link, network behind a board, fixed WAN address, and (for a new one) what an uplink has at the moment. A subnet stays with "network + radio" (NVS
`segap_plan`), also while the radio is out of use. It changes only when the document takes its place, when the server sets another block (once), or when an uplink in use has had the
same addresses for 30 s (`segap_plan_move`). When the block is full the rest comes from `10.49`; when an uplink has all of that, from `172.29.M.0/24` and down; when uplinks have both, the subnet stays where it is. They are reported in the telemetry, not in the document.

**Going on and off.** `network.enable` by the page or the console switches those networks off that hold a radio or port of the new one; the server's is refused then.

`staticLeases` `{mac, groupId, ip, label}`, at most 64 (**ESP** `At most 64 fixed IPs`), on the radio or port that has the network's own addresses: `Fixed IP: '{mac}' is not a MAC
address`, `Fixed IP for {mac}: its network no longer exists`, `Fixed IP for {mac}: '{ip}' is not valid`, `Fixed IP {ip} is outside {name} ({cidr})`, `Fixed IP {ip} is the gateway of {name}`,
`Fixed IP {ip} is used twice`, `Device {mac} has more than one fixed IP`, **ESP** `Fixed IP for {mac}: {name} is only on HaLow boards now, which can't give fixed IPs`.
`blockedMacs`: texts with a MAC each, at most 64; they are thrown out when they join. `Blocked device '{x}' is not a MAC address`,
**ESP** `At most 64 blocked devices`.
`profiles` (at most 8, **ESP** `At most 8 profiles`), `activeProfile`: `Profile {name}: no id`, `Duplicate profile id {id}`,
`Profile {name}: Give the profile a name`, `... At most 30 characters`, `... There is already a profile with that name`,
`Profile {name}: ` + the `ssid` texts. Selecting: `That profile no longer exists`.

## 4. `usbLinks`: HaLow boards

At most 4 (`At most 4 USB links`). `{l}` = the link's name, or its id.

| Key | Default | Here | Refused with |
|---|---|---|---|
| `id` | | as for groups | `{l}: bad internal id`, `{l}: internal id {id} is used twice` |
| `name` | = id | not empty | `{l}: Name is empty` |
| `serial` | | 12 upper-case hex digits, one link per board | `{l}: '{x}' is not an RC32 serial number (12 hex digits)`, `{l}: is the same RC32 as {other} - each RC32 has one USB link` |
| `mode` | `RC32_ROUTER` | `RC32_ROUTER`: the RC32 is the router. `PHONE_ROUTER`: this device is, see below | **ESP** `{l}: mode must be RC32_ROUTER or PHONE_ROUTER` |
| `enabled` | true | false: the board stays reachable on its console only, and carries no network | |
| `internetSource` | false | true: the link is the uplink `usb:<id>`, on any number of links. Without effect with `PHONE_ROUTER` | |
| `tailscale` | false | `PHONE_ROUTER` only: the board itself and `remoteSubnets` may reach the tailnet | **ESP** `{l}: devices behind the RC32 can only use this device's Tailscale while this device is its router` |
| `shareBoard` | false | with `PHONE_ROUTER`: the tailnet may reach the board's own address (its page and API) | as `shareSubnet` |
| `halow` | absent | what its HaLow side is for, see below. Absent or null: this device leaves the board's HaLow settings alone | |
| `remoteSubnets` | `[]` | `PHONE_ROUTER` only | **ESP** `{l}: networks behind the RC32 can only be routed while this device is its router` |
| `canReach` | `[]` | `PHONE_ROUTER` only | **ESP** `{l}: devices behind the RC32 can only be let into this device's networks while this device is its router` |

### `halow`

| Key | Default | Here | Refused with (**ESP**) |
|---|---|---|---|
| `mode` | | `off`; with `RC32_ROUTER` `sta`, `mesh_point`; with `PHONE_ROUTER` `ap`, `mesh_gw` | `{l}: HaLow mode must be off, ap, sta, mesh_gw or mesh_point`, `{l}: as a HaLow client (mesh point) the board gives internet to this device: change the direction first`, `{l}: as a HaLow access point (mesh gateway) the board gets its internet from this device: change the direction first`, `{a} and {b} are gateways of the same mesh: give them different mesh names`, `{a} and {b} are gateway and point of the same mesh: that is a loop, use another mesh name` |
| `ssid` | `""` | 1-32 bytes. With `ap`, `mesh_gw` `""` = the Wi-Fi name of the network on `halow:<id>` + `-HaLow` (cut so that the ending fits) | `{l}: HaLow name: ` + the `ssid` texts |
| `password` | `""` | 8-63; masked. With `ap`, `mesh_gw` `""` = the network's password, also when it changes later | `{l}: HaLow password: ` + the password texts, `{l}: HaLow password is missing: type it, or switch "open network" on` |
| `open` | false | true: without a password | |
| `region` | `""` | two capital letters; `""` = `esp32.halowRegion`, and when that is empty too, as the board has it | `{l}: HaLow region must be two capital letters` |
| `channel`, `bw` | 0 | 0 = chosen by SegAP; 1-255; 1, 2, 4, 8 MHz. What the region allows, the board decides | `{l}: HaLow channel must be 1-255, or 0 for automatic`, `{l}: HaLow width must be 1, 2, 4 or 8 MHz` |
| `txPower`, `maxStations` | 0 | 0 = as the board has it; 1-30 dBm; 1-8 | `{l}: HaLow power must be 1-30 dBm, or 0 to leave it`, `{l}: HaLow devices must be 1-8, or 0 to leave it` |
| `bases` | `[]` | `sta`: the access points it may join, at most 4 | `{l}: '{x}' is not a HaLow address (BSSID)`, `{l}: at most 4 HaLow addresses (BSSID)` |

`ap` or `mesh_gw` without a name or password of its own, and no network there (any more, or it is switched off): allowed, with a warning; the plan then says `off`. A network
can so be deleted or switched off by somebody who doesn't know the link.

### `PHONE_ROUTER`: the RC32 gets its internet from this device

| Key | Default | Here | Refused with |
|---|---|---|---|
| `gateway`, `prefix` | 24 | this device's own address on the link, private, /16-/30 | as for networks: `{l}: Gateway ...`, `{l}: Prefix ...`; `{l}: subnet {cidr} overlaps {other}`, `{l}: {cidr} is in a range RC32 boards use for their own networks (192.168.4, 110, 150 and 170-249) - pick another subnet` |
| `peerIp` | | the RC32's address, in the same subnet | `{l}: RC32 address is not a valid IPv4 address`, `... must be inside {cidr}`, `... can't be the phone's address (the gateway)`, `... can't be the network or broadcast address` |
| `dns1`, `dns2` | `1.1.1.1`, `8.8.8.8` | the RC32 is told to use them; `""` = none | `{l}: DNS 1 is not a valid IPv4 address`, `{l}: DNS 2 ...` |
| `internet` | true | the RC32 and what is behind it get the internet (and the networks behind the uplink), with this device's address there | |
| `canReach` | `[]` | ids of networks: devices behind the RC32 may open connections to theirs. The other way: `groups[].canReach` with the link's id | `{l}: allowed to reach a network that no longer exists`; another link: **ESP** `{l}: devices behind one RC32 can't reach another RC32 through this device` |
| `remoteSubnets` | `[]` | networks behind the RC32 that are reached through it, by the networks' devices and by `node.http`; at most 8 | `{l}: network behind the RC32 '{x}' is not a subnet (like 192.168.150.0/24)`, `... {x}: prefix must be between /16 and /30`, `... {x} must be private (...)`, `... {x}: use its network address ({cidr})`, `... {x} is listed twice`, `... {x} overlaps {other}`, `... overlaps the link's own subnet`; **ESP** `{l}: at most 8 networks behind an RC32` |

- Nothing gets to the RC32 from an uplink or the tailnet but answers. A network behind it also needs the RC32's help: with
  address translation on for that LAN (its default) it only lets answers out, not in.
- The link's subnet is in use elsewhere (an uplink got the same one): the link stays down and says so, until that ends.
- How `segap_usb` gets the boards there, and what happens when one refuses, is in `DESIGN.md`. The document is never changed because a board failed.

**A board without a link**: `segap_usb` adds one by itself (a change by `SEGAP_BY_BOARD`, after a trial that is running), once per serial.

## 5. `esp32`: this device

All texts of this section are **ESP**.

```json
"esp32": { "uplinks": ["usb:u1", "wifi"], "wifi": [ { "ssid": "Office", "password": "••••••" } ], "country": "US", "security": "wpa2",
           "halowRegion": "US", "usbPort": { "use": "boards" }, "gps": { "mode": "off" }, "storage": { "enabled": true } }
```

| Key | Default | Meaning, limits | Refused with |
|---|---|---|---|
| `uplinks` | `["usb","wifi","eth"]` | order of preference; one left out isn't used, one that the device doesn't have is no error. `wifi`, `eth`, `usbeth`, `usbport`, `usb:<link id>`, `usb` = every board that gives internet and isn't named, in the order of `usbLinks` | `Uplinks: '{x}' is not an uplink of this device`, `Uplinks: {x} is named twice`, `Uplinks: name at least one`, `Uplinks: the USB link {l} is not an internet source` |
| `uplinkFailbackS` | 60 | 0-3600 s until it goes back to an earlier one, 0 = never by itself | `Uplinks: the time before going back must be 0-3600 seconds` |
| `uplinkCheck` | `{}` | `{ "<uplink>": "internet" or "gateway" }`, default internet; gateway for networks that block ping | `Uplinks: the check for {x} must be internet or gateway` |
| `uplinkProbe` | `{}` | `hosts`: up to two public IPv4 addresses (1.1.1.1, 8.8.8.8); `everyS` 2-10 (5), `failN` 1-10 (3), `okN` 1-10 (2) | `Uplinks: '{x}' is not a public address`, `Uplinks: at most 2 addresses for the internet check`, `Uplinks: {key} must be {a}-{b}` |
| `wifi` | `[]` | networks to join, tried in this order; at most 8 | `At most 8 Wi-Fi networks to join` |
| `wifi[].ssid` | | 1-32 bytes, each once | `Wi-Fi to join: ` + the `ssid` texts of section 2, `Wi-Fi to join: {ssid} is named twice` |
| `wifi[].password` | | `""` = open network, else 8-63 printable ASCII; or 64 hex digits (a ready key) | `Wi-Fi {ssid}: ` + the password texts of section 3; mask without a stored one: `Wi-Fi {ssid}: type the password` |
| `hotspotFallback` | false | `radio0` only. false: the hotspot is always on. true: only while the device has been offline for 2 minutes, and until it has been online for 5 minutes with nobody on the hotspot | |
| `security` | `"wpa2"` | the hotspot's: `"wpa2"`, `"wpa2wpa3"` (both) or `"wpa3"` (older devices can't join) | `Hotspot security must be wpa2, wpa2wpa3 or wpa3` |
| `country` | `""` | two capital letters; `""` = channels 1-11 and 36-48, then as the joined network says | `Country must be two capital letters, like DE` |
| `halowRegion` | `""` | two capital letters; for all boards whose link names none | `HaLow region must be two capital letters` |
| `eth.module` | absent | absent = the PHY on the device's own board, if it has one; `none`, `auto`, `w5500`, `w6100`, `ch390`, `dm9051`, `ksz8851snl`, `rmii` | `Ethernet: '{x}' is not a module this device knows` |
| `eth.pins` | `{}` | `sclk`, `mosi`, `miso`, `cs`, `int`, `rst`; absent = the device's own set; `int`, `rst` -1 = not wired | `Ethernet: GPIO{g} can't be used: {why}`, `Ethernet: the module needs a pin for {x}`, `GPIO{g} is used by {a} and {b}` |
| `eth.address`, `usbeth.address`, `usbPort.address` | null | null = DHCP; `{ip, prefix, gateway, dns1, dns2}`, /8-/30. Counts, and is checked, only as WAN | `{p}: Prefix must be between /8 and /30`, `{p}: IP address is not a valid IPv4 address`, `{p}: IP address can't be the network or broadcast address`, `{p}: Gateway is not a valid IPv4 address`, `{p}: Gateway must be inside {cidr}`, `{p}: Gateway can't be this device's own address`, `{p}: DNS 1 ...`, `{p}: subnet {cidr} overlaps {name}`; `{p}` = "Ethernet", "USB Ethernet", "USB port" |
| `usbeth.mac` | `""` | `""` = the first adapter found | `USB Ethernet: '{x}' is not a MAC address` |
| `usbPort.use` | `"console"` | the job of the main USB-C port: `console`, `boards` (one more HaLow board), `network`. Another job needs a restart (section 7) | `USB port: use must be console, boards or network`, (D) `USB port: this device's connector can't do that`, `USB port: {name} needs it as a network port`, `USB port: the uplinks need it as a network port` |
| `usbPort.offerGateway` | true | false: a computer on the LAN keeps its own internet | |
| `gps.mode` | `"off"` | the receiver on this device's own pins: `off`, `auto`, `uart` | `GPS: mode must be off, auto or uart` |
| `gps.rx`, `.tx`, `.baud` | -1, -1, 0 | `uart` needs `rx`; baud 0 = found, else 4800 to 921600 | `GPS: choose the pin that the receiver's TX line is on (rx)`, `GPS: GPIO{g} can't be used: {why}`, `GPS: {b} is not a bit rate a receiver uses` |
| `gps.setClock`, `.useBoards`, `.giveBoards` | true | these and the rest count also with `off`: positions of boards need no receiver here | |
| `gps.share` | true | false: no live position leaves the device, the boards' neither | |
| `gps.precisionM` | 0 | 0, 100, 1000 | `GPS: precision must be 0, 100 or 1000 m` |
| `gps.prefer` | `"gps"` | `fixed` = the set `location` always counts | `GPS: prefer must be gps or fixed` |
| `storage.enabled`, `.track` | false | the SD card; a track of the positions on it | |
| `storage.logs`, `.reports`, `.traffic`, `.backups` | true | | |
| `storage.logDays` | 30 | 1-365 | `SD card: days must be 1-365` |
| `mqtt.enabled` | false | connect to an MQTT broker ([segap_mqtt/MQTT.md](../segap_mqtt/MQTT.md)) | `MQTT: type the broker's name or address` (without `host`) |
| `mqtt.host` | `""` | name or address, at most 64 of `A-Z a-z 0-9 . - _`; a machine of the tailnet by its name works too (looked up among the peers first) | `MQTT: the broker's name is longer than 64 characters`, `MQTT: '{x}' is not a name or an address` |
| `mqtt.port`, `.tls` | 0, false | 0 = 1883, with TLS 8883; TLS checks the certificate against ESP-IDF's bundle | `MQTT: port must be 0-65535` |
| `mqtt.username`, `.password`, `.clientId` | `""` | at most 64 characters each; the password is masked (section 1, 10); client id `""` = the device's name | `MQTT: the user name is longer than 64 characters`, `MQTT: the password is longer than 64 characters`, `MQTT: type the password`, `MQTT: the client id is longer than 64 characters` |
| `mqtt.topic` | `"segap"` | base topic: 1-64 letters, digits, `- _ /`, not at the ends | `MQTT: the topic must be 1-64 letters, digits, - _ or /, and can't begin or end with /` |
| `mqtt.discovery`, `.discoveryPrefix` | true, `"homeassistant"` | Home Assistant's discovery; the prefix 1-32, as the topic | `MQTT: the discovery prefix must be 1-32 letters, digits, - _ or /, and can't begin or end with /` |
| `mqtt.location` | false | the position for a device tracker, only while `gps.share`, as coarse as `gps.precisionM` | a warning while `gps.share` is off |
| `mqtt.commands` | false | the firmware's command topics below `<topic>/<device>/` are subscribed (`segap_mqtt_subscribe`); whoever may write to the broker can then act on the device | |
| `rtl433.mqtt.events`, `.undecoded`, `.discovery` | true, false, true | the messages of the example project [rtl433_p4_4ch](https://github.com/oshri-almog/rtl433_p4_4ch), its undecoded signals, Home Assistant entities for its sensors. In the framework for it (USING.md, known limits); kept and checked also by a firmware without it | |
| `rtl433.mqtt.minSeen` | 2 | 1-10: heard this often within 30 minutes before a sensor gets entities | `MQTT: minSeen must be 1-10` |
| `rtl433.mqtt.maxDevices` | 50 | 1-200 sensors with entities; the one heard longest ago gives way | `MQTT: maxDevices must be 1-200` |
| `update.auto` | `"off"` | who installs new releases by itself: `off`, `github` (this device), `server` (the management server) | `Updates: auto must be off, github or server`, (D) `Updates: this firmware has no releases to install by itself` (`github` on a firmware without a release source) |
| `update.checkH` | 24 | 1-168: how often the device looks at GitHub | `Updates: checkH must be 1-168 hours` |
| `update.window` | null | `{ "from": "HH:MM", "to": "HH:MM" }`: when an automatic install may start, the device's local time, over midnight too; `to` is outside. null = any time | `Updates: the window needs from and to as times like 02:00`, `Updates: the window's from and to can't be the same` |
| `update.pre` | false | pre-releases count too | |

## 6. Kept, without effect

- For phones and other routers: `iface`, `wifiMode`, `engineMode`, `bssid`, `macMode`, `strictIsolation`, without 5 GHz `channel5` and `width5`,
  `groups[].exitNodeName`, `usbLinks[].otherAppsMayReach`, and with `RC32_ROUTER` `usbLinks[].gateway`, `prefix`, `peerIp`, `dns1`,
  `dns2`, `internet` (their types are checked).
- `location`: `{lat, lon}` or null, sent in the telemetry: `Location must be {lat, lon} in degrees, or null`.
- `tailscaleStorage`: empty, else **ESP** `Tailscale storage: this device uses its own flash - leave it empty`.
- `addressing` (the server's address plan): kept. The server gives the networks their addresses itself; `block` is where the device looks for the subnets of further
  radios (section 3).
- `acl` (the server's access policy): kept and **not enforced**; the device doesn't announce the capability, and while `acl` has
  rules `segap_warnings()` holds `This board doesn't enforce the access policy`.

## 7. Requests that change it, trials and steps

- `profile.select`, `network.enable` = `segap_cfg_select_profile`, `segap_cfg_enable_network`. Texts: `That profile no longer
  exists`, `That network no longer exists`, `At least one network has to stay on`, and the ones above.
- `config.put` with a `baseRev` that isn't the current one: conflict, with `details: {config, rev}`.

**What a change touches** (`SEGAP_CFG_...`; only what is in force counts: a default written out, another order of `on`, a network or profile that is off is `OTHER`, disturbs nobody
and goes on no trial; so is `update`, which changes nothing on the air or the wires):

| Flag | Keys | Steps it opens |
|---|---|---|
| `HOTSPOT` | the active profile's settings, `groups` that are on, `staticLeases`, `blockedMacs`, `hotspotFallback`, `security` | NET, BOARDS, TAILNET |
| `UPLINKS` | `uplinks...`, `wifi` with passwords, `country` | NET |
| `USB` | `usbLinks` with HaLow passwords, `radios` of the active profile, `halowRegion` | NET, BOARDS, TAILNET |
| `PORTS` | `eth`, `usbeth`, `usbPort` | NET |
| `GPS`, `STORAGE` | | none |
| `MQTT` | `mqtt`, `rtl433.mqtt`, the broker's password | none |

- A board's Wi-Fi follows its network, so a change of a network comes with `HOTSPOT` alone: `segap_usb` looks at the plan for both flags.
- **Trial.** A change with any flag but `OTHER`: by the server 120 s, until `segap_cfg_confirm()`; by the page (`SEGAP_BY_PAGE_TRIAL`) 300 s, until `segap_cfg_keep()`. Then, by
  `segap_cfg_undo()` or after an unplanned restart the document before it comes back. More changes by the same side keep the way back and begin the time again. During one side's trial the other
  side and the device itself get `busy` (`ESP_ERR_INVALID_STATE`). The console ends any trial and keeps what is there. The page without a trial (`SEGAP_BY_PAGE`) works as in 0.2.
- **Steps.** A component that said `segap_cfg_follower()` gets its step opened with every new plan whose flags say so, before the event, and closes it with the plan's number. While one is open the
  time stands still and nothing confirms. 15 minutes after the change it is over in any case.
- **Another job for the main USB port** opens RESTART. 3 s after the other steps are closed the store restarts the device; the trial survives this one start (flag bit 1, cleared first thing), all steps
  open once more with an event, and `segap_usbport` closes RESTART or says why not: then the document before it comes back, with a restart of its own if the port needs one. By the console or the page
  without a trial the change is on trial too (`segap_cfg_trial_by()` says `SEGAP_BY_CONSOLE`), only that the port alone decides. 0.2.1 reads bit 0 only and goes back. In safe mode the job changes at the next
  normal start.
- **The same document, another plan** (`segap_plan_move`, a radio that turns out to be another one): a new number, flags `HOTSPOT | USB`, no trial.
- `core_warn_config()` gives the warnings: networks on no radio, (D) texts, and `The last change of the settings was taken back: {why}` until the next change.

## 8. A new device

```json
{ "activeProfile": "p1", "bands": ["2g"], "blockedMacs": [], "channel": 6,
  "esp32": { "country": "", "hotspotFallback": false, "uplinks": ["usb", "wifi", "eth"], "wifi": [] },
  "groups": [ { "canReach": [], "devicesSeeEachOther": true, "dhcpEnd": "192.168.4.199", "dhcpStart": "192.168.4.100",
    "dns1": "1.1.1.1", "dns2": "8.8.8.8", "enabled": true, "exitNodeIp": "", "exitNodeName": "", "gateway": "192.168.4.1",
    "id": "g1", "internet": true, "leaseHours": 12, "name": "Home", "password": "<12 random letters and digits>", "prefix": 24,
    "shareSubnet": false, "tailscale": false } ],
  "hidden": false, "maxClients": 10,
  "profiles": [ { "bands": ["2g"], "channel": 6, "hidden": false, "id": "p1", "maxClients": 10, "name": "Default", "ssid": "SegAP-0001" } ],
  "ssid": "SegAP-0001", "staticLeases": [], "usbLinks": [] }
```

`ssid`: `segap_config_t.hotspot_name`, else `SegAP-` and the MAC's last 4 hex digits. The password uses no characters that look
alike (0 O 1 l I) and is printed on the USB console, which is the one place where it is shown.

## 9. Other versions

- **A document of 0.2** is valid and means the same: no `on` = `["radio0"]`; `usb` = every board that gives internet; no `halow` = the board's HaLow is left alone. Nothing is converted or written at the
  first start. HaLow passwords that 0.2.0 left in the text move into the private part when it is loaded.
- **Loading never refuses anything.** What is wrong or can't be done is left out of the plan and logged: the first network that wants a radio has it, a Wi-Fi network without its password isn't joined.
- **A device that went back from a newer version** stays manageable by the rule (D) of section 1. `segap_cfg_newer()` says that the document in force has such a point.
- **Back to 0.2.1:** it runs the first network that is switched on and the first internet source, takes `usb:<id>` as `usb`, and carries everything else along.
- Safe mode 2 (DESIGN.md) runs with the document before the last change, in memory only. Changes are made to the last one, which the server and the
  page go on seeing; they are stored without a trial and count after safe mode. `SEGAP_BY_BOARD` changes nothing meanwhile.
