# Global configuration: config sets, HaLow meshes, schedules, bulk actions

The management server's **global configuration** (web UI: **Global config** in the sidebar) configures many SegAP
devices (phones and routers) and HaLow units (HaLowRouter boards) at once:

- **Config sets**: named sets of hotspot profiles, networks, client controls, schedules, radio and app defaults
  (phones and routers) and HaLow unit defaults (boards). One set is the **default**: every device and unit follows it
  unless its site or itself names another set. Devices and units *follow* their set: each change of the set is pushed
  to them, a device that was offline gets it when it comes back, and a local change to an item of the set (on the
  phone, in LuCI, on the board's web page) shows as **drift** and is put back at the next sync.
- **HaLow meshes**: an 802.11s mesh of RC32 units planned by the server (gateway numbers, addresses, DHCP pools,
  peers) and applied as one coordinated job that reverts by itself if anything fails, with a live view and controls.
- **HaLow networks**: the access points and their stations, as today (a network change is a network job), listed
  next to the meshes.
- **Schedules** (in a set): hotspots, single networks or a profile on and off by weekday and time, run by the server.
- **Bulk actions**: start, stop, restart, sync, select a profile or turn a network on or off on all devices of a set, a
  site or a selection at once; reboot or re-read HaLow units.

Decisions (the user, 2026-12-25): linked sets; named sets plus a default, assigned per site or per device; a device
keeps its own profiles and networks and the set's are added; all four kinds of controls; mesh planning included.

Nothing here needs a new app or router version: a set's items are ordinary `config.json` entries, and schedules and
bulk actions use the agent operations devices already have (`hotspot.start`, `hotspot.stop`, `profile.select`,
`network.enable`, `config.get`, `config.put`; boards: signed `/api/config`, `/api/reboot`, `/api/mesh/use`).

## 1. Config sets

### 1.1 What a set holds (`ConfigSetDoc`, shared/src/configsets.ts)

| Part | Goes to | What |
|---|---|---|
| `profiles` | phones, routers | Hotspot profiles: SSID (may contain `{device}`, `{mac4}`, `{site}`), channel (0 = automatic; a device without the cap `radio.auto24` keeps its own), 2.4 GHz width (20, 40 or as the radio is set), 5 GHz, power, hidden, max clients, isolation, MAC mode, Wi-Fi mode, engine mode, router bands and width; `boardChannels`: the 2.4 GHz channels of the HaLow boards on an ESP32 device. A device keeps its own radio interface and BSSID. |
| `activeProfile` | phones, routers | A profile of the set every device uses, or null (each device keeps its choice). |
| `networks` | phones, routers (`platforms`) | Networks: name, password, internet, clients see each other, DNS, lease time, Tailscale, which other networks of the set it reaches, exit node, share subnet, on/off, router uplink; `everyRadio` for ESP32 devices. Each device numbers them itself (1.3). |
| `clients.blocked` | phones, routers | Client MACs blocked on every device. |
| `clients.fixed` | phones, routers | Fixed addresses for known clients: MAC, a network of the set, the host number (2-99 or 201-254; the same number on every device). |
| `defaults` | phones, routers | Radio and app settings forced on every device and in every profile (its own ones too) or left to the device: engine mode, Wi-Fi mode, MAC mode, TX power, 2.4 GHz width, bands, 5 GHz width, max clients, isolation, hidden SSID; and the server's Tailscale auto-login for the device. |
| `schedules` | phones, routers | Section 3. |
| `halow.config` | HaLow units | A partial HaLowRouter configuration by key path, with the template rules (no HaLow network keys, no per-unit hostname or passwords) and no `halow.mesh_*` key (a mesh owns those). Secrets it may carry: `wifi.sta_pass`, `lora.link.key`. |

Item ids: every profile and network of a set has an id `f` + 9 characters `[0-9a-z]` (`FLEET_ID_RE`), the same on
every device. The app and segapd accept any id `^[a-z0-9]{1,16}$` and make their own as `g<n>`, `u<n>`, `p<n>`, so
`f…` ids mark the set's items on a device. The server makes the id when a new item comes without one.

Secrets (network passwords, `halow.config`'s secrets) are stored encrypted, shown as the mask `••••••`; sending the
mask back keeps the stored value; `{ "generate": true }` as a network password makes a random one. Admins may read
them with `?secrets=1` (audited), as on the device page.

Not in a set: an ESP32 device's own settings (`esp32.*`, among them the MQTT broker). `defaults` are the
hotspot's and the profiles' settings, merged with the device's own values kept aside (`managed.overridden`); `esp32.*` is neither.
And the MQTT password is one the device keeps to itself: it reports only the mask, so a merge can't tell whether the device has the
set's password. It would either push it at every round (the device's configuration always differs: drift without end) or never
again after the first time. A set part for them needs its own record of which password went to which device first.

### 1.2 Which set a device or unit follows

`devices.config_set_mode` / `nodes.config_set_mode`: `inherit` (default), `set` (`config_set_id`) or `none` (follows
no set). `inherit` means: its site's set (`sites.config_set_id`) when the site names one, else the default set.
`ConfigSetVia`: `device` / `unit`, `site`, `default` or `none`.

When a device stops following a set: if it now follows another set, the old set's items are removed and the new set's
added; if it follows none, the old set's profiles and networks stay on it as its own (new `g<n>` / `p<n>` ids), and
its blocked and fixed clients stay. A HaLow unit keeps its configuration either way (the set only ever set values).

### 1.3 Merging a set into a device's configuration (pure: `applySet`)

Input: the device's latest configuration (secrets in clear), the set's document (secrets in clear), the device
(platform, name, `mac4` as the machine names use it, site name), what the server put there last time (`managed`), and
the schedules' current state. Output: the configuration, the problems (nothing is pushed while there is one), and the
new `managed`. Applied in this order:

1. **Stale items**: profiles and networks with a `f…` id that the set no longer has (or not for this platform) are
   removed, with their fixed clients and every `canReach` to them.
2. **Networks** of the set for this platform, each by id:
   - already on the device: it keeps its subnet (gateway, prefix, DHCP range) and gets every other field from the set;
   - an ESP32 device of 0.2 (the cap `esp32` without `net.carriers`) has one Wi-Fi network and keeps its own: it takes only the set's network it already has, or the
     one with the name of its own, never with an exit node or a shared subnet. Other networks of the set that it holds
     stay exactly as they are: it ran a version that can do several and went back, and gets them updated again when it returns
     to that version. Of several it is the first one switched on that follows the set. What the set no longer has is removed (1);
   - else a network of the device's own with the same name (case ignored) is **taken over**: it keeps its subnet,
     its id becomes the set's (references in `canReach`, `staticLeases`, `usbLinks[].canReach` follow);
   - else it gets a new /24: with the address plan (`addressing` in the configuration) the lowest free /24 of the
     device's block, else the next free `192.168.N.0/24` (N = 10, 20, … 250, then any) that clashes with no network,
     USB link, board subnet or RC32 default subnet; gateway `.1`, DHCP `.100`-`.200`.
     An ESP32 device with `net.carriers` takes every network. A new one goes on the device's own radio when no other network
     is on it (with `radio.multinet` always), and with the set's `everyRadio` also on the free Wi-Fi radios of boards that are access
     points already. Otherwise it is on no radio, and the summary says so: **a set never takes a board's radio by itself**; `on` is
     the device's own choice, like the subnet, and is no drift.
   - What an ESP32 device can't do is left out and named in the summary: an exit node, a shared subnet without `ts.routes`, an
     uplink it doesn't have (automatic then).
   - `canReach` = the set's `canReach` that are on this device. A device's own network may reach a set's network
     (that is the device's own choice and is kept).
   - Router-only fields (`uplink`, `uplinkStrict`) only on `openwrt`.
3. **Profiles** of the set, by id or taking over a same-name profile of the device's own; each keeps the device's
   radio interface and BSSID; `{device}` / `{mac4}` / `{site}` in the SSID are filled in. An ESP32 device gets the band its radio
   has (`["2g"]`; with `radio.5g` one band, 5 GHz when the set wants it), 5 GHz at most 40 MHz wide, and `boardChannels` as the
   channels of its boards' Wi-Fi, in the order of its USB links (`profiles[].radios`).
4. **Defaults** on the hotspot settings in effect and on every profile (the device's own too). The own values they
   replace are kept with the device's state (`managed.overridden`) and come back when the set drops the default or
   another set follows, unless the setting was changed on the device since.
5. **Profile in use**: a schedule's profile while its window is open, else the set's `activeProfile`, else the
   device's own choice (when its choice was removed: its own profile that was in use before the set's, else the first one); the settings in effect become that profile's.
6. **Clients**: `blockedMacs` = the device's own (without the set's earlier ones it no longer has) plus the set's;
   fixed clients of the set on its networks present here (address = the network's subnet + host number) replace any
   fixed address of the same MAC. Not on a network that an ESP32 device has on HaLow boards only: they give no fixed addresses.
7. **Problems** (the device keeps its configuration, the state shows why): more than 8 networks; two networks with
   one password (a set's network and the device's own); an SSID over 32 bytes after filling in; a fixed host number
   in the DHCP range or used twice (or on the gateway, or outside the subnet); every check of the shared validator
   (`segapConfig.ts`, the app's `Validation.kt` and segapd's router checks; `esp32Config.ts` for an ESP32 device) that the merge brings: a problem the
   device's own configuration already had (the device took it) is not the set's and blocks nothing.

`managed` = the set's profile and network ids now on the device, the set's blocked MACs and fixed-client MACs.

Before a push the server composes the other server-owned keys as it already does: `keepShare(keepAddressing(...))`
(the access policy share and the address plan block). It pushes only when the merge changes the device's
configuration (canonical JSON): a difference in those keys alone is their own service's business (the access
policy skips devices that don't enforce shares), so the Default set never pushes anything.

### 1.4 Sync (linked)

A device's state (`device_set_state`): `in-sync`, `pending` (offline, or an ESP32 board in safe mode: it gets the change when it comes back or takes changes again),
`syncing`, `drift` (its configuration differs from the set: put back at the next round), `failed` (the device
refused the configuration, or a problem in 1.3; the message says why) or `none` (it follows no set). An ESP32 device whose
setup page is trying settings answers `busy`: `pending`, and tried again at its next `config.changed`.

When it syncs:
- a set is saved or rolled back: every device following it (online now; the others when they come back);
- a device's assignment or its site's set changes;
- a device says hello (after the address plan's renumbering, before the access policy share);
- every 5 minutes: devices in `drift` or `pending` that are online;
- a schedule's window opens or closes (section 3);
- **Sync now** (a set, or chosen devices): also retries a `failed` one.

A failure is not retried by itself for the same result (`failed_hash`): only when the set, the device's
configuration or its assignment changes, or on **Sync now**.

Drift: when a device sends a configuration (`source = device`, the `config.changed` event), the server merges the set
into it; if that changes anything the state becomes `drift` (`pending` while it was never synced with this set).
A bulk `config.sync` checks the same way.

The device page's editors show the set's profiles and networks locked ("From set <name>"); a configuration saved on
the device page goes through the same merge (`keepSet`), so the set's items cannot be changed there.

Tailscale auto-login (`defaults.tsAutoLogin`) sets `devices.ts_auto_login` at each sync.

### 1.5 HaLow units in a set

A unit's state (`node_set_state`): the same states. The server compares the unit's stored configuration with
`halow.config` at its key paths (minus the paths the unit's mesh owns, section 2, those an ESP32 device it is plugged into sets
(`rc32[].owns`), and those of a section the unit does
not have, such as `wifi` on a XIAO); units that differ are changed by one template-style job per round (kind
`template` without a template, `params.setId` / `setRev`, waves of 2, each change with a revert timer; the guard rules
the changes hit count as acknowledged and are kept with the job), started by the system (no user; the user of a **Sync
now** or an assignment) and audited. A unit in another job, offline or not manageable is `pending`; a refused change is
`failed` (not retried by itself for the same paths and values, `failed_hash`); a unit in sync whose configuration no
longer has the set's values is `drift`. Rounds: on save, when a unit's set changes, every 5 minutes (the configuration of
each online unit in sync is read again first) and **Sync now** (services/setunits.ts; the job's outcome is written back
by services/jobs.ts after each of its steps).

## 2. HaLow meshes

A mesh (`MeshDoc`, shared/src/meshes.ts): region, channel, bandwidth, mesh ID (`halow.ssid`), password (WPA3-SAE,
generated by default) or open, the mesh's /24 (`subnet`), optional TX power limit, `restrictPeers`, and the
members: `{ nodeId, role: gateway | point, gw?, prio?, select?, failbackS?, failS?, peers? }`. A unit is a member of
at most one mesh. Only RC32 units on the Heltec backend can be members (the Morse/XIAO build has no mesh:
`sys.caps.mesh_gw_max` 0).

**Planner** (pure: `planMesh`, the firmware's rules in firmware/README.md "Mesh with several gateways"):
- 1 to 4 gateways; numbers 1-4, unique, given in order to gateways without one; priority 1-9 (default 5);
- gateway k: `halow.mode` `mesh_gw`, `halow.mesh_gw_id` k, `halow.mesh_prio`, `halow.lan.ip` `<subnet>.k`,
  `halow.lan.mask` `255.255.255.0`, `halow.lan.dhcp` on, pool `.100+25(k-1)` to `.124+25(k-1)`, `halow.lan.nat` on,
  `sys.dns_proxy` on;
- point: `halow.mode` `mesh_point`, `halow.mesh_select` (`auto` default, `1`-`4`, `off`), `halow.mesh_failback_s`
  (default 60), `halow.fail_s` (default 40), `sys.dns_proxy` on unless `off`;
- every member: `halow.region`, `halow.channel` (from the region's table with the bandwidth), `halow.bw`,
  `halow.ssid`, `halow.pass` or `halow.open`, `halow.tx_power_dbm` when set, `halow.mesh_peers` (one key path: the
  firmware takes the 4 entries as one list; the chosen peers' HaLow MACs with `restrictPeers`, else empty: any peer with
  the mesh's ID and password; a configuration without the key counts as empty, the firmware's default);
- problems: no gateway, more than 4, a duplicate number, a member that cannot mesh, a channel the region does not
  have, a mesh ID over 32 bytes, a subnet that is not a private /24 or that a member's own network (Wi-Fi access point,
  Ethernet, USB; those switched on) overlaps, a point preferring a gateway number no gateway has, more than 4 peers, a
  unit in another mesh; warnings: more than 8 points per gateway (the firmware lists 8 per gateway, ~16 leases).
- the plan also has `guard` (the guard rules the members' changes hit: the apply needs each acknowledged) and `timers`
  (the gateways' 240 s and the points' `min(900, gateway + max(240, 45 × points))` by default); API.md lists every
  problem and warning.

**Apply** (`POST /api/v1/meshes/:id/apply`, a job of kind `mesh`): like a network job with the gateways in the AP's
place: the points first with the longer revert timer, the gateways last with the shorter one; the server confirms
the gateways, then the points, only once every unit is back and shows the change; if anything fails it stops
confirming and every unit goes back by itself, and the server goes back to the passwords it stored with that
configuration (matched by the unit's own `rev`). Units not changing are `unchanged`. A member removed from the mesh
keeps its configuration (the server stops managing its mesh keys): it stays in the mesh, and the plan warns of every unit
that is no member but runs the mesh. In `node_job_units` the gateways are role `ap` and
the points `station` (`data.meshRole`), so the job pages show them as a network job's. When no member changes, the
revision is marked applied without a job (`{ jobId: null }`).

**Live view and controls** (`GET /api/v1/meshes/:id/live`): each member's reported role, the gateway it uses, the
gateways it hears (number, address, internet, priority), conflicts the firmware reports (`halow.mesh` in
`/api/status`), its link and when it was read. Controls: on a point **Use gateway k** / **Auto** (`/api/mesh/use`,
until the unit restarts); persistent changes (preferred gateway, priority, failback, channel, new password, members)
are edits of the mesh followed by **Apply**.

## 3. Schedules

`{ id, name, enabled, target, days, start, end, timezone }` in a set: `target` `{ kind: "hotspot" }`,
`{ kind: "network", network }` (a network of the set) or `{ kind: "profile", profile }` (a profile of the set);
`days` 0-6 (0 = Sunday), `start` / `end` `HH:MM` in `timezone` (IANA; an `end` before `start` runs past midnight).

- **hotspot**: on when the window opens (`hotspot.start`), off when it closes (`hotspot.stop`), only at those
  moments: someone may still start or stop it in between.
- **network**: the network is on inside the window, off outside: part of the merge (1.3), so a device that comes
  back gets the current state, and pushed with `network.enable` at the edges.
- **profile**: the profile is in use inside the window (`profile.select`), and the set's `activeProfile` (or the one
  in use before) after it.

The server checks every minute (`schedule_state` per set and schedule: open or not, last edge); a device that was
offline at an edge gets it when it comes back (`device_schedule_state`), if the window is still in the same state.
Each edge is audited (system) with how many devices it reached.

- The first check of a schedule (new, or switched on again) records its window's state without an edge: a window
  that is open then was not opened by the server (a network's or profile's state still comes with the merge). A
  schedule removed or switched off is forgotten.
- At an edge each device following the set gets a `device_schedule_state` row: `done`, `waiting` (offline: it gets
  it at its hello), `skipped: …` (the hotspot already is so, the network or profile is not on the device) or
  `failed: …`. `prev_profile`: the profile it used when a profile window opened, used again when it closes and the
  set names no profile. After a network or profile edge the online devices sync with their set (nothing is pushed
  when they match).
- The window math (`windowOpenAt`, `nextEdge`, `lastEdge`, shared `configsets/schedule.ts`) is pure: the wall clock
  of the time zone decides (a start in the hour DST skips opens when the clock jumps past it).

## 4. Bulk actions

`POST /api/v1/bulk { scope, action, … }`, scope: `setId`, `siteId`, `deviceIds`, `nodeIds`, `platforms` (any
combination; the union of the devices and units they name). Actions: `hotspot.start`, `hotspot.stop`,
`hotspot.restart` (stop, then start), `profile.select` (`profile`: a profile id on the devices), `network.on` /
`network.off` (`network`: a network id), `config.sync` (read each device's configuration), `set.sync` (sync with its
set now), `unit.reboot` (refused for a unit in a job), `unit.sync` (re-read a unit's configuration and status).
Up to 8 at a time; each target's result: `done`, `skipped` (not applicable), `offline` or `failed` (with the reason).
Operators and admins; one audit entry per action with the counts. `platforms` narrows the devices the other parts
name; a device action lists only devices, a unit action only units (`set.sync` both). `hotspot.start` and
`hotspot.stop` skip a device whose hotspot already is so (`hotspot.start` on a running hotspot restarts it: that is
`hotspot.restart`). An offline device with nothing to change is `done` for `set.sync` (it is in sync).

## 5. API

Everyone signed in reads; admins change sets, meshes and assignments (a set's draft check, a mesh's plan preview and
apply too: a draft's problems tell whether a password matches a device's own); operators run bulk actions, **Sync now**
and the mesh's **Use** / **Auto**.

| Method | Path | Body → answer |
|---|---|---|
| GET | `/api/v1/config-sets` | → `{ sets: ConfigSetSummary[] }` |
| POST | `/api/v1/config-sets` | `configSetCreateSchema` → `{ set: ConfigSetView }` |
| GET | `/api/v1/config-sets/:id` | → `{ set: ConfigSetView }` |
| PUT | `/api/v1/config-sets/:id` | `configSetPutSchema` (409 `conflict` with `details.rev` if `baseRev` is old) → `{ set, sync: ConfigSetSyncResult }` |
| DELETE | `/api/v1/config-sets/:id` | not the default → `{}` (its devices, units and sites inherit) |
| POST | `/api/v1/config-sets/:id/default` | → `{ sets }` (makes it the default) |
| POST | `/api/v1/config-sets/:id/check` | `configSetCheckSchema` → `ConfigSetCheckResult` (what saving it would do) |
| POST | `/api/v1/config-sets/:id/sync` | `configSetSyncSchema` → `ConfigSetSyncResult` |
| GET | `/api/v1/config-sets/:id/revisions` | → `{ revisions: ConfigSetRevision[] }` |
| GET | `/api/v1/config-sets/:id/revisions/:rev` | → `{ revision: ConfigSetRevisionDetail }` |
| POST | `/api/v1/config-sets/:id/rollback` | `configSetRollbackSchema` → `{ set, sync }` |
| GET | `/api/v1/config-sets/:id/schedules` | → `{ schedules: ScheduleState[] }` |
| GET | `/api/v1/devices/:id/config-set` | → `{ state: DeviceSetState }` |
| PUT | `/api/v1/devices/:id/config-set` | `assignmentSchema` → `{ state }` |
| GET | `/api/v1/nodes/:id/config-set` | → `{ state: NodeSetState }` |
| PUT | `/api/v1/nodes/:id/config-set` | `assignmentSchema` → `{ state }` |
| PUT | `/api/v1/sites/:id/config-set` | `siteSetSchema` → `{}` |
| POST | `/api/v1/bulk` | `bulkSchema` → `BulkResult` |
| GET | `/api/v1/meshes` | → `{ meshes: MeshSummary[] }` |
| POST | `/api/v1/meshes` | `meshCreateSchema` → `{ mesh: MeshView }` |
| GET | `/api/v1/meshes/:id` | → `{ mesh: MeshView }` |
| PUT | `/api/v1/meshes/:id` | `meshPutSchema` → `{ mesh }` |
| DELETE | `/api/v1/meshes/:id` | → `{}` (members keep their configuration) |
| POST | `/api/v1/meshes/:id/plan` | `{ doc }` → `MeshPlan` (unsaved) |
| POST | `/api/v1/meshes/:id/apply` | `meshApplySchema` → `{ jobId }` |
| GET | `/api/v1/meshes/:id/live` | → `MeshLive` |
| POST | `/api/v1/meshes/:id/units/:nodeId/use` | `meshUseSchema` → `{}` |
| GET | `/api/v1/halow-networks` | → `{ networks: HalowNetworkSummary[] }` (APs with their stations, and meshes) |

## 6. Storage

Migration 019 (config sets): `config_sets` (one `is_default`), `config_set_revisions`, `sites.config_set_id`,
`devices` / `nodes` `config_set_mode` + `config_set_id`, `device_set_state`, `node_set_state`, `schedule_state`,
`device_schedule_state` (with `prev_profile`); a `Default` set that sets nothing (deploying changes no device). Migration 020 (meshes):
`meshes` (the password encrypted in `doc`; `applied_rev`, `job_id`), `mesh_revisions`, `mesh_members` (a unit in one
mesh), and the `mesh` job kind.

## 7. Files

- shared: `configsets.ts`, `meshes.ts` (types, schemas, `FLEET_ID_RE`), `segapConfig.ts` (the SegAP config model
  and validator, moved from the web UI's `phoneConfig.ts` so the server checks the same rules) with `segapIpv4.ts`
  (its IPv4 and address-plan helpers, exported as the namespace `segapIpv4`), `configsets/merge.ts` (`applySet`,
  `leaveSet`, `scheduleEffect`), `configsets/doc.ts` (item ids, `normalizeSetDoc`, `setDocProblems`, the secret
  paths), `configsets/schedule.ts` (the window math), `meshes/plan.ts` (`planMesh`).
- api: `services/configsets.ts` (sets, assignment, device sync, drift, `keepSet`, the 5-minute round),
  `services/schedules.ts` (`ScheduleRunner`, the hello catch-up), `services/bulk.ts`, `services/setunits.ts` (units
  in sets), `services/meshes.ts`, `routes/configsets.ts`, `routes/bulk.ts`, `routes/meshes.ts`; jobs: kind `mesh`.
  The clock of sets and schedules is `ctx.now` (tests inject one).
- web: `pages/config/*` (sets, set editor, meshes, HaLow networks, bulk actions), the device and unit pages' set
  cards and locked items, the site page's set picker, the demo's data.
