# SegAP agent protocol, version 1

How the SegAP app (the agent) talks to the management server. The zod schemas in
`server/shared/src/protocol.ts` are the source of truth for the server; this file is the reference for the
app. Times are epoch milliseconds. Unknown keys must be ignored on both sides (the format grows).

SegAP routers (segapd on OpenWrt) speak the same protocol with a few optional additions: see
[Routers](#routers-segapd-on-openwrt). Everything below applies to them too unless that section says otherwise.

## Enrollment

`POST /agent/v1/enroll` (JSON)

```json
{ "code": "K7Q2-M9XD-4H", "device": { "name": "Field S10", "model": "SM-G973F", "android": "12",
  "appVersion": "1.5", "appCode": 6, "root": true } }
```

- `code`: as shown in the UI; the server ignores case, spaces and dashes.
- `device.root`: left out while the app has not checked root yet (also in `hello`).
- `device.platform` (`"android"` | `"openwrt"`, default android), `device.os` (≤ 120 characters), `device.arch`
  (≤ 40): routers only (see Routers). Another platform value is a `400`.
- `200` → `{ "deviceId": "<uuid>", "token": "<base64url, 43 chars>", "serverName": "SegAP management" }`
  (`Cache-Control: no-store`)
- `400` invalid body, `403` unknown/used/expired code (one answer for all three), `429` too many attempts.
- `needsTailnet` (optional, routers only): see [Routers without Tailscale](#routers-without-tailscale-public-enrollment).

The app stores `serverUrl`, `deviceId` and `token`. Enrolling again replaces them.

**Enrollment link** (QR code): `segap://mgmt/enroll?u=<server URL>&c=<code>`, plus `&p=<public enrollment URL>`
while public enrollment is on (below). All three values are URL-encoded. The app uses `u` and `c` as before.

## Connection

`GET /agent/v1/ws` upgraded to a WebSocket, header `Authorization: Bearer <token>`.
- `401` before the upgrade: unknown or revoked token → the app stops and shows "This phone was removed from
  the management server" until enrolled again.
- Text frames, one JSON object each. permessage-deflate is offered by the server.
- The server sends a WebSocket ping every 30 s. The app treats 90 s without any frame as a dead connection.
- Reconnect with exponential backoff: 2 s, doubling, at most 5 min, with ±20 % jitter; reset after a
  connection that stayed up 60 s.
- One connection per device: a new one closes the older one (close code 4000 "replaced").
- Close code 4001 "revoked": stop reconnecting.
- Close code 4004 "settings changed": the server asks the phone to reconnect so that the new `welcome`
  carries the changed telemetry settings. The app handles it like any other close: it reconnects after its
  usual backoff delay (about 2 s, ±20 %, after a connection that had been up 60 s or more; longer after a
  shorter one) and shows "The server closed the connection: settings changed" meanwhile.
- A request with an `Origin` header (a browser) is refused with `403` unless it is the server's own origin.

## Messages

Every message has `"t"` (type).

### agent → server: `hello` (first message, within 10 s)

```json
{ "t": "hello", "proto": 1, "time": 1765300000000,
  "app": { "version": "1.5", "code": 6 },
  "device": { "model": "SM-G973F", "android": "12", "root": true, "name": "Field S10" },
  "caps": ["config", "hotspot", "rc32", "node.http", "node.sign", "usb.pair", "diag.ping", "logs", "location", "watch"],
  "configRev": "9f2c…" }
```

`caps` may also hold `"node.sign"` (node.http passes HaLowRouter's `X-HLR-Auth` through and returns the `X-HLR-*`
answer headers: see [node.http](#nodehttp-relay-an-http-call-to-a-halowrouter-board)), `"usb.pair"` (the
[`usb.pair`](#usbpair-prepare-a-board-for-management-over-its-usb-console) op), `"node.tunnel"` (node.http through a
HaLowRouter unit's tunnel: see [Tunnels](#tunnels-cap-nodetunnel)), `"node.confirm"` (the agent holds confirms the
server signed in advance: see [Pre-signed confirms](#pre-signed-confirms-cap-nodeconfirm)) and `"node.blob"` (firmware
images handed to the agent in pieces: see [Firmware images from the server](#firmware-images-from-the-server-cap-nodeblob)). `"radio.auto24"`: the configuration's 2.4 GHz `channel` may be 0
(automatic) and `keepWidth24: true` (the radio's own 2.4 GHz width; `bandwidth40` is then not used). A device without it
refuses channel 0, so a configuration set leaves it the channel it has.
A Linux board adds `"linux"`, `linuxUsers` and, while it takes passwords, `"linux.passwd"`: see
[Passwords on a Linux board](#passwords-on-a-linux-board-cap-linuxpasswd).

`configRev`: lowercase hex SHA-256 of the app's `config.json` text as `ConfigStore.toJson(config).toString()`
(no indentation). The server compares it with its latest revision and fetches the config when they differ. It
never shows this hash to users (it covers the passwords): the web UI sees an HMAC of it.

### server → agent: `welcome`

```json
{ "t": "welcome", "deviceId": "…", "name": "Field S10", "time": 1765300000123,
  "telemetry": { "intervalS": 60, "watchIntervalS": 5, "location": true },
  "server": { "version": "0.1.0", "features": ["login.ask", "segments", "esp32.v03", "updates"] } }
```

`server` (absent on older servers): `features` names what an agent may count on. `login.ask`: the server answers
`rc32.login.wanted` (see [Logins of boards](#logins-of-boards)). `segments`: it counts the subnets of `router.segments` to
their network (access policy, address plan). `esp32.v03`: it knows the configuration of [ESP32 devices](#esp32-devices-03). `updates`: it
answers `updates.look` and hands out firmware ([ESP32 devices, 0.4](#esp32-devices-04-updates-and-sensors)).

`telemetry.location`: whether the server wants the phone's position (the app sends it only if the user
also allowed it in the app). `telemetry.intervalS` (10-3600, set in the server's Settings): how often to send
`tel`. The server counts a phone's report of a unit for 3 intervals, at least 3 minutes: the unit is online, and
the phone reaches it, that long (API.md, Nodes).

### agent → server: `tel` (telemetry)

Sent right after `welcome`, then every `intervalS` (every `watchIntervalS` while watched).

```json
{ "t": "tel", "time": 1765300060000, "seq": 42, "watch": false,
  "phone": {
    "configRev": "9f2c…",
    "engine": { "state": "RUNNING", "backend": "ROOT", "profileId": "p1", "ssid": "WH", "channel": 1,
                "frequencyMhz": 0, "iface": "wlan1", "upstream": "wlan0", "reason": "" },
    "clients": [ { "mac": "AA:BB:CC:DD:EE:FF", "groupId": "g1", "ip": "192.168.44.23", "hostname": "laptop",
                   "rssi": -52, "linkDownKbps": 72200, "linkUpKbps": 65000, "uploadBytes": 1200,
                   "downloadBytes": 54000, "uploadRate": 10, "downloadRate": 2000,
                   "connectedSince": 1765299000000 } ],
    "battery": { "pct": 87, "charging": true, "tempC": 31.2 },
    "location": { "lat": 32.1, "lon": 34.8, "accM": 12, "altM": 40, "time": 1765300055000 }
  },
  "rc32": [ {
    "linkId": "u1", "serial": "0E5EA100DD60", "name": "RC32 DD60", "mode": "PHONE_ROUTER",
    "iface": "usb0", "ip": "10.48.2.2", "up": true, "error": null,
    "statusAt": 1765300058000, "status": { "…": "raw GET /api/status JSON" },
    "clientsAt": 1765300058000, "clients": { "…": "raw GET /api/clients JSON" }
  } ] }
```

- `seq` increases by one per `tel` the app creates (also while offline); the server drops duplicates (a number it has already
  passed, and a `time` not after the last one's: an agent that lost its counter goes on being heard).
- `engine.state`: STOPPED, STARTING, RUNNING, FAILED, UNKNOWN. `backend`: ROOT, SHIZUKU or null.
- `battery`, `location`: null when unknown/not allowed. `location` only when `telemetry.location` is true.
- `rc32[].ip`: the board's address on the link; `phoneIp`: the phone's own address on it (both null when
  unknown).
- `rc32[].status` / `clients`: the board's **raw** JSON (the server parses it, so new firmware fields need no
  app update); null when never fetched. `statusAt`/`clientsAt` say how old they are.
- While watched, the app fetches `/api/clients?watch=1`.

### agent → server: `tel.batch`

`{ "t": "tel.batch", "items": [ <tel>, … ] }`: telemetry buffered while offline, oldest first, at most 300
items per message. The app keeps at most 24 h, one item per 5 minutes while offline (the newest per window).
The server stores the items as samples only: they move no route and change no unit's stored state (a unit
first seen in them is created), and samples of a unit (its status, link and devices) are kept only from a phone
approved for that unit, or while no phone is; a link only when that holds for both its ends, the child and its
parent (API.md, Nodes).

### agent → server: `evt`

```json
{ "t": "evt", "time": 1765300070000, "kind": "config.changed",
  "data": { "rev": "a1b2…", "config": { "…": "ConfigStore.toJson" } } }
```

| kind | data |
|---|---|
| `config.changed` | `rev`, `config`: the user changed the config in the app (never for changes a `req` made: those return the new config in their result) |
| `hotspot.state` | `state`, `reason`: the engine changed state |
| `rc32.attached` / `rc32.detached` | `serial`, `linkId` |
| `rc32.login.wanted` | `serial` (12 hex digits), `linkId?`, `fm?`, `tried`: `"none"`, `"stored"` or `"default"`. The agent has no login that the board takes: sent per plug-in, per connection, and when the user asks again (cap `rc32.login.ask`). See [Logins of boards](#logins-of-boards) |
| `rc32.config.changed` | `serial`, `linkId` (`null` for a board without a link), `via`, `keys`, `reboot`: SegAP changed a board's settings itself, so its config (and HaLowRouter 1.9's `rev`) moved: re-read it. `via`: `"api"` (Manage RC32 POSTed `/api/config`) or `"console"` (a `config set` over USB: a link's direction or addressing, a new subnet or admin password, Prepare for management, a managed HaLow network). An ESP32 device that gave a board its configuration's settings sends `"api"` with the board's `owns` as `keys`. `keys`: the dotted keys sent (`"halow.ssid"`, `"sys.admin_pass"`), never their values. `reboot`: the board restarts to apply them (`null`: unknown). Never for calls the server relays (`node.http`), nor for `usb.pair` (its answer says what changed). Not buffered while offline. |
| `node.confirm.delivered` | `armId`, `reason` (`"silent"`), `results`: the agent delivered an arm of pre-signed confirms because it had lost the server (see [Pre-signed confirms](#pre-signed-confirms-cap-nodeconfirm)). Kept while offline and sent after the next `welcome` |
| `rc32.prepared` | `serial`, `linkId`, `time`, `fw`, `board`, `mgmt`, `keys`, `login` (`{user, pass}` or `null`), `apPass` (or `null`): a board was prepared for management in the app itself (Prepare for management: `sys.auto_update` on, a new admin password and rescue AP password, as `usb.pair` without pairing). Kept while offline (the newest per board, at most 20) and sent after the next `welcome`. The secrets are what the server needs to manage the unit later (Basic auth to pair it over HaLow once it runs 1.9): accept it only from a phone approved for the unit, store them like the other node logins, never log them. |
| `updates.look`, `updates.wanted` | an ESP32 device asks what firmware the server has for it, and for a file it was offered ([0.4](#esp32-devices-04-updates-and-sensors)). Not buffered |
| `linux.users.changed` | `linuxUsers`: a Linux board's accounts, after a change, or when it starts or stops taking passwords (see [Passwords on a Linux board](#passwords-on-a-linux-board-cap-linuxpasswd)). Not buffered: `hello` carries the same |

### server → agent: `req`, agent → server: `res`

```json
{ "t": "req", "id": "r-17", "op": "config.get", "args": {}, "timeoutMs": 15000 }
{ "t": "res", "id": "r-17", "ok": true, "data": { … } }
{ "t": "res", "id": "r-17", "ok": false, "error": { "code": "conflict", "message": "…", "details": … } }
```

The app answers every `req` exactly once. Error codes: `unknown_op`, `invalid`, `conflict`, `busy`,
`unavailable` (no root, no such board…), `timeout`, `failed`, `forbidden`.

| op | args | data |
|---|---|---|
| `config.get` | – | `{ "config": {…}, "rev": "…" }` |
| `config.put` | `config`, `baseRev` | `{ "rev": "…", "applied": bool, "config": {…} }`: `config` is what the phone saved (it may normalise the input; the server stores this one under `rev`); `applied` is true when the hotspot on the air matches it (false while a running hotspot still needs *Apply changes*: send `hotspot.start`). USB links apply at once. `conflict` (details: `{config, rev}`) when the app's rev ≠ `baseRev`; `invalid` (details: list of problem strings, `HotspotController.problems`) when the app refuses it; `unavailable` when it changes a USB link and the app has no root on the phone (link changes need root: nothing is saved). Applied like a save in the app (restarts the hotspot only when the app would).. `busy`: it takes no change now (an ESP32 board in safe mode 2, which runs the configuration from before the last change): a config set sends it again within 5 minutes, the address plan at the next `hello` |
| `profile.select` | `id` | `{ "rev", "config" }`: the saved config after the change (or `invalid` with the message the app shows) |
| `hotspot.start` / `hotspot.stop` | – | `{ "state": "RUNNING" }` (after the engine settled, at most `timeoutMs`) |
| `network.enable` | `groupId`, `on` | `{ "rev", "config" }`: the saved config after the change |
| `status.get` | – | a `tel` object without `t`/`seq` |
| `watch.set` | `seconds` (0-300; 0 stops) | `{ "until": 1765300360000 }` |
| `logs.get` | `kind`: `app` \| `radio` \| `usb`, `lines` (≤ 2000) | `{ "text": "…" }` |
| `diag.ping` | `target` (IPv4 or host), `count` (1-10), `timeoutS` (1-10) | `{ "sent", "received", "lossPct", "rttMinMs", "rttAvgMs", "rttMaxMs", "output" }` |
| `node.http` | see below | see below |
| `usb.pair` | see below (cap `usb.pair`) | see below |
| `node.confirm.arm` / `node.confirm.cancel` | see [Pre-signed confirms](#pre-signed-confirms-cap-nodeconfirm) (cap `node.confirm`) | see there |
| `rc32.login.set` | `serial`, `user`, `pass` | `{}`: the app stores the board login it uses. Sent after the server applied a config that changed the admin login (`sys.admin_user`, `sys.admin_pass`) of the RC32 with that serial on the phone's USB, or found that the board restarted with a login saved for its next restart; only to a phone approved for the unit (API.md, Nodes). Also to a device that the board is plugged into and that has no login for it: see [Logins of boards](#logins-of-boards) |
| `rc32.login.none` | `serial`, `code`, `message` (cap `rc32.login.ask`) | `{}`: why the login doesn't come, see [Logins of boards](#logins-of-boards) |
| `diag.console`, `diag.coredump`, `segapd.install`, `segapd.confirm`, `segapd.back` | see [Remote access](#remote-access-to-a-board) (SegAP boards with an ESP32, from 0.2.1) | see there |

### `node.http`: relay an HTTP call to a HaLowRouter board

```json
{ "target": { "serial": "0E5EA100DD60" }, "method": "POST", "path": "/api/config",
  "query": { "watch": "1" }, "body": "{…}", "contentType": "application/json",
  "auth": { "user": "admin", "pass": "…" }, "timeoutMs": 10000 }
```

- `target`: `{ "serial" }` for an RC32 on one of the phone's USB links (the app uses that link's board
  address), or `{ "ip", "port"? }` for another unit (allowed only for addresses inside the link's own
  subnet or a subnet the phone routes to the link now: the networks behind the RC32 that its engine installed
  routes for. Not a network the link's settings list but the engine left out because it clashes with one the phone
  uses, and not an address a board merely lists in its `/api/clients`: `forbidden`).
- `path` must start with `/api/`. Methods GET and POST. The app adds `X-Requested-With: SegAP` (HaLowRouter's
  CSRF check) and Basic auth: `auth` when given, else the login it keeps for that board. The login it keeps goes
  only to the board itself (a `serial` target, or the board's own address on the link) and only on port 80. Units
  are identified by what phones report, so the server makes its admin calls to a unit (its configuration, changes,
  actions, each with `auth`: the login it keeps for the unit) only through a phone approved for that unit (API.md,
  Nodes). Through any other phone it only reads the unit's status (`GET /api/status`), without `auth`. After a
  `401` it may repeat a call once with a login saved on the unit for its next restart.
- `dangerous` (optional, boolean): `/api/factory`, `/api/usb/flashmode` and `/api/mgmt/unpair` (any case, trailing
  slashes ignored) are refused with `forbidden` unless it is `true`. Anything but a boolean is `invalid`.
- Body ≤ 256 KB each way; timeout ≤ 60 s.
- `data`: `{ "status": 200, "contentType": "application/json", "body": "…", "headers": {} }` (text; `bodyB64`
  instead of `body` for non-text). HTTP errors are a normal result with their status, not an `ok: false`.

**Signed management (agents with the cap `node.sign`; HaLowRouter 1.9, `docs/MGMT.md` in the firmware repo).**

- `headers` (optional): request headers to pass through, `{ "X-HLR-Auth": "v1 kid=… nonce=… sig=…" }`. Exactly one
  name is allowed, `X-HLR-Auth` (any case in, sent as `X-HLR-Auth`), with a printable ASCII value of at most 512
  characters. Any other name, a value that isn't such a string, or the same name twice: `invalid`.
- A request with `X-HLR-Auth` never carries Basic auth: with `auth` it is `invalid`, and the login the agent keeps is
  not added.
- `data.headers`: the answer's `X-HLR-*` headers, always present (`{}` without any): `X-HLR-RSig` and `X-HLR-Next`
  under those names, any other `X-HLR-*` header with its name in lower case (look names up case-insensitively). At
  most 16; a repeated header keeps its last value; values that aren't printable ASCII (or longer than 1024) are left
  out.
- What the server signs is what the agent sends:
  - the path as given;
  - the `query` parameters **in ascending key order** (keys compared as UTF-8 bytes), percent-encoded with `%20` for
    a space. A signed request's canonical args are therefore the query's entries sorted by key;
  - a POST always has a Content-Type, `contentType` verbatim or else `application/json`, and Content-Length; its
    body is `body`'s UTF-8 bytes (empty without one). A GET has neither (canonical content type `""`, length `0`);
  - the agent adds `X-Requested-With: SegAP`, `Cache-Control: no-cache` and `Accept-Encoding: identity` (the
    answer's bytes stay exactly as the unit sent them, for `X-HLR-RSig`).
- The agent checks no signature: it relays the request and the answer's headers unchanged; the server checks
  `X-HLR-RSig` itself.

### `usb.pair`: prepare a board for management over its USB console

Agents with the cap `usb.pair` (the app with root, segapd). For a HaLowRouter board plugged into the phone's (or
router's) USB, in any USB mode: it uses only the board's serial console, which needs no login. Meant for the visit
to a unit (HaLowRouter `docs/MGMT.md`, bootstrap) and for pairing a 1.9 unit on USB.

```json
{ "serial": "0E5EA100DD60", "serverPub": "<64 lowercase hex>",
  "adminPass": "…", "apPass": "…", "setAdminPass": true, "setApPass": true, "autoUpdate": true }
```

- `serial` (required): the board (12 hex digits, separators allowed).
- `serverPub` (optional): the server's X25519 public key, 64 **lowercase** hex digits (else `invalid`). When the board
  reports `sys.caps.mgmt` (firmware 1.9) the agent first runs the console's `mgmt pair <serverPub>` and returns the
  board's JSON answer unchanged in `pair`; the server derives the key and checks `kid` and `proof` itself.
- `setAdminPass` (default `true`): set a new admin password, `adminPass` (4-63 printable ASCII) or else a random one
  (16 letters and digits). `setApPass` (default `true`): set a new rescue AP (`wifi.ap_pass`) password, `apPass` (8-63
  printable ASCII) or else a random one; skipped on boards without Wi-Fi (`sys.caps.wifi` false, e.g. XIAO).
  `adminPass`/`apPass` with their `set…` false: `invalid`.
- `autoUpdate` (default `true`): `sys.auto_update` to set; `null` leaves it as it is.
- Order: the board's `status` and `config`, then `mgmt pair` (when it applies), then one `config set` with the
  settings (the board restarts about 1.5 s later). The new admin login is kept as the board's saved login (as after
  `rc32.login.set`). The board is shown busy in the app/LuCI meanwhile.

`data`:

```json
{ "serial": "0E5EA100DD60", "fw": "1.9.0", "board": "rc32", "mgmt": true,
  "pair": { "ok": true, "pub": "…", "kid": "1cef34fc577dad9f", "fm": "0E5EA100DD60", "proof": "…" },
  "pairSkipped": null,
  "config": { "keys": ["sys.auto_update", "sys.admin_pass", "wifi.ap_pass"], "applied": true, "reboot": true, "error": null },
  "login": { "user": "admin", "pass": "…" }, "apPass": "…", "apSkipped": null }
```

- `mgmt`: the board reports `sys.caps.mgmt`. `pair`: the console's answer to `mgmt pair`, unchanged (any extra keys
  kept), or `null` with `pairSkipped`: `"no_server_pub"` (no `serverPub` given) or `"unsupported"` (no `caps.mgmt`).
  The agent checks only that it has `pub`, `kid`, `proof` and that `fm` is the board's own serial.
- `config`: the dotted keys sent (never values), whether the board confirmed them, whether it restarts. `keys: []`
  and `applied: false` when there was nothing to set. `error`: only when pairing worked and the settings were then
  refused or unanswered: the pairing still comes back (store the key), `login` and `apPass` are `null`.
- `login`: the admin login now set (its user is the board's `sys.admin_user`); `apPass`: the rescue AP password now
  set; both `null` when not set. `apSkipped`: `"no_wifi"` or `null`. These are secrets: store them like the other node
  logins, never log them.
- Errors: `invalid` (args, or `timeoutMs` under 30000: send 60000, the four console exchanges take seconds each),
  `unavailable` (no root on the phone, no such board on USB, not a HaLowRouter board, in flashing/safe mode, no
  answer on its console), `busy` (another operation on that board is under way), `failed` (the board refused the
  pairing, with its message, or refused the settings when nothing was paired: then nothing changed except, without
  an answer at all, possibly the admin password, which the agent keeps trying).
- After a `timeout` the operation may still have finished on the board. Run it again: the console may always re-pair
  (the new key replaces the old one), and new passwords replace the ones set before.

**HaLowRouter 1.9 signed management** (HaLowRouter `docs/MGMT.md` §11; agents that send the cap `node.sign`):
- `args.headers`: `{ "X-HLR-Auth": "v1 kid=… nonce=… sig=…" }`, the only header passed through (≤ 512 characters).
  A request with `X-HLR-Auth` and `auth` together is `invalid`; the agent never adds Basic auth to it.
- `args.query` is sent with its keys in ascending UTF-8 byte order (spaces as `%20`): the server signs the
  arguments in that order (it also sends them sorted). On POST the agent always sends `Content-Type`
  (`args.contentType`, else `application/json`) and `Content-Length: 0` when there is no body; a GET has neither.
  `Accept-Encoding: identity`.
- `data.headers`: always present (`{}` when none), with the reply's `X-HLR-RSig` and `X-HLR-Next` under exactly those
  names (other `X-HLR-*` lower-case). The server looks them up case-insensitively and refuses an answer to a signed
  request without a valid `X-HLR-RSig`.
- `args.dangerous: true` is required for `/api/factory`, `/api/usb/flashmode` and `/api/mgmt/unpair` (else
  `forbidden`). The server sets it only for an admin's factory reset (the unit's name typed) and unpair; it never
  sends `/api/usb/flashmode`.
- The server sends signed calls only through an agent with `node.sign`; a unit before 1.9 keeps `auth` (Basic).

### Tunnels (cap `node.tunnel`)

HaLowRouter 1.10 (`sys.caps.mgmt.tunnel`, HaLowRouter `docs/MGMT.md` §12) opens a tunnel: the **via unit**, the board on
one of the agent's USB links, opens the TCP connection to another unit (the **destination**) from its own network stack
and splices the bytes. The server uses it for units the agent cannot reach by address ("RC32 is the router" mode, NAT on
the RC32's HaLow LAN, units behind a station's NAT, a USB RC32 that is itself a station managing the unit above it). The
request inside is the destination's own signed request, end to end: the agent and the via unit only carry it.

**The lease** is the server's business: it asks the via unit for one with a signed `POST /api/mgmt/tunnel` `{"ttl_s":300}`
(an ordinary signed `node.http` to the board on the USB), which answers `{"ok":true,"port":8080,"token":"<32 hex>",
"ttl_s":300,"max_conns":4,"expires_s":300}`. One lease per opener address (the agent's address on the USB link, as the
board sees it): a new lease replaces the old one.

**`node.http` with a tunnel target:**

```json
{ "target": { "via": { "serial": "0E5EA1000042", "port": 8080, "token": "<32 hex>" }, "ip": "192.168.150.7", "port": 80 },
  "method": "GET", "path": "/api/status", "headers": { "X-HLR-Auth": "v1 kid=… nonce=… sig=…" }, "timeoutMs": 10000 }
```

- `target.via.serial`: the board on one of the agent's USB links (up), 12 hex digits; `via.port` 1-65535; `via.token` 32
  lowercase hex digits. `target.ip` a private IPv4 address, `target.port` 80 (the only port a via unit allows). Anything
  else: `invalid`. The routed-set rule of plain `{ ip }` targets does not apply: the via unit decides what it reaches.
- The agent connects to that board's address on the link at `via.port`, sends one line `HLRT1 <token> <ip> <port>\r\n`,
  waits for one line (at most 5 s): `HLRT1 OK\r\n`, then sends the HTTP request exactly as for any other target (the same
  headers, query order, `Content-Length`, `Accept-Encoding: identity`) over that stream and reads the answer; or
  `HLRT1 ERR <code> <text>\r\n` (the via unit then closes).
- A tunnelled request must carry `X-HLR-Auth` (`invalid` otherwise), and never carries Basic auth: `auth` is `invalid`,
  and the login the agent keeps is never added. So the open `GET /api/mgmt` never goes through a tunnel either (the
  server gets its first nonce from the unit's `401 nonce` refusal of a signed request, which carries one).
- `dangerous` as for any target.
- **Errors**: a refusal by the via unit is `unavailable` with `details: { "tunnel": "<code>" }` and the via unit's text as
  the message: `token` (no such lease, expired, another opener: the server gets a new lease and tries once more; nothing
  reached the destination), `dest` (not allowed), `busy` (`max_conns` reached), `memory`, `connect` (the destination did
  not accept within 5 s). No connection to the via unit (also when its USB link is down), or no answer line within 5 s:
  `unavailable` with `details: { "tunnel": "via" }`. A timeout after `HLRT1 OK` is `timeout`, as for any target.
- The token is a secret: never logged, never in an error message. The agent keeps nothing of it after the call.
- `data` as for any target (`status`, `body`/`bodyB64`, `headers` with the `X-HLR-*` answer headers).

### Firmware images from the server (cap `node.blob`)

HaLowRouter 1.10 (`sys.caps.mgmt.ota`) takes a signed upload (`POST /api/ota?size=&sha256=[&confirm_s=]`, HaLowRouter
`docs/MGMT.md` §12): the image as the file part of `multipart/form-data`, its length and SHA-256 in the signed arguments.
The server hands the image to the agent in pieces first, then has the agent upload it to the unit.

| op | args | data |
|---|---|---|
| `node.blob.put` | `blobId` (1-64 `[A-Za-z0-9._:-]`), `size` (bytes, 1-8 388 608), `sha256` (64 lowercase hex), `offset`, `data` (base64, at most 196 608 bytes decoded) | `{ "blobId", "received", "complete" }`: the piece is written at `offset` (pieces in order: `offset` must equal what was received so far, else `invalid` with `details: { received }`); `complete` once `received == size` and the SHA-256 matched (a mismatch: `invalid`, the blob is dropped) |
| `node.blob.drop` | `blobId` | `{ "dropped": bool }` |

- At most 2 blobs held, 8 MiB each, kept in the agent's own temporary storage (the app's cache; segapd's `/tmp`, or SegAP
  storage on a router with little RAM), dropped 15 minutes after their last piece or use, and when the agent restarts.
  A third new blob: `busy` (the server drops the one it used least recently first); no room for it: `unavailable`; a
  write that fails: `failed` (the blob is dropped); another `size` or `sha256` for a blob it holds, a piece after it is
  complete, or empty `data`: `invalid` with `details: { received }`. An agent may refuse a piece only these ways.
- There is no op that lists what an agent holds: the server sends an image again when it is not sure the agent still
  has it (a new connection, more than 10 minutes since its last piece or use, or an upload answered `invalid`).
- **Using a blob:** `node.http` with `"bodyBlob": { "blobId", "field": "firmware", "filename": "<name>.bin" }` (instead of
  `body`; no `contentType`: the agent sets `multipart/form-data; boundary=…` itself; `field` 1-64 and `filename` 1-128
  of `[A-Za-z0-9._-]`), method POST, path `/api/ota` only (else `invalid`), a complete blob (else `invalid`),
  `X-HLR-Auth` required.
  The agent sends `multipart/form-data` with its own boundary, the blob as the file part named `field`, a correct
  `Content-Length`; the query (`size`, `sha256`, `confirm_s`) is the server's, sorted as for any request. The unit checks
  the length and hash itself before it switches images. Timeout up to 300 s for this call (`timeoutMs`); the agent
  keeps the blob afterwards (the server drops it).
- `data` as for any `node.http`: the unit's signed answer.

### Logins of boards

A HaLow board is plugged into a device that has no login the board takes. The device says so in its reports
(`rc32[].error` with "wrong RC32 password" or "too many failed logins"; or `rc32[].login`: `ok`, `unknown`, `refused`,
`asked` or `locked`), and with the cap `rc32.login.ask` also at once, with the event `rc32.login.wanted`. Agents without
the cap need no change: their reports are enough.

The login comes as `rc32.login.set`, in a second or after an admin's click (API.md, "Logins of HaLow boards"). Without an
`ok` it comes once more after 10 minutes, if the board still refuses. An ESP32 board has a minute to answer. A request stays
open for 10 minutes and is looked at again with each report: the server gives nothing before a live report has the serial
with `up: true`. An agent with the cap is told why it has to wait or gets nothing, each reason once:

| `code` | Means |
|---|---|
| `click` | an admin has been asked; the login may still come |
| `unknown` | the server doesn't know this board |
| `no-login` | the server has no login of it, or the board refused the one it has twice |
| `off` | giving logins is switched off on the server, or an admin said no |
| `limit` | the device got the logins of too many boards (6 an hour, 20 a day) |

`message` is for the user. Without an answer in 20 s (an older server): let the user type the login.

### Remote access to a board

For SegAP boards with an ESP32, from 0.2.1. Caps: `diag.console` and `segapd.install` only while "Remote access for tests" is
on at the board's own setup page; `diag.coredump` and `segapd.trial` always (with the switch off, `diag.coredump` gives no
`data`). The server sends these only for an admin; the board can't see roles.

| op | args | data |
|---|---|---|
| `diag.console` | `line`, `timeoutMs?` (1000-30000), `dangerous?` | `{ "output": "...", "truncated": false }`, at most 64 KB. The board has a list of what it runs for the server; `dangerous` adds what restarts or disturbs it. `forbidden`: not on the list, or only with `dangerous` |
| `diag.coredump` | `offset?`, `length?` (at most 196608) | `{ size, version, elfSha, task, pc, reason, data? }`. `size` 0: no dump is stored; when the board could note only what crashed, the other fields say it. `elfSha`: SHA-256 of the image's .elf file, or its beginning; `pc`: a number or text; `data`: that piece in base64, only with `length` |
| `diag.coredump` | `erase: true` | `{}` |
| `segapd.install` | `blobId`, `size`, `sha256`, `version`, `holdMin?` (0-60) | `{ version }`, then the board restarts onto the image, on trial. The image first with `node.blob.put` (cap `node.blob`). `holdMin` above 0: only `segapd.confirm` ends the trial well, within that time; else the board keeps the firmware after a minute with the server. Progress: `segapd.upgrade.status`. The image says which board it is for, as the text `SEGAP-BOARD:<id>-rev<n>` anywhere in it (`SEGAP-BOARD:firebeetle2-p4-rev1`, named as in a release's file names): the server sends no other board's image, and goes by the file's name when the text is missing |
| `segapd.confirm` | | `{}`: keep the firmware on trial |
| `segapd.back` | | `{}`: restart with the other slot's firmware, also after the trial |

### ESP32 devices (0.3)

A SegAP device with an ESP32-P4 is a router (`platform: "openwrt"`) with the cap `esp32`. From 0.3 on it also has:

| Cap | Means |
|---|---|
| `net.carriers` | networks on several radios and ports (`groups[].on`, `groups[].ssid`), a profile's settings per board (`profiles[].radios`), HaLow settings of boards (`usbLinks[].halow`), several internet sources, `groups[].uplink` with the names below, `staticLeases`, `esp32.eth` / `usbeth` / `usbPort` (types and rules: `shared/src/esp32Config.ts`, the device's `CONFIG.md`). Also `port.look`, `radio.survey` |
| `radio.multinet` | several networks and isolation on its own radio (0.3.1) |
| `radio.5g` | its own radio has 5 GHz; sent with the next hello once the chip is known |
| `ts.routes` | `shareSubnet` and `usbLinks[].shareBoard` through the device's own Tailscale machine |
| `uplink.use`, `usb.apply`, `gps`, `storage` | the requests below |
| `rc32.login.ask` | [Logins of boards](#logins-of-boards) |

Without `net.carriers` (0.2) it has one network; the server never sends it `on`, `radios` or the new uplink names.

**Names.** Radios and ports of a network: `radio0` (its own radio), `wifi:<linkId>` and `halow:<linkId>` (a board's),
`eth`, `usbeth`, `usbport`. Uplinks: `wifi`, `usb:<linkId>`, `usb` (every board that gives internet), `eth`, `usbeth`, `usbport`.
In telemetry a board's uplink is `usb.<linkId>` with `link`.

**Passwords it keeps.** `esp32.wifi[].password` and `usbLinks[].halow.password` never leave the device: it sends the mask `••••••` and
takes it back as "the one I have". The server stores the mask, and sends a typed password once.

**Telemetry.** All optional, beside a router's:

```json
"phone": { "clients": [ { "mac": "…", "on": "radio0" } ],
           "location": { "lat": 32.1, "lon": 34.8, "source": "board", "from": "0E5EA1000004", "hdop": 0.9, "sats": 9, "time": 1765300055000 } },
"rc32": [ { "linkId": "u2", "where": "hub 2", "owns": ["usb", "wan.ifs.usb", "wifi", "halow"], "login": "ok",
            "pending": false, "failed": null, "factoryLogin": false } ],
"router": { "radios": [ { "name": "radio0", "id": "radio0", "chip": "ESP32-C6", "fw": "2.13.1", "bands": ["2g"], "nets": 1 } ],
            "segments": [ { "group": "g1", "on": "wifi:u2", "cidr": "10.192.15.192/26", "gateway": "10.192.15.193", "ssid": "SegAP",
                            "channel": 3, "up": true, "first": false, "clients": 2, "problem": null } ],
            "ports": [ { "name": "eth", "model": "W5500", "present": true, "up": true, "role": "wan", "mbit": 100, "error": null } ],
            "gps": { "state": "fix", "sats": 9, "hdop": 0.9, "fixAgeS": 1 },
            "storage": { "path": "/sd", "freeMB": 28904, "totalMB": 29810, "state": "READY" }, "safeMode": 0, "crash": null },
"uplinks": [ { "name": "usb.u1", "link": "u1", "label": "XIAO", "up": true, "state": "ACTIVE", "current": true, "pinned": false, "rttMs": 31 } ],
"ts": [ { "group": "router", "state": "Running", "routes": [ { "cidr": "10.192.8.0/21" }, { "cidr": "10.48.12.2/32" } ] } ]
```

- `segments`: one entry per network and radio or port. `first`: it has the network's own subnet; the others have a `/26` the
  device picked. The server adds them to the network in grants and shares, and keeps them out of a new network's way.
- `uplinks[].state`: `DOWN`, `CHECKING`, `STANDBY` (works, as a backup), `ACTIVE` (in use), `FAILED` (no internet), `REFUSED`.
- `router.gps.state`: `off`, `looking`, `none` (no receiver answers), `no-fix`, `fix`; `error` says more. `router.storage.state`: `NONE`,
  `READY`, `UNREADABLE`, `EXFAT`, `FULL`, `READONLY`, `EJECTED`; `storage` is null while the card is switched off.
- `tel.batch` can hold reports of up to 14 days (from the SD card), in any order, behind the fresh ones.
- `location.source`: `gps` its own receiver, `board` a HaLow board's (`from`: its serial), `fixed` the typed place. `time`: of the
  fix, always with a live one; older than 5 minutes it isn't used. `welcome.telemetry.location` false: no live one.
- `rc32[]` has an entry for each stored link, also while its board isn't plugged in (`up: false`, `error`, no `where`), and one for each
  plugged board without a link (`linkId: ""`, `up: false`, `where`): a fifth one, or one whose link was deleted; `error`: why it has none, `null`
  if nothing is wrong. `where`: only while plugged in.
- `rc32[].owns`: the key paths of a board's configuration that the device sets. Nobody else changes them (API.md, `node_owned`).
- Devices on boards stay in `rc32[].clients`. Its units' own positions there (`lat`, `lon`, `fix_s`) count up to 120 s old; one with
  `ps` is a position the unit was given (HaLowRouter 1.11) and is not used.

**Requests** (`ESP32_OP_INFO` in shared: each one's cap and the least role of who may cause it):

| op | args | data |
|---|---|---|
| `uplink.use` | `name` (`"auto"` ends it) | `{}` |
| `uplink.fault` | `name`, `fault`: `none`, `link`, `gateway` or `internet`, `seconds` | `{}`: a test; the device pretends this about the uplink |
| `port.look` | – | `{ state, model, error }`: looks for the Ethernet module again |
| `radio.survey` | `band`: `2g` or `5g` | `{ channels: [{ channel, networks, strongest, best }] }` |
| `gps.look` | – | `router.gps` |
| `usb.apply` | `serial?` | `{}`: sends a board (all of them) the settings again that it refused or went back from |
| `storage.list` | `dir`, `from?`, `max?` | `{ files: [{ name, size, time }], more }`; `dir` is a folder (`logs`), or "" for the list of them: `size` is then the sum, and `files` the number, of its files. Folders have one level |
| `storage.read` | `path` (`logs/2027-01-01.log`, no "/" before it), `offset`, `length` (at most 196608) | `{ size, data }` (base64) |
| `storage.delete` | `path` | `{}` |
| `storage.eject`, `storage.mount` | – | `{}` |
| `storage.format` | `confirm: "format"` | `{}` |

**Busy.** While its setup page tries settings, the device answers `config.put`, `network.enable` and `profile.select` with the
error `busy`. It sends `config.changed` when they are kept or undone, also with the revision the server has: the server's config
set then tries again.

### ESP32 devices (0.4): updates and sensors

| Cap | When | Means |
|---|---|---|
| `updates` | always from 0.4 on | `esp32.update` in the configuration, the requests `updates.*`, `router.update` |
| `things` | its radio's firmware can do a service for sensors | the requests `things.*`, `router.things` |
| `espnow` | its radio's firmware can do ESP-NOW | `esp32.espnow` in the configuration |

A cap that comes or goes makes a new connection. A server sends none of these requests without the cap. Without the feature `updates` in
`welcome` a device sends no `updates.look`.

**Firmware from the server.** The device asks, the server never pushes:

1. After each `welcome`, and when somebody looks, the event `updates.look`: `{ board: "osptek-p4c5-rev1", project: "segap", version, test, radio: { chip:
   "esp32c5", build, wanted } | null }`. `board`: as release files name it, with the chip's revision; `test`: it takes test versions by itself; `build`: of its
   radio's firmware (0: one from before ours), `wanted`: the one it needs.
2. The server answers with the request `updates.offer`, and sends it again whenever what it would offer changes (files, settings, summer time).
   It offers only what fits board, revision, project and radio chip.
3. The device wants one (by itself at its hour, or somebody pressed Install there or here): the event `updates.wanted`: `{ what: "device"|"radio",
   sha256, automatic }`, with the `sha256` of the offer. When the connection is lost before the file is there, it says it again on the next one, after the
   offer there; the server then begins anew.
4. The server hands the file over with `node.blob.put` (cap `node.blob`), then sends `updates.image`, or only `updates.image` with `error`. The device takes it
   only within 15 minutes of its event, and checks it like any other: board, chip, SHA-256, the trial and the way back.

Firmware that nobody at the device asked for is taken only while its own page allows it ("Firmware from the management server"). The server
can see that (`router.update.serverAllowed`), never change it.

| op | args | data | Role |
|---|---|---|---|
| `updates.offer` | `{ device: { version, sha256, size, test, notes? } \| null, radio: { build, version, sha256, size } \| null, reason?, utcOffsetMin }`. `reason`: why there is nothing for it, in words; `utcOffsetMin`: of the server's time zone, for `esp32.update.hour` | `{}` | server |
| `updates.image` | `{ what, blobId, size, sha256, version? (device), build? (radio) }` or `{ what, error }`. `forbidden`: it hasn't asked for that, or its page doesn't allow it. Timeout 120 s | `{}`, then it restarts | server |
| `updates.get` | – | its updates (`updatesStateSchema` in `shared/src/updates.ts`) | operator |
| `updates.check` | `source`: `github` or `server` | `{}` at once; `updates.get` says the rest | operator |
| `updates.install` | `source`, `what`, `version?` | `{}` at once. `source: "server"` without the permission: `forbidden` | admin |
| `things.list` | – | `{ services, devices, more }` (`thingsSchema` in `shared/src/protocol.ts`) | operator |
| `things.pair` | `via`, `seconds` (0-120, 0 ends it) | `{}` | operator |
| `things.add` | `id`, `name`, `format?`, `fields?` | `{}` | operator |
| `things.set` | `id`, `name?`, `format?`, `fields?`, `send?`, `everyMin?`; `send: true` is `forbidden`: only at the device | `{}` | operator |
| `things.send` | `id`, `name`, `value`; only to devices with `send` | `{}` once it has arrived, up to 5 s | operator |
| `things.forget` | `id` | `{}` | admin |

No request carries a key of a sensor.

**Telemetry.** `router.update` in every report, `router.things` only in fresh ones: at most 64 devices, and without their `values` while nobody looks.

```json
"router": { "update": { "board": "osptek-p4c5-rev1", "radio": { "chip": "esp32c5", "build": 1, "wanted": 1, "needed": false, "problem": null }, "auto": "off",
                        "serverAllowed": false, "blocked": null, "newer": null, "last": null },
            "things": { "services": [ { "via": "espnow", "title": "ESP-NOW", "mode": "gateway", "state": "running", "channel": 6, "pairingS": 0 } ],
                        "devices": [ { "id": "n:0e5ea1000051", "via": "espnow", "name": "Garden", "listed": true, "format": "segap", "secure": true, "rssi": -61,
                                       "lastS": 12, "values": [ { "name": "temp", "value": 21.5, "unit": "°C", "ageS": 12 } ] } ] } }
```

### Pre-signed confirms (cap `node.confirm`)

HaLowRouter's commit-confirm (MGMT.md §8) reverts a change unless the server confirms it in time. The server confirms
only what it has read back over the signed path; when it confirms a group of changes in order (a network job: the AP,
then each of its stations), losing the agent's WebSocket half-way would leave some units unconfirmed: they would revert,
cut off from units that kept the change. So, right before it starts confirming such a group, the server hands the agent
the confirms, signed in advance, and the agent delivers them itself if it loses the server.

Why it is safe: each confirm is a complete signed request under the unit's own key, bound to a single-use nonce the unit
issued (the `X-HLR-Next` of the unit's latest signed answer, which the server then never uses itself). The agent can
deliver it or not; it cannot make, change or replay one. A nonce lasts 120 s on the unit: a confirm delivered later is
refused (`401 nonce`) and the change reverts by itself, the safe outcome. A repeated confirm of the revision a unit
already keeps answers 200 (MGMT.md §8), so the server's own confirm and the agent's never conflict. The server arms only
changes it has verified, never before: a change that cut the server off must revert, not be confirmed by the agent.

#### `node.confirm.arm`

```json
{ "t": "req", "id": "r-41", "op": "node.confirm.arm", "timeoutMs": 10000, "args": {
  "armId": "job17-lq3k2x", "downMs": 15000, "validMs": 92000,
  "confirms": [
    { "target": { "serial": "0E5EA100DD60" }, "method": "POST", "path": "/api/config/confirm", "query": { "rev": "1a2b3c4d5e6f7081" },
      "contentType": "application/json", "body": "", "headers": { "X-HLR-Auth": "v1 kid=… nonce=… sig=…" }, "timeoutMs": 10000 },
    { "target": { "ip": "192.168.150.100" }, "method": "POST", "path": "/api/config/confirm", "query": { "rev": "77aa01c3e9d2b456" },
      "contentType": "application/json", "body": "", "headers": { "X-HLR-Auth": "v1 kid=… nonce=… sig=…" }, "timeoutMs": 10000 } ] } }
```
→ `{ "armId": "job17-lq3k2x", "armed": 2 }`

- `armId`: 1-64 characters `[A-Za-z0-9._:-]`. An arm with the id of one the agent holds replaces it.
- `downMs` (1000-60000; the server sends 15000): how long the agent must hear nothing from the server before it delivers.
- `validMs` (1000-120000): how long the arm lasts, counted from when the agent received it (relative, so the clocks
  need not agree; the server already took off the time its nonces have been out and a margin). When it ends the agent
  drops the arm without sending anything.
- `confirms`: 1-16 entries, delivered in this order. Each is exactly a `node.http` args object, with these rules: `method`
  `POST`; `path` `/api/config/confirm` or `/api/fwup/confirm` exactly; `headers` with `X-HLR-Auth` (required, the only
  header, as for `node.http`); no `auth`; no `dangerous`; `body` absent or `""`; `target` any target this agent's
  `node.http` accepts (`serial`, `ip`, or a tunnel `via` target, with the same checks at arm time).
- The agent checks every entry when it arms (an entry its `node.http` would refuse makes the whole arm `invalid`; nothing
  is armed), and holds at most 8 arms (`busy` for a ninth new id).
- Held in memory only, never written to storage: a restart of the app drops every arm (the changes revert by
  themselves). The `X-HLR-Auth` values are never logged.

**Delivery.** The agent delivers an arm when, while it holds it (not cancelled, `validMs` not over), **no frame at all**
has come from the server for `downMs`: messages and WebSocket pings count, and so do the server's pongs to the agent's own
pings; a closed or failed connection is silent from its last frame on, and a new connection's frames (after its
`welcome`) count again. The server pings only every 30 s, more than `downMs`, so while it holds arms the agent pings the
server itself, more often than `downMs` (every `downMs / 3`), so that a healthy quiet connection is never taken for a
silent one. Delivering means:
1. it sends the confirms one by one, in order, each exactly as `node.http` would (the same header pass-through, query
   keys sorted, `Content-Type: application/json`, `Content-Length: 0`, `Accept-Encoding: identity`, each with its
   `timeoutMs`), without waiting for the server;
2. it stops at the first confirm that fails (no connection, no answer in time, a refusal of its own) or whose answer is not
   a 2xx status, and does not send the rest (a later unit must not keep its change when an earlier one, e.g. the AP,
   did not);
3. it forgets the arm, and treats the silent connection as dead (it closes it and reconnects as usual);
4. it queues the event `node.confirm.delivered` and sends it after the next `welcome` (newest per `armId`, at most 8 kept):

```json
{ "t": "evt", "time": 1765300123000, "kind": "node.confirm.delivered",
  "data": { "armId": "job17-lq3k2x", "reason": "silent", "results": [
    { "index": 0, "status": 200, "body": "{\"ok\":true}", "headers": { "X-HLR-RSig": "…", "X-HLR-Next": "…" } },
    { "index": 1, "status": null, "error": { "code": "timeout", "message": "no answer" } } ] } }
```

`results` holds one entry per confirm sent, in order (none for those not sent): `status`, `body` and `headers` as
`node.http` would return them (`headers` the answer's `X-HLR-*` headers), or `status: null` with `error` (`code` as
`node.http`'s error codes). The server takes a `body` of at most 65 536 characters and an error `message` of at most 400
(an event with longer ones is dropped whole): the agent clips them. The server checks each answer's `X-HLR-RSig` against
the nonce of that confirm itself; the agent checks nothing.

A frame from the server that arrives after delivery began does not stop it. A delivery is not a reason to stop
reconnecting: the agent keeps its usual backoff.

#### `node.confirm.cancel`

`{ "armId": "job17-lq3k2x" }` → `{ "cancelled": true }` when the agent held it and nothing was sent (it is dropped now);
`{ "cancelled": false, "delivered": <n> }` when delivery had begun (`n` confirms sent so far, or in all);
`{ "cancelled": false, "delivered": null }` for an id it does not hold (never armed, replaced, or `validMs` over).
The server cancels an arm once it has confirmed the group itself, or when it decides not to confirm (a unit refused,
the job stopped). Close code 4001 (revoked) drops every arm without sending anything; other close codes keep them.

### The access policy (cap `acl`)

A phone or router that enforces the fleet-wide access policy (ACCESS-POLICY.md) sends the capability `acl` in its
`hello`. The server then puts the device's share of the policy into its configuration as the top-level key `acl`
(through `config.put`, like any configuration change, and again at the next `hello` when the device was offline):

```json
"acl": { "rev": "3f2a9c01b7de", "rules": [ { "id": "r1#1", "action": "allow",
  "src": [{ "group": "g2" }], "dst": [{ "group": "g1", "mac": "0e:5e:a1:00:00:10" }, { "tailnet": "100.90.0.5/32" }],
  "proto": "tcp", "ports": ["631"] } ] }
```

- The device keeps `acl` in its configuration (it must not drop it on save), writes it only when it has rules,
  and applies a change without restarting the hotspot. Rules are in order; the first one that matches a new
  connection decides; no match leaves the networks' own settings in charge. Selectors, protocols and ports are
  described in ACCESS-POLICY.md "The share's rules in full".
- It reports what it applied in every `tel` (and `status.get`) as the top-level key `acl`:
  `{ rev, rules, applied, skipped: [string], error? }`: `skipped` lists rules it couldn't apply and why
  (a network it doesn't have, a client with no address yet); `error` is set when nothing could be applied (a
  phone on the Shizuku engine: `"no firewall"`).

### The address plan (cap `addressing`)

When the server's address plan is on (ADDRESS-PLAN.md), it renumbers a device's networks into the device's block
through `config.put` (any device: only the networks' `gateway`, `prefix`, `dhcpStart`, `dhcpEnd`, fixed IPs and a DNS
server on the old gateway change) and restarts a phone's running hotspot with `hotspot.start`. A device that sends the
capability `addressing` also gets the top-level key `"addressing": { "managed": true, "block": "10.192.8.0/21",
"prefix": 24 }`: it keeps it, and gives a network created on the device the lowest `/24` of the block that none of its
networks uses (gateway `.1`, DHCP `.100`-`.200`).

### SegAP's Tailscale machines (NODE-NAMING.md)

- `hello.device.mac` (and the enrollment's `device.mac`): the device's own MAC, `aa:bb:cc:dd:ee:ff` (a router's LAN
  MAC, a phone's Wi-Fi MAC; left out when unknown). The last four hex digits go into its machines' names.
- `ts.authkey` args `{ group, key, hostname? }`: `hostname` (one DNS label) is the name the network's node logs in with
  (`segap-<device>-<mac4>-<network>`); the device keeps it for that node's later logins. Without it the device keeps
  its own name; the server renames machines through the Tailscale API either way.
- **Phones** that run network nodes with the server's keys send the capability `tailscale-nodes` and take `ts.authkey`
  and `ts.logout` like routers (answers `{ state, nodeId? }`), and report `ts[]`. The server logs a phone's network
  node that still belongs to a person's account out once, so it comes back with SegAP's tagged key.

## Routers (segapd on OpenWrt)

A SegAP router (P5) is a device like a phone, with platform `openwrt`. Its additions are optional fields, so
the app and older servers are unaffected.

### Enrollment and `hello`

```json
{ "code": "K7Q2-M9XD-4H", "device": { "name": "Depot router", "model": "GL.iNet GL-MT1300", "appVersion": "0.5.0",
  "appCode": 0, "platform": "openwrt", "os": "OpenWrt 22.03.4 r20123 / GL 4.3.31", "arch": "mipsel_24kc" } }
```

- `model`: the board name; `appVersion`: segapd's version (≤ 20 characters); `appCode`: 0; no `android`, no
  `root`.
- `hello.device` carries the same `platform`, `os` and `arch` (with `model` and `name`): the server stores `os`, `arch`
  and `model` at every `hello` (a missing one keeps the stored value). The platform is the enrollment's: a `hello` never
  changes it (it decides who may get Tailscale keys).
- `caps`: the phone caps the router supports, plus `"openwrt"`, `"tailscale-nodes"`, `"usb-boards"`, `"uplinks"`
  (`ROUTER_CAPS`). The server relies on two of the phone caps: `"config"` (without it the server never fetches the
  config at `hello`) and `"watch"` (without it no `watch.set` is sent); send `"tailscale-nodes"` only when
  `ts.authkey`/`ts.logout` are handled.

### Routers without Tailscale: public enrollment

A router without Tailscale of its own (P5b, e.g. a GL-AR300M with SegAP's full edition on a USB drive) cannot reach
the server, which is on the tailnet only. While *Public enrollment (Tailscale Funnel)* (Admin → Tailscale) is
published (mode On; or Automatic, the default, while a router code is open: from its creation until it is used,
expires or is deleted), the server publishes **only** its enrollment endpoint to the internet through Tailscale Funnel:

`POST https://<server>.ts.net:8443/api/v1/agent/enroll`

- This full URL is the **public enrollment URL**: the link's `p=` and `EnrollmentCreated.publicEnrollUrl` of a
  **router code** (only router codes carry it), and what the Enrollment page shows for one. POST to it as it is (do
  not append `/agent/v1/enroll`).
- It takes **router codes only** (created as such on the Enrollment page; valid 1 h by default, at most 24 h). Any
  other code gets the same `403` as an unknown one, and stays usable on the tailnet.
- Same request and answer as `POST /agent/v1/enroll`. Nothing else is published: every other path or method on 8443
  is a `404`, and port 443 (UI, API, WebSocket) is never funneled.
- While it is not published the URL does not answer (Tailscale refuses the connection, or `404`). The first time it
  opens after being closed, Tailscale's public DNS name can take a few minutes to lead to Funnel: retry (or resolve the
  name over DNS-over-HTTPS).
- Limits: at most 5 requests a minute and 20 an hour per client address (an IPv6 address counts by its /56), and 600
  a minute in all: `429` `rate_limited` with `Retry-After` (seconds). The body is at most 4 KB (`413`), JSON only
  (`415`). A bad code is the same `403` as on the tailnet.
- The answer's TLS certificate is the server's own (`<server>.ts.net`), from Let's Encrypt: verify it as usual.

With `"needsTailnet": true` in the request (top level; `device.needsTailnet` is accepted too), `device.platform`
`"openwrt"` and a router code, the answer adds a key to join the tailnet:

```json
{ "deviceId": "…", "token": "…", "serverName": "SegAP management",
  "tailscale": { "authKey": "tskey-auth-…", "tags": ["tag:segap-node"], "expiresAt": "2026-12-22T21:00:00.000Z",
                 "hostname": "depot-router",
                 "server": { "name": "segap-mgmt.tail1234.ts.net", "ips": ["100.101.0.1", "fd7a:115c:a1e0::1"] } } }
```

- `authKey`: single use, pre-approved, with the server's tag for SegAP network nodes (`tags`, by default
  `tag:segap-node`). It is in this answer only: the server never stores, logs or audits it (only its ID). Use it once
  (`tailscale up --authkey`), and never log or store it either.
- `expiresAt`: when the server revokes it at the latest (1 h after it was made, whatever expiry Tailscale gave it).
  The server also revokes it as soon as the router's first `hello` arrives over the tailnet (log the router's node in
  before connecting), and when the device is removed.
- `hostname`: a suggested machine name (the device's name as a DNS label); the router may use its own.
- `server`: this server on the tailnet; `ips` always holds its Tailscale addresses (100.x and fd7a:…). Connect the
  WebSocket to the tailnet `serverUrl` (`u`); when the router's DNS cannot resolve `*.ts.net` (or resolves it publicly,
  where it leads to Funnel, which serves only enrollment), connect to one of `ips` with TLS SNI and `Host` set to
  `name`.
- Without the key, the enrollment is still done: `"tailscale": null` with `"tailscaleReason"` saying why: not a
  router, not a router code, the server cannot read its own tailnet addresses right now (no key it could not use), or
  something about the server's set-up (no Tailscale control, no Tailscale API access that creates keys, the API
  refused). Through the public endpoint the last kind is always "the server could not create a Tailscale key; ask the
  administrator" (the details are in the server's log). A request without `needsTailnet` gets neither field.

The same `needsTailnet` works on `POST /agent/v1/enroll` over the tailnet (with a router code).

### Telemetry (`tel`, `tel.batch`, `status.get`)

The phone part keeps its shape:
- `phone.engine`: SegAP's state (`state` one of STOPPED, STARTING, RUNNING, FAILED, UNKNOWN; `backend` e.g.
  "segapd"; `ssid`, `channel`, `iface`, `upstream` as segapd knows them);
- `phone.clients`: the router's Wi-Fi clients, the same shape as hotspot clients (`groupId` = the network);
- `phone.battery`: `null`;
- `phone.location`: the config's fixed `location` as `{ "lat", "lon", "source": "fixed" }` (no `time`; `null`
  without one). Sent whatever `welcome.telemetry.location` says: it is a setting, not a tracked position;
- `rc32[]`: exactly as from the phone (the boards on the router's USB, raw status and clients).

New optional top-level fields (all may be left out or `null`):

```json
"router": { "uptimeS": 302400, "memAvailMB": 142, "flashFreeKB": 3112,
            "storage": { "path": "/mnt/sda1", "freeMB": 28904 },
            "radios": [ { "name": "radio0", "band": "2g", "channel": 6, "sharedWithUplink": false, "up": true } ] },
"uplinks": [ { "name": "wan", "device": "eth0.2", "up": true, "gateway": "192.168.1.1", "metric": 10,
               "internet": true, "ip": "192.168.1.23" } ],
"ts": [ { "group": "g2", "state": "NeedsLogin", "hostname": "segap-guests", "ip": null,
          "authUrl": "https://login.tailscale.com/a/…", "exit": { "ip": "100.64.0.9", "name": "exit-1",
          "online": true, "active": false }, "subnet": { "cidr": "192.168.20.0/24", "approved": false },
          "version": "1.106.6", "memMB": 24, "error": null } ]
```

- `router.storage`: SegAP's storage (an SD card or USB drive), `null` without one; `radios[].band` `"2g"` | `"5g"`;
  `sharedWithUplink`: the radio also carries a Wi-Fi uplink. At most 8 radios.
- `router.warnings` (optional, from 0.9.4): the warnings of the router's status page in plain words (≤ 16, 600
  characters each), e.g. a network whose devices the router can't keep apart, with the package to install. The device
  page shows them; older servers ignore the key.
- `router.safeMode` (ESP32 boards, from 0.2.1): 1 = started without its optional parts after repeated crashes, 2 = with the
  configuration from before the last change too, 0 = normally. `router.crash`: the last crash in one line (≤ 200), until it is erased.
- `uplinks[]` (≤ 16): netifd uplinks (wan, wwan, tethering, modem_*). `name` (≤ 32) and `up` are required; `name`
  is what a network's `uplink` config field names. `internet`: segapd's check, when known.
- `ts[]` (≤ 16): one entry per network that has its own Tailscale node (an exit node or a shared subnet), plus the
  router-level node of a router enrolled without Tailscale (P5b) as `group: "router"`. `group` and
  `state` are required. `nodeId` (optional): the node's stable ID (tailscaled's `Self.ID`); removing the device can
  then remove that machine from the tailnet by it (else by `ip`). `state`: tailscaled's BackendState (NeedsLogin, NeedsMachineAuth, Running, Starting,
  Stopped, NoState) or segapd's own word (e.g. "unavailable", with `error`). `authUrl`: the login link while
  NeedsLogin (the server never stores it, and shows it to admins only). `exit`: when the network uses an exit node (`active`: its route
  is in use); `subnet`: when it shares its subnet (`approved`: in PrimaryRoutes). Phones may send `ts` later too.

The server keeps `router`, `uplinks` and `ts` (without `authUrl`) in the device's latest telemetry only (no samples).
Send `ts` (possibly `[]`) in every `tel`: a node not reported ends its NeedsLogin episode.

### Requests

The same as the phone's (`config.get`, `config.put` with the router fields, `profile.select`, `hotspot.start` /
`hotspot.stop` = SegAP start/stop, `network.enable`, `status.get`, `watch.set`, `logs.get` with `kind` app (segapd),
radio or usb, `diag.ping`, `node.http` limited to the router's own boards and the networks segapd routes behind
them (with the same rules as the app: `headers` with `X-HLR-Auth` only, `data.headers`, the saved login on port 80
only, `dangerous`, the query in key order; tunnel targets with `node.tunnel`), `usb.pair`, `rc32.login.set`,
`node.confirm.arm` / `node.confirm.cancel` with `node.confirm`, `node.blob.put` / `node.blob.drop` and `bodyBlob` with
`node.blob`), with errors as the phone's: an `invalid` refusal of `config.put` carries `details`: a list of
problem **strings** (the messages, as the app's), never objects. Two more:

| op | args | data |
|---|---|---|
| `ts.authkey` | `group`, `key` | `{ "state": "Running" }`: log that network's node in with a one-off auth key (`tskey-auth-…`), answering once the login finished or failed (the server waits 60 s). The key is used once and never stored, logged or put in an error message. `invalid`: no such network, or it has no node; `unavailable`: no Tailscale binary, not enough memory, SegAP stopped; `failed`: Tailscale refused the key (its message). A login already waiting (an interactive `tailscale up`) is replaced |
| `ts.logout` | `group` | `{ "state": "NeedsLogin" }`: log the node out (its state is removed); `invalid` as above |

`state`: the node's BackendState afterwards, when known. The server sends `ts.authkey` when an admin logs a node in,
and by itself when a node reports NeedsLogin and the device's automatic login is on (API.md, "Per-network
Tailscale nodes"), once per NeedsLogin episode. Either op only goes to a router (platform `openwrt` from its
enrollment) with the cap `tailscale-nodes`, for a network of its stored config that has a node; at most one created
key is out per device, at most 6 an hour. After a timeout the server revokes the key 5 minutes later, so a login still
running must finish within that. The error's `message` and `details` (problem strings, or nothing) are passed on to
the admin with `tskey-…` and login links redacted; anything else in `details` is dropped.

## Passwords on a Linux board (cap `linux.passwd`)

A Linux board (segapd on Debian, e.g. a Raspberry Pi) is a router on the wire: `platform` `"openwrt"`, its own `model`, `os`
and `arch`, the router's capabilities and `"linux"`. SegAP has two accounts of its own there: `segapduser` (the board's web
page and SegAP on its USB console) and `segapmanaguser` (the management server on the board, console only). Neither opens a
shell. The server can set their passwords; phones and OpenWrt routers never announce the capability and never get the request.

**Report**, in every `hello` and in the event `linux.users.changed`, never with a hash:

```json
"linuxUsers": { "record": "6f1c…",
  "segapduser": { "state": "set", "n": 3, "by": "server", "at": 1798980120000, "op": "2b0e…" },
  "segapmanaguser": { "state": "missing", "n": 0 } }
```

- `state`: `set`, `none` (no password: the login is locked) or `missing` (the account isn't on the board).
- `n`: the change number, one higher at every change, also one made with plain `passwd`. `record`: a random 128-bit number
  (1-64 of `[A-Za-z0-9_-]`) made with the board's record. `n` counts only together with it, so a request can't match a
  board installed anew or restored from an image.
- `by`: who changed it last: `board` (its command line, or any other program there), `web`, `console` or `server`. `at`: epoch ms by the board's clock (shown,
  never relied on). `op`: the server's request that did it.
- `refused`: why the board takes no password from this server; left out when it does. `off`: its owner switched it off. `http`: it
  reaches the server without HTTPS, and the server doesn't run on the board itself (a loopback address or one of its own).
  `helper`: its root helper doesn't run (it can't without the account `segapduser`); `state` is then left out, and what the board said before still stands.
- The board announces `linux.passwd` while at least one account has no `refused`. Without it the server sends nothing. The event
  moves the capability of the connection the same way. It is sent whenever the report differs from the one in this connection's
  `hello` or last event, so also after the server's own change: the answer that says the same may have been lost with an older connection.
- A report the server can't read is ignored; it never costs the board its connection.

**Request** `linux.passwd.set` `{ "user", "hash", "op", "record", "ifN" }` (the server waits 30 s) → `{ "linuxUsers": … }`, the new report.

- `hash`: exactly `$6$rounds=<5000-200000>$<8-16 characters>$<86 characters>` (SHA-512-crypt, both of `[./0-9A-Za-z]`); anything else is `invalid`. It never
  goes into a log, an error or a report.
- `record` and `ifN`: the state the request replaces. If the board is past it, or doesn't have the account, it answers `conflict` and
  changes nothing. This stops a replay, a database restored from a backup and a lost race, without relying on the board's clock.
  The exception is a password chosen with an enrollment code: it has no such state until the board's first report, and then
  replaces whatever the board has, also when the database was restored to a time before that report (DESIGN.md "Passwords
  on Linux boards").
- Within one connection `n` only rises while `record` stays the same: the server drops an event whose `n` is lower than what it
  has (sent before an answer it read first). At `hello` a lower one counts (a card written back from an image).
- A request whose `op` the account already reports was carried out: it is answered with the report, not done again.
- `forbidden`: the board takes no passwords from this server. `unavailable`: the helper doesn't run, didn't answer in time, or another program holds the
  password files. `conflict`, `forbidden` and
  `unavailable` carry the report in `details` as `{ "linuxUsers": … }`.

What the server does: it makes the hash when it gets the password and forgets the password; the hash is stored encrypted and
only until the board has it, at most 7 days. It is not in the enrollment's answer: an older agent would drop it without a word. That
protects against old agents, not against a stolen code: whoever uses a code first also makes the first connection and gets the hash.
After a lost answer the next report tells by `op` whether the request arrived; if not, it is sent again. A request overtaken by a
change on the board is dropped, and an admin decides. After `unavailable`, `busy` or a timeout the server asks again every minute;
any other refusal ends the request, and the board's message is not kept.
