# segapd: SegAP for OpenWrt (P1 core, P2 HaLow boards on USB)

`segapd` is a single static Go binary (no dependencies beyond the standard library). It runs SegAP's
networks on an OpenWrt 22.03+ router:

- one SSID with one password per network (hostapd PPSK through `wifi-vlan`/`wifi-station` sections);
- one bridge, subnet, DHCP pool and firewall zone per network;
- isolation, one-way reach, anti-spoof, MSS clamp;
- a fixed or automatic uplink per network;
- HaLowRouter boards on the router's USB, in both directions (P2): the board is the router (a DHCP client on its
  USB LAN, its networks routed through it, its internet usable by networks), or the router is the board's router
  (static addresses, NAT to the router's uplinks); the board's console and HTTP API, its logins, and the HaLow
  network's units and devices.

It implements `../P1-SPEC.md` and `../P2-SPEC.md`; the design is `../DESIGN.md`.

## Layout

| Path | What |
|---|---|
| `cmd/segapd` | The CLI: `run`, `ctl`, `stop`, `hotplug`, `render`, `sysinfo`, `version`. |
| `internal/config` | The config model. It is the same JSON as the app's `ConfigStore` and the server's `PhoneConfig`, with the same names and defaults, and unknown keys survive a round trip. Also the router fields (`bands`, `width5`, per group `uplink` and `uplinkStrict`, `location`), the default config, `Normalize` (the app's `syncedProfiles`, plus a valid BSSID), and validation ported from `Validation.kt` (`config.put` = forStart + forSave + usbLinks), with JSON paths. |
| `internal/render` | Pure: config + `SysInfo` → `Plan`. The plan holds the UCI sections (`segap_*` in wireless and firewall only), radio options, the dnsmasq drop-in, the nft table, bridges, VLAN ports, ip rules and routes, and warnings and problems. |
| `internal/system` | The `System` interface (`Query`/`Exec`/`ExecInput`/files/`ListDir`/`MkdirAll`) and `Real` (`os/exec`). Also `Fake`: it records changes as shell lines, has an in-memory UCI that runs `uci batch` and answers `uci show`, and simulates bridges. It also holds the collectors and parsers: `uci show`, `ubus network.interface dump`/`status`, `ip rule`, the dnsmasq config, and leases. |
| `internal/apply` | `Engine` diffs the applied plan against the new one, applies only what changed, in a safe order, and stops (removing everything). `Controller` handles apply, confirm and rollback, start and stop, status, and the once-a-second tick. `RenderFiles` produces the `render` command's output. |
| `internal/status` | Parsers for `ubus call hostapd.<if> get_clients`, `iwinfo assoclist`/`info` and `brforward`, and `Build`, which makes the status JSON. |
| `internal/daemon` | The unix socket server (`/var/run/segapd.sock`, newline-delimited JSON `{method, params}` → `{result}` or `{error}`), the local API over HTTP on 127.0.0.1 (`httpd.go`, see "The local API over HTTP"), the log ring buffer, and the client `Call`. |
| `internal/usb` | The USB loop (P2). `scan.go`: boards in sysfs. `tethering.go`: GL's tethering correction (a pure decision plus its commands). `manager.go`: the link state machine, DHCP events, the links' routing applied item by item, `Cleanup` from the router's state. `console.go` + `tty_*.go`: the serial console (termios in code, per-arch constants). `httpc.go`: a small HTTP/1.1 client (`net/http` would add about 2 MB). `api.go`: the board API with logins (`rc32.json`). `board.go`: status and clients parsers, device merge. `poll.go`, `ops.go`, `boardops.go`: polling, console operations, Manage board. `status.go`: the `usb` part of the status. |
| `testdata/golden/<case>/` | `config.json` and `sysinfo.json` in. `uci.batch`, `dnsmasq.conf`, `segap.nft`, `commands.sh` and `warnings.txt` out, or `problems.txt` for invalid configs. A sysinfo with a `usb` part (the USB loop's view of the links) also gives `usb.sh`, the links' own addresses, routes and rules (`usb-*` cases). |
| `testdata/usb/` | Board answers for the USB tests: `console-config*.txt` are real console captures of `config` on a GL-MT1300's board (fw 1.8.1, P0) with every secret, the hostname and the serial replaced; `console-status.txt`, `status.json` and `clients-181.json` are realistic 1.8.1 answers built from the app's tests and the server's parser. |
| `testdata/samples/` | Router outputs for the parser tests. Real captures from the GL-MT1300: the `mt1300-iface-{wan,wwan,tethering}.json` files, `mt1300-uci-wireless.txt` (keys masked), `mt1300-ip-rule.txt`, `mt1300-leases.txt`, `mt1300-iwinfo-sta.txt` and `mt1300-dnsmasq-grep.txt`. Built from those captures plus OpenWrt's formats: `mt1300-uci-firewall.txt`, `mt1300-uci-network.txt`, `mt1300-dnsmasq.conf` and `mt1300-iface-dump.json`. Realistic but not captured (the router's own access points were off): `hostapd-get-clients.json`, `iwinfo-assoclist.txt` and `iwinfo-ap-info.txt`. |
| `build.sh` | The cross-compile in Docker. |

## Build and test

There is no Go on the PC. Everything runs in `golang:alpine` (Go ≥ 1.24; it has 1.27):

```sh
sh build.sh                 # vet + tests, then dist/segapd-{mipsel_24kc,mips_24kc} (UPX) and dist/segapd-x86_64
SKIP_TESTS=1 VERSION=0.1.0 sh build.sh    # VERSION defaults to ../package/VERSION, else git describe

# tests only (from Git Bash):
MSYS_NO_PATHCONV=1 docker run --rm -v "$(pwd -W):/src" -v segap-gomod:/go/pkg/mod -w /src golang:alpine go test ./...
# regenerate the golden files after an intended change, then review the diff:
MSYS_NO_PATHCONV=1 docker run --rm -v "$(pwd -W):/src" -w /src golang:alpine go test ./internal/apply -run Golden -update
```

Sizes (go1.27.5, `-trimpath -s -w`, UPX `--best --lzma`), with P2:

- mipsel_24kc: 5.37 MB stripped, 1.33 MB with UPX (P1: 4.85 / 1.22 MB);
- mips_24kc: 5.37 MB stripped, 1.31 MB with UPX (P1: 4.85 / 1.20 MB).

The golden outputs were also checked in `openwrt/rootfs:x86-64-22.03.4` (nftables 1.0.2):

- every `uci.batch` loads with `uci batch`;
- `fw4 print` with the SegAP zones passes `nft -c`;
- every `segap.nft` passes `nft -c -f`;
- the table loads, the lease set is updated, and the table is deleted in a real kernel.

## CLI

```
segapd run [--http-port 7380]    the daemon (procd: /etc/init.d/segap); the local API also on http://127.0.0.1:<port> (0: off)
segapd ctl <method> [json]       local API; JSON params on stdin (or as the argument), JSON out, exit 1 with {"error"}
segapd stop                      the service's stop: remove everything SegAP set up (works without the daemon)
segapd hotplug                   /etc/hotplug.d/net/30-segap: ACTION=add DEVICENAME=segap-<band>-v<n> → attach to its bridge
segapd usb-hotplug               /etc/hotplug.d/usb/32-segap: a USB device came or went → a USB pass now
segapd usb-dhcp-event <event>    /usr/libexec/segap/udhcpc.sh: a USB link's DHCP event, udhcpc's environment → the daemon
segapd render --config F --sysinfo F --out DIR    write the plan's files; touches nothing (exit 1 + problems.txt if invalid)
segapd sysinfo                   print what segapd reads from this router (a --sysinfo input for render)
segapd version
```

| Method | In | Out |
|---|---|---|
| `status` | – | `{running, state, error?, applied, pendingApply, groups[], clients[], radios[], warnings[]}`. Without the daemon: `running:false`. |
| `config-get` | – | `{config, applied}`. Without the daemon, it is read from the file. |
| `validate` | `{config}` | `{ok, problems:[{path,message}], warnings}`. The config is checked against this router: a subnet that overlaps the LAN or an uplink is a problem. |
| `apply` | `{config, rollbackS?:60}` | `{ok, token, problems?, warnings?, report}`. `rollbackS: 0` means no rollback. |
| `confirm` | `{token}` | `{ok}`. A late confirm is an error: "too late: that change was rolled back". |
| `rollback` | – | `{ok}` |
| `start` / `stop` | – | `{ok}`. `stop` is kept across reboots (marker `/etc/segap/stopped`); `start`/`apply` clear it. |
| `logs` | `{lines?:200}` | `{lines:[...]}`: the daemon's last 1000 lines, including every command and file write it made (`run: …`, `write: …`). They also go to stderr, so to syslog under procd with `stdout`/`stderr` 1. |
| `usb_status` | – | `{running, links[], boards[], devices[], tethering?, watching}` (also `status.usb`). A link: `{id, name, serial, mode, enabled, state, reason?, iface?, ip?, prefix?, peer?, subnet?, remotes?, skippedRemotes?, inet (null unless an internet source), table?, fw?, board?: {summary, status (the board's JSON), units[], devices, error?, wrongPassword?, statusAt, clientsAt, lastOk}, op?, opError?}`. A board: sysfs (`serial, product 4071/1001, fw, iface, ifindex, mac, tty, dev`), `networking`, `linkId?`, `probe?` (its console status), `op?`, `opError?`. `devices`: the HaLow networks' devices, each MAC once, without the router's own USB ends. Without the daemon: the boards, every link `stopped`. |
| `usb_link_save` | `{link, reachFrom?:[groupIds]}` | `{ok, id, problems?, warnings?, op?}`. Adds or replaces the link (a `usbLinks[]` entry; unknown keys kept), and with `reachFrom` exactly those networks may reach it. Applied at once (no rollback); refused while an apply waits for its confirmation, and a plugged-in board's direction can't change here. A router-is-the-router link whose addressing changed has its board told (`op`). |
| `usb_link_delete` | `{id}` | `{ok}`. The link and every network's and link's access to it go (an uplink pinned to it becomes `auto`). |
| `usb_direction` | `{id, mode}` | `{ok}`. Starts the switch: the board is told over its console first (status, its config, then `config set`), and the link is saved with `mode` only after the board's OK. The same mode as the link's sets the board up again. Progress and errors: `usb_status` (`op`, `opError`). |
| `usb_enable_networking` | `{serial, mode?}` | `{ok}`. A board with USB networking off (303a:1001): turned on in `mode`'s direction over its console; its link is added when it comes back as 4071 (within 2 minutes), unless it has one. |
| `usb_move_subnet` | `{id}` | `{ok}`. A board that is the router whose subnet clashes: its USB LAN moves to a free 192.168.K.0/24, K in 170-249, never 178. |
| `board_get` | `{id, what: status\|config\|fwup\|clients}` | `{data, user, pendingPassword}`: the board's JSON (its admin password blanked by the board). |
| `board_set` | `{id, changes}` | The board's answer (`{ok, msg, reboot}`). Only `sys.hostname`, `sys.admin_pass`, `halow.{mode,ssid,pass,region}`, `wifi.{mode,ap_ssid,ap_pass}`, as strings, checked first. A new admin password is kept as pending before the POST. |
| `board_reboot` | `{id}` | The board's answer. |
| `board_fw` | `{id, action: status\|check\|install, version?}` | `/api/fwup`'s answer. |
| `board_login` | `{id?, serial?, user, pass, test?}` | `{ok}`. Saves SegAP's login for the board; `test` tries it on the board first. |
| `board_password_reset` | `{serial or id, password}` | `{ok}`. Sets the admin password over the console (no login needed) and keeps it as the login. |
| `watch` | `{on?:true, seconds?:60}` | `{ok, watching}`. Status every 5 s and `?watch=1` (the boards ping their devices) for `seconds` (at most 600). |
| `usb_console` | `{serial, line}` | `{result, json, raw}`: one line to a board's serial console and what it printed (4 s at most). Root only, from the CLI: it needs no login, so it is not in the ubus object or the ACL. For tests and support (save and compare a board's `config`). Works with SegAP stopped and without the daemon. |

`apply`, `confirm`, `rollback` and `start` start the service (`/etc/init.d/segap start`) when the daemon isn't running. Method names may use `-` or `_`. Without the daemon, `usb_link_save`/`usb_link_delete` only save, `usb_status` shows the boards, and `usb_console` talks to the board itself. `port_hotplug {action, device}` is the net hotplug script's call (attach a VLAN port).

### The local API over HTTP (0.2.1)

Running `segapd ctl` costs about 0.7 s on a MIPS router (UPX unpacks 5 MB first), and LuCI makes several calls
per page. So the daemon also serves its methods over HTTP, **on 127.0.0.1 only**, port 7380 (`segapd run
--http-port N`; 0 turns it off):

- `POST /ctl/<method>`; the answer is the socket's, 200 with `{"result": ...}` or `{"error": "..."}`.
- Every request carries the token the daemon writes at its start to `/var/run/segapd/token` (0600, in a 0700
  directory, random per start; `/var/run/segapd/port` holds the port; both go when the daemon exits): either in the
  `X-Segapd-Token` header (the body is then the params), or in the body as `{"token": "...", "params": {...}}`.
  SegAP's callers use the body, from a 0600 file: the token is never on a command line.
- HTTP/1.0 and 1.1, `Content-Length` or chunked bodies; the daemon answers and closes the connection.
- Without the right token: 403; another path: 404; another verb: 405; bad JSON: 400; too large: 413. Nothing runs
  then, so a caller may fall back to `segapd ctl`.
- Users: the rpcd plugin and `/usr/libexec/segap/fastcall.sh` (which the udhcpc and hotplug scripts use). They
  write the whole request to a 0600 file and pipe it into BusyBox `nc 127.0.0.1 <port>` (about 10 ms on the
  GL-MT1300); without nc, uclient-fetch (0.3-0.4 s there: it loads its TLS libraries); without either, or when the
  daemon isn't listening (`/proc/net/tcp`), can't be connected to, or refuses the request (4xx: nothing ran), they
  run segapd. A call that may have run (a time-out, a connection cut after the request went out) is an error and is
  never sent twice.
- Measured in the OpenWrt container (x86-64, UPX like the router builds), per `ubus call segap status`: about 11 ms
  through nc, 31 ms through uclient-fetch, 270-340 ms through `segapd ctl`.

**Files:**

- `/etc/segap/`:
  - `config.json` (0600);
  - `config.prev.json`;
  - `pending.json` (an unconfirmed apply; it survives a reboot and is rolled back at the next start);
  - `radio-orig.json` (the router's radio settings before SegAP changed them);
  - `stopped`;
  - `rc32.json` (0600): the boards' logins by serial (`{user, pass, pendingPass?}`, default admin/admin);
  - `state/tethering-off`: SegAP turned GL's tethering off (so stop gives it back), with the interface tethering
    had then.
- `/var/run/segapd/`: `token` and `port` of the local HTTP API (while the daemon runs).
- `/tmp/segap/`:
  - `state.json` (the applied plan);
  - `ports.json` (for hotplug);
  - `segap.nft`;
  - `.uci/` (SegAP's own `uci -t` save directory);
  - `dirty`;
  - `usb.json`: the USB links' applied routing and the boards' interfaces' own sysctls (for a stop after a crash);
  - `udhcpc.<link>.pid`.
- `<dnsmasq confdir>/segap.conf`.

**At boot**, `run` applies `config.json`, unless the user stopped SegAP or the config was never applied. When segapd creates the default config, it also writes the `stopped` marker.

## Hard rules: where they are enforced

1. **No netifd interfaces, no netifd reload.**
   - `render` never emits `network` sections, and nothing in segapd runs `ifup`, `ifdown`, `/etc/init.d/network` or `ubus call network reload`.
   - `engine_test.go` (`TestFirstApply`) fails if any of these appear.
   - Bridges, addresses, ports, rules and routes are `ip` commands (`Engine.bridgeUp`, `AttachPort`, `syncRules`, `syncRoutes`).
   - DHCP is the dnsmasq drop-in (`render.dnsmasq`).
2. **Only the allowed reloads, and only when needed.** `Engine.apply` compares the old and new plan per part:
   - `wifi reload <radio>` runs only for radios whose `RadioCanon` changed. That covers the radio's segap sections and the radio options SegAP manages.
   - `fw4 reload` runs only when `FirewallCanon` changed.
   - `/etc/init.d/dnsmasq restart` runs only when the drop-in changed.
   - A failed apply leaves `/tmp/segap/dirty`, so the next apply redoes the reloads even though UCI already matches.
   - When a reloaded radio carries the router's Wi-Fi uplink, the apply returns a warning (render warns too).
   - Covered by `TestWifiChangesReloadOnlyTheirRadio`, `TestDhcpChangeOnlyRestartsDnsmasq`, `TestNoopReapplyMakesNoCalls` and `TestUplinkChangesTouchOnlyRoutes`.
3. **Never touch what isn't SegAP's.**
   - UCI batches delete and create only sections named `segap_*`, found by `uci show`.
   - They run with `uci -t /tmp/segap/.uci`, so LuCI's uncommitted changes are never committed by SegAP.
   - The radio options (`channel`, `htmode`, `txpower`) are written only when SegAP is the radio's only user. If the radio carries a sta uplink or other enabled APs, SegAP leaves it and warns. The originals go to `radio-orig.json` first.
   - ip rules are only prefs 941-948 and 961-968 with `iif br-sg*`; tables are only 61101-61108.
   - The nft table is `inet segap`, a separate table, so `fw4 reload` leaves it alone.
   - `TestStopRemovesEverything` checks that GL's rules and tables are left alone.
4. **Stop removes everything.**
   - `Engine.Stop` works from what the router holds, not from state, so it also works after a crash, after a reboot and without the daemon.
   - It removes the segap sections, gives the radios their original settings back, and removes the bridges, rules, tables, dnsmasq drop-in, firewall sections, nft table and `/tmp/segap`.
   - `TestStopRemovesEverything` checks that `uci show wireless`/`firewall` are byte-identical to before, and that a second stop does nothing.

### The USB part (P2)

- **Rule 1, with the one exception P2-SPEC.md makes:** GL's `network.tethering` is changed only by the tethering
  correction (`usb/tethering.go`): `disabled=1` + `ifdown tethering` when it points at a HaLow board; `ifup
  tethering` only to give it back (stop, no board left for 15 s, GL pointed it at a phone or modem) or to move it to
  another USB uplink. GL's `31-tethering` deletes `tethering.ifname` when its interface goes away (a board
  re-enumerating) and sets it again only while tethering is enabled: so the restore first sets a missing or dead
  ifname as GL's `switch_devices` would (the interface recorded in the marker if it exists, else the last
  `/sys/class/net` entry with a USB device path, not `*wwan*`), sets it up, then `ifup`; with no USB interface it only
  removes `disabled` (no `ifup`). Its batches run with SegAP's own `uci -t` save dir. `TestTetheringTakenOffTheBoardAndGivenBack`
  checks there is no `ifup`, netifd reload or `/etc/init.d/network` call while a board is plugged in or re-enumerating.
- **What the USB part owns:** rules at prefs 950-953 (`from <the router's address on the link>` and `oif <the board's
  interface>`), tables 61000-61003, main-table routes of protocol 83 (the networks behind the boards), the router's
  addresses on the boards' interfaces (in `/tmp/segap/usb.json`), the DHCP clients (`/tmp/segap/udhcpc.<id>.pid`),
  zones `segap_u_<id>` and the `usb_*` chains of `inet segap`. `usb.Cleanup` removes all of it from what the router
  holds (`TestCleanupFromTheRouterState`); it runs at every daemon start, on stop and on package removal.
- **No Wi-Fi reload for USB changes.** The links' own routing is applied item by item by the USB loop (its errors never
  mark the engine dirty); a change of a link only re-renders the firewall: SegAP's nft table, and `fw4 reload` when a
  board's interface changed (a mode switch, a replug).

## Choices the spec left open (or that differ from it)

| What | Why |
|---|---|
| The AP `ifname` is `segap-<band>`, so VLAN ports are `segap-2g-v<n>` (not `wlan<x>-v<n>`). | Explicit names can't clash with GL's fixed ifnames (`wlan0`, `wlan0-1`, …), which come into use when GL's own Wi-Fi is turned on. The hostapd ubus object is then `hostapd.segap-2g`. The hotplug match `*-v*` still applies. |
| `wifi-vlan`/`wifi-station` carry `option iface 'segap_ap_<band>'`. | This is how netifd ties them to the AP (the spec omitted it). |
| No `interface=br-sg-<id>` in the dnsmasq drop-in unless dnsmasq already has an `interface=` list. | GL's dnsmasq has none: with `bind-dynamic` it serves every interface, and one `interface=` line would restrict it to that bridge and take DHCP and DNS away from the LAN. |
| No `dhcp-authoritative` in the drop-in. | It is a global switch, already on in GL's config, and it can't be scoped to a range. Adding it would change the LAN's DHCP on routers that don't set it. |
| `dhcp-host=<mac>,<ip>` without `set:sg-<id>`. | With the tag, a device with a fixed IP that joins another network would also get the first network's router option. |
| VLAN ports get `isolated` when `devicesSeeEachOther` is off. | With both bands, a network has two ports (2.4 and 5 GHz) in its bridge. Hairpin off only stops traffic on one port, and `isolated` stops it between the two. |
| An extra rule per pinned group: pref 940+n `iif br-sg-<id> lookup main suppress_prefixlength 0`, before 960+n `lookup 61100+n`. | Otherwise the pinned table's default route would also catch traffic to the other SegAP networks and to the uplinks' own subnets. P2 uses 950+slot, so this stays clear of it. |
| Uplink down and not strict: the pinned table is emptied and the lookup falls through to GL's rules. Strict: `unreachable default`. | |
| Each bridge has a fixed, locally administered MAC from its group id, and `send_redirects=0`. | Fixed MAC: otherwise the gateway's MAC changes when a device joins on the other band. `send_redirects=0`: as on Android. |
| Validation keeps the app's limits (max devices 1-10, the app's channel and power lists). The Android-only fields `bssid`, `iface`, `wifiMode` and `macMode` are not checked. Added router checks: `bands`, `width5`, `uplink` (not `lan`/`loopback`/`segap*`; `usb:<id>` must name a link), `location`, and control characters in the SSID. | The router keeps the app's limits so the server's editor accepts the same configs; the server becomes platform-aware in P5. |
| `apply` normalizes the config: a random BSSID when it isn't valid, and the active profile synced, with `bands`/`width5` copied into it. | This mirrors the app's save. |
| Not supported yet, kept and warned about: per-network Tailscale (`tailscale`, `exitNodeIp`, `shareSubnet`), and a USB link's `tailscale` (P3). `otherAppsMayReach` is Android-only (app uids) and ignored. | |

**P2 (USB):**

| What | Why |
|---|---|
| A network pinned to `usb:<id>` keeps its own table 61100+n (rules 940+n / 960+n, as any pinned network), holding `default via <board>` while the board has internet, else nothing (or `unreachable` when strict); not table 61000+slot itself. | It reuses P1's pinned-uplink handling (strict, fallback, rules ahead of GL's) unchanged. The routes are the same. |
| `usb:<id>` must name a link where the board is the router and "Internet source" is on (a validation problem otherwise). | A router-is-the-router board has no internet to share; the app only uses internet-source links upstream. |
| GL's tethering is moved to another USB network interface with `ifup tethering` (not `ifdown`). | After `ifdown` the phone or modem would stay unused until GL's next reload. It happens only right after GL's own hotplug reload, which has just restarted the router's Tailscale anyway. |
| Tethering is given back when no HaLow board (in any USB mode) has been on USB for 15 s, not at once. | A board switching modes is gone for a few seconds; giving tethering back then would restart GL's Tailscale on every switch. |
| The correction applies to every HaLow board's interface while SegAP runs, configured or not (decision 4, literally). A board without a link gets no traffic in or through (nft), as on Android. | Stopping SegAP gives tethering back. |
| Anti-spoof (`usb_in_<id>`) on both kinds of link, not only router-is-the-router ones; the router's own address never comes from a board. | As the Android engine's `mu_SPF`. |
| Private destinations into a board that is the router (`usb_out_<id>`) pass only for the networks allowed to reach it, and only to its subnet and the networks behind it; replies always. | The app's `USB_PRIVATE`, with its reach rules. |
| udhcpc runs with `-p /tmp/segap/udhcpc.<id>.pid` in addition to the spec's options. | So the client is found again (alive check, kill on unplug, cleanup after a crash). |
| `usb_link_delete`, `usb_move_subnet`, `board_login`, `board_password_reset` are added to the local API. | The LuCI page needs them (delete, the app's "Move the RC32" and its password reset over USB, "Test login"). |
| Link edits (`usb_link_save`/`usb_link_delete`) apply at once and are refused while an apply waits for its confirmation. | As in the app (links never need Apply); a rollback must never undo a board's direction behind its back. |
| Manage board accepts only the settings the spec names, as strings: `sys.hostname` (1-31 of `A-Za-z0-9-`), `sys.admin_pass` (4-63), `halow.mode/ssid/pass/region`, `wifi.mode/ap_ssid/ap_pass` (passwords 8-63 or empty for an open network). | The app's Manage RC32 rules; the board's USB mode only ever changes together with the link. |
| The HTTP client is SegAP's own (`usb/httpc.go`), not `net/http`. | `net/http` pulls in TLS: about 2 MB more. With it the binary would pass 1.6 MB with UPX. |

## What to verify on the router (lead)

P1's list is below. For P2 (HaLow boards), see the on-router test plan in the P2 report; in short:

- GL's `31-tethering` and `ifdown tethering` behave as in P0 (no Tailscale restart; the board's interface comes back
  up within 2 s); `ip rule`/`ip route show table 61000` after a lease; the internet probe through the board.
- `/api/clients` of fw 1.8.1 has the `units[].ifs/battery/gps/uptime_s` keys the parser reads (`usb/board.go`).
- The console with Go's termios on the MT1300 (`segapd ctl usb_status` → `boards[].probe` for a board without a link).

P1:

1. `wifi reload radio0` on GL 4.3.31 is really per radio and doesn't run `ubus call network reload`. OpenWrt's stock 22.03 `/sbin/wifi` implements `reload` as `ubus call network reload`. If GL's does too, Tailscale restarts on every Wi-Fi change, and segapd needs another way (for example hostapd's `config_add`).
2. netifd brings up `segap_ap_2g` (`ifname segap-2g`, no `network`), and hostapd creates `segap-2g-v<n>` with `vlan_no_bridge`. The hotplug event then has `DEVICENAME` (or `INTERFACE`) `segap-2g-v1`, and `segapd hotplug` attaches it.
3. dnsmasq hands out leases on `br-sg-*` with the drop-in and no `interface=` line, and the LAN keeps its DHCP and DNS. Also check `dhcp-host` fixed IPs.
4. `fw4 reload` keeps `table inet segap`. A device gets DHCP, DNS (if `dns1` is the gateway) and ping, but no LuCI or SSH. Check internet on/off, A→B reach with replies, and B→A blocked.
5. Anti-spoof: a device with a static IP that isn't its lease (or a fixed IP) is dropped. The set follows the leases within 2 s (`nft list set inet segap ok_g1`).
6. `devicesSeeEachOther` on/off, with two devices on the same band and with one on each band.
7. A group pinned to `wan` while GL's multi-WAN prefers `wwan`: traffic leaves by `wan`. Unplug `wan`: within 5 s the table empties (non-strict) or goes `unreachable` (strict).
8. A rollback without confirm after 60 s, also across a reboot (`pending.json`). `segapd stop` leaves `uci show wireless`/`firewall`, `ip rule`, `nft list tables` and `/tmp/dnsmasq.d` as before.
9. The radio options on radio0 when SegAP is its only user (channel, HT20/HT40, txpower), and their restore on stop.
10. Status: `ubus call hostapd.segap-2g get_clients` has `vlanid`, `signal`, `rate` and `bytes` as parsed here. If they differ, adjust `status.ParseGetClients`.
