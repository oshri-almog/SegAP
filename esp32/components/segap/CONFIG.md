# The configuration document

One JSON object: the management server's router format, plus the top-level key `esp32`. The server's editor, its config sets
and its history work on it unchanged. `config_rules.c` checks it; the texts below are what the user reads, word for word
(`{x}` = a value). Texts without a mark are the router's own (`segap-lite/src/sg/config.lua`); **ESP** marks this board's.

## 1. Rules for the whole document

- **Refused, never dropped.** What the board can't do is a problem text and nothing is saved. What has no meaning here is kept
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
  5. A `PHONE_ROUTER` link with neither `gateway` nor `peerIp` gets the first free `10.48.k.0/24`: `gateway` .1, `peerIp` .2,
     `prefix` 24. Free: no network, other link or network behind an RC32 of this document overlaps it.
  6. Profiles: none = one is made (`p1`, "Default"); `activeProfile` names none = the first; the active one gets a copy of the
     top-level settings (section 2).
- Stored text: compact JSON, keys sorted in every object, UTF-8, no line end. Its SHA-256 (hex, lower case) is the revision.
  Order of keys is therefore no change, and a put with the same content writes nothing and answers the same revision.
- On flash: two files, each with the text, the private part (Wi-Fi passwords by SSID, and since 0.2.1 whatever else a later version keeps
  there: section 9), a counter, a "trial" mark and a CRC over all of it. The newest good one counts. A new password alone changes no revision, but it is written, goes on trial and is
  reported (`SEGAP_CFG_UPLINKS`).

**Why the Wi-Fi passwords are masked.** The server encrypts and masks only `groups[].password`
(`SEGAP_SECRET_PATHS`, `api/src/crypto.ts`). Every other key lies in its database, its history and its web page in clear text.
`groups[].password` must go to the server in clear text (it edits and encrypts it).

## 2. Hotspot settings (top level and each entry of `profiles`)

| Key | Default | Here | Refused with |
|---|---|---|---|
| `ssid` | `""` | 1-32 bytes | `Network name is empty`, `Network name is longer than 32 bytes`, `Network name can't contain control characters`; **ESP** `The hotspot can't have the name of a Wi-Fi network the board joins ({ssid})` |
| `channel` | 6 | 1-13; 0 = automatic (1, 6 or 11). With a Wi-Fi uplink its channel is used | `Channel must be 1-13`; **ESP** 12 and 13 without `esp32.country`, or with US or CA: `Channel {n} needs a country that allows it (esp32.country)` |
| `hidden` | false | yes | |
| `maxClients` | 10 | 1-10 | `Max devices must be 1-10` |
| `txPower` | 0 | 0 (full), 17, 14, 11, 8, 5 dBm; counts for the Wi-Fi uplink too | `Transmit power {n} dBm isn't one of the choices` |
| `bandwidth40` | false | yes | |
| `keepWidth24` | false | true = 20 MHz, `bandwidth40` isn't used | |
| `band5` | false | false | **ESP** `This board has 2.4 GHz only` |
| `bands` | `["2g"]` | `["2g"]` | `Bands must be "2g", "5g" or both`; with 5g **ESP** `This board has 2.4 GHz only` |

In profiles that are not active only `ssid`, `id` and `name` are checked; the rest is checked when one is selected.

## 3. `groups`: the network

Up to 8 entries, exactly one of them switched on.

| Key | Default | Here | Refused with |
|---|---|---|---|
| (list) | | 1-8 | `Add at least one network`, `At most 8 networks` |
| `enabled` | true | exactly one | `All networks are switched off - switch one on (Networks tab)`; **ESP** `This board has one Wi-Fi network: only one can be switched on (Networks tab)` |
| `id` | | `^[a-z0-9]{1,16}$`, unique, also among `usbLinks` | `{name}: bad internal id`, `Duplicate network id {id}` |
| `name` | | not empty | `{name}: Name is empty` |
| `password` | | 8-63 printable ASCII, no space at the ends, different per network | `{name}: Password must be at least 8 characters`, `... at most 63 characters`, `{name}: Use plain ASCII characters only`, `{name}: Password can't start or end with a space`, `{a} & {b} use the same password - each network needs its own` |
| `gateway`, `prefix` | 24 | private address, /16-/30 | `{name}: Prefix must be between /16 and /30`, `{name}: Gateway is not a valid IPv4 address`, `{name}: Gateway must be a private address (10.x, 172.16-31.x, 192.168.x)`, `{name}: Gateway can't be the network or broadcast address`, `{a} and {b} have overlapping subnets` |
| `dhcpStart`, `dhcpEnd` | | inside the subnet, gateway outside. The board gives out the first 100 addresses at most (10 devices fit) | `{name}: DHCP range is not valid`, `{name}: DHCP range must be inside {cidr}`, `{name}: DHCP start must be before DHCP end`, `{name}: DHCP range can't include the network or broadcast address`, `{name}: Gateway must be outside the DHCP range` |
| `leaseHours` | 12 | 1-168 | `{name}: Lease time must be 1-168 hours` |
| `dns1`, `dns2` | `1.1.1.1`, `""` | handed to the devices | `{name}: DNS 1 is not a valid IPv4 address`, `{name}: DNS 2 is not a valid IPv4 address` |
| `internet` | true | true: the internet and the networks behind the uplink. false: devices reach only the board | |
| `tailscale` | false | true: devices reach the tailnet, with the board's address. False: `100.64.0.0/10` is blocked for them | |
| `devicesSeeEachOther` | true | true | **ESP** `{name}: devices on this board's hotspot can always reach each other - switch "Devices see each other" on` |
| `canReach` | `[]` | ids of `usbLinks`: the board and its subnet | `{name}: allowed to reach a network that no longer exists`; another network's id: **ESP** `{name}: this board has only one network at a time` |
| `exitNodeIp` | `""` | empty | **ESP** `{name}: this board can't use an exit node` |
| `shareSubnet` | false | false | **ESP** `{name}: this board can't share its network on Tailscale` |
| `uplink` | `"auto"` | `""` or `"auto"` | **ESP** `{name}: this board has one uplink for everything - set the uplink to auto` |

The rules for a network that is switched off are the same, except that the last five rows are not checked for it.

`staticLeases`: `[]`; entries: **ESP** `Fixed IP for {mac}: this board can't give fixed IPs`.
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
| `mode` | `RC32_ROUTER` | `RC32_ROUTER`: the RC32 is the router. `PHONE_ROUTER`: this board is, see below | **ESP** `{l}: mode must be RC32_ROUTER or PHONE_ROUTER` |
| `enabled` | true | false: the board stays reachable on its console only | |
| `internetSource` | false | true: the link is the uplink `usb`. Without effect with `PHONE_ROUTER` | more than one: **ESP** `{l}: only one RC32 can be the internet source` |
| `tailscale` | false | false | **ESP** `{l}: devices behind the RC32 can't use this board's Tailscale` |
| `remoteSubnets` | `[]` | `PHONE_ROUTER` only | **ESP** `{l}: networks behind the RC32 can only be routed while this board is its router` |
| `canReach` | `[]` | `PHONE_ROUTER` only | **ESP** `{l}: devices behind the RC32 can only be let into this board's network while this board is its router` |

### `PHONE_ROUTER`: the RC32 gets its internet from this board

| Key | Default | Here | Refused with |
|---|---|---|---|
| `gateway`, `prefix` | 24 | this board's own address on the link, private, /16-/30 | as for networks: `{l}: Gateway ...`, `{l}: Prefix ...`; `{l}: subnet {cidr} overlaps {other}`, `{l}: {cidr} is in a range RC32 boards use for their own networks (192.168.4, 110, 150 and 170-249) - pick another subnet` |
| `peerIp` | | the RC32's address, in the same subnet | `{l}: RC32 address is not a valid IPv4 address`, `... must be inside {cidr}`, `... can't be the phone's address (the gateway)`, `... can't be the network or broadcast address` |
| `dns1`, `dns2` | `1.1.1.1`, `8.8.8.8` | the RC32 is told to use them; `""` = none | `{l}: DNS 1 is not a valid IPv4 address`, `{l}: DNS 2 ...` |
| `internet` | true | the RC32 and what is behind it get the internet (and the networks behind the uplink), with this board's address there | |
| `canReach` | `[]` | ids of networks: devices behind the RC32 may open connections to the hotspot's. The other way: `groups[].canReach` with the link's id | `{l}: allowed to reach a network that no longer exists`; another link: **ESP** `{l}: devices behind one RC32 can't reach another RC32 through this board` |
| `remoteSubnets` | `[]` | networks behind the RC32 that are reached through it, by the hotspot's devices and by `node.http`; at most 8 | `{l}: network behind the RC32 '{x}' is not a subnet (like 192.168.150.0/24)`, `... {x}: prefix must be between /16 and /30`, `... {x} must be private (...)`, `... {x}: use its network address ({cidr})`, `... {x} is listed twice`, `... {x} overlaps {other}`, `... overlaps the link's own subnet`; **ESP** `{l}: at most 8 networks behind an RC32` |

- Nothing gets to the RC32 from an uplink or the tailnet but answers. A network behind it also needs the RC32's help: with
  address translation on for that LAN (its default) it only lets answers out, not in.
- `segap_usb` changes the RC32 itself, over its console: `usb.mode` `wan` with fixed addresses, and back. It looks once after each
  start of the RC32 whether the settings are right, and sends them at most twice. The RC32 restarts, about 15 s.
- **When it doesn't work** (its firmware has no such mode, it refuses, it isn't back as a client 45 s after its network came up),
  the RC32 is made the router again and `mode` becomes `RC32_ROUTER` (a change by `SEGAP_BY_BOARD`, after a trial that is
  running); `internetSource` becomes true when it was before the change and no other link has it now. The reason stays in the board's error text. After a restart of this board in the middle of that, a board that has the settings but
  doesn't answer only shows an error. In flashing or safe mode nothing is changed; it is tried again every 30 s.
- The link's subnet is in use elsewhere (an uplink got the same one): the link stays down and says so, until that ends.

**A board without a link**: `segap_usb` adds one by itself (`{id: "u<n>", name: "RC32 <last 4>", serial, mode: "RC32_ROUTER",
enabled: true, internetSource: <no other link has it>, canReach: [], remoteSubnets: []}`, a change by `SEGAP_BY_BOARD`), once
per serial: it remembers the serial in NVS, so a link that the user deletes stays deleted.

## 5. `esp32`: this board

```json
"esp32": { "uplinks": ["usb", "wifi", "eth"], "wifi": [ { "ssid": "Office", "password": "••••••" } ],
           "hotspotFallback": false, "country": "", "security": "wpa2" }
```

| Key | Default | Meaning, limits | Refused with |
|---|---|---|---|
| `uplinks` | `["usb","wifi","eth"]` | order of preference; one left out isn't used. One the board doesn't have is no error | `Uplinks: '{x}' is not one of usb, wifi, eth`, `Uplinks: {x} is named twice`, `Uplinks: name at least one of usb, wifi, eth` |
| `wifi` | `[]` | networks to join, tried in this order; at most 8 | `At most 8 Wi-Fi networks to join` |
| `wifi[].ssid` | | 1-32 bytes, each once | `Wi-Fi to join: ` + the `ssid` texts of section 2, `Wi-Fi to join: {ssid} is named twice` |
| `wifi[].password` | | `""` = open network, else 8-63 printable ASCII; or 64 hex digits (a ready key) | `Wi-Fi {ssid}: ` + the password texts of section 3; mask without a stored one: `Wi-Fi {ssid}: type the password` |
| `hotspotFallback` | false | false: the hotspot is always on. true: only while the board has been offline for 2 minutes, and until it has been online for 5 minutes with nobody on the hotspot | |
| `security` | `"wpa2"` | the hotspot's: `"wpa2"`, `"wpa2wpa3"` (both) or `"wpa3"` (older devices can't join) | `Hotspot security must be wpa2, wpa2wpa3 or wpa3` |
| `country` | `""` | two capital letters; `""` = channels 1-11, then as the joined network says | `Country must be two capital letters, like DE` |

All texts of this section are **ESP**.

## 6. Kept, without effect

- For phones and other routers: `iface`, `wifiMode`, `engineMode`, `bssid`, `macMode`, `strictIsolation`, `channel5`, `width5`,
  `groups[].exitNodeName`, `groups[].uplinkStrict`, `usbLinks[].otherAppsMayReach`, and with `RC32_ROUTER` `usbLinks[].gateway`, `prefix`, `peerIp`, `dns1`,
  `dns2`, `internet` (their types are checked).
- `location`: `{lat, lon}` or null, sent in the telemetry: `Location must be {lat, lon} in degrees, or null`.
- `tailscaleStorage`: empty, else **ESP** `Tailscale storage: this board uses its own flash - leave it empty`.
- `addressing` (the server's address plan): kept. The server gives the networks their addresses itself; the board has no way to
  create a network, so it never has to choose one from the block.
- `acl` (the server's access policy): kept and **not enforced**; the board doesn't announce the capability, and while `acl` has
  rules `segap_warnings()` holds `This board doesn't enforce the access policy`.

## 7. Requests that change it

- `profile.select`, `network.enable` = `segap_cfg_select_profile`, `segap_cfg_enable_network`. Texts: `That profile no longer
  exists`, `That network no longer exists`, `At least one network has to stay on`, and the ones above.
- Switching a network on by `network.enable`: from the server it is refused while another one is on (`This board has one Wi-Fi
  network: ...`); the setup page and the console switch the other one off with it.
- `config.put` with a `baseRev` that isn't the current one: conflict, with `details: {config, rev}`.
- Commit-confirm: `segap/config.h`. Only what is in force counts as a change of the hotspot, the uplinks or USB: a default written
  out, or a network that is switched off, is `SEGAP_CFG_OTHER`, disturbs nobody and goes on no trial.

## 8. A new board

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

## 9. A document that a newer version wrote

A board can go back from 0.3 to this version, for ten minutes or for good, and must stay manageable with the document it finds.

- **Loading never refuses anything.** What runs: the first network that is switched on, `usb:<id>` in `esp32.uplinks` as `usb`, the first
  `internetSource` whose board is plugged in. Keys this version doesn't know stay where they are.
- **Wrong, and not in this version, are two lists** (`cfg_rules_check`). Wrong is refused as ever. The refusals marked here only say "this
  firmware can't", and refuse a change only while the document in force has none of them; else a newer version wrote it
  (`segap_cfg_newer()`), and they become lines in the log: several networks switched on, `shareSubnet`, `groups[].uplink` and
  `esp32.uplinks` with a name of 0.3 (`usb:<id>` or `usb.<id>` of an existing link, `usbeth`, `usbport`), `canReach` to another network,
  `devicesSeeEachOther` false, `staticLeases`, a link's `tailscale`, several `internetSource`, 5 GHz.
- **The private part** is carried along: an entry whose name is longer than 32 bytes can't be a Wi-Fi network's. `usbLinks[].halow.password`
  is taken out of the document and masked like `esp32.wifi[].password`; its name there is `usbLinks[].halow.password of link ` + the
  link's id. It goes when the link, or the password in it, goes.
- **HaLow boards are left as the newer version set them up:** no automatic "the board is the router again", no new link for a board without
  one, and a board that is this device's client already gets no other settings.
- `network.enable` leaves the other networks on.
- Safe mode 2 (DESIGN.md) runs with the document before the last change, in memory only. Changes are made to the last one, which the server and the
  page go on seeing; they are stored without a trial and count after safe mode. `SEGAP_BY_BOARD` changes nothing meanwhile.
