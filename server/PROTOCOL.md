# SegAP agent protocol, version 1

How the SegAP app (the agent) talks to the management server. The zod schemas in
`server/shared/src/protocol.ts` are the source of truth for the server; this file is the reference for the
app. Times are epoch milliseconds. Unknown keys must be ignored on both sides (the format grows).

## Enrollment

`POST /agent/v1/enroll` (JSON)

```json
{ "code": "K7Q2-M9XD-4H", "device": { "name": "Field S10", "model": "SM-G973F", "android": "12",
  "appVersion": "1.5", "appCode": 6, "root": true } }
```

- `code`: as shown in the UI; the server ignores case, spaces and dashes.
- `device.root`: left out while the app has not checked root yet (also in `hello`).
- `200` → `{ "deviceId": "<uuid>", "token": "<base64url, 43 chars>", "serverName": "SegAP management" }`
- `400` invalid body, `403` unknown/used/expired code, `429` too many attempts.

The app stores `serverUrl`, `deviceId` and `token`. Enrolling again replaces them.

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
  "caps": ["config", "hotspot", "rc32", "node.http", "diag.ping", "logs", "location", "watch"],
  "configRev": "9f2c…" }
```

`configRev`: lowercase hex SHA-256 of the app's `config.json` text as `ConfigStore.toJson(config).toString()`
(no indentation). The server compares it with its latest revision and fetches the config when they differ. It
never shows this hash to users (it covers the passwords): the web UI sees an HMAC of it.

### server → agent: `welcome`

```json
{ "t": "welcome", "deviceId": "…", "name": "Field S10", "time": 1765300000123,
  "telemetry": { "intervalS": 60, "watchIntervalS": 5, "location": true } }
```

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
    "linkId": "u1", "serial": "2884859DDD60", "name": "RC32 DD60", "mode": "PHONE_ROUTER",
    "iface": "usb0", "ip": "10.48.2.2", "up": true, "error": null,
    "statusAt": 1765300058000, "status": { "…": "raw GET /api/status JSON" },
    "clientsAt": 1765300058000, "clients": { "…": "raw GET /api/clients JSON" }
  } ] }
```

- `seq` increases by one per `tel` the app creates (also while offline); the server drops duplicates.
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
| `config.put` | `config`, `baseRev` | `{ "rev": "…", "applied": bool, "config": {…} }`: `config` is what the phone saved (it may normalise the input; the server stores this one under `rev`); `applied` is true when the hotspot on the air matches it (false while a running hotspot still needs *Apply changes*: send `hotspot.start`). USB links apply at once. `conflict` (details: `{config, rev}`) when the app's rev ≠ `baseRev`; `invalid` (details: list of problem strings, `HotspotController.problems`) when the app refuses it; `unavailable` when it changes a USB link and the app has no root on the phone (link changes need root: nothing is saved). Applied like a save in the app (restarts the hotspot only when the app would). |
| `profile.select` | `id` | `{ "rev", "config" }`: the saved config after the change (or `invalid` with the message the app shows) |
| `hotspot.start` / `hotspot.stop` | – | `{ "state": "RUNNING" }` (after the engine settled, at most `timeoutMs`) |
| `network.enable` | `groupId`, `on` | `{ "rev", "config" }`: the saved config after the change |
| `status.get` | – | a `tel` object without `t`/`seq` |
| `watch.set` | `seconds` (0-300; 0 stops) | `{ "until": 1765300360000 }` |
| `logs.get` | `kind`: `app` \| `radio` \| `usb`, `lines` (≤ 2000) | `{ "text": "…" }` |
| `diag.ping` | `target` (IPv4 or host), `count` (1-10), `timeoutS` (1-10) | `{ "sent", "received", "lossPct", "rttMinMs", "rttAvgMs", "rttMaxMs", "output" }` |
| `node.http` | see below | see below |
| `rc32.login.set` | `serial`, `user`, `pass` | `{}`: the app stores the board login it uses. Sent after the server applied a config that changed the admin login (`sys.admin_user`, `sys.admin_pass`) of the RC32 with that serial on the phone's USB, or found that the board restarted with a login saved for its next restart; only to a phone approved for the unit (API.md, Nodes) |

### `node.http`: relay an HTTP call to a HaLowRouter board

```json
{ "target": { "serial": "2884859DDD60" }, "method": "POST", "path": "/api/config",
  "query": { "watch": "1" }, "body": "{…}", "contentType": "application/json",
  "auth": { "user": "admin", "pass": "…" }, "timeoutMs": 10000 }
```

- `target`: `{ "serial" }` for an RC32 on one of the phone's USB links (the app uses that link's board
  address), or `{ "ip", "port"? }` for another unit (allowed only for addresses inside the link's own
  subnet, its remote subnets, or listed in the board's `/api/clients`).
- `path` must start with `/api/`. Methods GET and POST. The app adds `X-Requested-With: SegAP` (HaLowRouter's
  CSRF check) and Basic auth: `auth` when given, else the login it keeps for that board. Units are identified
  by what phones report, so the server makes its admin calls to a unit (its configuration, changes, actions,
  each with `auth`: the login it keeps for the unit) only through a phone approved for that unit (API.md,
  Nodes). Through any other phone it only reads the unit's status (`GET /api/status`), without `auth`. After a
  `401` it may repeat a call once with a login saved on the unit for its next restart.
- Body ≤ 256 KB each way; timeout ≤ 60 s.
- `data`: `{ "status": 200, "contentType": "application/json", "body": "…" }` (text; `bodyB64` instead
  of `body` for non-text). HTTP errors are a normal result with their status, not an `ok: false`.
