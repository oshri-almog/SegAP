# P5 spec: SegAP routers on the management server (server + segapd agent), 2026-12-22

User decision 7: the server's **Phones** become **Devices**, with a type (Phone / Router) and a filter; routers get
a router icon in Topology and Map.

The protocol stays the phone agent protocol (`server/shared/src/protocol.ts`, `server/PROTOCOL.md`). Router
additions are **optional fields**, so the Android app and today's server keep working.

## Protocol additions (shared/src/protocol.ts)
- **Enroll** `device`:
  - `platform?: "android" | "openwrt"`, default android;
  - `os?: string`, e.g. "OpenWrt 22.03.4 r20123 / GL 4.3.31";
  - `arch?: string`, e.g. "mipsel_24kc".

  For routers: `model` = board name ("GL.iNet GL-MT1300"), `appVersion` = segapd version, `appCode` = 0, and `android` absent.
- **Hello / caps:** routers send caps `["openwrt", "tailscale-nodes", "usb-boards", "uplinks"]`. More caps can come later (`wireguard`).
- **Telemetry `tel`:**
  - `phone.battery` null;
  - `phone.location` = the config's fixed `location`, with source "fixed";
  - `phone.clients` are the router's Wi-Fi clients (group, IP, hostname, RSSI, rates, bytes), the same shape as hotspot clients;
  - `engine` = SegAP's state;
  - `rc32[]` exactly as from the phone, with the boards' raw status/clients.

  New optional fields:
  - `router?: { uptimeS, memAvailMB, flashFreeKB, storage?: {path, freeMB} , radios: [{name, band, channel, sharedWithUplink}] }`;
  - `uplinks?: [{ name, device, up, gateway, metric, internet?: boolean }]`;
  - `ts?: [{ group, state, hostname, ip, authUrl, exit: {ip,name,online,active}, subnet: {cidr, approved}, version }]`. Phones may send this one later too.
- **Requests the router agent must handle:** the same as the phone's:
  - `config.get` / `config.put`, with the same JSON and the router fields;
  - `profile.select`, `hotspot.start` / `hotspot.stop` (SegAP start/stop), `network.enable`;
  - `status.get`, `watch.set`, `logs.get`, `diag.ping`;
  - `node.http`: a relay to the boards through segapd's board HTTP client, limited to its own boards and the networks behind them, as `NodeHttp.kt`;
  - `rc32.login.set`.

  New: `ts.authkey {group, key}` (a one-off key login for that group's node; the key is never stored or logged) and `ts.logout {group}`.

## Server (server/)
- **DB** (migration 010): `devices.platform` text not null default 'android', `devices.os` text, `devices.arch` text. They are set at enrollment and on every hello.
- **API:**
  - `DeviceSummary` and `DeviceDetail` gain `platform`, `os`, `arch`;
  - list filters by platform;
  - `TopologyNode.phone` gains `platform`;
  - `GeoMap.phones[]` gains `platform`.
- **Web:**
  - **Devices page:** the menu "Phones" → "Devices", the page title, the dashboard tile ("Devices online"), breadcrumbs. A Type column (Phone/Router, filterable) and a router icon.
  - **Device pages:** for routers, hide the Android-only bits (battery and charging, Shizuku/engine mode, Android version, root) and show the router's model, OS, arch, uptime, memory, flash, storage, radios, uplinks, and per-network Tailscale (state, login link and QR code, exit node, subnet approval).
  - **Config editor**, when `platform = openwrt`:
    - show the router fields: `bands` (2.4/5/both), `channel5`, `width5`, per-network `uplink` (auto, or the router's uplinks from its last telemetry, plus `usb:<id>` for internet-source links) and `uplinkStrict`, `location` (map picker), `tailscaleStorage`;
    - hide the Android-only fields: iface, wifiMode, macMode, bssid, engineMode;
    - validation mirrors segapd's router rules.
  - **Topology and Map:** the router icon, and "Router" wording for platform openwrt.
  - **Enrollment page:** a "Router (OpenWrt)" tab with the one-line command to enroll a router (`segapd ctl mgmt_enroll '{"server":"…","code":"…"}'`, or LuCI → SegAP → Management).
  - **Per-network Tailscale on routers:** "Log in with a one-off key". The admin pastes an auth key and it is sent with `ts.authkey`. When the server's Tailscale API access can mint keys (Keys: Auth Keys), it offers "Log in automatically" with a single-use, pre-approved key, tagged `tag:segap-node`.
- **Tests:**
  - enrollment with platform;
  - every new field through the API;
  - the agent-sim gains a router mode (`--platform openwrt`) used by integration tests;
  - web tests for the Devices rename, Type filter, router device page, config editor router fields and Topology icon.
- **Demo:** the fictional world gains one SegAP router ("Depot router", GL-MT1300, with an RC32 on USB and two Wi-Fi networks, one with a Tailscale node).

## segapd agent (openwrt/segapd), after P3
- **Management connection:** the same as `MgmtAgent.kt`:
  - enrollment (`mgmt_enroll` method, LuCI page "Management");
  - the WebSocket with `Authorization: Bearer`, backoff to 300 s, telemetry every `intervalS` (fast while watched), buffered reports (`tel.batch`), request handling as above.
  - `/etc/segap/mgmt.json` (0600) holds serverUrl, deviceId, token and enabled.
- **Reaching the server:** over the router's own Tailscale (the server is tailnet-only). The WebSocket client must fit the size budget: a minimal RFC 6455 client on top of `crypto/tls`, no `net/http`.
- **LuCI → SegAP → Management:** enroll with server address + code (or a `segap://mgmt/enroll` link), status, disconnect/remove.
