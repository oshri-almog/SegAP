# SegAP management server: design

A self-hosted server, run with Docker, that manages many SegAP phones and the HaLowRouter networks behind
them from one web UI: configuration, diagnostics, statistics, and signal analysis by location.

Status: Phase 1, the server side of Phase 2 (maps and signal analysis) and the Tailscale settings in preview; see
[Phases](#phases).

## Decisions

| Topic | Decision | Why |
|---|---|---|
| Reachability | **Tailscale only, plus an opt-in, code-gated local console for the Tailscale settings.** The server joins the tailnet through a Tailscale sidecar container that shares its network namespace. HTTPS comes from `tailscale serve` (a `*.ts.net` certificate). The local console is published on the Docker host's loopback only while its compose service runs, and logging in there needs a code from the server. | No public attack surface; the phones already run Tailscale. The console reaches the Tailscale settings when the tailnet cannot reach the server (logged out, waiting for approval). |
| Direction | **Phones dial out** to the server over a WebSocket and keep it open. The server never connects to a phone. | Works on mobile data and behind any NAT; one long-lived connection carries commands both ways. |
| Stack | **TypeScript**: Node.js 22, Fastify 5, React 19 + Vite, Mantine UI. | One language for server, UI and the shared protocol types. |
| Database | **PostgreSQL 17 with TimescaleDB and PostGIS** (the `timescale/timescaledb-ha` image ships both). | Time-series storage with compression, retention and continuous aggregates for statistics; geographic queries for signal-by-location analysis. |
| Users | **Several users with roles**: admin, operator, viewer; every change is in an audit log. | Several people and sites. |
| Secrets | **Stored, encrypted at rest** (AES-256-GCM, key from the environment): Wi-Fi and board passwords, the LoRa link key, the Tailscale API credential and the stored Tailscale auth key. | Central view, edit and restore of Wi-Fi and board passwords; the server logs itself back in to Tailscale. |
| Tailscale control | **A root helper, `tshelper`, is the only part that can change Tailscale.** It runs from the server image as root towards tailscaled, with no network, no capabilities and a read-only filesystem, and offers three reads (status, whois, settings) and four changes (login link, auth-key login, logout, turn on), each only in the state it fits. The server reaches it over a unix socket and never sees tailscaled's socket. Admin-console actions use the Tailscale API with an OAuth client (or an access token). | tailscaled lets only root and its operator change anything, and an operator gets the whole LocalAPI: the HTTPS certificate's private key, serve and Funnel, every setting, debug. A narrow helper gives the server only what it needs. |
| Where the code lives | `server/` in the SegAP repository. | The protocol couples the server and the app; they change together. |

## Components

```
                 tailnet (WireGuard)                          Docker host
 ┌───────────┐  wss://segap-mgmt.<tailnet>.ts.net  ┌──────────────────────────────────────────┐
 │ SegAP     │ ───────────────────────────────────►│ tailscale (sidecar, `tailscale serve`)   │
 │ (agent)   │                                     │   │ 127.0.0.1:8080 (netns's namespace)   │
 │  ├ USB ── RC32 ── HaLow ── units, devices       │ server (Fastify: REST, WebSocket, UI)    │
 └───────────┘                                     │   │ tshelper (changes Tailscale)         │
 ┌───────────┐  https://segap-mgmt.<tailnet>.ts.net│ db (PostgreSQL + TimescaleDB + PostGIS)  │
 │ Browser   │ ───────────────────────────────────►│   internal network only                  │
 └───────────┘                                     │ console (profile, off by default)        │
                                                   │   │ forwards 127.0.0.1:8081 of the       │
                                                   │   │ Docker host to the server's :8081    │
                                                   └──────────────────────────────────────────┘
```

Inside the Docker host:
```
 netns (alpine, sleep; owns eth0, lo, tailscale0, the hostname) ◄── network_mode: service:netns ── tailscale, server
 tailscale (containerboot, root) ─ tailscaled.sock ─► volume tailscale-sock ─► tshelper (uid 0, no caps, no net, ro)
                                                                                │ helper.sock 0666, dir root:node 0750
                                                                                ▼ volume tshelper-sock
                                                                              server (uid 1000, group node; :ro mount)
 tailscale serve :443 ─► 127.0.0.1:8080       the main listener
 server also listens on <eth0 IPv4>:8081      the local console listener: not published, not on tailscale0
 console (profile "console", off by default): 127.0.0.1:${MGMT_LOCAL_PORT:-8081} on the Docker host ─► netns:8081
```

- **server** (`server/api`): REST API for the UI, the agent WebSocket, telemetry ingestion, command routing,
  analytics queries, the Tailscale settings. Serves the built UI as static files. Its main listener is
  `127.0.0.1:8080`; with `MGMT_LOCAL_PORT` it also runs the local console's listener on `eth0`'s IPv4 address
  (never `0.0.0.0`, so never on `tailscale0`, and not on loopback, where `tailscale serve` points).
- **web** (`server/web`): the single-page UI. It installs as an app (a manifest and a service worker that caches
  nothing and only answers a page load when the server is unreachable); not on a loopback address, which is the
  local console.
- **shared** (`server/shared`): zod schemas and TypeScript types for the agent protocol and the REST API.
- **db**: one PostgreSQL database. Not reachable from outside the compose network.
- **netns**: an `alpine` container that only sleeps and publishes nothing. It holds the network namespace and the
  hostname (`TS_HOSTNAME`); `tailscale` and `server` join it, so a restart of the tailscale container (a logout, a
  new login, an image update) leaves the server's network alone. It is not the server image, so a rebuild never
  recreates it (recreating it recreates the containers that join it).
- **tailscale**: joins the tailnet as `segap-mgmt` (configurable), terminates HTTPS and proxies to the
  server at `127.0.0.1:8080`. Its control socket is in the `tailscale-sock` volume, mounted only here and in
  `tshelper`. `TS_AUTH_ONCE` (log in only when logged out) and `TS_BOOT_TIMEOUT=8760h` (wait for the login or the
  approval instead of restarting every 60 s, so the login link stays the same); `--reset` in front of
  `TS_EXTRA_ARGS`, so a setting changed by hand (`tailscale set`) cannot make the next login fail; Tailscale SSH
  and Taildrop off. `TS_AUTHKEY` is optional and best left empty: with `TS_AUTH_ONCE` an expired key there makes
  every start fail.
- **tshelper**: the server image as uid 0 with `network_mode: none`, a read-only filesystem, `cap_drop: ALL` and
  `no-new-privileges`. It mounts `tailscale-sock` read-only and serves HTTP on `/run/segap-tshelper/helper.sock`
  in the `tshelper-sock` volume: the socket is 0666, in a directory the Dockerfile makes `root:node 0750` (Docker
  copies it into the new volume), so root and the server (group `node`) get in and other users get `EACCES`. The
  server mounts that volume read-only (`MGMT_TS_HELPER`).
- **console** (profile `console`, off by default): the server image running `consoleproxy.js netns 8081`, read-only,
  without capabilities. It publishes `127.0.0.1:${MGMT_LOCAL_PORT:-8081}` on the Docker host and pipes each
  connection to the server's console listener. `restart: "no"`: it does not come back after a reboot, and if its
  port is taken only the console fails.
- **agent** (in the SegAP app, `app/.../mgmt/`): enrolls once, keeps the WebSocket open from a foreground
  service, sends telemetry, runs commands, and relays HTTP calls to HaLowRouter boards.
- **agent simulator** (`server/tools/agent-sim`): a fake SegAP phone for tests and demos.

## Identity and enrollment

1. An admin creates an **enrollment code** in the UI (one use, valid 24 h, optional device name and site).
   The UI shows it as text and as a QR code holding `segap://mgmt/enroll?u=<server URL>&c=<code>`.
2. On the phone, scanning the QR with the camera opens SegAP (deep link); or the user types the server URL
   and code under *Management server*. SegAP calls `POST /agent/v1/enroll`.
3. The server answers with a **device id** and a **device token** (32 random bytes). It stores only the
   token's SHA-256. The app keeps the token in app-private storage (never in backups).
4. The agent opens `wss://…/agent/v1/ws` with `Authorization: Bearer <token>`. Revoking a device in the UI
   deletes its token hash and closes its socket.

Users log in with a username and password (argon2id) and get an HttpOnly, SameSite=Strict session cookie.
The first user is created through a one-time **setup token** that the server prints to its log while the
user table is empty. Roles:

| Role | Can |
|---|---|
| viewer | see everything except secrets |
| operator | viewer + change configuration, run diagnostics, start/stop hotspots, reboot boards |
| admin | operator + see secrets, manage users, enrollment codes, devices, retention and server settings, and the Tailscale settings |

Every state-changing request writes an **audit log** entry (who, when, what, before/after summary).

## What is managed

### SegAP phones (devices)
- The whole app configuration (`config.json`: hotspot profiles, networks, fixed IPs, blocked devices, USB
  links), with **revision history, diff and rollback**. Edits are pushed to the phone and applied exactly as
  if made in the app; the app's own validation decides. A change made on the phone comes back as a new
  revision (source "device").
- Actions: choose the profile in use, start/stop the hotspot, turn a network on or off.
- Live status: engine, hotspot clients (signal, rates, usage), RC32 links, battery, location (optional).
- Diagnostics: ping from the phone, the app's logs.

### HaLowRouter units (nodes)
- Every unit seen through any phone, identified by its factory MAC when known, else its HaLow MAC; a hostname
  matches only a unit whose MACs do not differ (one name on two networks stays two units). When several units
  have one HaLow MAC (see Security notes), a report finds first the one its phone is approved for, then one
  some phone is approved for, then the most recently seen. A board on a phone's USB is reached through that
  phone while it is online; other units through the last phone that listed them. Except: a phone not approved
  for a unit (see Security notes) takes no route to it while any approved phone that reaches it is online,
  neither by listing it nor by claiming it as its own USB board, and nothing that phone reports about the unit
  is used then; an approved phone takes the route back from one that is not. A phone reaches a unit while it
  reported it (whether or not it holds the route: `node_reach`) within the **report window**: 3 minutes, or 3
  telemetry intervals when the interval set in *Settings* is longer (each statement reads the stored setting, so
  a change counts at once). The same window decides whether a unit is online.
- Everything one report (or one status polled by IP) says about one unit is written in one transaction: it
  first takes transaction-scoped advisory locks on the unit's identity as reported (factory MAC, HaLow MAC,
  hostname, always in one order), then finds or creates the unit, then locks the unit's row, and only then
  decides and writes the route, a first-reach approval, the phone's reach, the MACs, name and status. So the
  decision sees every earlier report, approval and reach of the unit; a route another phone took meanwhile is
  never overwritten; and two phones that report a unit nothing knows yet at the same moment make one unit,
  approved for one of them (the second finds the first one's unit and route). Each transaction holds one
  unit's locks, advisory ones first, so none waits for another in a cycle; approving a phone takes only the
  row lock. What a list says about links (a unit's parent and link, link samples) is written after these
  transactions, from what they decided. One route write is outside them, about units the report does not
  name: when a phone's live report no longer has a board that was on its USB, one statement after them clears
  `via_serial` for those units (only while the phone still holds their route, which stays with it, now by IP),
  without the identity locks; it waits for each row lock like any UPDATE, and changes no approval, reach or
  identity.
- A status polled by IP is used only when its hostname and MACs are the unit's (checked under the row lock),
  and moves no route. A unit's factory MAC and HaLow MAC are set only from a phone approved for it, or while no
  phone is. Buffered telemetry adds samples of a unit only from a phone approved for it, or while no phone is.
- A unit's admin login: the server keeps one per unit (set on its page, or adopted when the server applies a
  config that changes it). A login saved on the unit for its next restart (`apply=0`) stays pending until
  the unit refuses the current one; then the server switches to it and tells the phone of a USB board.
- Status, configuration (`/api/config`) with history and rollback, firmware version and online update,
  reboot, ping from the unit, HaLow scan, system log.
- **Unit details**: from HaLowRouter 1.8.1 every unit's entry in a clients list carries its interfaces with
  their roles, battery %, GPS state and uptime, so they arrive also for units the server cannot read directly.
  The latest is kept per unit (`nodes.details`, with the time of the list), written with the list's other
  values and only from a report that may update the unit; a list from older firmware leaves it. The topology
  draws the interfaces as the firmware's own network map does. A unit's HaLow mode is whichever came last, its
  status's (ap, sta, mesh_gw, mesh_point) or the list's role (ap, sta, gate, mesh): readers take both.
- **Access path**: the agent relays HTTP calls to a board (`node.http`, see PROTOCOL.md). The RC32 on the
  phone's USB is always reachable. From HaLowRouter 1.9 every unit is managed with **signed calls** under a key of
  its own (see [Signed management](#signed-management-halowrouter-19)), from any address, with remote admin off.
  Before 1.9, the other units of the HaLow network answer admin calls from their uplink side only with *remote
  admin* on (HaLowRouter `allowedSource()`; for bench units); without it they are **read-only**, with the reason
  (`manage.reason`): their status and links still arrive through the USB RC32's network-wide `/api/clients`.

## Statistics and signal by location

### What is recorded (TimescaleDB hypertables)

| Table | Row per | Fields |
|---|---|---|
| `phone_samples` | phone, telemetry tick | engine state, client count, total rx/tx rate, battery, temperature, position |
| `client_samples` | hotspot client, tick | MAC, network, RSSI, PHY rates, bytes |
| `node_samples` | unit, tick | uptime, heap, temperature, battery, HaLow client count, GPS fix, position |
| `link_samples` | network link, tick | child unit/device, parent (AP) unit, link kind, RSSI at the child (`up_rssi`), RSSI at the AP, RTT, loss, **child's position**, channel |
| `scan_samples` | BSS heard in a HaLow scan | scanning unit, BSSID, SSID, RSSI, channel, bandwidth, **scanner's position** |

Positions (PostGIS `geography(Point)`) come from, in order: the unit's own GPS fix; a fixed position the
admin set for the unit on the map (typical for access points on masts); the phone's location when the unit is
on that phone's USB. A sample is placed where its unit was at the sample's time: a GPS or phone position only
when taken within 10 minutes of it, else the fixed position, else none; buffered telemetry uses only what its
own item carries (never the unit's position at upload time).

Retention (configurable): raw samples 30 days (compressed after 2 days), 5-minute aggregates 180 days,
1-hour aggregates 3 years, via continuous aggregates and retention policies.

### Analysis
- **Coverage map per AP**: link and scan samples grouped into hexagon cells (`ST_HexagonGrid`, side length, default
  25 m) with median, 10th and 90th percentile RSSI, loss and sample count per AP.
- **Best AP per place**: per cell, the AP with the best median RSSI (with enough samples and low loss).
- **Recommendations**: for a node at its current position, compare its AP with the best AP of its cell.
  For a remote with *Several BASEs*, propose an `halow.bases` order (best first); an operator can apply it
  in one click (a normal config change, with history).
- **Tracks**: a moving node's path over time coloured by signal and ping; replay with a time slider.
- **Link quality trends**: RSSI, RTT and loss per link over time; worst links; flapping links.

## Commands and telemetry flow
- The agent sends telemetry every 60 s (*Settings*: 10 s to 1 h; the report window above follows it). While
  someone has a device or node page open, the server asks for
  **watch** mode: telemetry every 5 s and boards polled with `/api/clients?watch=1` (which makes them ping
  their links).
- Offline phones buffer telemetry (downsampled to 5 minutes, up to 24 h) and upload it on reconnect with
  the original timestamps.
- Commands are request/response over the same socket with a timeout. The UI calls REST endpoints; the
  server routes to the device's socket and waits.

## Tailscale settings

*Admin → Tailscale* (admins only; README "Tailscale settings"; API.md "Tailscale"): this server on the tailnet
(status, login link, logout, turn on, approve, tag), the tailnet's machines with the phones they belong to,
admin-console actions through the Tailscale API (approve, rename, key expiry, remove), the Tailscale API
credential, a stored auth key, and logging back in by itself. The code is in `api/src/tailscale/`: the helper
(`localapi.ts`, `helper.ts`, `tools/tshelper.ts`), the server's client for it (`helperclient.ts`), the Tailscale
API client (`tsapi.ts`), the decisions as pure functions (`logic.ts`), storage (`store.ts`) and the service
(`service.ts`); the routes (`routes/tailscale.ts`) only check the role and parse.

### The helper
tshelper's HTTP API on its socket: `GET /v1/status`, `/v1/whois`, `/v1/prefs`, `/v1/healthz`, and the changes
`POST /v1/login/link` (`{fresh}`; NeedsLogin only), `/v1/login/key` (`{key}`, an auth key; NeedsLogin only),
`/v1/logout` (Running only) and `/v1/resume` (Stopped only). Before a change it reads the state and checks it; it
builds every request body itself (the settings are tailscaled's own, with `WantRunning` on and `LoggedOut` off),
never from its caller. One change at a time (409 busy), a login link at most every 3 s, bodies up to 4 KB. Its
LocalAPI client allows seven path and method pairs only (`status`, `prefs`, `whois`, `watch-ipn-bus`, `start`,
`login-interactive`, `logout`) and sends `Host: local-tailscaled.sock` without `Origin`. A fresh login link is
`start` with the current settings, then `login-interactive` (`login-interactive` alone returns the pending link).
An auth-key login mirrors `tailscale up --authkey`: it watches the IPN bus, sends `start` with the key, and
answers on Running or NeedsMachineAuth; on an error message it sends `start` again without the key (so tailscaled
stops retrying it) and answers with the redacted message; after 30 s it gives up. containerboot restarts the
tailscale container after a refused key; the server does not count that as a crash loop. One log line per
change; keys and login links are redacted from every log line and error. It answers every request within a fixed
time, however many LocalAPI requests it takes (reads 4 s, changes 8 s, an auth-key login 40 s; each LocalAPI
request also gives up after 10 s): what tailscaled has not answered by then is a 503 `tailscaled` with detail
`timeout`, and nothing more is sent to it for that request. The server waits longer (status 5 s, a key login
45 s, anything else 10 s), so a tailscaled that hangs shows as the tailscale container not answering, and only a
helper that does not answer itself shows as `tshelper`.

### The monitor
Every 10 s (one round at a time) the service reads tailscaled's status through the helper:
- **Running:** it records its own machine (`own_node_id`, `own_name`, tags, key expiry), resets the re-login
  counters, and continues a name reclaim when one is due.
- **NeedsMachineAuth:** when the previous round saw Running (or, just after a start, the machine was seen
  Running under 5 min ago without a key login of its own in the last 60 min), an admin de-authorized it: re-login
  pauses. Otherwise it approves itself when `mayAutoApprove` allows it (below).
- **NeedsLogin:** it classifies why (below), pauses for a removal or an early expiry, and otherwise decides
  whether to log back in.
- **Stopped:** nothing automatic; the page offers *Turn Tailscale on*.

Reads from the Tailscale API happen before the lock: this server's own machine at most every 5 min while Running
(its key-expiry setting overrides tailscaled's), and its stored machine once per logged-out episode, again with
backoff after errors. A round's writes and automatic actions then run under `loginLock`, the one lock that every
change of Tailscale or of the re-login state takes (manual login, logout, resume, self-approval, tagging). A
manual change waits up to 2 s for a round in progress and then answers 409 busy: a plain try-lock would answer
busy whenever an ordinary round happened to run. A round whose status read was overtaken by a later read that saw
another state (an admin changed something while the round waited for the lock) does nothing; the next round
decides. Status reads for the page never take the lock.

**Why it is logged out** (`classifyNeedsLogin`):

| tailscaled | The API about the stored machine | Cause | Automatic re-login |
|---|---|---|---|
| no node key, no machine stored | – | `first-login` | yes |
| no node key, a machine stored | – | `new-volume` (also a `tailscale logout` on the command line) | yes |
| node key | not found | `removed` | no, pauses |
| node key | expiry on, expired, more than 1 h before the stored expiry | `expired-early` | no, pauses |
| node key | expiry on, expired | `key-expired` | yes |
| node key | not expired, or expiry off | `unknown` | no: log it in by hand |
| node key | the API failed | `checking` | not yet |
| node key | no API access: the stored expiry passed (expiry on) | `key-expired` | yes |
| node key | no API access, otherwise | `unknown` | no |

A logout from the page sets the pause itself before it calls the helper.

**Logging back in** (`decideRelogin`). Nothing happens when *Log back in automatically* is off, while paused, for
a cause that does not allow it, until containerboot's own `tailscale up` is waiting (a login link is there and
15 s have passed in NeedsLogin), or while someone has the page open on the login link (and for 15 min after).
Then:
- **OAuth client** (it can create keys and has tags): only when the server already carries the client's tags, or
  has never been logged in. Logging in with a tagged key makes the server tag-owned, and under a custom access
  policy that changes who may reach it: the server never makes that change unannounced. The admin tags it
  (*Tag this server*, which also turns key expiry off), or logs in with the client by hand after a warning. The
  server mints a single-use, pre-approved key with the client's tags, valid 1 h (24 h when the API refuses 1 h),
  logs in with it and always deletes it afterwards. After failures it waits 1, 5, 15, then 60 min, and stops
  after 5 until the credential changes or a login succeeds.
- **Stored auth key**, otherwise (also when the OAuth client is blocked by the tag rule or backing off): when it
  is not marked failed or expired, and its tags are carried by the server, unknown, or the server has never been
  logged in. One attempt per key: a refused key is marked failed.

Each automatic attempt is recorded and audited (`tailscale.relogin.auto`, no user). A key login an admin starts
is recorded too (`tailscale.login`) but does not count as a failure for the backoff.

**Pauses.** A removal, an early expiry or a de-authorization in the admin console, and a logout from the page
without the box ticked, pause automatic re-login with the reason, shown and audited. A cause pauses at most once
per logged-out episode, so an admin's *Resume* is not undone 10 s later. A pause ends with *Resume*, or when the
server is Running again after a non-Running state first seen in a later round than the pause: a round that read
Running before a logout's pause can never clear it.

**Self-approval** (`mayAutoApprove`): only with automatic re-login on and not paused, API access that can change
machines, within 60 min of a key login the server itself started, until one approval succeeds (that ends the
window: a later NeedsMachineAuth is an admin's de-authorization), and at most 3 tries, 5 min apart. Otherwise
*Approve now* or the admin console. `login_started_at` is written only when a key actually goes out, and it ends
with that login: it is cleared when the login fails, when a login link is asked for, and once NeedsLogin is seen
again after it (by any status read that did not begin during a key login, since such a read may show the state
from before the key was used; the next round clears it under the lock). So a link login is never approved by the
server, even within 60 min of an earlier key login.

**Keeping the machine name** (`ownNodeStep`, `runReclaim`). When Running shows a machine ID other than the stored
one and keeping the name is on with API access that can act, the previous machine and its name are kept
(`prev_node_id`, `prev_name`) and `own_name` stays the name to keep. The server then removes the previous machine
once it is offline (never its own `Self.ID`) and renames itself back. It backs off after API failures and gives up
after 10 of them, after 24 h of the previous machine staying online, or when the switch is turned off or the API
access can no longer act; it then keeps the current name, and the page shows that `MGMT_PUBLIC_URL` no longer
matches. When a reclaim is pending and yet another new machine appears, the one in between stays in the list
for a person to remove. What the server changed on its own machine (name, tags, key expiry) shows at once and for
at most 5 min, until tailscaled reports it.

**Which machine is this server** (`isSelfDevice`): its `Self.ID` from a status at most 60 s old, the stored
`own_node_id`, and the tailnet addresses on its own interfaces (it shares the namespace, so it sees
`tailscale0`). When none of these is known, every delete is refused and a rename or turning key expiry back on is
treated as one of this server. The same-tailnet check when a credential is saved uses only live identity
(`Self.ID` while Running, its addresses, the interfaces), never the stored `own_node_id`, which may belong to an
older tailnet.

**Phones.** At every agent connection the server records the phone's tailnet address (from `X-Forwarded-For`,
which only the loopback proxy may set) and asks the helper which machine has it (`devices.tailnet_*`). A machine
is linked to a phone by machine ID, then by address, then by SegAP's own per-network machines (`segap-<network
name>`, the Kotlin `tailscaleHostname`, for networks with an exit node or a shared subnet). When two or more
phones have a network of that name, no phone is linked, only candidates are named.

**Caches** (in memory): the status, refreshed every 10 s by the monitor and re-read for the page when older than
3 s; the status with peers, 15 s; the API's device list, 30 s (`refresh` skips it when older than 5 s); OAuth
access tokens, until 5 min before they expire. Decrypted secrets are not cached.

**Tailscale API requests** time out after 20 s. A 401 with an OAuth client exchanges for a new token and tries
once more; a connection that could not be opened (nothing was sent: refused, a local port clash, a name that did
not resolve) is tried once more after 250 ms, within the same 20 s. Nothing else is retried: the monitor backs off.

**Storage.** One row, `tailscale_settings` (migration 007): the API credential (`api_secret_enc`, kind, ID,
scopes, tags, expiry, last result), the stored auth key (`authkey_enc` with its ID, expiry, settings read from the
API, last use and whether it failed), the re-login switches, pause and history, this server's machine, and a
pending reclaim. The same migration adds `devices.tailnet_ip`, `tailnet_ip_at`, `tailnet_node_id`, `tailnet_name`,
`tailnet_hostname` and `tailnet_os`, and fills in the address from enrollment audit entries. Migration 008 adds
`sessions.scope` (`main` or `local`). Nothing of this is in `settings['main']`, whose `PUT` audits its whole body,
and the `*_enc` columns are never selected into anything returned or audited.

### The local console
A second Fastify instance on `<eth0 IPv4>:MGMT_LOCAL_PORT` (`MGMT_LOCAL_HOST` overrides the address but refuses a
wildcard or a tailnet address), without `trustProxy`. Its first hook refuses any `Host` but `127.0.0.1`,
`localhost` or `[::1]` (DNS rebinding), then checks the console code on `POST /auth/login` and `POST /setup` by the
matched route, in constant time, before the cookie, the body and the rate limiter: without the code nobody reaches
a password check or uses up the login limit. Then the session and CSRF hook as on the main listener, but with the
cookie `segap_local_sid` and sessions of scope `local`; the session routes in local mode (admins only, one 401 for
every refusal, 2 h, not Secure, no password change, `console: "local"` in `setup/status`); the Tailscale routes;
the UI. The code (`newToken()`, 256 bits) is made at every start, only when the console is configured; the server
logs it at warn level with the link, after both listeners are up, and writes it to `/tmp/segap-console-code`
(0600) for tscheck. Whoever can read either already controls the stack. The forwarder (`consoleproxy.ts`)
publishes the listener on the Docker host's loopback; on Docker Desktop every container can reach that through
`host.docker.internal`, and all arrive from the forwarder's address, so the code, not the address, is the gate.
The page takes the code from the link's fragment (never sent to the server or logged), keeps it in
`sessionStorage`, sends it as `x-segap-console-code`, opens no live socket and registers no service worker. The
setup-token log line, logged after both listeners are up, mentions the console only when it listens.

### Configuration
| Env | Default | `docker-compose.yml` | Meaning |
|---|---|---|---|
| `MGMT_TS_HELPER` | empty: no Tailscale control | `/run/segap-tshelper/helper.sock` | `tshelper`'s socket |
| `MGMT_TS_API_URL` | `https://api.tailscale.com` | – | the Tailscale API's address; for tests only |
| `MGMT_LOCAL_PORT` | `0`: no console | `8081` | the console listener's port in the namespace. `MGMT_LOCAL_PORT` in `.env` is the Docker host's port: it goes only into `MGMT_LOCAL_URL` and the `console` service's published port |
| `MGMT_LOCAL_HOST` | `auto`: `eth0`'s IPv4 address | – | the console listener's address; a wildcard or a tailnet address is refused |
| `MGMT_LOCAL_URL` | `http://127.0.0.1:8081` | `http://127.0.0.1:${MGMT_LOCAL_PORT:-8081}` | where the console is opened on the Docker host: the base of the link the log and tscheck print |
| `TSH_TAILSCALED_SOCKET` | `/var/run/tailscale/tailscaled.sock` | – | `tshelper`: tailscaled's socket |
| `TSH_LISTEN` | `/run/segap-tshelper/helper.sock` | – | `tshelper`: its own socket |

An empty value counts as not set. The tools in the server image:
- `node api/dist/tools/tshelper.js`: the helper (the `tshelper` service).
- `node api/dist/tools/tscheck.js`: one line per check (helper, tailscaled and its version, the state with the
  login link while logged out, settings changed by hand, whether `MGMT_PUBLIC_URL` matches, the console listener,
  the console link). It needs no database. Exit code 1 when no helper is set up or the helper or tailscaled is not
  answering, 2 when the settings do not parse.
- `node api/dist/tools/consoleproxy.js <host> <port> [listen port, default 8081]`: the console's forwarder (the
  `console` service); exit code 2 for a wrong command line.

## Security notes
- Server reachable only through the tailnet (and the local console, below). As defence in depth the main
  listener also refuses connections that did not come through the local `tailscale serve` proxy
  (`MGMT_ALLOW_SOURCES=loopback`, the default; `tailnet` also accepts direct connections from tailnet addresses,
  `any` is for local development), and trusts `X-Forwarded-For` only from loopback.
- Device tokens and user sessions stored as hashes. Login rate-limited; failed logins audited.
- Secrets (network passwords, board admin passwords, the LoRa link key) encrypted with `MGMT_SECRET_KEY`
  (AES-256-GCM, key id in each value for rotation). Viewers never receive them; the REST API masks them unless
  the caller is an admin and asks explicitly (audited, also for a stored revision). Configuration revisions are
  named by an HMAC under a key derived from `MGMT_SECRET_KEY`, never by a plain hash of a config (which would let
  a viewer test guessed passwords offline).
- The agent relays only `/api/...` paths, only to boards on its RC32 links and their HaLow networks, with
  size and time limits. That limit is the agent's own: units are identified by what phones report, so a phone
  (a lost or rooted one included) can claim any unit by repeating its MACs or name. The server therefore
  trusts a phone for a unit only when it is **approved** for it: the first phone that reached the unit, one an
  admin approved on the unit's page, a phone in the same site as one of those, or a phone in the unit's site.
  Removed phones count nowhere (a removed phone approves nobody; a phone enrolled again is new). "The first
  phone that reached the unit" is exact: while no phone that is not removed is approved for a unit, the next
  report of it by a phone (its USB board or its list; a polled status approves nobody) that is accepted
  approves the phone the unit is reached through after that report: the reporting phone when the report gave
  it the route, else the phone that kept the route (one that has the unit on its USB, is online and reaches it,
  while the reporting phone only lists it). Approval goes with the route. Not when another unit with the same
  HaLow MAC has an approved phone: then only an admin approves a phone for it. Setting a unit's login approves
  nobody. A phone that is not approved for a unit:
  - never receives the unit's stored login (no `auth` in `node.http`, no `rc32.login.set`);
  - never changes the unit: configuration, rollback, BASE order and every action are refused (403
    `node_unapproved`, whose message tells an admin to approve the phone on the unit's page or to put the phone
    and the unit in the same site), and the unit's configuration is not even read through it;
  - never changes, through its reports, which configuration the server stores for the unit or builds later
    pushes from (nothing read through it is stored), nor which phone the unit is reached through while any
    approved phone that reaches it (reported it within the report window, holding the route or not) is online;
    its live reports about the unit are ignored then. While no such phone is online it may carry the route, for
    the unit's status and telemetry only;
  - never sets a unit's factory MAC or HaLow MAC (by its reports or a status polled through it), so it cannot
    make a unit's own status stop matching the unit (which would stop the status poll of a unit reached by IP)
    or split the unit in two;
  - adds no samples for the unit while it is refused it: live, while an approved phone that reaches the unit is
    online; buffered (`tel.batch`, whether an approved phone reached the unit back then is not known), while any
    phone is approved for it. That covers the unit's status, its link as the child, the devices on it, and
    every link of which it is the parent: a link (the child's parent, its link, link samples) is used only when
    the reporting phone may report both ends, so a phone cannot hang a unit of its own under an AP it is not
    approved for and skew that AP's coverage, best-AP or the BASE-order recommendations. Its live samples of a
    unit do count while no approved phone that reaches the unit is online (it carries the route then).

  What remains, by design or as a known limit:
  - Any phone can create units of its own through its reports (units are identified by what phones report).
    That gets it no route, login or stored configuration of any other unit, but the units show up in the UI.
  - While no phone that is not removed is approved for a unit (no phone reached it yet, or every approved phone
    was removed), the phone the unit is reached through at its next accepted report is approved, whichever
    phone that is.
  - A phone that is not approved for a unit carries the route (for reading, see above) and its live samples
    count while no approved phone that reaches the unit is online: an approved phone keeps the others off only
    while it is online and reported the unit within the report window.
  - Buffered telemetry of a phone approved for a unit (or of any phone while no phone is approved for it) is
    kept, whatever another phone reached then.
  - A twin: a phone can report a board with a unit's name and HaLow MAC and a factory MAC of its own making.
    When the unit's factory MAC is on record (else the report is taken for the unit itself), this makes a second
    unit with that HaLow MAC. While the real unit has an approved phone, nobody is approved for the twin on first
    reach, so it shows up as a unit of that name reached through the phone that made it, not approved. The
    approved phones' reports keep landing on the real unit: a HaLow MAC finds first the unit the reporting phone
    is approved for, then one some phone is approved for. Only a list entry that names the unit without a HaLow
    MAC is matched by name alone, to the most recently seen unit of that name, which can be the twin: such
    entries of the real unit then go to the twin, and keep nobody off the real unit.
  - A phone can create a unit carrying the factory MAC of a real unit that has none on record yet (one only
    listed by IP so far), by reporting a board with that factory MAC and a name and HaLow MAC that match no unit
    without a factory MAC (else its report is taken for that unit). The real board, reported later on a phone's
    USB, is then taken for the created unit (a factory MAC is matched first): when the creating phone is approved
    for it (it reached it first, and gave it no HaLow MAC of a unit with an approved phone), the reporting phone
    is refused it while the creating phone is online and reaches it; otherwise nobody is approved for it and
    only an admin can approve one. Remove such a phone (or approve the reporting phone on that unit's page).

  Only admins move phones and units between sites (a site approves). With several phones that see the same
  units, put them in one site: without sites each unit is approved only for the phone that reached it first,
  and a link between two units approved for different phones is recorded by neither while both phones are
  online and reach them (each phone may report only one end of it). To limit what one compromised phone can
  reach, use several sites; remove a lost phone.
- CSRF: cookie SameSite=Strict plus a required `X-Requested-With` header on state-changing requests
  (decided by the matched route, so an encoded path cannot skip it); the UI's live WebSocket only from the
  server's own `Origin` (the public URL, or this server's HTTPS address as Tailscale reports it). A live socket
  closes when its session ends (logout, expiry, password change, user disabled or deleted) and follows role
  changes.
- **Tailscale control.** Through `tshelper` a compromised server can read the status, whois and the settings, get
  a login link, log the node in with a key of its choosing (only while it is logged out), log it out, and turn
  it on. It cannot read the HTTPS certificate's key, change `tailscale serve` or Funnel, change any setting, or
  reach debug or tka. Logging the node out and in with an attacker's key would move it to another tailnet: a
  denial of service, not a way into the owner's tailnet. Root on the Docker host, and any container given
  `tailscale-sock`, still have full control: the deploy test asserts that `tailscale-sock` is mounted only in
  `tailscale` and `tshelper`, and `tshelper-sock` only in `tshelper` and `server`.
- **Tailscale settings are admin only**, on both listeners. The server's own machine cannot be removed from the
  page (nor any machine while the server cannot tell which one is its own); renaming it needs a confirmation (its
  HTTPS address changes), and turning its key expiry back on is refused when the original expiry has passed or
  is unknown. De-authorizing and force-expiring machines are not offered at all.
- **Tailscale secrets.** The API credential and the stored auth key are encrypted with `MGMT_SECRET_KEY`
  (re-encrypted with the current key at startup), decrypted per use, and never returned (`"••••••"`), logged or
  audited; replacing one needs the full new secret. OAuth access tokens live in memory only. Tailscale's error
  texts are redacted (`tskey-…`, login links) before they reach a log line, an error or the audit log; login
  links are shown to admins on the page and printed by tscheck, never logged by the server or `tshelper`.
- **Tailscale API errors never become HTTP 401 or 403** (the web client reads 401 as "log in again"): every
  failure is 502 `tailscale_api` with Tailscale's request ID.
- **Credential blast radius.** The OAuth client (Devices Core and Auth Keys, `tag:segap-mgmt`), and a stored
  pre-approved key, can add machines that skip device approval and carry `tag:segap-mgmt`; with Devices Core the
  client can also approve, re-tag or remove machines. The page says so when it is saved and on its card; the
  README's access policy gives `tag:segap-mgmt` inbound access only, and says how to revoke the client.
- **Automatic actions never undo an admin's decision.** No automatic re-login after a removal, an early expiry or
  a de-authorization in the admin console, after a logout of unknown cause, or after a logout from the page
  without the box ticked; no automatic approval except right after a key login the server itself started; no
  automatic change of the server's owner from a user to a tag. Every pause is shown with its reason and audited.
- **Local console.** Off unless the `console` service runs, and then published on the Docker host's loopback
  only; it listens on `eth0`, never on `tailscale0`, and answers only loopback `Host` names. Login and setup need
  the console code, checked before the body and the rate limiter; only admins can sign in, and every refusal gets
  the same 401. Its sessions (scope `local`, 2 h) work only there, and it has no agent routes, no WebSocket and
  no password change. While it runs, other containers can reach it (Docker Desktop: `host.docker.internal`),
  which the code covers.

### Passwords on Linux boards

- The server sets the passwords of SegAP's two accounts on a Linux board (PROTOCOL.md "Passwords on a Linux board"). It keeps no
  password: it makes a SHA-512-crypt hash in a worker thread (`api/src/shacrypt.ts`), keeps it encrypted with `MGMT_SECRET_KEY` only
  while it waits for the board, and erases it on delivery, cancel, refusal and after 7 days. A board's own error text is not kept, as it
  could quote the hash.
- Debian's stronger format, yescrypt, isn't in Node. Generated passwords have 80 random bits, so the format does not matter for
  them; typed ones get 25,000 rounds.
- A request names the state it replaces (the board's record and change number), so an old database or a replayed request changes
  nothing. The exception is a password chosen with an enrollment code: until the board's first report it replaces whatever the
  board has. A database restored to a time between the enrollment and that report would therefore set it once more, over a newer
  password. **After restoring a backup, before the server starts**, drop these (the boards keep the passwords they have):

  ```sql
  DELETE FROM device_linux_users WHERE req_state = 'waiting' AND req_record IS NULL;
  UPDATE enrollments SET linux_users = NULL WHERE linux_users IS NOT NULL;
  ```
- When two admins set the same account, the newer request replaces the older one. The audit log names whose it replaced, and the
  board's page who asked for the password it has.
- A server that was taken over could set these passwords. It gains little: it can already change every setting of an enrolled
  board, and the accounts give no shell. The board's owner can switch it off there.

## Phases

**Phase 1: foundation (end to end).**
Compose stack (tailscale, db, server); schema and migrations; users, roles, sessions, setup token, audit
log; enrollment; agent WebSocket protocol; SegAP agent (enroll, connect, telemetry, config get/put, profile,
hotspot start/stop, `node.http` relay, ping, logs); UI: login, dashboard, devices (status, clients, config
editor with history), nodes (status, config JSON editor with history), users, audit log; telemetry into the
hypertables; basic charts; agent simulator; tests.

**Phase 2: maps and signal analysis.**
Positions (unit GPS, phone location, fixed AP positions); map page (MapLibre + OpenStreetMap tiles); coverage
hexagons per AP; best-AP layer; recommendations with one-click `halow.bases` reorder; tracks; diagnostics
tools in the UI (ping, HaLow scan into `scan_samples`, logs, reboot, firmware update); live network map with
watch.

**Tailscale settings (done, preview).**
*Admin → Tailscale*: this server's own Tailscale through `tshelper` (status, login link, auth-key login, logout,
turn on, approve, tag, rename), the tailnet's machines matched to the enrolled phones, admin-console actions
through the Tailscale API (approve, rename, key expiry, remove), an OAuth client or access token and a stored auth
key (encrypted), automatic re-login with name reclaim, the admin banner, the local console; the `netns` holder
and `tscheck`. The UI installs as an app (PWA).

**Phase 3: operations.**
Alert rules (offline, weak or lossy link, low battery, high temperature) with notifications (UI, webhook,
ntfy, e-mail); Tailscale identity login; TOTP; backup/export. Done: firmware rollout across many units (Phase 2, S16) and
[server-hosted firmware images](#server-hosted-firmware-images-phase-3).

## Signed management (HaLowRouter 1.9)
The wire contract is HaLowRouter `docs/MGMT.md` (api 1, with shared test vectors the server reproduces byte for byte).
Phase 1 topology: the AP RC32 on a phone's USB in "Phone is the router" mode, NAT off on its HaLow LAN, the stations
reached by their address through the phone (`node.http`); the tunnel through the RC32 is Phase 2.

- **Keys and pairing.** One 32-byte key per unit (never per site), made by X25519 (`POST /nodes/:id/pair`): the
  server checks the unit's proof and key id before it stores the key, encrypted at rest like the other node secrets
  (`nodes.mgmt_key_enc`). Pairing goes only through a phone (or router) an admin approved for the unit (`node_trust.source
  = 'admin'`), never one approved only by reaching the unit first: an actively malicious relay could sit in the
  middle of the exchange. Over HaLow a station pairs only in its 30-minute window after a boot, with non-default
  credentials (the unit's rule); the RC32 on a phone's USB any time, also over its console (`usb.pair`, *Prepare over
  USB*, which also sets a new admin and rescue AP password, kept encrypted). A unit still on its factory admin password
  gets a random one right after pairing.
- **Calls** (`services/mgmt.ts`). A paired unit gets signed calls only, through an agent with `node.sign`: a nonce the
  unit issued (the last answer's `X-HLR-Next`, else the open GET /api/mgmt, which with a challenge proves which unit
  answers), the canonical string over the method, path, arguments (sent and signed sorted byte-wise), content type,
  length, body hash, nonce, factory MAC and key id; every answer must carry a valid reply signature (502
  `node_signature`). One signed call per unit at a time (an in-process lock: the server is one process). A unit before
  1.9 keeps the Basic path and the read-only-with-reason behaviour. The agents only carry the calls: they can delay or
  drop one, never forge, replay or read a secret.
- **Manageable** (`services/manage.ts`): `manage.path` signed, basic or none, with a reason (no_phone, phone_offline,
  unpaired, key_mismatch, agent_unsigned, fw_unsupported, no_admin) instead of a sticky flag.
- **Changes.** Only the changed key paths are sent (arrays whole, a BASE with its name, never the legacy `wan.*` keys),
  secrets AES-256-GCM encrypted with the path as the AAD, `if_rev` (409 `config_conflict`), and a revert timer
  (`confirm_s`) when a guard rule is hit (`shared/src/hlr/guard.ts`: each needs an acknowledgement in the API and the
  UI). The unit's saved configuration is read back and stored as the revision; a change for the next restart is
  tracked (`restart_pending`). The **confirmer** (`services/confirmer.ts`, in the background) follows each change in
  `node_config_pending`: applied → rebooting (until a new boot) → verifying (a signed read shows the expected rev) →
  confirmed; after the unit's timer, a signed read tells whether it reverted; restarts nobody expected are counted and
  audited. Firmware installs (a version, force, a verify timer) are followed the same way until kept or rolled back.
  No change while one waits for its confirm or a firmware for its verify.
- **Schema per firmware** (`shared/src/hlr/schema.ts`): the fields of the unit's own web UI (labels, ranges, choices,
  when they apply) and the regulatory channel table, from the firmware repository's `docs/demo/hlr-config.js` and
  `firmware/web/index.html`; the editor's advice, the unit's own validator (POST /api/config/check) decides.
- **Route trust.** A clients list is unauthenticated: a paired unit's new address from one becomes its address only
  after a signed GET /api/mgmt from it proves the unit answers there (`nodes.ip_candidate`). Units are keyed by the
  sharing's `fm` (factory MAC) when it carries one.
- **Destructive actions**: factory reset and unpair for admins only, with the unit's name typed, sent marked
  `dangerous` (the agents refuse those paths otherwise); a USB flash mode is never sent.
- **Audit**: every attempt, failures included: the route, the revision before and after, the paths, the guard rules
  acknowledged, the confirm outcome, pairing events.
- **Simulator** (`tools/agent-sim`, `--fw 1.9.0`): 1.9 boards with pairing, nonces, signed replies, masked secrets,
  `rev`/`if_rev`, commit-confirm and firmware verify (timers scaled for tests), and a relay with `node.sign` and
  `usb.pair`; the tests run against it.

**Tested on hardware (2026-12-23), end to end with the live server**, on a private test HaLow network (an RC32 as its
AP, its own SSID and a non-default password, channel 44) next to the user's own network:
- **A USB board through a router:** the server reached the RC32 on the GL-MT1300's USB through segapd. After an admin
  approved the router for the unit, *Prepare* (`usb.pair` over the board's console) paired it (proof and key ID
  checked), set a new random admin password and rescue AP password (kept encrypted) and turned automatic updates on.
  Then, signed: a read with masked secrets; a plain change sent as one key path and applied live; a guarded change
  (HaLow power) refused until acknowledged, then confirmed by the server within about 40 s of the unit's restart; the
  same change left unconfirmed with a 60 s timer: the unit reverted by itself and the server recorded `reverted`; the
  unit moved to the test network by a guarded change whose HaLow password went AES-GCM-encrypted (never in the server's
  log), confirmed by reading it back over USB.
- **Stations over HaLow (route B):** two stations (an RC32 with two uplinks and a XIAO) were "visited" (a non-default
  admin password, remote admin off, automatic updates on, the test network); the server reached them through the
  router and its USB RC32 (a fellow station: the stations saw its HaLow address, their uplink side). Unsigned admin
  requests there stayed 403. The server paired both over HaLow inside the 30-minute window (Basic with the login an
  admin gave it, through the admin-approved router), and the window closed once paired. A wrong HaLow password with a
  120 s timer: the station dropped off, reverted by itself and was back about 150 s later, recorded `reverted`;
  guarded and plain changes on both stations confirmed by the server within 11-30 s.
- **Firmware from GitHub (T5):** a forced reinstall of the released v1.9.0 on a XIAO station over HaLow; it found that
  the confirmer closed a reinstall of the running version as kept before it had even downloaded (fixed: it waits for
  the install and a restart, and reads the unit's verify note), and that a failed download stayed "restarting" (fixed:
  recorded as failed, as on an RC32 station whose poor link cut the download at 41 KB).
- **Network jobs (T7, Phase 2):** the AP and three stations (one the router's own USB RC32). A channel change (44 to
  12): the AP restarted onto channel 12 with its 240 s timer, the stations followed it, the server read every unit back
  and confirmed the AP within 16 s (the AP's log: `halow: AP 'SegAP-Bench' region US ch 12 bw 8 MHz -> ok`, then
  `change … confirmed`). An SSID change with one station made unreachable for management (a blackhole route on the
  router): the two stations that had taken it were stranded on an SSID nobody served, the job stopped at once without
  touching the AP, and both stations reverted by themselves at their 480 s timers, each recorded `reverted`. On the way:
  an AP without an uplink shares no address of its own; the server now takes the gateway its stations name.
- **Templates, rotation and pre-signed confirms (T6, S17; segapd 0.7.0-1):** new admin passwords on all four units in
  waves of two. It found two bugs. (1) The USB RC32 always reverted: it restarted with a login the router did not have
  yet, the router's status read was refused, and the server dropped the board's USB route, so nothing reached it until
  its timer ran out (fixed: a board up on the USB without a readable status keeps its route; then confirmed in 45 s, and
  the router got the new login). (2) The AP shared a wave with that RC32, the server's only way to it, and could not be
  read while the RC32 restarted (fixed: a unit never shares a wave with the unit it is reached through, and a unit not
  reached before anything was sent waits up to 5 minutes). Then all four units in three waves, confirmed in 91 s. A
  channel change (12 to 44) with the router cut off from the server right after it took the arm: after 15 s of silence
  the router delivered the AP's confirm itself (HTTP 200), reported it once back, and the server recorded the change
  confirmed by the router.

**Phase 2** (`services/jobs.ts`, `arm.ts`, `routing.ts`, `templates.ts`; API.md "Jobs", "Routing through a tunnel";
PROTOCOL.md "Tunnels", "Pre-signed confirms"):
- **Jobs**, persisted (migration 014: `node_jobs`, `node_job_units`, `node_job_events`, `node_templates`;
  `node_config_pending.job_id`/`job_hold`), moved on by the `JobRunner` every 3 s and audited at every step. A unit is in
  at most one job; nothing else changes it meanwhile (`node_in_job`). A job's change either stays the job's to confirm
  (`job_hold`: network jobs, rollouts; the confirmer leaves it alone) or the confirmer's (templates, rotation); a job that
  stops releases what it holds (`job_hold` off, `auto_confirm` off): the confirmer only records how each unit ended.
- **Network job** (S14): an AP and every station it lists, all paired and in the job; stations first with Ts, the AP last
  with Ta < Ts (checked again before the AP is sent); every unit read back (the AP first, the stations once the AP runs
  the change) before any confirm; then the AP, then each station. Any failure before that stops confirming: the units'
  own timers bring everything back (the AP first). A new HaLow LAN adds the new subnet to the phone's USB link first
  and removes the subnet the AP did not keep afterwards. A generated password is kept encrypted in the job only until
  applied. After a restart: an interrupted apply stops the job; verifying resumes from fresh reads; a job confirming
  with the AP not yet confirmed verifies again; never a confirm without a read after the restart.
- **Templates, rotation** (S15): waves of N, stations first; the next wave after every change of the previous one is
  confirmed; a failed wave stops the job. Rotation makes the secrets on the server, sends them only encrypted, keeps them
  encrypted; a new admin password becomes the server's login once confirmed. The HaLow password only through a network
  job.
- **Firmware rollouts** (S16): lanes per AP side by side, one unit at a time per lane, stations first; each unit checked
  first (clock, errors, update state), installed with `force` when needed and `confirm_s`, kept only once back healthy
  (an AP: with every station it had); the first failure stops new units.
- **Pre-signed confirms** (S17): right before confirming a verified group the server signs the confirms with nonces from
  the units' latest signed answers (which it then never uses), and arms the agent the group goes through
  (`node.confirm.arm`, `downMs` 15 s, `validMs` what is left of the nonces' 120 s minus 20 s). Silent for `downMs`, the agent
  delivers them in order and stops at the first one not accepted; its report's answers are checked against the units'
  keys. A unit found keeping the job's revision after that is confirmed (by the phone). The server cancels the arm once
  it confirmed the group itself or decided not to.
- **Routing** (S18): directly, or through a via unit's tunnel (`caps.mgmt.tunnel`, agents with `node.tunnel`): see API.md.
  Leases per (agent, via unit) until 30 s before they expire, a `token` refusal retried once, a direct call the agent
  could not open retried through the tunnel with the same signature. `nodes.relay_node_id` records the via unit in use,
  `nodes.uplink_gw` a unit's own uplink gateway (to manage up the tree).
- **Simulator**: managed stations in a simulated HaLow network (a station is on the AP only while its running HaLow
  settings match; its address follows the AP's HaLow LAN), the phone's routed subnets, tunnels and leases, arms with
  delivery after silence (`deaf`, `dropConnection`).

Still open: positions from the clients sharing (`lat`/`lon`) are not used yet.

## Server-hosted firmware images (Phase 3)
The contract: HaLowRouter `docs/MGMT.md` §12 ("Signed upload", `caps.mgmt.ota`, and `sys.boot`) on the unit's side;
PROTOCOL.md "Firmware images from the server" (`node.blob`) on the agents'. API.md "Firmware images".

| Topic | Decision | Why |
|---|---|---|
| Where images are kept | **In the database** (`firmware_images`, migration 015): the image as `bytea`, `STORAGE EXTERNAL` (out of line, not compressed), at most 8 MiB (what an agent holds), one per SHA-256. | The deployment has no data volume for the server (its only volumes are Tailscale's sockets and state, and the database's): a new volume would be one more thing to back up and mount. `pg_dump` already is the backup. A few images of ~3 MB are small for PostgreSQL; `EXTERNAL` lets a 192 KiB piece be read with `substring()` without reading (or decompressing) the whole image. |
| How an image reaches a unit | **Through the agent**: the server hands the image to the agent the unit is reached through (`node.blob.put`, in order, 192 KiB decoded each, the SHA-256 checked by the agent at the end), then has it upload the image to the unit as the file part of `multipart/form-data` (`node.http` with `bodyBlob`), signed by the server. | The units have no route to the server (it is on the tailnet; they are behind the phone or router), and the WebSocket to the agent is the server's only path. The agent only carries the image: the unit checks its length and SHA-256 against the signed arguments before it switches images. |
| What is signed | MGMT.md §12: the method, the path and the arguments (`confirm_s`, `sha256`, `size`, sorted as sent), with fields 5-7 fixed: `multipart/form-data` (the boundary is not signed), length `0`, body hash = the `sha256` argument (shared `canonical` with `uploadSha256`). | The agent makes the multipart body (its own boundary), so the body bytes can't be signed; the image's hash in the signed arguments binds the upload to the image instead. A relay that changes the image is refused by the unit (400 `image hash mismatch`), and nothing is switched. |
| Which image fits which unit | The board tag in the image (`HLRBOARD=…;HLRHALOW=…;`, read as `imgtag.cpp` does) against the unit's `sys.board`, with the firmware's own `imgTagAccept` rules (shared `imageBoardProblem`), before anything is sent. The version from the image's own `HaLowRouter/<version>` text. A merged image is refused. | The unit checks the board again itself; the server's check saves a pointless upload over HaLow and says why in words. A merged image (bootloader + partition table + application) must never be written to an OTA partition. |
| Once per agent | A rollout puts the image on each agent once (blob `job<id>-…`) and reuses it for every unit behind it; it drops it once no unit is left to install through that agent (and when the rollout ends). An install by hand uses a blob of its own, dropped afterwards. What the server put on an agent is known per connection (a new connection: assume nothing) and trusted for 10 minutes after its last use (agents keep a blob 15). | The image goes over the phone's mobile data or the router's uplink once per site, not once per unit; agents hold at most two blobs. |
| Following the install | The existing confirmer and rollout paths: a firmware pending (`node_config_pending`, kind `firmware`) with the image's version, the version before and the boot id; kept once the unit runs it (POST /api/fwup/confirm), a roll back recorded, a reinstall of the running version followed until the restart and its `verify_note`. | One way to follow a firmware install, whether the unit downloaded it or was sent it. |
| Restarts | A unit's boot id: `sys.boot` in a signed status read (1.10) wherever the confirmer and the rollouts need it, else the open GET /api/mgmt (not through a tunnel), else (1.9 through a tunnel) the uptime (`services/boot.ts`). | A tunnel carries signed requests only, so the open GET /api/mgmt never told a tunnelled unit's restart; the uptime is fragile (a quick restart between two reads, a clock that moves). |

- **Import from GitHub** (admins): a HaLowRouter release's images per board, each checked against the release's
  `SHA256SUMS.txt` and as an upload, stored all or none; for a site whose units have no internet, fed once from the server.
- **Security**: only admins upload, import, download and delete images; operators install them (as they install a release
  version). The image is not secret; its integrity is the unit's check of the signed hash. Every step is audited.
- **Simulator** (`tools/agent-sim`, `--fw 1.10.0`): units with `caps.mgmt.ota` and `sys.boot` that take signed multipart
  uploads (the length, hash and board tag checked, nothing switched otherwise; a bad image rolls back), a phone with
  `node.blob` (pieces in order, the hash at the end, at most two blobs); tests for an upload, a hash mismatch, another board, a
  roll back, a reinstall, a rollout across an AP's stations, through a tunnel, and restarts told only by the boot id.

## MQTT and Home Assistant (ESP32 devices)
An ESP32 device with the cap `mqtt` (and `rtl433` for the rtl433 app's receivers) publishes to an MQTT broker itself, with Home
Assistant discovery; its settings `esp32.mqtt` and `esp32.rtl433.mqtt` are edited in Configuration → Hardware → MQTT / Home Assistant
(shared `esp32Config.ts`, the device's refusals word for word; the device's CONFIG.md decides).

| Topic | Decision | Why |
|---|---|---|
| Who talks to the broker | The device alone; the server only edits the settings. | The server never needs the broker, and the board works on without the server. |
| The password | `esp32.mqtt.password` is a secret the device keeps to itself, like the Wi-Fi passwords it joins with: stored and shown as the mask, a typed one sent once, `secrets=1` shows the mask too. A new broker in the editor asks for its password again. | A kept password must not follow a broker that changed. |
| Commands from the broker | `esp32.mqtt.commands`, off unless switched on; the editor warns that whoever can write to the broker can then act on the device. | A broker is often shared and open inside a home network; listening must be a choice. |
| Config sets | **Not** in config sets yet (CONFIG-SETS.md 1.1). | See there. |

## ESP32 firmware from releases
An ESP32 device whose firmware has a release source (cap `segapd.upgrade`: apps/segap `esp32-v…`, the rtl433 app `rtl433-v…`)
is upgraded like a router (API.md "A router's SegAP software"); its setting `esp32.update` is edited in Configuration → Hardware →
Updates.

| Topic | Decision | Why |
|---|---|---|
| Who fetches a release | **The device, from GitHub**, for a manual Install and for the server's automatic update alike (`segapd.upgrade`). Images uploaded to the server (`segapd.install`) still need "Remote access for tests". | The device checks the release's SHA256SUMS, its chip and board itself; the server adds no path for firmware. |
| Automatic by the server | `esp32.update.auto` `server`: **one round an hour, one device at a time** (services/autoupdate.ts): the next device only once the last one runs its new firmware or went back. The decision is a pure function (shared `updates.ts`, `autoUpgradeDecision`). | A bad release stops at the first device: it goes back by itself there, and the round doesn't go on while that one isn't over. |
| Never the same mistake twice | A version that went back after an automatic upgrade is kept per device (`device_auto_updates.rolled_back`) and never installed there by itself again; by hand it still can be. The outcome comes from the device's `segapd.upgrade.status` (`result.rolledBack`). | The board does the same for its own GitHub checks (in its NVS); the server can't see that list, so it keeps its own. |
| The window | `window` counts in **UTC**: the server doesn't know a device's time zone (SegAP keeps none), and the editor says so. `autoUpgradeDecision` takes an offset for when one is known. | A wrong guess would put an install into working hours. |
