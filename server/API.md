# Management server REST API (for the web UI)

Base path `/api/v1`. JSON in and out. Times are ISO-8601 strings in responses (`"2026-12-21T10:00:00.000Z"`)
and accepted as ISO strings or epoch ms in queries. The zod schemas in `server/shared/src/api.ts` and
`server/shared/src/tailscale.ts` are the source of truth.

- **Auth**: session cookie `segap_sid` (HttpOnly, Secure when behind HTTPS, SameSite=Strict); on the local console
  `segap_local_sid` (see [Local console](#local-console)).
- **CSRF**: every non-GET request needs the header `X-Requested-With: segap-ui`.
- **Errors**: `{ "error": { "code": "…", "message": "…", "details"?: … } }`. The `message` is written for
  people: show it. Codes:

  | Status | `code` | When |
  |---|---|---|
  | 400 | `invalid` | a bad request; `details` lists the problems (for a phone's refusal: the app's own list) |
  | 400 | `tailscale_credential` | a Tailscale credential or auth key failed a check; `details.checks`: `[TsCheck]` (see [Tailscale](#tailscale)) |
  | 401 | `unauthenticated` | no session, or it ended; a wrong login (on the local console also a user who is not an admin) |
  | 403 | `forbidden` | your role does not allow it; also a wrong setup token, a missing CSRF header, a request not from the tailnet, on the local console a Host that is not a loopback name (the message says which) |
  | 403 | `console_code` | local console only: a login or setup without the current console code |
  | 403 | `node_forbidden` | a unit before HaLowRouter 1.9 refuses admin calls from its uplink side (remote admin off on it) |
  | 403 | `node_auth` | the unit refused the admin login the server or phone used: set it on the unit's page |
  | 403 | `node_unapproved` | a change, an action or a configuration read of a unit through a phone not approved for it (`via.approved` false, see Nodes); the message names the phone and says how to fix it: an admin approves the phone on the unit's page, or puts the phone and the unit in the same site |
  | 404 | `not_found` | |
  | 409 | `conflict` | changed meanwhile (`details.rev`: the current revision), or already exists |
  | 409 | `config_conflict` | a signed save's `if_rev` no longer matches: the unit's configuration moved (on the unit, or another change); `details.rev`: the revision the server just stored from the unit. Reload |
  | 409 | `guard_unacknowledged` | the change hits guard rules the request did not acknowledge; `details.guard`: `[GuardHit]` (see Nodes, Signed management) |
  | 409 | `node_pending_confirm` | a change is waiting for its confirm on the unit (or a firmware install for its verify): confirm or revert it first |
  | 409 | `node_in_job` | the unit is in a job (`details.jobId`; NodeSummary `job`): no other change, restart, uplink move or firmware action until the job is over; a change a job holds is confirmed by the job only |
  | 409 | `job_refused` | a job can't start: `details.plan` (a network job's `NetworkJobPlan`) or `details.problems` (`[{ nodeId, name, problems: [string] }]`) says why |
  | 409 | `image_board` | the firmware image is for another board than the unit (its board tag, as the firmware's own check reads it); `details.problems` |
  | 409 | `node_unpaired` | the unit needs pairing: it has signed management (HaLowRouter 1.9) and takes admin calls from its uplink side only signed, the server holds no key, or the unit lost it (factory reset, paired elsewhere) |
  | 409 | `node_fw_unsupported` | needs HaLowRouter 1.9 (signed management), or 1.10 for a firmware image from the server (`caps.mgmt.ota`) |
  | 409 | `node_pair_refused` | the unit refused to pair (over HaLow: outside its 30-minute window, default credentials, parent pairing off) |
  | 409 | `agent_unsigned` | the phone (or router) the unit is reached through can't relay signed calls (no `node.sign`) |
  | 409 | `agent_unsupported` | the phone can't do this (e.g. *Prepare over USB* needs `usb.pair`, a firmware image from the server `node.blob`) |
  | 413 | `invalid` | a firmware image larger than 8 MiB |
  | 415 | `invalid` | a firmware image not sent as `application/octet-stream` |
  | 409 | `tailscale_no_credentials` | needs Tailscale API access, or the stored credential cannot do it (the message says what is missing: a scope, an OAuth client, a stored auth key; or the credential expired or cannot be decrypted) |
  | 409 | `tailscale_state` | not possible in Tailscale's current state: already logged in, not logged in, not waiting for approval, not turned off, still starting, busy, already tagged, the original key expiry passed or is unknown, a machine shared in from another tailnet |
  | 409 | `tailscale_self` | refused, or needs a confirmation, on this server's own machine, or while the server cannot tell which machine is its own |
  | 423 | `offline` | the phone is not connected, or no phone reaches the unit |
  | 429 | `rate_limited` | too many attempts (logins, enrollment) |
  | 500 | `internal` | a server fault (in its log) |
  | 502 | `device_error` | the phone (or a unit through it) answered with an error; `details` carries the phone's `agentCode` |
  | 502 | `node_signature` | a signed call's answer is not signed by the unit (or the signature does not check out), or the unit refused the signature (a relay that changes the request) |
  | 502 | `release_unavailable` | importing a release of HaLowRouter or SegAP: GitHub refused or failed, the release has no list of SHA-256 sums, or an asset's SHA-256 is not the one it names (nothing is imported then) |
  | 502 | `tailscale_api` | the Tailscale API refused or failed; `details: { status, requestId }` (`status` null: no usable answer, e.g. a timeout). A Tailscale 401 or 403 is never passed on as 401 or 403 |
  | 503 | `query_too_large` | an analysis ran out of time: narrow the time window or use larger cells |
  | 503 | `tailscale_unavailable` | no Tailscale control on this server, `tshelper` not answering, or the tailscale container not answering (the message says which and what to do) |
  | 504 | `device_timeout` | the phone did not answer in time |
  | 504 | `node_unreachable` | the phone cannot open the unit's web API (remote admin off, or no route to its network) |
- Roles: **V** viewer, **O** operator, **A** admin (each includes the ones before it).

## Setup and session
| Method, path | Role | Body → response |
|---|---|---|
| GET `/setup/status` | – | → `{ needsSetup }`; on the local console `{ needsSetup, console: "local" }`. A server from the Debian package adds `install: "deb"` to both (the commands in the page's texts follow it); in Docker there is no such field |
| POST `/setup` | – | `{ token, username, password, displayName }` → `{ user }` (only while no user exists; logs in) |
| POST `/auth/login` | – | `{ username, password }` → `{ user }` |
| POST `/auth/logout` | V | → `{}` |
| GET `/auth/me` | V | → `{ user }` |
| POST `/auth/password` | V | `{ current, password }` → `{}` |

`user`: `{ id, username, displayName, role: "admin"|"operator"|"viewer", disabled, createdAt, lastLoginAt }`.
Passwords: at least 10 characters.

## Users, sites, enrollment, audit
| Method, path | Role | Body → response |
|---|---|---|
| GET `/users` | A | → `{ users: [user] }` |
| POST `/users` | A | `{ username, displayName, role, password }` → `{ user }` |
| PATCH `/users/:id` | A | `{ displayName?, role?, disabled?, password? }` → `{ user }` |
| DELETE `/users/:id` | A | → `{}` (not yourself, not the last admin) |
| GET `/sites` | V | → `{ sites: [{ id, name, notes, deviceCount, nodeCount }] }` |
| POST `/sites` | A | `{ name, notes? }` → `{ site }` |
| PATCH `/sites/:id` | A | `{ name?, notes? }` → `{ site }` |
| DELETE `/sites/:id` | A | → `{}` (devices and nodes keep no site) |
| GET `/enrollments` | A | → `{ enrollments: [{ id, kind, name, siteId, createdAt, expiresAt, usedAt, deviceId, createdBy }] }` |
| POST `/enrollments` | A | `{ kind?: "device"\|"router" (default "device"), name?, siteId?, hours?, linuxUsers? }` → `{ enrollment, code, link, serverUrl, publicEnrollUrl, publicEnroll, linuxPasswords? }` (`code` shown once; `linuxUsers`, `linuxPasswords`: [SegAP passwords on Linux boards](#segap-passwords-on-linux-boards)). `hours`: device codes 1-168 (default 24), router codes 1-24 (default 1; more is a 400). A **router code** is the only kind the public enrollment endpoint (Tailscale Funnel) takes and the only kind that gives a router without Tailscale a key to join the tailnet; both kinds work on the tailnet. `link`: `segap://mgmt/enroll?u=<serverUrl>&c=<code>`, plus `&p=<publicEnrollUrl>` for a router code while public enrollment is published; `publicEnrollUrl` is null otherwise. A router code opens public enrollment in mode `auto` (the answer comes once it is published, at most 8 s later); `publicEnroll`: `{ mode, state, error }` as it stands then (router codes with Tailscale control; else null) |
| DELETE `/enrollments/:id` | A | → `{}` |
| GET `/audit` | A | query `limit (≤500)`, `before` (id), `userId`, `targetType`, `targetId` → `{ entries: [{ id, at, user: { id, username } \| null, action, targetType, targetId, summary, details }] }` |

## Devices (SegAP phones and routers)
`deviceSummary`: `{ id, name, siteId, online, connectedAt, lastSeenAt, appVersion, model, android, root,
platform, os, arch, tsAutoLogin, tsLoginPaused, engine: { state, backend, profileId, profileName, ssid, channel } | null,
clientCount, rc32Count, battery: { pct, charging, tempC } | null, location: { lat, lon, accM, at } | null, configRev,
enrolledAt, notes, profiles: [{ id, name, fromSet }], activeProfileId, configSet: { id, name, choosesProfile } | null,
auto24 }`

`profiles` and `activeProfileId` come from the device's latest stored configuration; `fromSet`: the profile is its
configuration set's (global), not the device's own (local). `configSet` is the set the device follows;
`choosesProfile`: the set, or an open schedule of it, decides the profile in use, so one picked on the device would be
put back. `auto24`: the device takes an automatic 2.4 GHz channel (cap `radio.auto24`).

`platform`: `"android"` (a phone, the SegAP app) or `"openwrt"` (a router, segapd), set at enrollment only (a
`hello` never changes it: it decides who may get Tailscale keys); `os` and `arch` (routers: e.g. "OpenWrt 22.03.4
r20123 / GL 4.3.31", "mipsel_24kc"; null on phones) and `model` (a router's board name) are set at enrollment and at
every `hello`. On a router `appVersion` is segapd's, `android` and `root` are null, `battery` is
null and `location` is its fixed position. `tsAutoLogin` and `tsLoginPaused`: see
[Per-network Tailscale nodes](#per-network-tailscale-nodes-routers). `remote`: what an admin can do on the device from a
distance (`console`, `crash`, `install`, `trial`; [Remote access](#remote-access-to-a-board)). `boardLogins` and
`loginRequests` (always `[]` for viewers and operators): [Logins of HaLow boards](#logins-of-halow-boards).
`location` also has `source` (`fixed`: a typed place; `gps`, `board`: a receiver's; null on phones) and `from` (the serial of the
board it is from). `board`: null, or what an ESP32 device can do: `{ kind: "esp32", carriers, multinet, routes, bands, chip, gps,
storage, remote }` ([ESP32 devices](#esp32-devices)).

`configRev` (here, in `telemetry.phone` and in every revision below) is an opaque revision id, the same for the
same configuration: an HMAC under the server's key, never the phone's own hash (a plain hash of a config with its
passwords would let a viewer test guessed passwords). `configRev` is null until the server has stored that
revision. Revisions: `{ id, rev, config, source, createdAt, user, comment }`; `id` names one stored row (`rev`
repeats when a configuration comes back, e.g. after a rollback).

| Method, path | Role | Body → response |
|---|---|---|
| GET `/devices` | V | query `siteId?`, `platform?` (`android` \| `openwrt`) → `{ devices: [deviceSummary] }`. `deviceSummary.pageUrl`: the device's own web page at its tailnet address (ESP32: SegAP's page, Linux board: its web GUI on port 8443, OpenWrt: LuCI), null for phones and unknown addresses |
| GET `/devices/:id` | V | → `{ device: deviceSummary, telemetry: <latest tel, normalized: see below>, telemetryAt }` |
| PATCH `/devices/:id` | O | `{ name?, siteId?, notes?, tsAutoLogin? }` → `{ device }`; a changed `siteId` needs A (a device's site approves it for units, see Nodes; the unchanged value may be sent); so does a changed `tsAutoLogin`, which only a router may have on (400 for a phone) |
| DELETE `/devices/:id` | A | query `removeTailnet=1` → `{ logins: [{ nodeId, name, paired, givenAt }], networks: [name], halowLinks?: [name] }`: the HaLow units whose login the device still knows (given to it and not renewed since, or on its USB), and the Wi-Fi networks and USB links (HaLow) whose password is in its configuration. New passwords for the paired units: POST `/jobs/rotate`. With `removeTailnet=1` also `{ tailnet: { removed: [{ group, nodeId, name }], failed: [{ group, message }], skipped } }` (revokes the token, closes its socket, hides it; samples are kept until retention). Also revokes the device's enrollment key to the tailnet, if one is out. `removeTailnet=1` also removes its Tailscale machines through the Tailscale API: the router-level node and its networks' nodes as its last telemetry `ts[]` named them (by `nodeId`, else by `ip`); never this server's own machine, nor one shared in; `skipped` says why none was (no API access that can change machines, none reported). Audit `device.tailnet.remove` |
| GET `/devices/:id/config` | V | query `secrets=1` (A only, audited) → `{ id, rev, config, source, createdAt, user, comment }` (secrets masked as `"••••••"` unless asked) |
| PUT `/devices/:id/config` | O | `{ config, baseRev, comment? }` → `{ rev, applied }`. `baseRev`: the `rev` the edit started from (the phone's own hash is also taken). Masked secrets in `config` mean "unchanged". 409 when `baseRev` is not the device's current rev (details `{ rev }`; the device's current config is then stored, so a reload shows it), unless the device's config has exactly the content of `baseRev` (the same content under another rev: sent once more on top of the device's rev), 400 `invalid` with the app's problems, 502 `device_error` with `details.agentCode: "unavailable"` when it changes a USB link and the phone has no root (nothing saved; the message is the app's). |
| GET `/devices/:id/config/history` | V | → `{ revisions: [{ id, rev, source: "device"\|"server", createdAt, user, comment, summary }] }` (newest first). `summary`: what changed from the row before, by name and count only (`"networks +1 ~1; hotspot settings (ssid)"`, for units the changed sections, `"no change"`); a changed password counts as a change of its network or section |
| GET `/devices/:id/config/history/:rev` | V | `:rev`: a revision's `id` (that row) or a `rev` (the newest row with it); query `secrets=1` (A, audited) → `{ id, rev, config, … }` |
| POST `/devices/:id/config/rollback` | O | `{ rev, comment? }` → `{ rev, applied }`. `rev` (1-128 characters): 1-18 digits name a revision's `id` (that stored row); anything else a `rev` (the newest row with it) or the phone's own hash of a stored revision; 404 when no row matches. The comment defaults to `rollback to <first 8 characters of the row's rev> (#<its id>)`, and the audit entry names the row the same way (`details.to: { rev, id }`). The base is the device's current rev as the server knows it; 409 (as for PUT) only when the device has a config the server has not stored: when it has the content of the latest stored revision (its reports can arrive out of order), the rollback goes through. |
| POST `/devices/:id/profile` | O | `{ profileId }` → `{}` |
| POST `/devices/:id/hotspot` | O | `{ action: "start"\|"stop" }` → `{ state }` |
| POST `/devices/:id/network` | O | `{ groupId, on }` → `{}` |
| POST `/devices/:id/ping` | O | `{ target, count? }` → ping result (PROTOCOL.md `diag.ping`) |
| GET `/devices/:id/logs` | O | query `kind=app\|radio\|usb`, `lines?` → `{ text }` |
| GET `/devices/:id/series` | V | query `metric`, `from`, `to`, `bucket?` → `{ points: [{ t, … }] }` |

Device metrics: `clients` (count), `rate` (`rx`, `tx` bytes/s), `battery` (`pct`, `tempC`),
`client:<MAC>` (`rssi`, `down`, `up` kbit/s; the MAC with colons or dashes, any case).

Series (`/devices/:id/series`, `/nodes/:id/series`): `bucket` defaults to about 400 points; at most 5000. Buckets
under 5 minutes read the raw samples, under an hour the 5-minute averages, else the hourly ones; a range that
starts before a table's retention reads the next coarser one, and a bucket over averages is rounded up to whole
averages (`7m` over 5-minute averages gives `10m`).

Normalized telemetry (`telemetry` above): `{ phone: <tel.phone with profileName and group names added>,
rc32: [{ linkId, serial, name, mode, iface, ip, up, error, nodeId, status: <raw>, clients: <raw>,
statusAt, clientsAt }] }`; a router's adds `router` (`{ uptimeS, memAvailMB, flashFreeKB, storage: { path, freeMB } |
null, radios: [{ name, band, channel, sharedWithUplink, up }] }`), `uplinks` (`[{ name, device, up, gateway, metric,
internet, ip }]`) and `ts` (`[{ group, state, hostname, ip, authUrl, exit: { ip, name, online, active } | null,
subnet: { cidr, approved } | null, version, memMB, error }]`), as PROTOCOL.md "Routers" describes them. A node's
`authUrl` is always `null` here: its login link (whoever opens it puts the node, and the subnet it shares, in their
own tailnet) is never stored, not in the latest telemetry either; the server keeps the last one in memory and gives it
to admins only, on GET `/devices/:id/ts`.

### Logins of HaLow boards

A device with a HaLow board on its USB needs the board's login. When the board refuses what the device has, the server
can give it the login it keeps (`services/boardLogins.ts`, PROTOCOL.md "Logins of boards"). For every kind of device.

| The login goes out | when |
|---|---|
| at once | an admin approved this device for this unit; or an admin marked the device (`boardLogins`) **and** the unit is paired **and** signs a challenge through this device now. Not while another connected device reports the unit on its USB |
| after one click | otherwise. `loginRequests` of the device's summary (live), shown on its page and on the dashboard |
| never | `boards.giveLogins` is off in the settings; the server has no login of the unit; a change, job or confirm is open on it |

Always: the device is connected and its latest report has the unit's serial with `up`; at most 6 units an hour and 20 a day
per device; the same login at most every 10 minutes, and no third time when the board still refuses. Who gets a login is
written down and audited before it goes out, and counts whatever the device answers: it may have it all the same. A serial proves nothing, because any agent
can claim one; a signature proves that the device reaches the unit, not that the unit hangs on its USB. So a marked device can
get the login of every paired unit it can reach. An answer with a wrong signature is audited (`node.login.forged`) and leaves
only the click for that unit and device. The automatic way approves nothing: the server doesn't manage the unit through that
device. Who was given which login is kept (`node_login_holders`), also when the device is removed, and also which devices the
server's own calls with the login went through (a unit that isn't paired).

| Method, path | Role | Body → response |
|---|---|---|
| GET `/login-requests` | A | → `{ requests: [{ id, deviceId, nodeId, serial, unit, paired, at }] }` |
| POST `/login-requests/:id` | A | `{ answer: "give" \| "always" \| "no" }` → `{ confirmed, message }`. `confirmed` false: the login went out, but the device didn't say that it has it (an ESP32 board gets a minute); `message` says what now. `give`: the login goes out, and the device is approved for this unit, as with `approveVia` on the unit's page. `always`: also marks the device. `no`: nothing, and no new request until the board is plugged in again. 404: the request is over (unplugged, answered, 10 minutes old); 409: not possible now, with the reason |
| PUT `/devices/:id/board-logins` | A | `{ on }` → `{ device }` |

Audit: `node.login.given` (`details.how`: `marked`, `approved`, `click` with its user), `node.login.unconfirmed` (after it, when the
device didn't confirm it), `node.login.denied`, `node.login.limit`,
`node.login.forged`, `device.boardlogins`. Never the login.

### Remote access to a board

SegAP boards with an ESP32, from 0.2.1 (`routes/remote.ts`, PROTOCOL.md "Remote access to a board"). Admins only, 20 requests a
minute each, audited, failures too. 409 when the device doesn't announce the capability, with what to do.

| Method, path | `remote` | Body → response |
|---|---|---|
| POST `/devices/:id/console` | `console` | `{ line, timeoutMs?: 1000-30000, dangerous? }` → `{ output, truncated }`. One line of the board's console. The board decides what it runs: 502 `device_error` with its reason. Without `timeoutMs`: 10 s, or 30 s for what takes a HaLow board longer (ping, update check, HaLow search). One at a time per board: 409. 423 and 504: no answer, the command may have run all the same. The audit log has the line when it is one a board runs for the server, else only its first word (it can hold a password); never the answer |
| GET `/devices/:id/crash` | `crash` | → `{ size, version, elfSha, task, pc, reason }`; `size` 0: no dump is stored; with `task` or `reason` the board crashed all the same and could note only that. With `?data=1`: the dump as a file, as it lies in the board's flash. **It holds the board's memory, passwords included**; the server keeps no copy. To read it: `esp-coredump info_corefile -t raw -c <file> <the image's .elf>` |
| DELETE `/devices/:id/crash` | `crash` | → `{}` |
| POST `/devices/:id/software/image` | `install` | the image (.bin, at most 8 MiB) as the body, `application/octet-stream`; query `filename?`, `holdMin?` (0-60) → `{ version, sha256, elfSha, warnings }` once the board took it and restarts. Refused here: no application image, another chip, a version unlike `0.2.1-1`, an image for another board (as the image says, else `filename`, when it is named as in a release; neither: a warning), and 409 while an update or a trial runs. 423 and 504: no answer, the board may be installing it. The board checks the hash, chip revision, project and version again. It runs the image on trial: with `holdMin` 0 it keeps it after a minute with this server, else only after `confirm` within that time; otherwise it goes back by itself. How it goes: GET `/devices/:id/software/status`. Keep the .elf file of every image you install, by `elfSha` |
| POST `/devices/:id/software/confirm` | `trial` | → `{}`: keep the firmware on trial (also `{}` when none is) |
| POST `/devices/:id/software/back` | `trial` | → `{}`: the firmware before this one again, also after the trial |

### ESP32 devices

From SegAP 0.3 (`routes/esp32.ts`, PROTOCOL.md "ESP32 devices"). 409 when the device doesn't announce the capability, 423
when it isn't connected; what the device refuses comes back in its words (400 `invalid`, 502 `device_error`). Audited, except
for what only looks.

| Method, path | Role | Body → response |
|---|---|---|
| POST `/devices/:id/uplink` | O | `{ name }` (`usb:<linkId>`, `usb.<linkId>`, `wifi`, `eth`, `usbeth`, `usbport`; `auto`: by itself again) → `{}` |
| POST `/devices/:id/uplink/fault` | A | `{ name, fault: "none"\|"link"\|"gateway"\|"internet", seconds }` → `{}`: a test |
| POST `/devices/:id/port/look` | O | → `{ state, model, error }`: looks for the Ethernet module |
| POST `/devices/:id/radio/survey` | O | `{ band: "2g"\|"5g" }` → `{ channels: [{ channel, networks, strongest, best }] }` |
| POST `/devices/:id/gps/look` | O | → `{ state, sats, hdop, fixAgeS, error }` |
| POST `/devices/:id/usb/apply` | O | `{ serial? }` → `{}`: *Try again* for settings a board refused or went back from |
| POST `/devices/:id/boards/:serial/halow-scan` | O | → the board's answer (HaLowRouter `GET /api/scan/halow`, up to 45 s): `{ results: [{ bssid, ssid, rssi, channel }] }`. Also through a device that isn't approved for the unit: it asks with the login it keeps itself, and the results aren't kept for the map. 409 `conflict`: it has no login that the board takes |
| GET `/devices/:id/boards/:serial/halow-channels` | V | query `region?` (else the link's, else the device's) → as GET `/nodes/:id/halow-channels` |
| GET `/devices/:id/storage` | O | query `dir?`, `from?`, `max?` (200) → `{ files: [{ name, size, time }], more }`: a folder of the SD card (`logs`, `traffic`, `track`, `config`, `reports`, `images`, `crash`); without `dir` the folders with the sum of their files. "/" at the ends of `dir` and `path` doesn't count |
| GET `/devices/:id/storage/file` | O | query `path` → the file (at most 64 MB). Files under `track/`, where the device was: A |
| DELETE `/devices/:id/storage/file` | A | query `path` → `{}` |
| POST `/devices/:id/storage/eject`, `.../mount` | A | → `{}` |
| POST `/devices/:id/storage/format` | A | `{ confirm: "format" }` → `{}` |
| GET `/devices/:id/track` | V | query `from?`, `to?` (default the last day, at most 31 days) → `{ points: [{ t, lat, lon, accM }] }`, at most about 2000. Every kind of device |

From SegAP 0.4 (`routes/updates.ts`; caps `updates` and `things`, in `DeviceSummary.board` as `updates`, `things`, `espnow`). What the device refuses
because of a setting of its own, or because it is busy, is a 409 `conflict` with its words. Its last reports (`telemetry.router.update`, `.things`)
say the most important of it to everybody who sees the device. Types: `shared/src/updates.ts`.

| Method, path | Role | Body → response |
|---|---|---|
| GET `/devices/:id/updates` | O | → `UpdatesState`: `running`, `radio` (its chip, firmware build, `wanted`, `needed`), `now` (what it looks for or loads), `auto`, `github` (its `versions`), `server` (what this server offers it; `allowed`: the switch on its own page), `last`, `givenUp` |
| POST `/devices/:id/updates/check` | O | `{ source: "github"\|"server" }` → `{}`; GET says what it found |
| POST `/devices/:id/updates/install` | A | `{ source, what: "device"\|"radio", version? }` → `{}`: it has begun; the device restarts at the end. `version`: one of GitHub's, also an older one; without it the newest. From this server only while "Firmware from the management server" is on at the device's own page: else 409 |
| GET `/devices/:id/things` | O | → `{ services, devices, more }`: its sensors and switches with their last values |
| POST `/devices/:id/things/pair` | O | `{ via: "espnow", seconds: 0-120 }` → `{}`: unknown devices appear for that long; 0 ends it |
| POST `/devices/:id/things/add` | O | `{ id, name, format?, fields? }` → `{}` |
| POST `/devices/:id/things/set` | O | `{ id, name?, format?, fields?, send?, everyMin? }` → `{}`. `send: true` (it may be switched from here): 403, only at the device's own page |
| POST `/devices/:id/things/send` | O | `{ id, name, value }` → `{}` once it has arrived (up to 5 s). Only to devices with `send`: else 409 |
| POST `/devices/:id/things/forget` | A | `{ id }` → `{}` |

No request carries or shows a sensor's key.

Its configuration goes through the same routes as any device's. The passwords of Wi-Fi networks it joins and of its boards' HaLow
it keeps to itself: also `secrets=1` shows the mask for them.

### Per-network Tailscale nodes (routers)
A router runs its own Tailscale node for each network with an exit node or a shared subnet (telemetry `ts`). Admins
log a node in with a one-off auth key, pasted or created by the server, and log it out. Only for a router (platform
`openwrt` from its enrollment) that is connected, reports the cap `tailscale-nodes`, and has the network in its stored
configuration with a node there (an exit node with internet access on, or a shared subnet); otherwise 400 (a phone, no
stored configuration, no such network, a network without a node) or 423 `offline`. A device has at most one key the
server created out at a time and gets at most 6 an hour (manual and automatic logins together, across networks,
episodes and reconnections). A device's errors for these requests are passed on with secrets redacted and their
details reduced to the problem strings or the device's `agentCode`.

| Method, path | Role | Body → response | Per minute |
|---|---|---|---|
| GET `/devices/:id/ts` | A | → `{ nodeKeys: TsNodeKeys, autoLogin, paused: [group], attempts: [{ group, at, ok, message, nextAt }], links: [{ group, authUrl, at }], mintsLastHour, mintsPerHour }`. `attempts`: the server's last automatic login of each node; `links`: the login link each node waiting for a login last reported; both since the router connected (forgotten when it disconnects) | – |
| POST `/devices/:id/ts/authkey` | A | `{ group, key }` \| `{ group, auto: true }` → `{ state, method: "key"\|"auto", tag }`. `key`: an auth key (`tskey-auth-…`, else 400 without echoing it); `auto`: the server creates a single-use, pre-approved key that expires after 1 h, with the node tag (TsNodeKeys; 409 `tailscale_no_credentials` with what is missing when it cannot, 502 `tailscale_api` when Tailscale refuses, e.g. a tag the OAuth client may not give). The key goes to the router once (`ts.authkey`, up to 60 s), is never stored, logged or audited, and a created one is revoked once the router answered (a node logged in with it stays), or 5 minutes later after a timeout (the router may still be using it). 409 `conflict` while another login or logout of that node runs, or another key for the device is out; 429 `rate_limited` past 6 keys an hour; the router's refusal as 502 `device_error` / 400 `invalid`, its timeout as 504 `device_timeout`. Clears the network from `tsLoginPaused` | 10 |
| POST `/devices/:id/ts/logout` | A | `{ group, removeMachine? }` → `{ state, tailnet? }`: logs the node out (`ts.logout`) and adds the network to `tsLoginPaused`. `removeMachine`: then deletes its machine from the tailnet through the Tailscale API (by the node ID the router answered, else its last telemetry's; never this server's own machine nor one shared in); `tailnet` is `DeviceTailnetRemoval` (a failure there is reported, the logout stands). Audited with the outcome | 10 |

**A router's SegAP software** (segapd 0.6+, cap `segapd.upgrade`): the router itself lists the releases (GitHub tags
`openwrt-v<version>`) and upgrades from one (it fetches the release's files, checks each against its SHA256SUMS, and
upgrades detached: the old version comes back when the new one doesn't install or start).

| Route | Role | Request → response |
|---|---|---|
| GET `/devices/:id/software` | O | `{ supported, version, status?, releases?, releasesError? }`. Without the cap: `{ supported: false, version }`. `status`: `{ running, current, edition: full\|launcher\|lite, fetch?: { phase: fetching\|failed\|started, version, files, done, message }, result?, log? }`; `releases`: `{ current, edition, releases: [{ version, name, prerelease, published, url }], newer? }`, or null with `releasesError` when the router can't reach GitHub. Phones: 400 |
| GET `/devices/:id/software/status` | O | `status` alone (polled while an upgrade runs; 423 while the router reconnects after SegAP's restart). 409 without the cap |
| POST `/devices/:id/software/upgrade` | A | `{ version }` (`0.6.0-1`) → the router's plan `{ phase: "fetching", version, from, edition, files }` (op `segapd.upgrade`). 409 without the cap; the router's refusal as its error. Rate limit 5 a minute. Audited (`device.segapd.upgrade`), refusals too |

**Automatic login** (`tsAutoLogin`: on for routers when they enroll, never on for phones; admins switch it with PATCH):
when a connected router reports a node in `NeedsLogin`, the server logs it in by itself the same way as `auto: true`
(the same checks and limits), once per NeedsLogin episode. Every live report counts: an episode ends when the node
reports another state or is not reported, and a new one starts when it waits again. After a failure the next try waits
1, 5, 15, then 60 minutes, and that backoff is kept for an hour after the last failure, across episodes (a node that
flaps between NeedsLogin and Starting gets no fresh key at each flap). Not for a network in `tsLoginPaused` (an admin
logged it out; logging it in again clears that), nor while the server's API access cannot create keys. Audit: `device.ts.login` (`details: { group, method: "key"|"auto", ok, keyId, tags, state }`,
`automatic: true` and no user for automatic logins; failed attempts too, without the key) and `device.ts.logout`.

### SegAP passwords on Linux boards

SegAP's two accounts on a Linux board, `segapduser` and `segapmanaguser` (PROTOCOL.md "Passwords on a Linux board"; types in
`server/shared/src/linuxusers.ts`). Everybody sees the state and date, only admins set or cancel. No answer holds a hash.

| Method, path | Role | Body → response |
|---|---|---|
| GET `/linux-passwords` | V | `{ boards: [LinuxBoardView] }`: every Linux board |
| GET `/devices/:id/linux-passwords` | V | `{ board }`: null for a phone or an OpenWrt router |
| POST `/linux-passwords` | A | `{ deviceIds: [1-50], users: { segapduser?, segapmanaguser? } }`, each `{ "mode": "generate" }` or `{ "mode": "typed", "password" }` → `{ results: [{ deviceId, deviceName, users }] }`. At most 10 a minute, `Cache-Control: no-store` |
| DELETE `/devices/:id/linux-passwords/:user` | A | cancels a password that waits (its hash is erased), or dismisses one that was not sent; `409` while it is being sent |

- A password: 10 to 128 printable ASCII characters (space to `~`). `generate`: another one for every board and account (16 random
  letters and digits, 80 bits).
- The answer comes at once. Per board and account: `{ ok: true, password }`, the generated password **in this answer only** (null for a
  typed one), or `{ ok: false, code, message }` when that board can't take one (`not_linux`, `old`, `new`, `missing`, `refused_off`,
  `refused_http`, `refused_helper`, `busy`, `server`: the server failed for this board, the others are not
  affected). The hashes are made in the background: SHA-512-crypt with 5,000 rounds for generated passwords, 25,000 for typed
  ones. A request still on its way to the same account is replaced.
- `LinuxBoardView`: `support` (`yes`; `old`: its SegAP doesn't report the accounts; `new`: not connected since its enrollment) and per
  account `state` (`set`, `none`, `missing`; null: not known, `refused` may say why), `by`, `at`, `byThisServer`, `byUser` (then: the admin
  who asked for it), `refused` and `request`: null or `{ state, kind, by, at, expiresAt, error }`. `state` of a request: `preparing`, `waiting` (it goes out when the board can take it, for 7 days) or `failed`, with
  `error` one of `changed` (changed on the board meanwhile), `missing`, `not_linux`, `expired`, `restart`, `key`, `board`, `server`.
- **The newest change wins**, wherever it was made. The server never sets a password again by itself.
- **At enrollment**: `POST /enrollments` with `kind: "router"` takes the same `users` as `linuxUsers`; a typed password needs 14
  characters there. The answer's `linuxPasswords` holds the generated ones, once; they are never in the code, the link or the command. The
  hashes wait with the code, then for the board's first connection, and are erased when the code expires. They replace a password the
  board's installer set.
- **Audit**: `device.linux.password.request`, `.set`, `.failed`, `.cancel` and `.local` (changed on the board): who, which board, which account,
  generated or typed, the result. A `.request` that replaces one still on its way names who had asked for that (`replaces`). Never
  the password or its hash.

## Nodes (HaLowRouter units)
`nodeSummary`: `{ id, name, factoryMac, halowMac, board, backend, fw, halowMode, siteId, online, lastSeenAt,
via: { deviceId, deviceName, serial, approved, adminApproved, signs, usbPair } | null, usbAttached, manageable, parentId, ip,
link: { kind, upRssi, apRssi, rttMs, loss, at } | null, battery: { pct, voltage } | null,
temperatureC, position: { lat, lon, source: "gps"\|"phone"\|"fixed"\|"host-fixed"\|"shared", at, from } | null, fixedPosition, details,
owns, manage, mgmt, relay, job }`

`position.source`: `gps` its own receiver, `phone` the live position of the device it is plugged into, `host-fixed` that device's
typed place, `shared` its own receiver's as another unit's clients list passes it on (up to 2 minutes old), `fixed` set here.
`from`: the name of the device or unit it is from, else null.

`owns`: null, or `{ deviceId, deviceName, parts: ["usb", "wifi", …] }`: the ESP32 device it is plugged into sets these parts of its
configuration. A change of them is refused with `409 node_owned` ("set by <device>: change the network there"); in a template,
rotation or config set job they are left out, a network or mesh job names them as a problem.

GET `/nodes/:id` has `loginHolders` for admins: `[{ deviceId, deviceName, removed, how: "click"\|"marked"\|"approved"\|"prepared",
since, renewedAt }]`, who was given the unit's login (`renewedAt`: it has a new one since).

`relay`: `{ nodeId, name }` when the server reached the unit last through that unit's tunnel (HaLowRouter
`caps.mgmt.tunnel`, see [Routing through a tunnel](#routing-through-a-tunnel)): the UI says "through <name>"; null when
directly. `job`: `{ id, kind, state }` of the job the unit is in (running, or stopped and still settling), else null.

`manage` (`NodeManage`): `{ path: "signed"|"basic"|null, reason, message }`, how admin calls go now; `manageable` is
`path !== null`. `signed`: HaLowRouter 1.9 with the server's key, through a phone that relays signed calls; `basic`: the
unit's admin login (a board on a phone's USB, a 1.9 unit not paired yet over USB, or remote admin on). `reason` (why
not, or, with `basic`, what to do): `no_phone`, `phone_offline`, `unpaired`, `key_mismatch` (the unit lost the key),
`agent_unsigned` (its phone lacks `node.sign`), `fw_unsupported` (before 1.9, remote admin off), `no_admin`; `message`:
the reason for people. `via.adminApproved`: an admin approved that phone (pairing goes only through such a phone);
`via.signs` / `via.usbPair`: its hello caps `node.sign` / `usb.pair`.

`mgmt` (`NodeMgmt`): `{ capable, caps, paired, kid, pairedAt, unit: { paired, kid, at } | null, parentPair: { enabled,
open, remainingS } | null, authFail, defaultPass, restartPending, pending, fwup }`. `capable`: the firmware has signed
management (`sys.caps.mgmt`, the open GET /api/mgmt, the clients sharing's `mg`, or 1.9+); `caps`: `{ api, sign, enc,
confirm, check, rev, mask, fwVerify, tunnel }`; `paired`/`kid`: the server holds a key; `unit`: what the unit itself
last said; `parentPair`: pairing over HaLow allowed and open now; `restartPending`: a saved change waits for the next
restart; `pending` (`NodePending`): the change waiting for its confirm (or the firmware for its verify), else the
latest that ended within 15 minutes: `{ id, kind: "config"|"firmware", state: applied|rebooting|verifying|confirmed|
reverted|failed|cancelled, autoConfirm, confirmS, deadline, remainingS, reboot, paths, fwVersion, fwBefore, verified,
reboots, message, createdAt, finishedAt, user }`; `fwup`: `GET /api/fwup` as last read (with `pendingVerify`,
`remainingS`).

`details` (`UnitDetails`): what the unit last said about itself in a clients list, HaLowRouter 1.8.1+; null before
(older firmware never sends it, and a list from older firmware leaves the stored one as it is):
`{ ifs: [{ iface, role, up }], batteryPct, gps: { state: "no receiver"\|"no fix"\|"fix", sats } | null, uptimeS, at }`.
`ifs`: the interfaces switched on, in the order halow, wifi, eth, usb; `role` ap, sta, apsta (Wi-Fi AP and
client), gate (mesh gate), mesh (mesh point), lan or wan (the uplink); `up` false: switched on but not working
(shown struck through). `batteryPct` null: no battery; `gps` null: GPS switched off; `uptimeS`: at `at`, the
time the list was fetched. It is written only from a report that may update the unit (see Routes), like the
list's other values. `halowMode` holds whichever came last, the unit's own status (ap, sta, mesh_gw,
mesh_point, off) or a 1.8.1 list's HaLow role (ap, sta, gate, mesh): read both.

**Approved phones.** Units are identified by what phones report, so any phone can claim to reach one. A phone
is approved for a unit when it is:
- the first phone that reached the unit (on its USB, or in its network's list);
- a phone an admin approved for the unit (`PATCH { approveVia: true, viaDeviceId }`: the phone the admin was shown
  as the one the unit is reached through, also when another phone took the route since);
- a phone in the same site as one of those, or a phone in the unit's site.

Removed phones do not count anywhere: a removed phone is not approved and approves nobody, also not through its
site. A phone enrolled again is a new phone. "The first phone that reached the unit", exactly: while no phone
that is not removed is approved for the unit (none reached it yet, or every phone approved for it was removed),
the next report of the unit by a phone (its USB board or its network's list; a polled status approves nobody)
that is accepted (see Routes) approves the phone the unit is reached through after that report. That is the
reporting phone when the report gave it the route; it is the phone that kept the route
when the reporting phone only lists the unit and another phone has it on its USB, is online and still reaches
it (then that phone is approved, not the one that reported). Approval goes with the route: the phone approved is
the one the server reaches the unit through. No phone is approved on first reach for a unit whose HaLow MAC
another unit with an approved phone has (a phone can report a board with a unit's name and HaLow MAC and a factory
MAC of its own making, which makes a second unit): only an admin approves a phone for it. Setting the unit's
login (`credentials`) approves nobody. `via.approved` says whether the phone the unit is reached through now is
approved.

**Routes.** A phone reaches a unit while it reported it within the **report window**: 3 minutes, or 3 telemetry
intervals (`telemetry.intervalS` in Settings) when that is longer; a changed interval counts at once. A report is
the board on its USB, the unit in its network's list, or a status polled through it. The server records this for
every phone that reports the unit, whether or not that gave it the route. The same window makes a unit
`online`. While any phone approved for the unit is online and reaches it (the phone the unit is reached through
or any other), a phone that is not approved takes no route to the unit: neither by listing it nor by claiming it
as the board on its own USB. Its report about the unit is then ignored: the status it sends for the board, and
its list entry (name, firmware, battery, last seen, parent, link and link samples). An approved phone takes the
route back from one that is not. Among phones approved alike, a board on a phone's USB is reached through that
phone, other units through the last phone that listed them.

Everything one report, or one status polled through a phone, says about one unit (its route, a first-reach
approval, the phone's reach, the unit's MACs, name and status) is decided and written in one transaction that
first waits until no other report, polled status or approval of that unit is being written: it waits for every
other report of the identity it names (factory MAC, HaLow MAC, name), then finds or creates the unit, then waits
for the unit itself. It decides on what those left: a route another phone took meanwhile is never overwritten,
two phones that report a unit at the same moment are not both approved, and two phones that report a unit no
node exists for yet make one unit (the second report finds the first one's unit and route). What a list says
about links (a unit's parent and link, link samples) is written after that, from what it decided. One route
change is not part of these transactions: when a live report no longer has a board that was on the phone's USB,
one statement after them clears that unit's `via.serial` (only while the unit is still reached through that
phone, which keeps its route, now by IP). It changes no approval, reach or identity.

**Identity and samples.** When several units have one HaLow MAC, a report that names that HaLow MAC is taken for
the unit its phone is approved for, else for one some phone is approved for, else for the most recently seen.
A unit's factory MAC and HaLow MAC decide which unit later reports and polled statuses belong to, so they are set
only from a phone approved for the unit (its reports, or a status polled through it), or from any phone while no
phone is approved for the unit yet; a phone that is not approved changes neither, also while it carries the
route. A phone adds samples of a unit (the unit's status, its link, the devices on it) only while it is not
refused the unit:
- live: while no phone approved for the unit that reaches it is online, or the phone is approved itself (so a
  phone that is not approved adds live samples while it may carry the route);
- buffered (`tel.batch`, telemetry a phone kept while offline): only for the units the phone is approved for, or
  that no phone (not removed) is approved for. Whether an approved phone reached the unit back then is not known.
A link (the child's parent, its link, link samples) is used only when the phone is refused neither end, the
child nor the parent: a phone cannot hang a unit of its own under an AP it is not approved for. These samples
feed coverage, best-AP and the BASE-order recommendations. Buffered telemetry never moves a route or changes a
unit's stored state (a unit first seen in it is created).

**Through a phone that is not approved** (such a phone may carry the route while no approved phone that
reaches the unit is online) the server only reads the unit's status and telemetry, without the stored login
(the phone uses its own). It sends that phone no login (no `auth`; `rc32.login.set` only as in
[Logins of HaLow boards](#logins-of-halow-boards)), does not read the unit's configuration through it, and refuses every change and action with `403 node_unapproved`. Nothing such a
phone answers is stored as a revision of the unit, so it never becomes the base of a later push (the passwords
a masked edit keeps, the `admin_pass` a read carries over, the login a push adopts).

With several phones that see the same units and no sites, each unit is approved only for the phone that reached
it first, and a link between two units approved for different phones is recorded by neither while both phones
are online and reach them: put the phones (or the phones and the units) in one site, or approve a phone on the
unit's page while the unit is shown reached through it (which it is only while no approved phone that reaches
the unit is online).

| Method, path | Role | Body → response |
|---|---|---|
| GET `/nodes` | V | query `siteId?`, `deviceId?` → `{ nodes: [nodeSummary] }` |
| GET `/nodes/:id` | V | → `{ node, status: <raw /api/status> \| null, statusAt, devices: [ device rows from the network's /api/clients attached to this unit ] }` |
| PATCH `/nodes/:id` | O | `{ name?, siteId?, fixedPosition?: { lat, lon } \| null }` → `{ node }`; a changed `siteId` needs A (the unchanged value may be sent); A only: `{ credentials: { user, pass } }` (the unit's login; a login pending for its next restart is dropped; approves no phone) and `{ approveVia: true, viaDeviceId }` (approves phone `viaDeviceId` for this unit: send the `via.deviceId` the admin was shown, which is approved also when another phone took the route since; 400 without `viaDeviceId`, for a phone that is not enrolled or was removed, and for one that never reached the unit). Audited. |
| GET `/nodes/:id/config` | V | query `secrets=1` (A, audited) → `{ id, rev, config, source, createdAt, user, comment, fetchError? }`: read from the board (stored as a revision when new); when the board cannot be read (its phone offline, the unit offline or refusing, a timeout, or the phone it is reached through is not approved for it: then it is not asked) the last stored revision with `fetchError`, the reason. The error itself (e.g. `node_unapproved`) only when nothing is stored. |
| PUT `/nodes/:id/config` | O | `{ config, baseRev?, apply?: true, comment?, acknowledge?: [rule], confirmS?: 60-900, autoConfirm?: true }` → `{ rev, message, paths, pending, restartPending }` (the board reboots unless `apply: false`). Signed units (HaLowRouter 1.9, paired): only the changed key paths go out (see Signed management), with `if_rev` (409 `config_conflict`) and a revert timer when a guard rule is hit (`confirmS`, default 180) or asked for; `pending` is the change waiting for its confirm. Every unit: 409 `guard_unacknowledged` until each guard rule hit is in `acknowledge`; 409 `node_pending_confirm` while a change waits for its confirm. Only through an approved phone (`node_unapproved`). The admin login the board's saved config holds afterwards (a changed `sys.admin_pass` or `sys.admin_user`; empty `admin_pass` = unchanged): applied now, it becomes the login the server uses for the unit, and the phone of an RC32 on its USB gets it (`rc32.login.set`). With `apply: false` the board runs its current login until it restarts, and so does the server: the new one is kept as pending, and the first call the unit refuses after its restart (any restart; the server also asks a USB board every minute while a login is pending) is repeated with it, which then becomes the unit's login (the phone is told; audit `node.login.switched`). |
| GET `/nodes/:id/config/history` | V | → `{ revisions: [{ id, rev, … }] }` |
| GET `/nodes/:id/config/history/:rev` | V | `:rev` as for devices; query `secrets=1` (A, audited) → `{ id, rev, config, … }` |
| POST `/nodes/:id/config/rollback` | O | `{ rev, comment?, acknowledge?, confirmS?, autoConfirm? }` → as PUT: the stored revision with its own passwords, applied (as PUT, also only through an approved phone, with the same guard rules). `rev` as for devices (1-18 digits: an `id`; else a `rev`, the newest row with it; 404 when none); comment and audit as for devices. |
| POST `/nodes/:id/join` | A | `{ apId, comment?, acknowledge?, confirmS? }` → as PUT `/nodes/:id/config`: the unit becomes a client of the HaLow network of the access point `apId`: mode, region, SSID and password (or open) from that unit's configuration, both read now; BASEs named for the old network are cleared, the HaLow uplink takes its address by DHCP. The password is in no answer, audit entry or log (encrypted to a unit with signed management). 400 when `apId` is no access point, 409 when the server doesn't know its password |
| POST `/nodes/:id/config/check` | O | `{ config, baseRev? }` → `NodeConfigCheck` `{ ok, errors, warnings, unitSkipped, changed, removed, sends: "partial"\|"whole", sent, guard: [GuardHit], confirmS, local }`: what a save would send, the guard rules it hits, the revert timer it would get, the server's field checks (`local`, the firmware's schema) and, signed, the unit's own validator (POST /api/config/check: `ok`, `errors`, `warnings`; `ok` null and `unitSkipped` when it was not asked). Nothing is saved |
| POST `/nodes/:id/config/confirm` | O | `{}` → `{ node }`: confirms the change waiting on the unit (signed POST /api/config/confirm?rev=), or keeps a new firmware waiting for its verify |
| POST `/nodes/:id/config/revert` | O | `{ confirm: true }` → `{ node }`: reverts the change waiting on the unit now (signed POST /api/config/revert) |
| POST `/nodes/:id/action` | O | `{ action, args?, confirm? }` → board's JSON answer. `action`: `reboot`, `ping` (`host`, `count?`), `scan` (blocking HaLow scan; feeds the coverage map), `scan-start`, `scan-results` (the background scan), `wifi-scan`, `log`, `log-clear`, `fwup-status`, `fwup-check`, `fwup-install` (`version?`, `force?`, `confirm_s?`: force and the verify timer need signed management; signed installs are followed until kept or rolled back: `pending` in the answer), `fwup-confirm` (signed), `uplink-use` (`iface`: eth, halow, wifi, usb, auto), `mesh-use` (`gw`: auto, 1-4), `halow-switch` (`to`: auto, next, 1-4 or a BSSID), `gps-probe`, `display` (`cmd`: next, page N, test, wake, sleep), `lora-ping` (`count?` 1-5), `lora-cmd` (`peer`, `cmd`), `lora-advert`, `factory-reset` (A only, `confirm`: the unit's name; sent marked `dangerous`). Arguments are checked per action (400 for an unknown one). A USB flash mode is never offered. Every action only through an approved phone (`node_unapproved`). Audited: the dangerous ones, ping and scans, failures included |
| POST `/nodes/:id/install-image` | O | `{ imageId, confirmS?: 60-900 (300) }` → `NodeInstallImageResult` `{ message, pending, node }`: installs a [firmware image the server keeps](#firmware-images) as a signed upload (HaLowRouter 1.10 `caps.mgmt.ota`, MGMT.md §12) through the phone or router the unit is reached through (`node.blob`, PROTOCOL.md "Firmware images from the server"), followed like any signed install until kept or rolled back (`pending`). Refused before anything is sent: 409 `node_fw_unsupported` (no `caps.mgmt.ota`), `agent_unsupported` (no `node.blob`), `image_board` (another board), `node_pending_confirm`, `node_in_job`, `node_unpaired`; 403 `node_unapproved`. The unit's own refusal (a hash mismatch: nothing was switched) is 502 `device_error` with its words. Audited (`node.fwup-image`), failures included |
| POST `/nodes/:id/pair` | A | `{ setLogin?: true }` → `NodePairResult` `{ node, kid, method: "basic"\|"signed", login: "generated"\|"kept"\|"failed"\|null, message }`: pairs the unit (X25519, MGMT.md §6) through the phone it is reached through, which must be one an admin approved for it (403 `node_unapproved` for a phone approved only by reaching it first) and relay signed calls (409 `agent_unsigned`); signed with the current key when re-keying, else with the unit's login. While the unit runs its factory admin password (and `setLogin`), a random one is set (encrypted, with a revert timer) and kept as its login. Audited, failures included |
| POST `/nodes/:id/prepare` | A | `{ pair?, setAdminPass?, setApPass?, autoUpdate? }` → `NodePrepareResult` `{ node, kid, fw, pairSkipped, config: { keys, applied, reboot, error } \| null, login: "set"\|null, apPass: "set"\|null, message }`: the RC32 on a phone's (or router's) USB, over its console (`usb.pair`, PROTOCOL.md): pairs it (the board's proof and kid checked before the key is stored), a new random admin password and rescue AP password (kept encrypted), automatic updates. A board whose Wi-Fi carries a network of its ESP32 device (`owns`) keeps its Wi-Fi password: `message` says so. Through an admin-approved agent with `usb.pair` (409 `agent_unsupported`) |
| POST `/nodes/:id/login` | A | `{ confirm: true }` → `{ rev, message, pending, node }`: a new random admin password on the unit (signed, encrypted, revert timer), the unit's login once confirmed |
| DELETE `/nodes/:id` | A | Forgets a unit that is gone (replaced, or a record left from firmware before 1.9 shared its factory MAC): its record, configurations and revisions, readings and links; nothing is sent to the unit, and reported again it comes back as a new unit → `{ ok: true }`. 409 `node_online` while it is online, 409 `node_paired` while the server holds its key (unpair it first, `forgetOnly` when it can't be reached), 409 `node_in_job` / `node_pending_confirm` while something waits on it. Audited `node.delete` |
| POST `/nodes/:id/unpair` | A | `{ confirm: <the unit's name>, forgetOnly? }` → `{ node }`: signed POST /api/mgmt/unpair (marked `dangerous`), then the server forgets the key; `forgetOnly`: the key only (a unit reset or replaced) |
| GET `/nodes/:id/channels` | V | query `region` (`US`…) → `{ region, source: "unit"\|"table", channels: [{ ch, bw, freqKhz, eirpDbm }] }`: the unit's own list (GET /api/channels) when it can be asked, else the firmware's table |
| GET `/nodes/:id/series` | V | query `metric`, `from`, `to`, `bucket?` → `{ points }` |

Node metrics: `link` (`upRssi`, `apRssi`, `rttMs`, `loss`), `system` (`heapKb`, `tempC`, `uptimeS`),
`battery` (`pct`, `voltage`), `clients` (count).

### Signed management (HaLowRouter 1.9)
The wire format is HaLowRouter `docs/MGMT.md` (api 1); the server's signer (`@segap/shared/mgmt`) reproduces its test
vectors byte for byte (`api/test/fixtures/mgmt_vectors.json`). A paired unit gets signed calls only (the board on a
phone's USB too, unless that phone can't sign: then its login, over USB); a unit before 1.9 keeps the Basic path.
- **Signed calls.** Each request carries `X-HLR-Auth` under the unit's key, bound to a nonce the unit issued (the last
  answer's `X-HLR-Next`, else the open GET /api/mgmt, which with a challenge also proves which unit answers). The query
  is signed and sent with its keys sorted byte-wise; a POST always has `Content-Type: application/json`. Every answer
  must carry a valid `X-HLR-RSig`, else 502 `node_signature`. One signed call per unit at a time.
- **Changes.** Only the key paths that changed are sent (arrays whole, a BASE with its name, never the legacy `wan.*`
  keys, never the unit's own `rev` or `*_set` flags); secrets AES-256-GCM encrypted under the unit's key with the path
  as the AAD (a masked secret sent back blank means "unchanged"); `if_rev` = the unit's rev of the stored base. The
  unit's saved configuration is read back and stored as the revision. Revisions keep secrets the unit masks (carried
  from what the server knows).
- **Guard rules** (`GuardHit` `{ rule, paths, reason }`, `GUARD_RULES` in shared): `halow-radio` (halow.mode, ssid, pass,
  open, region, channel, bw, tx_power_dbm), `halow-bases` (bases, bases_only, failback, fail_s), `halow-mesh` (mesh_*),
  `halow-ap` (on an AP: beacon_tu, dtim, max_stas, halow.lan.*), `uplinks` (wan.order, wan.ifs.halow.*), `wifi-uplink`
  (wifi.mode to or from sta/apsta, wifi.sta_* in those modes), `eth-uplink` (eth.mode to or from wan), `sharing`
  (sys.share_clients), `hostname`, `login` (sys.admin_user, admin_pass), `remote-admin`, `usb` (usb.*), `lora-xiao`
  (lora.* on a XIAO). Each needs an acknowledgement; on a unit with commit-confirm the change goes with a revert timer.
  POST `/nodes/:id/bases` stands for `halow-bases` itself.
- **The confirmer** (background, every 5 s while something is pending) moves `pending`: after a restart the change
  needs (a new boot seen: another boot id, `sys.boot` in a signed status from 1.10 or the open GET /api/mgmt, else a later
  boot time), a signed read must show the expected rev; with `autoConfirm` it then confirms. When the
  unit's timer runs out a signed read tells whether it reverted. Firmware installs started signed are followed the same
  way (the new version running and waiting for its verify → POST /api/fwup/confirm; the old one back → `reverted`).
  Restarts nobody expected are counted (`reboots`) and audited. A cut-off unit reverts by itself: the server's part is
  only to confirm what it can read back.
- **Route trust.** A paired unit's new address from a clients list (unauthenticated) becomes its address only once a
  signed GET /api/mgmt from it proves the unit answers there. Units are keyed by the sharing's `fm` (factory MAC) when it
  carries one.
- **Keys** are stored encrypted like the other node secrets (`nodes.mgmt_key_enc`), never returned, logged or audited.
- **Audit**: `node.config.put` / `node.config.rollback` (`details`: route, `revBefore`, `revAfter`, `paths`,
  `acknowledge`, `confirmS`, `ok`, `error`), `node.config.confirmed` / `reverted` / `failed` / `unexpected_reboot`,
  `node.fwup.*`, `node.mgmt.pair` / `unpair` / `prepare` / `prepared`, `node.login.rotate`, `node.config.changed_on_phone`,
  `node.<action>`; failures too.

### Routing through a tunnel
How the server reaches a unit for a signed call (`services/routing.ts`):
1. the board on a phone's (or router's) USB: directly, by its serial;
2. a unit the phone routes to (its address on the phone's USB link or in its "Networks behind the RC32", the link in
   "Phone is the router" mode, NAT not on on that board's HaLow LAN; or nothing known about the phone's configuration):
   directly, by its address, unless the server reached it through a tunnel last (`relay`), kept while it works;
3. otherwise through the tunnel of a **via unit**: the nearest unit above it in the clients tree that is the board on a
   connected agent's USB, paired, reporting `caps.mgmt.tunnel`, through an agent with the capabilities `node.sign` and
   `node.tunnel` (the destination is the unit's address as listed); or, to manage up the tree, a station of the unit
   that is such a board (the destination is that station's uplink gateway, its clients entry's `gw`); or a station
   beside it on the same access point; or, for a mesh point, any gateway of its mesh (one /24), whichever it uses;
4. otherwise directly anyway (the phone answers why not).

A direct call the agent refused or could not open (`forbidden`, `unavailable`: nothing reached the unit) is sent once
more, with the same signature, through the tunnel when there is one; a GET also after a timeout. Leases (a signed
`POST /api/mgmt/tunnel` on the via unit, PROTOCOL.md "Tunnels") are kept per (agent, via unit) until 30 s before they
expire; a `token` refusal drops the lease and the call is tried once more with a new one. Only signed calls go through a
tunnel: a unit reachable only that way is paired over USB or its LAN, and its restarts are told by the boot id of a signed
status read (`sys.boot`, HaLowRouter 1.10), before 1.10 by its uptime (the open GET /api/mgmt does not go through tunnels).

### Jobs
Changes to several units at once, run by the server step by step in the background (every 3 s), persisted
(`node_jobs`, `node_job_units`, `node_job_events`, migration 014: they survive a restart of the server) and audited at
every step. Types: `server/shared/src/jobs.ts`. A unit is in at most one job; while it is, no other change, restart,
uplink move or firmware action goes to it (409 `node_in_job`). Every unit of a job must be online, managed signed
(HaLowRouter 1.9, paired) through a phone approved for it, with commit-confirm (config jobs) or firmware verify (rollouts),
nothing pending on it.

| Method, path | Role | Body → response |
|---|---|---|
| GET `/jobs` | V | query `kind?`, `state?`, `nodeId?`, `limit?` (≤200, default 100) → `{ jobs: [JobSummary] }`, newest first |
| GET `/jobs/:id` | V | → `{ job: JobDetail }` |
| POST `/jobs/network/plan` | O | `NetworkJobRequest` → `NetworkJobPlan`: what the job would do (nothing is saved; it reads the AP signed for the stations it lists now) |
| POST `/jobs/network` | O | `NetworkJobRequest` → `{ job }`: starts a network job; 409 `job_refused` (`details.plan`) unless the plan is clean, 409 `guard_unacknowledged` (`details.guard`) until `acknowledge` lists the guard rules the change hits (`halow-radio`, `halow-ap`) |
| POST `/jobs/template` | O | `{ templateId, nodeIds, waveSize?: 1-50 (1), confirmS?: 60-900 (180), acknowledge?, comment? }` → `{ job }`; 409 `job_refused` (`details.problems`), 409 `guard_unacknowledged` for the rules the template hits on any unit |
| POST `/jobs/rotate` | A | `{ nodeIds, secrets: ["sys.admin_pass" \| "wifi.ap_pass"], waveSize?, confirmS?, comment? }` → `{ job }` |
| POST `/jobs/firmware/plan` | O | `{ nodeIds, version }` or `{ nodeIds, imageId }` → `FirmwarePlan` (reads each unit's update state signed; `image`: the server image, null from the release channel) |
| POST `/jobs/firmware` | O | `{ nodeIds, version? \| imageId?, confirmS?: 60-900 (300), comment? }` → `{ job }`; with `imageId` the version is the image's (400 when a given `version` is not); 409 `job_refused` (`details.problems`) |
| POST `/jobs/:id/cancel` | O | `{ reason? }` → `{ job }`: stops a running job (409 `conflict` otherwise): no unit starts after it, nothing the job holds is confirmed (those units go back by themselves); a template wave's changes under way are confirmed as usual |
| GET `/templates` | V | → `{ templates: [NodeTemplate] }` |
| GET `/templates/:id` | V | → `{ template }` |
| POST `/templates` | O | `{ name, description?, config }` → `{ template }`; 400 `invalid` with `details` (`"<path>: <why>"`) for a key path a template may not set |
| PUT `/templates/:id` | O | same → `{ template }`: a masked secret (`"••••••"`) keeps the stored one |
| DELETE `/templates/:id` | O | → `{}`; 409 `conflict` while a running job applies it |

**Network job** (`NetworkJobRequest` `{ apId, change, stationIds?, confirmS?, stationConfirmS?, acknowledge?, comment? }`;
`change`: `{ region?, channel?, bw?: 1|2|4|8, ssid?, pass?: <8-63 printable> | { generate: true }, open?, lan?: { ip?, mask?,
nat?, dhcp?, dhcp_start?, dhcp_end?, lease_min? } }`). The AP's radio changes only this way.
- **Who is in it**: the AP and every station it lists (units under it over HaLow, and every HaLow MAC its status lists as
  associated). Refused unless each is paired, managed signed, with commit-confirm, and in the job (`stationIds`, when
  given, must be exactly those; a MAC the server knows no unit for is a problem). The network's keys (region, SSID,
  password, open) go to the AP and every station; the channel, width and HaLow LAN to the AP only: a station that gets
  nothing is only checked to come back (`unchanged`).
- **Timers**: the AP's `confirmS` (Ta, default 240, 60-600), the stations' `stationConfirmS` (Ts, default
  `min(900, Ta + max(240, 45 × stations))`, at least Ta + 120). The AP's timer must run out before any station's: the job
  stops (nothing more applied) when applying the stations took too long for that.
- **Steps**: (1) a new HaLow LAN: the phone the AP is on gets the new subnet added to its USB link's "Networks behind the
  RC32" (`config.put`, as a save in the app); (2) the stations, one by one, each with Ts (it restarts into the change and is
  cut off until the AP changes too); (3) the AP with Ta; (4) verify: the AP shows the change (a signed read of its
  `sys.config_pending`), then each station is back with its change (or, unchanged, back on the AP's list read after its
  restart), reached at its new address when the LAN changed (the address moves after a signed proof, as always); (5)
  the phone is handed the confirms signed in advance (PROTOCOL.md "Pre-signed confirms"), then the AP is confirmed, then
  each station; the arm is cancelled; the link keeps only the subnet the AP ended with. Nothing is confirmed before every
  unit was read back. If a unit refuses its change, the AP does not come back with it, or a station is not back before
  the AP's revert time (less than 30 s left), the job stops: nothing more is confirmed, every unit goes back by itself
  (the AP at Ta, the stations at Ts), and the job follows them until each one's outcome is known (`settled`).
- **Passwords**: `pass: { generate: true }` makes a random 24-character password; a given or made password is sent only
  encrypted (MGMT.md §7), kept encrypted in the job until applied and in the units' revisions; `params.change.pass` says
  `"generated"` or `"set"`.
- **After a restart of the server**: a job that was applying stops (what reached the units reverts by itself); one that
  was verifying goes on from fresh reads; one confirming whose AP was not confirmed yet verifies everything again; one
  whose AP is confirmed confirms its stations, each after a fresh read.

**Template and rotation jobs**: the units go stations first (a unit after the units of the list it is the AP of), then as
given, in waves of at most `waveSize`; a unit never shares a wave with a unit the server reaches it through (the relay of
its tunnel, or the board on the USB of the phone or router that reaches it by address), whose restart would cut it off
mid-wave. A unit the server can't reach before anything was sent to it (offline, its phone not connected, the phone
can't open the way to it) waits, `waiting` with the reason, and is tried again for up to 5 minutes before it fails.
Each unit's change (the template's leaves set over its configuration read fresh; for a
rotation a random 24-character admin password and a 16-character rescue AP password, the latter only on boards with
Wi-Fi) goes with a revert timer and the confirmer confirms it once it reads it back; a unit the template changes nothing
on is `skipped`. The next wave starts when every unit of the wave is confirmed or skipped; a failed or reverted unit
fails its wave and the job stops (later waves `cancelled`). A rotated admin password becomes the server's login for the
unit once confirmed (and the phone's, for a board on its USB). Templates may not set the HaLow network's keys
(`halow.mode`, `ssid`, `pass`, `open`, `region`, `channel`, `bw`, `halow.lan.*`), `sys.hostname`, `sys.admin_pass`,
`wifi.ap_pass`, what a unit only reports, nor the legacy `wan.*` keys; their secrets (`wifi.sta_pass`, `lora.link.key`) are
kept encrypted and shown masked.

**Firmware rollouts**: one lane per access point (a unit's lane: itself when it is an AP, its parent when that is an AP,
else its parent or itself); lanes run side by side, one unit at a time in each, stations first and the AP last. Each unit
is checked first (POST /api/fwup/check, then GET /api/fwup: idle, no error, a clock set, nothing on trial; it is
`skipped` when it runs the version already), installed with `version`, `confirm_s` and `force` when the version is not
newer than the one it runs (a reinstall or a downgrade), then followed: the new firmware is kept (POST /api/fwup/confirm)
only once the unit runs it and answers a signed read, and, for an AP, once every station it had before the install is
back on it (else it is left to roll back after 3 minutes of waiting). A firmware that rolled back (`reverted`), an error
or a failed check stops the rollout: the units under way finish, no other starts (`cancelled`).

**From a server image** (`imageId`, [Firmware images](#firmware-images)): the same lanes and checks (no release check and no
clock needed; every unit must also take signed uploads, `caps.mgmt.ota`, be reached through an agent with `node.blob` and be
of the image's board), each unit installed as a signed upload with `confirm_s` instead of from the release channel (no
`force`: a unit takes any image of its board). The image is handed once to each agent the units are reached through (blob
`job<id>-…`, `node.blob.put` in 192 KiB pieces) and reused for every unit behind it; it is dropped there (`node.blob.drop`)
once no unit of the rollout is left to install through that agent, and when the rollout ends. An agent that lost it (it
restarted, or dropped it after 15 minutes) gets it again. The image can't be deleted while the rollout runs. `JobSummary.imageId`.

**Restarts** (the confirmer and the rollouts): a unit's boot id tells them, `sys.boot` in a signed status read (HaLowRouter
1.10), else the open GET /api/mgmt's `boot` (not through a tunnel); a unit before 1.10 reached through a tunnel by its uptime.

**Mesh jobs** (kind `mesh`): a HaLow mesh's revision applied to its members, the gateways in a network job's AP place: see
[HaLow meshes and units in config sets](#halow-meshes-and-units-in-config-sets). **A config set's units**: a template job
without a template (`params.setId`), started by the system: see the same section.

`JobSummary`: `{ id, kind: "network"|"template"|"rotate"|"firmware"|"mesh", state: "running"|"done"|"failed"|"cancelled", phase,
title, message, settled, createdAt, startedAt, finishedAt, user, counts: { total, ok, failed, active, waiting, cancelled },
apId, templateId, version, imageId, waveSize, wave }`; `JobDetail` adds `params` (never a secret), `units: [JobUnit]` and `log`
(`[{ at, nodeId, level, message }]`, at most 500). `JobUnit`: `{ nodeId, name, role: "ap"|"station"|"unit", lane, wave, seq,
state, paths, confirmS, unitRev, pendingId, deadline, message, fwBefore, fwAfter, relay, verifiedAt, startedAt, finishedAt }`
with `state` one of waiting, checking, applying, applied, installing, verifying, verified, confirming, confirmed,
unchanged, skipped, failed, reverted, cancelled. The live socket sends `{ type: "job", job: JobSummary }` at every step.

Audit: `job.create`, `job.done`, `job.failed`, `job.cancel`, `job.arm` (target `job`), and per unit `node.config.put` /
`node.fwup-install` with `details.jobId`, `node.config.confirmed` / `reverted` / `failed`, `node.fwup.*`,
`node.confirm.delivered` (the phone's delivery of a pre-signed confirm, `details.signed`/`ok`: the unit's answer checked);
`template.create` / `update` / `delete`.

### Firmware images
HaLowRouter application images (.bin) the server keeps and installs itself, so units without internet (and sites without
it, fed once) are updated from the server: on a unit's page (`POST /nodes/:id/install-image`) or in a firmware rollout
(`imageId`). Types: `server/shared/src/firmware.ts`. Kept in the database (`firmware_images`, migration 015: the image as
`bytea`, at most 8 MiB, one per SHA-256), so a database backup has them.

| Method, path | Role | Body → response |
|---|---|---|
| GET `/firmware-images` | V | → `{ images: [FirmwareImage] }`, newest first |
| GET `/firmware-images/:id` | V | → `{ image }` |
| POST `/firmware-images` | A | the image as the body, `Content-Type: application/octet-stream` (else 415), at most 8 MiB (else 413); query `filename?`, `version?`, `board?: rc32\|xiao\|xiaoe`, `notes?` → `{ image }`. 400 `invalid` for a file that is not a HaLowRouter application image (`details`: the problems), a `version` the image does not carry, a `board` that is not its tag's; 409 `conflict` for an image stored already (`details.imageId`) |
| POST `/firmware-images/import` | A | `{ version, boards: ["rc32"\|"xiao"\|"xiaoe"], notes? }` → `FirmwareImportResult` `{ images, skipped: [{ board, reason }] }`: downloads the release's `SHA256SUMS.txt` and each board's asset (`HaLowRouter-v<v>.bin`, `HaLowRouter-xiao-v<v>.bin`, `HaLowRouter-xiao-elecrow-v<v>.bin`) from GitHub, checks each against it and as an upload, then stores them all (or none: 502 `release_unavailable`, 400 `invalid`). A board the release has no asset for, or whose image is stored already, is skipped |
| GET `/firmware-images/:id/download` | A | → the image (`application/octet-stream`, `Content-Disposition: attachment`, `X-Content-SHA256`) |
| PATCH `/firmware-images/:id` | A | `{ notes: string \| null }` → `{ image }` |
| DELETE `/firmware-images/:id` | A | → `{}`; 409 `conflict` while a running rollout or an install uses it |

`FirmwareImage`: `{ id, filename, version, board, halow, tagged, size, sha256, notes, source: "upload"|"github", sourceUrl,
createdAt, user, inUse }`.
- **What is stored** (shared `inspectImage`): an ESP32 application image (magic 0xE9 and the ESP-IDF application descriptor
  at offset 32; a merged image with the bootloader and partition table is refused), with at most one board tag
  `HLRBOARD=<board>;HLRHALOW=<backend>;` read as the firmware's `imgtag.cpp` does (conflicting tags refused; none: an RC32
  image of HaLowRouter 1.1.x or older; a XIAO image must use the Morse backend). Its version comes from the image's own
  `HaLowRouter/<version>` text (the firmware's update client name); a version an admin gives must be in the image (as the
  firmware's release script checks).
- **Which unit takes it** (checked before anything is sent; the unit checks again itself): the image's board is the unit's
  (`sys.board`); signed management (paired), HaLowRouter 1.10 (`caps.mgmt.ota`), through an agent with `node.blob`.
- **An install**: the unit's update state is read (idle, nothing on trial) and its boot id; the agent the call goes through is
  handed the image (`node.blob.put`, in order, 192 KiB decoded each), a signed read keeps a fresh nonce, then `node.http`
  POST `/api/ota?confirm_s=&sha256=&size=` with `bodyBlob` and `X-HLR-Auth` signed with MGMT.md §12's fixed fields 5-7
  (`multipart/form-data`, `0`, the `sha256` argument); through a tunnel when the unit is reached that way (the image goes to
  the agent, the upload through the tunnel). The unit checks the length and hash before it switches (else 400 `image hash
  mismatch`, nothing switched: 502 `device_error`), then boots the image on trial; the confirmer keeps it once it runs
  (`pending`), records a roll back (`reverted`), and follows a reinstall of the version it runs until the restart and its
  verify note. The blob is dropped afterwards, whatever the unit answered.
- **Audit**: `firmware.image.upload` / `import` / `download` / `update` / `delete`, `node.fwup-image` (with the image's id
  and SHA-256), failures included.

### Firmware for ESP32 devices
SegAP for the ESP32-P4 and for its radios (C5, C6), kept here and offered to the devices from 0.4 on (`services/updates.ts`; types:
`shared/src/updates.ts`). In the database (`segap_images`, migration 024, at most 8 MiB each, one per SHA-256).

| Method, path | Role | Body → response |
|---|---|---|
| GET `/segap-images` | V | → `{ images: [SegapImage], settings, boards, waiting }`. `boards`: of this server's devices, as far as they have said it. `waiting`: devices that get the default (below) at their next connection |
| POST `/segap-images` | A | the file as the body (`application/octet-stream`); query `filename`, `notes?`, `test?: 0\|1` → `{ image }`. 400 `invalid`: not such a file, damaged, or it doesn't say what it is for; 409: stored already |
| GET `/segap-images/releases` | A | → `{ releases: [{ version, name, test, published, url, boards, radios }] }`: SegAP's releases for the ESP32 on GitHub (tag `esp32-v<version>`) |
| POST `/segap-images/import` | A | `{ version, boards: ["osptek-p4c5-rev1", …] }` → `{ images, skipped: [{ file, reason }] }`: the firmware for these boards and the release's files for radios, each checked against its `SHA256SUMS`. A wrong SHA-256 ends it (502 `release_unavailable`); what was stored before stays |
| PATCH `/segap-images/:id` | A | `{ notes?, test? }` → `{ image }` |
| DELETE `/segap-images/:id` | A | → `{}` |
| PUT `/segap-updates` | A | `{ offer: "newest"\|"release"\|"fixed", version, timezone, defaults: { auto, hour, test } \| null }` → `{ settings }` |
| POST `/segap-updates/default` | A | → `{ written, waiting, failed: [{ name, reason }] }`: the default into the configuration of every ESP32 device that has none |

- **What a file is for** it says itself (shared `inspectSegapFile`): a board's firmware by the text `SEGAP-BOARD:<id>-rev<n>` in it (or, without it, its
  release's file name), with its project and version; a radio's file by its head (`esp32/radio/radio_image.h`: chip, build, SHA-256). Board and chip
  revision must agree. A device is offered only files of its own board with revision, its project, and its radio's chip.
- **Which version**: `fixed`: that one; `release`: the newest that is no test version; `newest`: the newest that the device takes by itself (test versions
  only where `esp32.update.test` is on), or a newer test version when there is no such one, for an install by hand. Of a radio's files the highest build. By
  itself a device installs only what is newer than its own.
- A change of files or settings reaches connected devices at once (`updates.offer`), the others after their next `welcome`.
- **The device's permission**: firmware that only this server vouches for is taken, by itself or from here, only while "Firmware from the management server"
  (or "Remote access for tests") is on at the device's own page. No request here can switch that on, and `esp32.update.auto: "server"` alone doesn't either.
- **The default for automatic updates** is written into `esp32.update` of a device that enrolls and has none (or, enrolled with 0.3, at its first connection
  with 0.4), as a revision of its own. From then on it is the device's setting: a later change of the default changes no device.
- `timezone`: the hour of automatic updates is meant in it (default: this server's own).
- **Audit**: `segap.image.upload` / `import` / `update` / `delete`, `segap.updates.settings`, `device.update.install` (asked for here), `device.update.server`
  (a file of this server went to a device; `automatic`: it came for it by itself), `device.update.default`, `device.things.*`.

## HaLow meshes and units in config sets
Global config → HaLow (CONFIG-SETS.md sections 1.5, 2 and 5). Types: `server/shared/src/meshes.ts` (bodies and answers),
`server/shared/src/meshes/plan.ts` (the planner, `planMesh`, pure), `server/shared/src/configsets.ts` (`NodeSetState`,
`SetUnitState`). Storage: migration 020 (`meshes`, `mesh_revisions`, `mesh_members`: a unit is a member of at most one
mesh; the job kind `mesh`), migration 019 (`nodes.config_set_mode` / `config_set_id`, `node_set_state`).

| Method, path | Role | Body → response |
|---|---|---|
| GET `/meshes` | V | → `{ meshes: [MeshSummary] }` (by name) |
| POST `/meshes` | A | `meshCreateSchema` `{ name, description?, doc: MeshDoc }` → `{ mesh: MeshView }`; 409 `conflict` for a name taken or a member of another mesh (`details.units`), 400 for an unknown unit |
| GET `/meshes/:id` | V | → `{ mesh: MeshView }`: the document (password masked) and its plan over the stored configurations (what keeps a unit out of a job now, offline, not paired, in another job, as unit warnings) |
| PUT `/meshes/:id` | A | `meshPutSchema` `{ name, description, doc, baseRev }` → `{ mesh }`: a new revision; 409 `conflict` (`details.rev`) when `baseRev` is not the current revision; the mask keeps the stored password |
| DELETE `/meshes/:id` | A | → `{}`: the members keep their configuration (the server stops managing their mesh keys); 409 while its job runs |
| POST `/meshes/:id/plan` | A | `{ doc }` → `MeshPlan` (nothing is saved): the planner over the stored configurations, with what keeps each unit out of a job now as its problems; `guard` (the rules an apply must acknowledge) and `timers` (the defaults) |
| POST `/meshes/:id/apply` | A | `meshApplySchema` `{ confirmS?, pointConfirmS?, acknowledge?, comment? }` → `{ jobId }`: applies the current revision as one job of kind `mesh`; 409 `job_refused` (`details.plan`), 409 `guard_unacknowledged` (`details.guard`), 409 `conflict` while its job runs; `jobId` null when every member runs the revision already (it is marked applied) |
| GET `/meshes/:id/live` | V | → `MeshLive` |
| POST `/meshes/:id/units/:nodeId/use` | O | `{ gw: "auto" \| "1"-"4" }` → `{}`: a point uses gateway k until it restarts, or chooses by itself again; 404 for a unit not in the mesh, 409 for a gateway, 409 `node_in_job` |
| GET `/halow-networks` | V | → `{ networks: [HalowNetworkSummary] }`: each access point (`kind: "ap"`, its node id, SSID, region, channel and width from its configuration) with its stations, then each mesh (`kind: "mesh"`) with its members |
| GET `/nodes/:id/config-set` | V | → `{ state: NodeSetState }` |
| PUT `/nodes/:id/config-set` | A | `assignmentSchema` `{ mode: "inherit" \| "set" \| "none", setId? }` → `{ state }`: audited; the unit then syncs with the set it follows now (it keeps its configuration either way) |

**A mesh** (`MeshDoc`): `region`, `channel` and `bw` (from the region's table), `ssid` (the mesh ID), `pass` (WPA3-SAE, 8-63
printable characters, `{ generate: true }`: a random 24-character one, the mask `"••••••"`: the stored one; `null` with
`open: true`), `subnet` (a private `/24`), `txPower?` (`halow.tx_power_dbm` on every member; absent: each unit's own),
`restrictPeers` and `members: [{ nodeId, role: "gateway" | "point", gw?, prio?, select?, failbackS?, failS?, peers? }]`. Only
RC32 units on the Heltec backend can be members (a XIAO, the Morse backend, `sys.caps.mesh_gw_max` 0 or an unknown board
are problems; the plan reads a unit's status first when its board is not known yet).

**The plan** (`MeshPlan`: `ok`, `problems`, `warnings`, `units: [MeshPlanUnit]`, `guard?`, `timers?`), the firmware's rules
(HaLowRouter firmware/README.md "Mesh with several gateways"):
- gateways: 1 to 4, numbered 1-4 (a gateway's own `gw`, else the lowest free number in member order); gateway k gets
  `halow.mode` `mesh_gw`, `halow.mesh_gw_id` k, `halow.mesh_prio` (`prio`, default 5), `halow.lan.ip` `<subnet>.k`,
  `halow.lan.mask` `255.255.255.0`, `halow.lan.dhcp` on with `dhcp_start` / `dhcp_end` `.100+25(k-1)` / `.124+25(k-1)`,
  `halow.lan.nat` on, `sys.dns_proxy` on;
- points: `halow.mode` `mesh_point`, `halow.mesh_select` (`select`: `auto` default, `1`-`4`, `off`),
  `halow.mesh_failback_s` (`failbackS`, 60), `halow.fail_s` (`failS`, 40), `sys.dns_proxy` on unless `off`;
- every member: `halow.region`, `channel`, `bw`, `ssid`, `pass` and `open` (an open mesh: `open` on, no password),
  `halow.tx_power_dbm` when set, and `halow.mesh_peers` (one key path: the firmware's 4 entries, upper case, `""` for
  none): with `restrictPeers` the HaLow MACs of the member's `peers` (at most 4), else none (any unit with the mesh ID and
  password peers). A unit whose configuration has no `mesh_peers` counts as having none (the firmware's default);
- `MeshPlanUnit`: `{ nodeId, name, role, gw, ip, pool, target, changes, problems, warnings }`: `target` by key path (the
  password masked), `changes` the key paths that differ from its stored configuration (all of them when it is not
  known yet), its router IP and pool for a gateway;
- problems: no gateway, more than 4, a number given twice, a unit listed twice, a unit that is not one or cannot mesh, a
  unit in another mesh, a channel the region's table does not have at that width, a subnet that is not a private /24, a
  closed mesh without a password, a point preferring a gateway number no gateway has, no number left for a fifth
  gateway; with `restrictPeers` a member with no peer listed (an empty list would let it peer with any unit), more than 4
  peers, a peer that is not a member, itself, or a peer whose HaLow MAC the server does not know yet;
- warnings: more than 8 points per gateway (the firmware lists 8, about 16 live leases each), an open mesh, a gateway's
  settings on a point (or a point's on a gateway: not used), peers listed without `restrictPeers`, a peer that does not list
  the member back, a point with no chain of mutually listed peers to a gateway, an access point whose stations are not
  in the mesh (they lose it), a configuration not known yet;
- `guard`: the guard rules the members' changes hit (`halow-radio`, `halow-mesh`, `halow-bases` for `fail_s`, `halow-ap`
  for an access point's HaLow LAN), each with its paths; `timers`: `{ gateway: 240, point: min(900, gateway + max(240,
  45 × points)) }`.

**Apply** (a job of kind `mesh`; [Jobs](#jobs)): every member's configuration is read fresh and the plan made again; it must be
clean, with every member online, managed signed through an approved phone, with commit-confirm (and encrypted secrets
when the password changes), in no other job. Then, as a network job with the gateways in the AP's place: the points that
change first, each with the longer revert timer (`pointConfirmS`, at least `confirmS` + 120 s, at most 900), the
gateways last with `confirmS` (60-600, default 240), each group in its order (a member the server reaches through another
one first: the board on the phone's USB last of all); the gateways' timer must still run out before the points' when they
are applied (else nothing more is applied). Then every gateway must be back with the change (a signed read of its
`sys.config_pending` naming the job's revision; a member that changes nothing: back in its mode), then every point (at a
new address, after its signed proof, when it moved); the phone is handed the confirms signed in advance, and the gateways
are confirmed, then the points. If a member refuses its change, a gateway is not back before its revert time, a point is
not back before the gateways' revert time (less than 30 s left) or a member no longer waits for the change, nothing more
is confirmed and every member goes back by itself (the gateways first: their timers are shorter); the job follows them
until each one's outcome is known. Members that change nothing are `unchanged`. In `node_job_units` the gateways are role
`ap` (wave 1) and the points `station` (wave 0); `data.meshRole` says which, `data.target` what it gets (never the
password: the job keeps it encrypted until it is applied, `params.pass: "set"`). On success `meshes.applied_rev` is the
job's revision (`params.meshRev`) and the mesh is `applied`. After a restart of the server: a job that was applying stops,
one confirming whose gateways are not all confirmed verifies every member again. A member removed from the mesh keeps its
configuration.

`MeshSummary.status`: `applying` (its job runs), `applied` (its members run the current revision), `failed` (its last job,
of the current revision, failed or was cancelled), `never` (never applied) or `changed` (edited since it was applied).

**Live view** (`MeshLive` `{ units: [MeshLiveUnit], readAt }`): for each member, its status read fresh over the signed path
when it can be (else the status stored last), its `halow.mesh` parsed: `reportedMode` (`halow.mode`), `selectedGw` (a point:
`selected_id`), `manual` (chosen with Use: `pinned`), `heard` (`gws`: `{ gw, ip, internet, prio }`), `conflicts` (the texts
the unit reports, most severe first), `rssi` (`halow.rssi`), `statusAt`. **Use** is the unit's POST `/api/mesh/use?gw=`
(the `mesh-use` action), until it restarts: a persistent preference is the member's `select`, then Apply.

**Units in config sets** (CONFIG-SETS.md 1.5): a unit follows its own set (`mode: "set"`, `via: "unit"`), its site's
(`via: "site"`), the default set (`via: "default"`), or none. The server compares the unit's stored configuration with the
set's `halow.config` at its key paths, leaving out the paths the unit's mesh owns (`halow.mode`, `region`, `channel`, `bw`,
`ssid`, `pass`, `open`, `fail_s`, `halow.lan.*`, `halow.mesh_*`, `sys.dns_proxy`, and `halow.tx_power_dbm` when the mesh
sets it) and those of a section the unit does not have (a XIAO has no `wifi`). The units that differ and can be changed now
go into one wave job: kind `template` without a template (`templateId` null), `params: { setId, setRev, setName, system,
manual }`, waves of 2, each change with a 180 s revert timer, started by the system (`user` null) or by the user of a
**Sync now** or an assignment; the guard rules the changes hit count as acknowledged (the admin who saved the set stood
for them) and are kept in the job's `acknowledge`; `node_job_units.data` keeps each unit's `setPaths` and `setHash`. The
values come from that set revision (`config_set_revisions`, secrets decrypted only to be sent encrypted). `NodeSetState.status`
/ `SetUnitState.status`: `in-sync`, `pending` (offline, its phone not connected, not managed signed, in another job, its
configuration not known yet: `message` says which), `syncing` (in the set's job, `jobId`), `drift` (it ran the set's values
and no longer does), `failed` (refused, reverted, or it keeps other values after its change: not retried by itself for
the same values, `node_set_state.failed_hash`, only by Sync now or when the set's values change) or `none`. The job's
outcome is written back after each of its steps: confirmed or skipped units `in-sync` (`appliedRev` the set's revision),
failed ones `failed`, units the stopped job never started `pending`. Rounds: when a set is saved (services/configsets.ts),
when a unit's set changes, on Sync now, and every 5 minutes (`unitRound`: the configuration of each online unit in sync
is read again first, so a change made on the unit shows as drift and is put back).

**Audit**: `mesh.create`, `mesh.update`, `mesh.delete`, `mesh.apply`, `mesh.applied` (target `mesh`), the job's
`job.create` / `job.done` / `job.failed` / `job.arm` and per unit `node.config.put`; `node.mesh-use` (failures included);
`node.config-set` (an assignment), `config-set.units.sync` (a job for a set's units, or a Sync now; `details.automatic`).

## Access policy
The fleet-wide access policy (ACCESS-POLICY.md): one policy for every SegAP network, client, HaLow board, the
tailnet and the internet. Saving doesn't change any device; applying does.

| Method, path | Role | Body → response |
|---|---|---|
| GET `/policy` | V | → `PolicyView` `{ rev, policy, savedAt, savedBy, comment, appliedRev, appliedAt, tailnet: { canRead, canWrite, writtenAt, writtenRev, lastError, canRollback } }` |
| PUT `/policy` | A | `{ policy, baseRev, comment? }` → `PolicyView`; 409 `conflict` (`details.rev`: the current revision) when `baseRev` isn't it (`null` for the first) |
| POST `/policy/check` | O | `{ policy }` → `{ problems: [{ path, message }], warnings: [{ rule, message }], devices: [PolicyDeviceShare], tailnet: { managed, canRead, canWrite, grants, block, current, error } }`; with a policy file it can read, Tailscale validates the block (`tailnet.error`) |
| POST `/policy/apply` | A | `{ rev, tailnet?: true }` → `{ rev, devices: [{ deviceId, name, result: pushed\|unchanged\|pending\|skipped\|failed, message }], tailnet: { result: written\|unchanged\|skipped\|failed, message } }`; 400 when the revision has problems |
| POST `/policy/test` | V | `{ src, dst, port?: "*", policy? }` → `{ decision: allow\|deny\|settings, rule, explanation, enforcedBy }` (the saved policy unless `policy` is given) |
| GET `/policy/targets` | V | → `{ targets: [{ value, label, group, detail? }] }`: networks, clients, SegAP devices, boards, tailnet tags, groups, users, autogroups |
| GET `/policy/revisions` | V | → `{ revisions: [{ rev, savedAt, savedBy, comment, rules, applied }] }` (newest first, 200) |
| GET `/policy/revisions/:rev` | V | → `{ rev, policy, savedAt, savedBy, comment }` |
| POST `/policy/rollback` | A | `{ rev, comment? }` → `PolicyView`: that revision's policy saved as the newest (apply it afterwards) |
| POST `/policy/tailnet/rollback` | A | → `{ result, message }`: the tailnet block as it was before the last write |
| GET `/devices/:id/acl` | V | → `{ share, pushedRev, pushedAt, pushError, status, capable }`: the device's share and what it reported |

`PolicyDeviceShare`: `{ deviceId, name, platform, online, enforcement: yes|no-cap|no-firewall|nothing, share, changed, status }`
(`share`: the `acl` it gets, null when no rule concerns it; `status`: its telemetry `acl`).

- **Applying:** each SegAP device whose share changed gets it through `config.put` (a configuration revision
  "access policy rev N"); devices without the capability `acl` are `skipped`, devices offline are `pending` and
  get it at their next hello. The tailnet block is written when the policy manages the tailnet and the
  credential can write the policy file (`skipped` otherwise); a policy without `tailnet.manage` removes the block.
  A policy file edited between SegAP's read and write is read again once.
- **Device configurations:** `PUT /devices/:id/config` and its rollback keep the device's share as the policy set
  it (`acl` isn't edited per device).
- Audit: `policy.save`, `policy.apply`, `policy.tailnet.write`.

## Address plan
Unique subnets for every SegAP network (ADDRESS-PLAN.md): a pool, a block per device, renumbering.

| Method, path | Role | Body → response |
|---|---|---|
| GET `/addressing` | V | → `{ settings: { enabled, pool, blockPrefix }, devices: [{ deviceId, name, platform, online, block, managesItself, networks: [{ id, name, cidr, enabled, segments?: [{ on, cidr }], issues }] }], issues }` (`issues`: networks outside their block or overlapping another SegAP network; `segments`: an ESP32 device's subnets of the network on further radios and ports, as it reported them) |
| PUT `/addressing` | A | `{ enabled, pool }` → `{ result, view }`: turning it on (or a new pool: every block given out again) renumbers every SegAP device |
| POST `/addressing/renumber` | A | `{ deviceId? }` → `{ result, view }` |

`result`: `{ devices: [{ deviceId, name, result: renumbered\|unchanged\|pending\|failed, moves: [{ groupId, name, from, to }], message }], policyReapplied }`.
A device offline is renumbered at its next hello. A phone whose hotspot runs is restarted (`hotspot.start`) so the new
subnets take effect. Devices with the capability `addressing` also get the key `addressing` (`{ managed, block,
prefix }`) and take new networks from their block; `PUT /devices/:id/config` keeps it. After renumbering, an applied
access policy is applied again. Audit: `addressing.update`, `addressing.renumber`.

## Global configuration (config sets, schedules, bulk actions)
Named sets of hotspot profiles, networks, client controls, schedules, radio and app defaults (SegAP phones and
routers) and HaLow unit defaults that devices and units follow (linked), one of them the default (CONFIG-SETS.md).
Types and schemas: `server/shared/src/configsets.ts`; the merge: `configsets/merge.ts`.

| Method, path | Role | Body → response |
|---|---|---|
| GET `/config-sets` | V | → `{ sets: [ConfigSetSummary] }` (the default first) |
| POST `/config-sets` | A | `{ name, description?, copyFrom? }` → `{ set: ConfigSetView }` (rev 1; `copyFrom`: a copy of that set, secrets too); 409 `conflict` for a name taken (case ignored) |
| GET `/config-sets/:id` | V | `?secrets=1` (admins, audited) → `{ set: ConfigSetView }` (secrets masked unless asked) |
| PUT `/config-sets/:id` | A | `{ name, description, doc, baseRev, comment? }` → `{ set, sync: ConfigSetSyncResult }`; 409 `conflict` (`details.rev`) when `baseRev` isn't the current revision; 400 `invalid` with `details`: the set's problems (nothing saved) |
| DELETE `/config-sets/:id` | A | → `{}`; its devices, units and sites follow their site's set or the default afterwards; 409 for the default set |
| POST `/config-sets/:id/default` | A | → `{ sets }`: it is the default now (devices and units without a set of their own or their site's follow it) |
| POST `/config-sets/:id/check` | A | `{ doc }` → `ConfigSetCheckResult` `{ problems, warnings, devices: [{ deviceId, name, change: none\|change\|problem\|pending, summary, problems }], units: [{ nodeId, name, change, paths, problems }] }`: what saving it would do (nothing changes) |
| POST `/config-sets/:id/sync` | O | `{ deviceIds?, nodeIds? }` → `ConfigSetSyncResult`: **Sync now**, also retrying a failed device; with one list only that kind is synced |
| GET `/config-sets/:id/revisions` | V | → `{ revisions: [{ rev, name, createdAt, user, comment }] }` (newest first) |
| GET `/config-sets/:id/revisions/:rev` | V | `?secrets=1` (admins, audited) → `{ revision: { …, doc } }` |
| POST `/config-sets/:id/rollback` | A | `{ rev, baseRev }` → `{ set, sync }`: that revision's document saved as the newest revision ("back to rev N") and synced |
| GET `/config-sets/:id/schedules` | V | → `{ schedules: [ScheduleState] }` `{ scheduleId, name, enabled, open, lastEdgeAt, nextEdgeAt, reached, waiting }` |
| GET `/devices/:id/config-set` | V | → `{ state: DeviceSetState }` `{ deviceId, mode, set: { id, name, rev }, via, status, message, problems, managed, appliedRev, syncedAt }` |
| PUT `/devices/:id/config-set` | A | `{ mode: inherit\|set\|none, setId? }` → `{ state }` (the device syncs at once) |
| PUT `/sites/:id/config-set` | A | `{ setId \| null }` → `{}`: the site's devices and units that inherit follow it (null: the default) |
| POST `/bulk` | O | `{ scope: { setId?, siteId?, deviceIds?, nodeIds?, platforms? }, action, profile?, network? }` → `BulkResult` `{ action, results: [{ kind: device\|unit, id, name, result: done\|skipped\|offline\|failed, message }] }` |

The units' set routes (`/nodes/:id/config-set`), meshes (`/meshes…`) and `/halow-networks` are in CONFIG-SETS.md
section 5.

- **The document** (`ConfigSetDoc`): `profiles` (SSID with `{device}`, `{mac4}`, `{site}`), `activeProfile`,
  `networks` (with `platforms`, `canReach` by the set's ids, router `uplink`), `clients: { blocked, fixed }` (a fixed
  client: MAC, a network of the set, a host number 2-99 or 201-254), `defaults`, `schedules`, `halow.config`. Item
  ids are `f` + 9 of `[0-9a-z]`; the server gives one to an item sent without. Network passwords and `halow.config`'s
  secrets are kept encrypted and shown as `••••••`: send the mask back to keep the stored value, `{ "generate": true }`
  for a new random password.
- **Which set:** `mode` `inherit` (its site's set, else the default), `set` (`setId`) or `none`; `via` says which
  (`device`, `site`, `default`, `none`).
- **Sync** (`status`: `in-sync`, `pending`, `syncing`, `drift`, `failed`, `none`): a saved or rolled-back set goes
  to every device following it that is online (`config.put`, a revision "config set <name> (rev N)"); the others
  get it at their hello (after the address plan, before the access policy share). A device whose configuration
  changes an item of its set (it sends it) is in `drift` and is put back by the round every 5 minutes (devices in
  `drift` or `pending` that are online, and the units' round). A result the device refused, or that has a problem
  (`problems`: more than 8 networks, a password used twice, an SSID over 32 bytes once filled in, a fixed address in
  the device's DHCP range, the app's and segapd's own checks), is `failed` and not tried again by itself until the
  set, the device's configuration or its set changes, or **Sync now**. A device that follows no set any more keeps the
  set's profiles and networks as its own (new `g<n>`/`p<n>` ids). `defaults.tsAutoLogin` sets the device's
  automatic Tailscale login.
- **Slow devices**: a save, rollback, *Sync now* or change of who follows a set waits up to 10 s for each device.
  One that has not answered by then is in the answer as `result: "running"`: its push goes on by itself, and its
  state shows the result.
- **Device configurations:** `PUT /devices/:id/config` and its rollback go through the same merge: the set's items
  stay as the set has them (400 when the result has a problem).
- **Schedules:** checked every minute in their time zone; at an edge the set's devices get `hotspot.start` /
  `hotspot.stop` (skipped where the hotspot already is so), `network.enable`, or `profile.select` (the set's
  `activeProfile`, else the profile used before, when the window closes). A device offline at an edge gets it when
  it comes back while the window is still in that state. A network's window is also part of the merge.
- **Bulk actions:** the union of the scope's devices and units (`platforms` narrows the devices), up to 8 at a time.
  Devices: `hotspot.start`, `hotspot.stop`, `hotspot.restart`, `profile.select` (`profile`), `network.on` /
  `network.off` (`network`), `config.sync` (read the configuration), `set.sync`; units: `unit.reboot` (`failed` for
  a unit in a job), `unit.sync` (read its configuration and status), `set.sync`.
- Audit: `configset.create`, `configset.save`, `configset.rollback`, `configset.delete`, `configset.default`,
  `configset.sync`, `configset.secrets`, `configset.device.sync`, `configset.device.leave`, `device.configset`,
  `site.configset`, `schedule.edge`, `schedule.catchup` (no user), `bulk.action` (one per action, with the counts).

## Topology, overview, settings
| Method, path | Role | Body → response |
|---|---|---|
| GET `/topology` | V | query `deviceId?` or `siteId?` → `{ nodes: [{ id, kind: "phone"\|"unit"\|"device"\|"internet", label, sub, refId, online, ip, mac, siteId, lastSeenAt, viaPhone, unit, phone, device }], edges: [{ from, to, kind, upRssi, apRssi, rttMs, loss, at, extra?, role? }] }` (below) |
| GET `/overview` | V | → `{ devices: { total, online }, nodes: { total, online }, clients, weakLinks: [ … ], recentEvents: [ … ] }` |
| GET `/settings` | A | → `{ retention: { rawDays, fiveMinDays, hourDays }, telemetry: { intervalS, watchIntervalS, location }, boards?: { giveLogins } }`. `boards.giveLogins` (absent: true): [Logins of HaLow boards](#logins-of-halow-boards) |
| PUT `/settings` | A | same shape → same. `telemetry.intervalS` (10-3600): seconds between a phone's reports; the report window (a unit online, a phone reaching it, see Nodes) is 3 of them, at least 3 minutes. Connected phones are asked to reconnect for the new values. Retention: `rawDays` ≥ 2, `fiveMinDays` ≥ 4, `hourDays` ≥ 30 (the averages are refreshed from the table below over its last 1 and 3 days), and raw ≤ 5-minute ≤ hourly (`RETENTION_MIN`, `retentionProblem` in shared). `boards` left out: it stays as it is. |

Topology (`Topology` in shared): per phone (by name), the phone, its hotspot clients, the units reached through
it, their devices; node ids `internet`, `phone:<id>`, `node:<id>`, `client:<phone id>:<mac>`, `dev:<mac>`.
- Every node: `online` (phones and units: online now; devices: active in their list, and never while the phone
  that reported it is offline; the internet: null), `ip`, `mac`, `siteId`, `lastSeenAt`, `viaPhone` (the phone's
  name a unit or device is reached through; null for phones). `unit`, `phone` and `device` are null except on
  their own kind.
- Phone (an enrolled device: a phone or a router): `ip` its tailnet address (null when not known), `phone: { batteryPct,
  charging, appVersion, model, platform }`; `platform` `"openwrt"`: a router (the UI draws a router). An ESP32 device's also
  has `uplinks`, `segments` and `ports`, as in its telemetry; a device on its port has `iface` `eth` or `usb`.
- Unit: `mac` its HaLow MAC, else its factory MAC; `unit: { halowMode, fw, board, usbAttached, details,
  batteryPct, hasPosition }`. `halowMode` and `details` as in `nodeSummary`; `batteryPct` from its own status,
  else `details.batteryPct`; `hasPosition`: it is on the map (GET `/geo/map`).
- Device: `device: { iface, on, lastSeenS }`: `iface` halow, wifi, eth or usb (a phone's hotspot clients: wifi);
  `on` the unit's (or phone's) name whose list it is in; `lastSeenS` seconds since that unit last saw it, at the
  time of the report (`lastSeenAt` counts it in). `siteId` is the unit's or phone's. Each MAC once in the
  whole answer (the first phone's entry when several phones' networks list it). Not listed: routers (a list's
  `kind: "router"`, or the older `router: true`), the units themselves, and the phone's own end of its USB link,
  which the board on that USB lists as a USB device (a device on another unit's USB is listed).
- Edges: `kind` `uplink` (internet → phone), `usb` (phone → the board on its USB), `halow`, `mesh` (a HaLow link
  where either end is in a mesh: mode gate, mesh, mesh_gw or mesh_point), `wifi`, `eth`, `usb` (a unit's
  device), `unknown` (a unit whose parent is not known). `at`: when the values were reported (a unit link's
  `link.at`, the report of a device's list), null when there are none (`uplink`, `unknown`). A `usb` edge carries
  the board's own reading of its uplink (`rttMs`, `loss`) when that uplink is the USB (its `ifs` list `usb` as
  `wan`, or its status's `wan.iface` is `usb`), and `role`: `wan` the board gives the device internet, `lan` it gets it there
  (left out when the device doesn't say). `extra: true`: a second way to a unit that has its place already, a board on USB that
  is also in a HaLow network; draw it, but don't lay out by it. A unit's parent may be reached through another device.

## Tailscale
*Admin → Tailscale*: this server's own Tailscale, the tailnet's machines, Tailscale API access and the stored auth
key. Every route is admin only (viewers and operators get 403), also on the local console. Types and schemas:
`server/shared/src/tailscale.ts`.

The server reads and changes its own Tailscale only through `tshelper` (`MGMT_TS_HELPER`, README "What the server
may do to Tailscale"). Without it, `state` is `not_configured` and the changes to this server (login, logout,
resume, self/approve, self/tags) give 503 `tailscale_unavailable`; the parts that use the Tailscale API still
work. The Tailscale API is used with the stored credential (an OAuth client or an access token): its failures are
logged with Tailscale's request ID and give 502 `tailscale_api`, never 401 or 403. A change to this server waits
up to 2 s for a monitor round in progress (the server checks its Tailscale every 10 s), then gives 409
`tailscale_state` ("Tailscale is busy …"); so does a change while `tshelper` is making another one.

| Method, path | Role | Body → response | Per minute |
|---|---|---|---|
| GET `/tailscale/status` | A | query `page=1` → `TsStatus`. Re-read when the last read is older than 3 s. `page=1` is the Tailscale page's poll: while logged out, automatic re-login then waits 15 min (the page shows the login link) | – |
| POST `/tailscale/login` | A | `{ method: "link", fresh? }` \| `{ method: "oauth" }` \| `{ method: "stored-key" }` \| `{ method: "key", key }` → `{ status, loginUrl, message }`. Only while `NeedsLogin` (409 `tailscale_state`). `link`: the pending login link, or with `fresh: true` a new one (it waits up to 10 s for it; `loginUrl` null and the message say when there is none yet); either way automatic re-login then waits 15 min. The key methods need the login link to be there or 15 s in `NeedsLogin` (409 "still starting"). `oauth` needs an OAuth client that can create keys, `stored-key` a stored key (409 `tailscale_no_credentials`). `key` (`tskey-auth-…`) is used once and never stored. A key Tailscale refuses is a 200 whose `message` starts with "The login failed:" | 5 |
| POST `/tailscale/logout` | A | `{ confirm, autoRelogin?: false }` → `TsStatus`. Only while `Running`; `confirm` is the machine name, typed (400 `invalid` otherwise). Pauses automatic re-login ("logged out by <user>") unless `autoRelogin`. The server then leaves the tailnet: this answer is its last one there | 3 |
| POST `/tailscale/resume` | A | `{}` → `TsStatus`: turns Tailscale on. Only while `Stopped` | 3 |
| POST `/tailscale/self/approve` | A | `{}` → `TsStatus`: approves this server's machine. Only while `NeedsMachineAuth`; needs API access that can change machines | 5 |
| POST `/tailscale/self/tags` | A | `{ tags?, confirm: true }` → `TsStatus`: tags this server (`tags`, else the OAuth client's tags, else `tag:segap-mgmt`) and turns its key expiry off. Only while `Running`; needs API access that can change machines; 409 `tailscale_state` when it carries them already. When turning key expiry off fails after the tagging, the 502 says so (and the audit entry) | 3 |
| GET `/tailscale/devices` | A | query `refresh=1` (re-read when the list is older than 5 s) → `TsDevicesResponse` | 30 |
| POST `/tailscale/devices/:nodeId/approve` | A | `{}` → `{}` | 20 |
| POST `/tailscale/devices/:nodeId/name` | A | `{ name, confirmSelf? }` → `{}`. `name`: one DNS label, 1-63 lowercase letters, digits and dashes (lower-cased). For this server, or any machine while the server cannot tell which machine is its own: 409 `tailscale_self` without `confirmSelf: true` (its HTTPS address changes) | 20 |
| POST `/tailscale/devices/:nodeId/key-expiry` | A | `{ disabled, confirm? }` → `{}`. Turning it back on (`disabled: false`) needs `confirm: true` (400 `invalid`), and is refused (409 `tailscale_state`) when the machine's original expiry has passed, or, for this server (or a machine that may be it), when that date is unknown | 20 |
| DELETE `/tailscale/devices/:nodeId` | A | → `{}`. Never this server's own machine, and no machine while the server cannot tell which one is its own (409 `tailscale_self`) | 20 |
| GET `/tailscale/credentials` | A | → `TsCredentials` (secrets as `"••••••"`) | – |
| PUT `/tailscale/credentials/api` | A | `{ kind: "oauth", secret, clientId?, tags }` \| `{ kind: "token", token }` → `{ credentials, checks, warnings }`. The secret is always sent in full. Stored only when the checks pass, else 400 `tailscale_credential` with `details.checks` and nothing stored (below) | 10 |
| DELETE `/tailscale/credentials/api` | A | → `TsCredentials` (the secret is deleted; revoke it in the admin console too) | 10 |
| POST `/tailscale/credentials/api/test-mint` | A | `{}` → `{ checks }`: creates a key the way a re-login does (single-use, pre-approved, the client's tags, 1 h; 24 h when the API refuses 1 h) and deletes it at once. Needs an OAuth client that can create keys (409 `tailscale_no_credentials`). The API's refusal is a failed check (with Tailscale's request ID), not an error | 3 |
| PUT `/tailscale/credentials/authkey` | A | `{ key, expiresAt? }` → `{ credentials, checks, warnings }`. 400 `tailscale_credential` when it is not an auth key (`tskey-auth-…`) or Tailscale says it is expired or revoked. `expiresAt` is used when the API cannot read the key. Never tried out by logging in with it | 10 |
| DELETE `/tailscale/credentials/authkey` | A | → `TsCredentials` | 10 |
| PATCH `/tailscale/settings` | A | `{ autoRelogin?, reclaimName?, unpause?: true, nodeTag?: tag \| null }` → `TsCredentials`. `unpause` ends a pause of automatic re-login; `nodeTag`: the tag of the keys for SegAP network nodes (null: the default, `TsNodeKeys`) | 10 |
| GET `/tailscale/funnel` | A | → `TsFunnelStatus`: public enrollment through Tailscale Funnel (below) | – |
| PUT `/tailscale/funnel` | A | `{ mode: "off"\|"on"\|"auto" }` → `TsFunnelStatus`. Saves the mode (audited when it changes) and applies it at once; the answer says whether it is published, and why not. `on` and `auto` need Tailscale control (503 `tailscale_unavailable` without `tshelper`); a tailnet policy without Funnel for this server is not an error: it is saved, nothing is published, and `error` says what to add | 6 |
| POST `/tailscale/keys/one-off` | A | `{ tags?, description? }` → `{ key, id, expiresAt, tags }`: a single-use, pre-approved key that expires after 1 h (24 h when the API refuses 1 h), with `tags` or else the node tag (409 `tailscale_no_credentials` when there is none); e.g. to paste into LuCI for a router's network node before the router is connected. The key is in this answer only (`Cache-Control: no-store`), never stored or logged; audit `tailscale.key.one_off` with its id. 409 `tailscale_no_credentials` / 502 `tailscale_api` as for automatic login | 5 |

`:nodeId` is a machine's node ID (`TsDevice.nodeId`, letters and digits); anything else is 404, and so is a node
the API does not know. The machine actions (approve, name, key-expiry, delete) need API access that can change
machines (409 `tailscale_no_credentials`, the message says what is missing). A machine shared in from another
tailnet cannot be approved, renamed, changed or removed here (409 `tailscale_state`).

**Checks when saving API access.** OAuth client: the format (a typed client ID must be the secret's), the token
exchange (its scopes), reading machines (needs Devices: Core, read or write), and the same tailnet (the list holds
this server's machine or one of its addresses; skipped with `ok: null` while the server is not logged in). Whether
it can change machines and create keys is reported as a check with `ok: null` when it cannot, not as a failure.
`warnings`: that the server is not tagged with the client's tags yet (no automatic re-login with it until it is),
and always what the client can do and how to limit it. Access token: the format, the same tailnet, and its expiry
(best effort). **Checks when saving an auth key:** the format, then, with API access that can read keys, the
key's expiry and settings. `warnings`: could not read its settings; single use; ephemeral; not pre-approved; no
tag; tags this server does not carry; expiring within 14 days.

**Types** (times are ISO strings):
- `TsStatus`: `{ state, checkedAt, version, unavailable: { reason: "helper"|"tailscaled", detail } | null, loginUrl,
  self: TsSelf | null, tailnet, health: [string], restartLoop, publicUrl, publicUrlMatches, api: { configured,
  canRead, canAct, canMint, tags }, selfTagged, deauthorized, reclaim: { previousName, result } | null, relogin }`.
  - `state`: tailscaled's state (`NoState`, `NeedsLogin`, `NeedsMachineAuth`, `Stopped`, `Starting`, `Running`,
    `InUseOtherUser`), `unavailable` (`tshelper` or the tailscale container not answering: `unavailable.reason`),
    or `not_configured` (no `MGMT_TS_HELPER`).
  - `self`: `{ nodeId, machineName, dnsName, hostName, httpsUrl, ips, keyExpiry, keyExpiryDisabled, online, tags,
    createdAt }`.
  - `loginUrl`: the login link while logged out. Shown to admins only, never logged or audited.
  - `restartLoop`: the tailscale container came back 3 times within 10 min (restarts the server caused, by a
    logout or a refused key, are not counted).
  - `publicUrlMatches`: whether `MGMT_PUBLIC_URL`'s host is this server's HTTPS name; null when that is unknown.
  - `selfTagged`: with an OAuth client while `Running`, whether this server carries the client's tags; else null.
  - `deauthorized`: waiting for approval because an admin de-authorized the machine in the admin console.
  - `reclaim`: while the server removes its previous machine to take its name back (after a re-login as a new
    machine).
  - `relogin`: `{ enabled, paused: { reason, at } | null, method: "oauth"|"authkey"|null, cause, lastAttemptAt,
    lastResult, nextAttemptAt, blocked, holdUntil }`. `cause` (while `NeedsLogin`): `first-login`, `new-volume`,
    `key-expired` (these allow an automatic re-login), `expired-early`, `removed` (these pause it), `unknown` (log
    it in by hand), `checking` (asking the API). `method`: what an automatic re-login would use; `blocked`: why
    none will run now; `holdUntil`: waiting while someone has the login link open.
- `TsDevicesResponse`: `{ source: "api"|"local"|"none", fetchedAt, devices: [TsDevice], apiError: { message,
  status } | null, selfKnown, unmatchedPhones: [{ deviceId, name, online, tailnetIp }] }`. `api`: every machine,
  from the Tailscale API (cached 30 s); `local`: only what tailscaled sees (no API access, or the API failed:
  `apiError`); `none`: neither. `selfKnown: false`: the server cannot tell which machine is its own, so every
  delete is refused. `unmatchedPhones`: enrolled phones not linked to any machine.
- `TsDevice`: `{ nodeId, name, fqdn, hostname, os, ips, online, lastSeen, createdAt, authorized, keyExpiry,
  keyExpiryOriginal, keyExpiryDisabled, expired, tags, owner, external, ephemeral, clientVersion, updateAvailable,
  isSelf, isYou, path: { kind: "direct"|"peer-relay"|"derp", via } | null, phone: { deviceId, name, online,
  deleted, match: "node"|"ip"|"network", network } | null, phoneCandidates: [{ deviceId, name, network }] }`.
  `keyExpiryOriginal`: the key's expiry, also while expiry is off. `owner`: the user, for an untagged machine.
  `external`: shared in from another tailnet. `isYou`: the machine this request came from. `path`: this server's
  connection to it. `phone`: the enrolled phone it belongs to, matched by the machine its agent connects from
  (`node`), else that machine's address (`ip`), else a SegAP network's machine name `segap-<network name>`
  (`network`); when two phones have a network of that name, `phone` is null and `phoneCandidates` names them.
- `TsCredentials`: `{ api: { kind: "oauth"|"token", id, secret: "••••••", scopes, tags, expiresAt, savedAt,
  savedBy, lastOkAt, lastError, canRead, canAct, canMint } | null, authKey: { keyId, key: "••••••", expiresAt,
  reusable, ephemeral, preauthorized, tags, savedAt, savedBy, lastUsedAt, lastResult, failed, warnings } | null,
  settings: { autoRelogin, reclaimName, nodeTag }, nodeKeys: TsNodeKeys }`. `canMint`: an OAuth client with tags that can
  create auth keys.
- `TsNodeKeys`: `{ tag, source: "setting"|"default"|null, canMint, reason }`: keys for SegAP network nodes. `tag`:
  `settings.nodeTag`, else `tag:segap-node` when the OAuth client carries it, else none: never by itself one of the
  client's other tags (such as this server's own `tag:segap-mgmt`). `canMint`: an OAuth client with Keys → Auth Keys
  (write), tags, and a node tag. `reason`: what is missing when it cannot (no API access, an access token, the scope, no
  tags, no node tag, a secret that cannot be decrypted), or a warning: a chosen tag the client does not carry (Tailscale
  accepts it only when one of the client's tags owns it, tagOwners), or this server's own tag (`tag:segap-mgmt` or a tag
  its machine carries), which an admin may choose on purpose: router nodes then share the server's identity in the
  access policy.
- `TsCheck`: `{ name, ok, message }`; `ok` null: skipped, or a warning.
- `TsFunnelStatus`: `{ mode, enabled, auto, state: "on"|"off"|"error"|"unavailable", publicUrl, error, checkedAt,
  changedAt, changedBy, port: 8443, path: "/api/v1/agent/enroll", stats: { since, requests, enrolled, failed,
  rateLimited, lastFailureAt } }`. `mode`: `off` never, `on` always, `auto` (the default) only while an open router
  code exists (not used, not expired). `enabled`: whether it should be published now (`on`, or `auto` with an open
  router code). `auto` (mode `auto` only, else null): `{ open, until, code: { id, name, expiresAt } | null }`, the open
  router code that keeps it open (the last to expire). `state`: `on` published, `publicUrl` =
  `https://<this server's HTTPS name>:8443/api/v1/agent/enroll`; `off` nothing published; `error` the setting and what
  Tailscale has differ, or the tailnet does not allow it (`error`: e.g. "The tailnet policy does not allow Funnel for
  this server: add nodeAttrs funnel for tag:segap-mgmt", HTTPS certificates off, port 8443 not among the Funnel
  ports, or what `tshelper` answered); `unavailable` no Tailscale control, Tailscale not answering or not logged in.
  `stats`: the public endpoint's requests since the server started (`failed`: refused codes and invalid requests).

**Public enrollment (Tailscale Funnel).** Published (mode `on`, or `auto` while a router code is open): Tailscale Funnel
publishes only `POST /api/v1/agent/enroll` on port
8443, to the server's public enrollment listener (127.0.0.1:8082 in the shared namespace, fixed: `tshelper` points the
Funnel there), which serves only that route and takes router codes only: same request and answer as `POST
/agent/v1/enroll` (PROTOCOL.md, Routers without Tailscale), at most 5 requests a minute and 20 an hour per client
address (an IPv6 address by its /56) and 600 a minute in all, bodies up to 4 KB.
Port 443 is never funneled. The serve configuration `tshelper` sets (`<name>`: this server's HTTPS name):
`TCP["8443"] = { HTTPS: true }`, `Web["<name>:8443"] = { Handlers: { "/api/v1/agent/enroll": { Proxy:
"http://127.0.0.1:8082/api/v1/agent/enroll" } } }`, `AllowFunnel = { "<name>:8443": true }`; the rest (443, from
`tailscale/serve.json`) is kept. Off removes every port-8443 entry and every `AllowFunnel`. In mode `auto`, creating a router code
opens it at once, and using or deleting the last open one closes it at once (expiry: within 10 s). The monitor (every
10 s while logged in) keeps Tailscale as the mode says: it publishes it again after the tailscale container restarted
(containerboot applies `serve.json` at each start) and removes any Funnel the setting does not allow, also one set by
hand (also while the policy does not allow ours). The tailnet policy must give this server's tag the Funnel attribute: `"nodeAttrs": [{ "target":
["tag:segap-mgmt"], "attr": ["funnel"] }]`, with HTTPS certificates on.

A phone's tailnet address and machine are recorded each time its agent connects (`tailscale serve` passes the
address on; `tshelper` says which machine has it). For phones enrolled earlier, migration 007 takes the address
from their enrollment's audit entry.

**Audit** (target `tailscale` or `tailnet_device` with the node ID; automatic actions have no user; secrets, keys
and login links never in `details`): `tailscale.login` (also a request for a new login link, with `method:
"link"`), `tailscale.relogin.auto`, `tailscale.relogin.paused`, `tailscale.relogin.resumed`, `tailscale.logout`,
`tailscale.resume`, `tailscale.self.approve`, `tailscale.self.tag`, `tailscale.self.reclaim`,
`tailscale.device.approve`, `tailscale.device.rename`, `tailscale.device.key_expiry`, `tailscale.device.remove`,
`tailscale.api.save`, `tailscale.api.clear`, `tailscale.api.test_mint`, `tailscale.authkey.save`,
`tailscale.authkey.clear`, `tailscale.settings.update`, `tailscale.key.one_off`, `tailscale.funnel` (the public enrollment
mode changed: `details: { mode, from, enabled, state, publicUrl, error }`), `tailscale.funnel.auto` (mode `auto`, no
user: opened, `details: { open: true, code: { id, kind, name, expiresAt } }`, the router code that opened it; closed,
`details: { open: false, reason: "used"|"expired"|"deleted", code }`, the last open router code and what became of it). A manual change that fails is not audited (it returns the
error); an automatic one is, and so is a key login an admin started that Tailscale refused. A router without Tailscale
that enrolls with `needsTailnet` (target `device`): `device.enroll.tailscale` (`details: { ok, keyId, tags, revokeAt,
hostname, via }`, or `ok: false` and why), and `device.enroll.tailscale.revoke` (`details: { ok, keyId, reason:
"tailnet"|"expired"|"removed"|"retry", failures?, nextAt?, expired? }`) for each attempt to revoke the key: at its
first connection over the tailnet, after its hour, or when the device is removed. A revocation counts only once
Tailscale confirms it; a failed one is audited with `ok: false` and tried again after 1, 5, 15, then 60 minutes,
until it works or Tailscale's own expiry of the key has passed (`expired: true`). `device.enroll` has `details.via`
(`tailnet` or `public`) and `details.code` (`device` or `router`), and through Funnel the client's internet address as
`ip`. `enrollment.create` has `details: { kind, hours }`.

### SegAP's Tailscale machines
| Method, path | Role | Body → response |
|---|---|---|
| GET `/tailscale/segap-machines` | A | → `{ available, canAct, canWritePolicy, rows: [{ nodeId, name, expectedName, deviceId, deviceName, network, kind, online, lastSeen, owner, tagged, status: ok\|rename\|stale\|waiting\|legacy, unapproved }], pool, autoApprover, error }` |
| POST `/tailscale/segap-machines/tidy` | A | `{ removeLegacy?: [nodeId] }` → `{ result: { renamed, migrated, approved, removed, autoApprover, errors }, view }` |

The same round runs every 10 minutes and after the address plan changes (NODE-NAMING.md): SegAP machines are renamed
`segap-<device>-<mac4>[-<network>]`, a phone's personal network node is moved to SegAP's key, routes inside the address
plan's pool are approved, `tag:segap-node` machines no device claims are removed after 24 h offline (machines of a
person's account only when listed in `removeLegacy`), and the policy file's auto-approver follows the plan. Audit:
`tailscale.segap.tidy`, plus the usual `tailscale.device.*` entries.

## Local console
A second listener for this server's Tailscale settings, for when the tailnet cannot reach the server (README,
"Local console"). It listens on the shared network namespace's `eth0` address at `MGMT_LOCAL_PORT` (never on the
tailnet); the compose service `console`, off by default, publishes it on the Docker host as `MGMT_LOCAL_URL`
(`http://127.0.0.1:8081`). JSON, errors, the CSRF header and the rate limits are as on the main listener. It
serves only:

| Method, path | Role | Body → response |
|---|---|---|
| GET `/setup/status` | – | → `{ needsSetup, console: "local" }` |
| POST `/setup` | – | as on the main listener; needs the console code |
| POST `/auth/login` | – | as on the main listener; admins only; needs the console code |
| POST `/auth/logout` | V | → `{}` |
| GET `/auth/me` | V | → `{ user }` |
| `/tailscale/*` | A | as above |

and the UI. Everything else is 404: no other API route, no `/auth/password`, no live socket, no agent routes.
- **Console code:** login and setup need the header `x-segap-console-code`, checked before the body is read and
  before the rate limit; without the current code: 403 `console_code` ("The console code is missing or out of
  date: run docker compose exec server node api/dist/tools/tscheck.js and open the link it prints."). The server
  makes a new code at every start, logs it with the link `<MGMT_LOCAL_URL>/#code=<code>`, and writes it to
  `/tmp/segap-console-code` (mode 0600) in its container, where tscheck reads it. The page takes the code from the
  link's fragment, keeps it for its tab (`sessionStorage`), removes it from the address bar and sends it with
  every request.
- **Host:** only `127.0.0.1`, `localhost` and `[::1]`, any port; otherwise 403 `forbidden` ("open the local
  console as <MGMT_LOCAL_URL>").
- **Sessions:** cookie `segap_local_sid` (HttpOnly, SameSite=Strict, not Secure: plain http on loopback), 2 h. A
  console session is refused on the main listener, and a main session on the console (401).
- **Admins only:** a wrong password, an unknown or disabled user and a user who is not an admin all get the same
  401: "wrong username or password (the local console is for admins only)".
- `X-Forwarded-For` is ignored: every client arrives through the console's forwarder.
- Audit: `setup`, `auth.login` ("… logged in on the local console") and `auth.login.failed` carry
  `details.console: "local"`.

## Live updates
`GET /api/v1/live` (WebSocket, session cookie). Server → UI: `{ type: "device", device: deviceSummary }` (with `loginRequests` for admins only),
`{ type: "node", node: nodeSummary }`, `{ type: "telemetry", deviceId, at }`, `{ type: "audit", entry }` (admins),
`{ type: "job", job: JobSummary }` (every step of a job: see [Jobs](#jobs)).
UI → server: `{ watch: { deviceId } }`, `{ watch: { nodeId } }` or `{ watch: { deviceIds: [...] } }` (1-16
phones: the Topology page watches every online phone it shows). The server keeps each related phone in watch mode
while at least one UI watches it, and a new message replaces the client's earlier watch. `{ watch: null }` stops it.
The upgrade needs the server's own `Origin` (the public URL, or this server's HTTPS address as Tailscale reports
it, once the server has read it; with `MGMT_ALLOW_SOURCES=any` also `http://localhost:*` and
`http://127.0.0.1:*`), else `403`.
The local console has no live socket. Frames that are not one of these messages are ignored. The session is
checked again every 30 s and before each message: when it ends (logout, expiry, a password change or reset,
the user disabled or deleted) the socket closes with code 4401; a changed role applies at once.

## Phase 2: maps and signal by location
Positions: a unit's own GPS (the RC32 on a phone's USB through telemetry; other units through the server's
status poll when they allow admin calls), else a fixed position set on the node (`PATCH /nodes/:id`
`fixedPosition`), else the position of the device it is plugged into (`nodeSummary.position.source`). A node's `position` is the last one known
and `at` says when it was taken (show one older than 30 minutes as stale). Samples (links, scans, unit status)
are placed where the unit was at the sample's time: its GPS or phone position only when taken within 10 minutes
of it, else its fixed position, else no location. Telemetry buffered while offline (`tel.batch`) never takes
today's position: the RC32 on the phone's USB gets its own GPS fix of then, else its fixed position, else the
phone's location of then; other units their fixed position, else none. Windows: `from`/`to` (default the last
7 days; tracks: the last day). Signal values are dBm; a sample's signal is the unit's own reading of its AP
(`up_rssi`), else the AP's reading of it; HaLow scans add every BSS heard at the scanner's position.

| Method, path | Role | Query/body → response |
|---|---|---|
| GET `/geo/map` | V | → `{ nodes: [{ id, name, lat, lon, source, parentId, link, halowMode, online, fixed }], phones: [{ id, name, lat, lon, online, at, platform, source }] }` (`phones`: enrolled devices with a position; `source` `fixed`: a typed place) |
| GET `/geo/coverage` | V | `from?`, `to?`, `cellM` (hexagon side, 5-2000, default 25), `ap?` (node id or BSSID), `minSamples?` (default 1) → `{ cells: [{ geometry (GeoJSON Polygon), ap, apName, n, rssiMed, rssiP10, rssiP90, rttMed, lossAvg }], truncated }` (one per hexagon and AP) |
| GET `/geo/best-ap` | V | `from?`, `to?`, `cellM` (default 25), `minSamples?` (default 3) → `{ cells: [{ geometry, ap, apName, rssiMed, n, runnerUp: { ap, apName, rssiMed, n } \| null }], truncated }` |
| GET `/geo/recommendations` | V | `from?`, `to?`, `radiusM?` (75), `marginDb?` (6), `minSamples?` (5) → `{ recommendations: [{ nodeId, name, position, current: { ap, apName, rssiMed }, candidates: [{ ap, apName, bssid, rssiMed, n, lossAvg }], best: { ap, apName, bssid, rssiMed, gainDb } \| null, proposedBases: [BSSID], currentBases: [BSSID] \| null, reason, manageable, online }], truncated }`; `manageable` and `online` as in `nodeSummary` (offer to apply an order only when both are true; applying still needs an approved phone) |
| GET `/nodes/:id/track` | V | `from`, `to` → `{ points: [{ t, lat, lon, upRssi, apRssi, rttMs, loss, apId }], telemetryIntervalS }` (time order; every sample up to 2000, more are averaged into at most 2000 equal time buckets over the span that has samples). `telemetryIntervalS`: the interval set in Settings (unwatched, a unit is sampled about that often); the UI breaks the line only at a gap longer than 3 intervals, at least 15 minutes |
| POST `/nodes/:id/bases` | O | `{ bases: [BSSID, …] (1-4), apply?: true, comment?, baseRev? }` → `{ rev, message }`: sets the remote's preferred BASE order (`halow.bases`, names kept with their BSSID) on top of the configuration the board has now. `baseRev`: the `rev` the order was chosen from (GET `/nodes/:id/config`); `409 conflict` (`details.rev`: the current one) when the board's configuration is another one now. Only through an approved phone (`node_unapproved`). |

`POST /nodes/:id/action` with `scan` also stores the scan results for the coverage map.

Limits of the analyses (coverage, best AP, recommendations): a window of at most 400 days; at most 500 000 samples
(`truncated: true` when the window held more: some were left out); each statement at most 20 s, else `503
query_too_large`. Hexagons are those of one grid aligned to the Web Mercator origin, so a cell is the same place
in every answer and keeps the asked size however far apart the samples are.
