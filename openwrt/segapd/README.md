# segapd: SegAP for OpenWrt (P1 core, P2 HaLow boards on USB, P3 Tailscale per network, P5 management, P5b router Tailscale)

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
- Tailscale per network (P3): a network that uses an exit node or shares its subnet gets its own Tailscale node (a
  `tailscaled` in a network namespace of its own, with a private `/etc`), with the exit node's fallback, subnet
  sharing, login link, QR code or auth key; and a network, or a USB link whose board has the router as its router, can reach the tailnet through the router's own Tailscale.
- The management server (P5): the router enrolls with a SegAP management server and keeps a WebSocket to it over its
  own Tailscale, like the Android app's agent: telemetry, events, and the server's requests (config, start/stop,
  logs, ping, the HaLow boards' API, and a network's Tailscale login with a one-off key).
- A router without Tailscale (P5b): it enrolls through the server's public address (Tailscale Funnel), gets a
  one-off key, and SegAP runs a router-level `tailscaled` from SegAP storage (the router node) to reach the server
  over the tailnet. With `segap-launcher` (`../package`), segapd itself runs from that storage too (routers with
  little flash: the GL-AR300M).
- The access policy: the router's share of the management server's fleet-wide policy (the config key `acl`,
  `../../server/ACCESS-POLICY.md`) as fw4 rules, with client address sets kept filled from the DHCP leases (see "The
  access policy").

It implements `../P1-SPEC.md`, `../P2-SPEC.md`, `../P3-SPEC.md` and the agent parts of `../P5-SPEC.md` and
`../P5B-SPEC.md`; the design is `../DESIGN.md`.

## Layout

| Path | What |
|---|---|
| `cmd/segapd` | The CLI: `run`, `ctl`, `stop`, `hotplug`, `render`, `sysinfo`, `version`. |
| `internal/config` | The config model. It is the same JSON as the app's `ConfigStore` and the server's `PhoneConfig`, with the same names and defaults, and unknown keys survive a round trip. Also the router fields (`bands`, `width5`, per group `uplink` and `uplinkStrict`, `location`), the default config, `Normalize` (the app's `syncedProfiles`, plus a valid BSSID), and validation ported from `Validation.kt` (`config.put` = forStart + forSave + usbLinks), with JSON paths. |
| `internal/render` | Pure: config + `SysInfo` → `Plan`. `acl.go`: the access policy's share as fw4 rules and client sets (the config side is `config/acl.go`). The plan holds the UCI sections (`segap_*` in wireless and firewall only), radio options, the dnsmasq drop-in, the nft table, bridges, VLAN ports, ip rules and routes, and warnings and problems. `ts.go` (P3): the Tailscale nodes' zones, forwardings and rules from `SysInfo.Ts`, and `TsNode`: a node's setup steps, its in-namespace nft table and its daemon command line. |
| `internal/system` | The `System` interface (`Query`/`Exec`/`ExecInput`/files/`ListDir`/`MkdirAll`) and `Real` (`os/exec`). Also `Fake`: it records changes as shell lines, has an in-memory UCI that runs `uci batch` and answers `uci show`, and simulates bridges. It also holds the collectors and parsers: `uci show`, `ubus network.interface dump`/`status`, `ip rule`, the dnsmasq config, and leases. |
| `internal/apply` | `Engine` diffs the applied plan against the new one, applies only what changed, in a safe order, and stops (removing everything). `Controller` handles apply, confirm and rollback, start and stop, status, and the once-a-second tick. `RenderFiles` produces the `render` command's output. |
| `internal/status` | Parsers for `ubus call hostapd.<if> get_clients`, `iwinfo assoclist`/`info` and `brforward`, and `Build`, which makes the status JSON. |
| `internal/daemon` | The unix socket server (`/var/run/segapd.sock`, newline-delimited JSON `{method, params}` → `{result}` or `{error}`), the local API over HTTP on 127.0.0.1 (`httpd.go`, see "The local API over HTTP"), the log ring buffer, and the client `Call`. |
| `internal/usb` | The USB loop (P2). `scan.go`: boards in sysfs. `tethering.go`: GL's tethering correction (a pure decision plus its commands). `hubport.go`: a board behind a USB hub that stays away after a restart gets its hub port reset. `manager.go`: the link state machine, DHCP events, the links' routing applied item by item, `Cleanup` from the router's state. `console.go` + `tty_*.go`: the serial console (termios in code, per-arch constants). `httpc.go`: a small HTTP/1.1 client (`net/http` would add about 2 MB). `api.go`: the board API with logins (`rc32.json`). `board.go`: status and clients parsers, device merge. `poll.go`, `ops.go`, `boardops.go`: polling, console operations, Manage board. `status.go`: the `usb` part of the status. |
| `internal/mgmt` | The management agent (P5). `ws.go`: a minimal RFC 6455 WebSocket client over `net` + `crypto/tls` (the HTTP/1.1 upgrade by hand, masking, ping/pong, close, fragmented messages; no `net/http`), and the enrollment's POST. `agent.go`: the connection loop (backoff), the session (hello, welcome, requests, the confirmation of the server's changes), telemetry and the offline buffer, the events, the local methods. `ops.go`: the requests' arguments, `node.http`'s allowlist, the ping parser. `telemetry.go`: the report within the server schema's limits. `router.go`: `RouterHost`, what the requests act on (the controller, the USB and Tailscale parts). `protocol.go`, `settings.go`, `telbuf.go`, `backoff.go`. |
| `internal/ts` | The Tailscale nodes (P3). `bin.go`: SegAP storage (a disk mounted under `/mnt` holding `segap/`, or `tailscaleStorage`), the binary (storage, else the router's `/usr/sbin/tailscale(d)`) and what its CLI can do (found by running it: `set`, `up --json/--timeout/--auth-key file:`, `--no-logs-no-support`), and `ts_install` (pinned 1.106.6, SHA-256 per arch built in). `manager.go`: slots, the node's namespace and link (`render.TsNode`'s steps), its private `/etc`, `tailscaled` with restart backoff and the RAM guard, the probe every 5 s over the LocalAPI (unix socket; no CLI run), the login (`tailscale up`), the settings (`tailscale set`, or `up --reset` on 1.32), the exit node's active/fallback test, the facts for the renderer, stop and `Cleanup`. `ops.go`: sign-out, gc, the methods, the status. `localapi.go`: the LocalAPI client (SegAP's own HTTP client over the socket) and status parsing. `router.go` (P5b): the router node, a router-level tailscaled in the host namespace for the management connection (see "The router node"). |
| `testdata/golden/<case>/` | `config.json` and `sysinfo.json` in. `uci.batch`, `dnsmasq.conf`, `segap.nft`, `commands.sh` and `warnings.txt` out, or `problems.txt` for invalid configs. A sysinfo with a `usb` part (the USB loop's view of the links) also gives `usb.sh`, the links' own addresses, routes and rules (`usb-*` cases). One with a `ts` part (the Tailscale part's slots and exit nodes in use) also gives `ts.sh`, every node's setup as segapd runs it (`ts-*` cases: 1.106.6 on the storage, an exit node in use and one in fallback, shared subnets, tailnet access; and the router's own binary with the state on flash, a node without a slot yet, a node signing out). |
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

Sizes (go1.27.5, `-trimpath -s -w`, UPX `--best --lzma`), with P5b:

- mipsel_24kc: 8.59 MB stripped, 2.13 MB with UPX (P5: 8.39 / 2.11 MB, P3: 5.64 / 1.39 MB, P2: 5.37 / 1.33 MB, P1: 4.85 / 1.22 MB);
- mips_24kc: 8.59 MB stripped, 2.09 MB with UPX (P5: 8.45 / 2.07 MB, P3: 5.64 / 1.37 MB, P2: 5.37 / 1.31 MB, P1: 4.85 / 1.20 MB).

P5b (the router node, the public enrollment, the WebSocket by tailnet IP, the radio order) adds about 22 KB packed
(2,106,880 → 2,137,372 bytes mipsel, 2,070,152 → 2,099,780 mips, with the DoH fallback and the keepalive; stripped sizes move in 64 KB steps). `build.sh` also
writes `dist/segapd-<arch>-unpacked` (the stripped binary without UPX) for SegAP storage with `segap-launcher`.

The agent adds about 0.71 MB packed (2.75 MB stripped). Almost all of it is `crypto/tls` and the crypto it brings
(P-256/384/521, RSA, Ed25519, ML-KEM/ML-DSA, AES, `crypto/x509`): the server is HTTPS-only behind `tailscale serve`.
`net/http` is not linked (it would add about 2 MB more): the WebSocket client and the enrollment's POST are SegAP's
own, on top of the USB part's HTTP reader (`usb.ReadHead`/`ReadBody`).

The Tailscale part adds about 60 KB packed: no TLS (`ts_install` downloads with the router's curl, else
uclient-fetch), the LocalAPI through SegAP's own HTTP client, `sha256sum` and `tar` from BusyBox.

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
| `status` | – | `{running, state, error?, applied, pendingApply, groups[], clients[], radios[], warnings[], acl?}`. `acl` (only with a share): `{rev, rules, applied, skipped[], error}`, see "The access policy". Without the daemon: `running:false`. |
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

**Tailscale per network (P3):**

| Method | In | Out |
|---|---|---|
| `status` (P3 additions) | – | Per group: `tailnet` (access through the router's own Tailscale) and `ts {state, hostname, dnsName?, ip?, authUrl?, exit? {ip, name, online, active}, subnet? {cidr, approved}, version, memMB, slot, nodeId?, error?, health?, signingOut?, onSwap?}` (`nodeId`: the node's Tailscale stable node ID once known, kept after it signs out, for the server to delete a signed-out node from the tailnet); `state` is tailscaled's BackendState (Running, NeedsLogin, NeedsMachineAuth, Starting, NoState, Stopped) or `starting`, `down` (restarting), `refused` (memory), `error`, `notInstalled`, `signingOut`, `stopped`. Top level: `tailscale` (as `ts_info`, without running the binary). Warnings for a node that can't run, for a node that runs only because swap was counted (`onSwap`: swap on USB storage is slow), and for tailnet access while the router's Tailscale is down. |
| `ts_info` | – | `{pinned, arch, binary {source: storage\|router, cli, daemon, version, detected, set, noLogs, upJson, upTimeout, authKeyFile, error?}, storage {path, configured?, device, fs, noexec?, freeMB, error?}, install? {state, version, step, percent, error?}, routerUp, memAvailableMB, swapFreeMB, swapCreditMB, memEffectiveMB, nodeMB: 36, reserveMB: 60, canStartNode, nodes}`. The RAM guard: a node starts while `memEffectiveMB - nodeMB >= reserveMB`, where `memEffectiveMB` is MemAvailable plus `swapCreditMB`, half the free swap but at most 64 MB (a router with a swap file on its SegAP storage, the GL-AR300M: one node, not two; without swap, as before). A refusal says whether swap was counted. Runs the binary once if its capabilities aren't known yet (not while the daemon is finding them out already: then `detected` is false). A binary found not to run (`error`) is looked at again after 5 minutes: on a slow router `tailscaled --help` can outlast the 60 s command timeout. A `tailscaled --help`/`--version` (SegAP's own look at the binary) isn't taken for the router's own Tailscale. Works without the daemon. |
| `ts_install` | `{version?}` | `{ok}`. Starts installing the official static Tailscale (`PinnedVersion` 1.106.6 by default, checked against the built-in SHA-256 of its published `.sha256`; another version against its published `.sha256`) into `<storage>/segap/tailscale/`: download (curl, else uclient-fetch, else wget) to the storage, `sha256sum`, `tar`, `tailscaled --version`, `mv` into place, `version`. Refused without SegAP storage, on a noexec mount, or with less than 130 MB free. Progress: `ts_info.install`. The nodes restart on the new binary. |
| `ts_login` | `{id}` | `{ok}`. A fresh login link: the node's `tailscale up` starts again (refused when it is signed in). |
| `ts_auth_key` | `{id, key}` | `{ok}`. Signs the node in with a one-off key (`tskey-…`): `tailscale up --auth-key=file:<0600 file>` (an older CLI: a self-deleting 0600 script). The key is never logged and never in segapd's own command lines. |
| `ts_logout` | `{id}` | `{ok}`. `tailscale logout`, then the node and its state go (flash and storage). If the network still wants a node, a new one starts and needs a login. |
| `ts_exit_nodes` | `{id}` | `{nodes: [{name, ip, online, os?, inUse?}]}`: the peers offering themselves as exit nodes (what `tailscale exit-node list` shows), from the node's LocalAPI; online first. Needs the node signed in. |
| `ts_restart` | `{id}` | `{ok}`. Stops the node's tailscaled; the next pass starts it at once (no backoff). |
| `ts_gc` | – | `{ok, removed: [ids]}`. The nodes no network needs (groups the config doesn't have, and groups without an exit node or a shared subnet: a slot file alone included) are signed out (started for that if need be) and their state and slot removed. It also runs once per daemon run by itself (not while an apply waits for its confirmation). |

**The management server (P5):**

| Method | In | Out |
|---|---|---|
| `mgmt_status` | – | `{enrolled, serverUrl?, serverName?, deviceId?, deviceName?, enabled, removed?, phase, message?, retryAt?, since?, buffered, lastTelAt?, watched?, running, routerNode?}`. `routerNode` (P5b): `{state, hostname, dnsName?, ip?, authUrl?, version?, memMB?, nodeId?, error?, onSwap?, startedBy: "segap", own?}`; `startedBy: "router"` with `own` (why) and `state: "own"` when the router runs its own Tailscale instead. `state`: tailscaled's BackendState, or starting, down, refused (memory), installing, notInstalled, error, removing. While the router node isn't signed in, `phase` is `connecting` with "Waiting for the router's Tailscale: …". `phase`: `off` (not enrolled), `paused` (the connection switched off), `connecting`, `connected`, `waiting` (not connected: the next attempt at `retryAt`, `message` says why), `removed` (the server refused the router's login: enroll again). `buffered`: reports waiting for the connection. Never the token. Without the daemon: the enrollment as saved, `running: false`. |
| `mgmt_enroll` | `{serverUrl, code, publicUrl?}` or `{link}` | `{ok, serverUrl, serverName, deviceId, via, routerNode?, message?}`. Enrolls the router (`POST <server>/agent/v1/enroll` with platform `openwrt`, the board name, OpenWrt release (and GL firmware), arch, segapd's version, the LAN MAC) and connects. `serverUrl` may be a host name (https is assumed) or the enrollment link `segap://mgmt/enroll?u=…&c=…` (also as `link`); `server` is taken for `serverUrl`. Enrolling again replaces the enrollment and drops the reports kept for the old one. Errors in the app's words (a refused code, too many attempts, can't find or reach the server, TLS). Starts the service when the daemon isn't running. P5b: when the server's address can't be reached and a public enrollment address is given (`publicUrl`, or the link's `p=`: `https://<server>.ts.net:8443/api/v1/agent/enroll`; a bare host gets that path), it enrolls there (`via: "public"`): a router without Tailscale of its own sends `needsTailnet: true`, and the router node starts with the key the server answers with (`routerNode: true`; no key: it waits for a login with its link, `message` says so). A router running its own Tailscale enrolls without asking for a key (`message`: sign it in to the server's tailnet); one without SegAP storage is refused before the server is asked. When the server's address answers (the router's own Tailscale, or the router node of an earlier public enrollment, through the server's tailnet IPs), nothing changes. |
| `mgmt_connect` / `mgmt_disconnect` | – | `{ok}`. The connection on (tries at once) or off (the router disconnects, the server shows it offline; the enrollment stays). |
| `mgmt_remove` | – | `{ok}`. Forgets the server: disconnects, deletes `mgmt.json` and the reports kept. P5b: the router node signs out of the tailnet, stops and its state is deleted (waited for up to 8 s; it goes on in the background). |

**Upgrading the package (0.5.0):**

| Method | In | Out |
|---|---|---|
| `upgrade` | `{ipk}` | The checked plan `{ipk, from, to, arch, freeKB, oldKB, newKB, marginKB, tmpFreeKB, started, log, result}`, at once; the upgrade runs detached (`internal/upgrade`: `runner.sh`): remove the old package, install the new one, put the old one back when that fails. Refused with the numbers when the flash free plus the installed package doesn't cover the new one with a margin. Also `segapd upgrade <ipk>`, which follows it. See `../package/README.md`, "Upgrading on routers with little flash". Works without the daemon. |
| `upgrade_status` | – | `{running, result?, log?}`: the last upgrade's `result.json` and the end of its log. |

`apply`, `confirm`, `rollback`, `start`, `mgmt_enroll` and `mgmt_connect` start the service (`/etc/init.d/segap start`) when the daemon isn't running. Method names may use `-` or `_`. Without the daemon, `usb_link_save`/`usb_link_delete` only save, `usb_status` shows the boards, and `usb_console` talks to the board itself. `port_hotplug {action, device}` is the net hotplug script's call (attach a VLAN port).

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
  - `ports.json` (for hotplug: each VLAN port's bridge, isolation and filter);
  - `segap.nft`;
  - `.uci/` (SegAP's own `uci -t` save directory);
  - `dirty`;
  - `usb.json`: the USB links' applied routing and the boards' interfaces' own sysctls (for a stop after a crash);
  - `udhcpc.<link>.pid`;
  - `acl/c<k>`: the access policy's client sets, an address per line (fw4's ipset `loadfile`).
- `<dnsmasq confdir>/segap.conf`.
- Tailscale (P3):
  - `/etc/segap/ts/<id>/slot`: the node's slot N (1-250); without SegAP storage also its state (`tailscaled.state`:
    the login, kept across reboots); `hostname`: its machine name from the server's `ts.authkey`, when it gave one;
  - `<storage>/segap/tailscale/{tailscale,tailscaled,version}`: the installed binary; `<storage>/segap/ts/<id>/`: the
    node's state with SegAP storage;
  - `/var/run/segap/ts/<id>.sock`: the node's tailscaled socket; `/var/run/segap/ts/<id>/`: `etc/` (the private
    `/etc`), `netns.nft`, `netready`, `pid`, `tailscaled.log` (emptied above 1 MB), `up.json`, `state/` (the mount
    point of a flash state dir), `authkey` (0600, only during a key login). Files there are 0600.
- The management server (P5):
  - `/etc/segap/mgmt.json` (0600): `serverUrl`, `deviceId`, `token` (the router's password on the server, never logged
    or shown), `serverName`, `deviceName`, `enabled`, `removed`;
  - `/etc/segap/mgmt-seq`: the reports' numbering, reserved 1000 at a time (one flash write per 1000 reports; a restart
    goes on above it, so the server never drops a report as already seen);
  - the reports made while the server can't be reached are kept in RAM (24 h, one per 5 minutes, at most 2 MB), not on
    flash: a restart of segapd loses them.
- The router node (P5b):
  - `mgmt.json` also holds `routerNode: true` (start it at boot) and `serverIps` (the server's tailnet addresses from
    the enrollment); the one-off key is never saved or logged;
  - `<storage>/segap/ts/router/`: its state (the login);
  - `/var/run/segap/router/`: `tailscaled.sock`, `pid`, `tailscaled.log` (emptied above 1 MB), `up.json`, `authkey`
    (0600, only while `tailscale up` uses it).
- `/etc/segap/radio-order.json`: each managed radio's option order before SegAP first changed it (restored on stop and
  when SegAP stops managing the radio).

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
   - UCI batches delete and create only sections named `segap_*`, found by `uci show` (the access policy's rules
     `segap_acl_<n>` and ipsets `segap_acl_c<k>` included).
   - They run with `uci -t /tmp/segap/.uci`, so LuCI's uncommitted changes are never committed by SegAP.
   - The radio options (`channel`, `htmode`, `txpower`) are written only when SegAP is the radio's only user. If the radio carries a sta uplink or other enabled APs, SegAP leaves it and warns. The originals go to `radio-orig.json` first.
   - ip rules are only prefs 941-948 and 961-968 with `iif br-sg*`, and 891-898 `to <a group's subnet> lookup main` with no `iif`;
     tables are only 61101-61108.
   - The nft table is `inet segap`, a separate table, so `fw4 reload` leaves it alone.
   - `TestStopRemovesEverything` checks that GL's rules and tables are left alone.
4. **Stop removes everything.**
   - `Engine.Stop` works from what the router holds, not from state, so it also works after a crash, after a reboot and without the daemon.
   - It removes the segap sections, gives the radios their original settings back, and removes the bridges, rules, tables, dnsmasq drop-in, firewall sections, nft table and `/tmp/segap` (the access policy's set files in `/tmp/segap/acl` too).
   - `TestStopRemovesEverything` checks that `uci show wireless`/`firewall` are byte-identical to before, and that a second stop does nothing.

### The USB part (P2)

- **A full flash:** `uci commit` says nothing when it can't write (exit 0), and an older one leaves the config empty.
  `system.UCIBatch` tries the room first when under 512 KB are left, looks for its sections afterwards, and puts the
  config's file back when they are missing. While a board restarts (up to 2 minutes) its link's firewall stays, so a
  restart writes nothing.
- **Rule 1, with the one exception P2-SPEC.md makes:** GL's `network.tethering` is changed only by the tethering
  correction (`usb/tethering.go`): `disabled=1` + `ifdown tethering` when it points at a HaLow board, and its interface
  name taken out (`fw4` counts a switched-off interface's device as GL's `wan` and would refuse the board's traffic), kept
  in the marker, then a netifd and `fw4` reload; `ifup
  tethering` only to give it back (stop, no board left for 2 minutes, or for 15 s with a phone or modem to use it, GL pointed it at a phone or modem) or to move it to
  another USB uplink. GL's `31-tethering` deletes `tethering.ifname` when its interface goes away (a board
  re-enumerating) and sets it again only while tethering is enabled: so the restore first sets a missing or dead
  ifname as GL's `switch_devices` would (the interface recorded in the marker if it exists, else the last
  `/sys/class/net` entry with a USB device path, not `*wwan*`), sets it up, then brings tethering up; with no USB
  interface it only removes `disabled` (nothing brought up). Its batches run with SegAP's own `uci -t` save dir.
  `TestTetheringTakenOffTheBoardAndGivenBack` checks there is no `ifup`, netifd reload or `/etc/init.d/network` call
  while a board is plugged in or re-enumerating.
- **A board behind a hub that doesn't come back** (`usb/hubport.go`): on the GL-AR300M (its port is a USB 2 hub) a
  board that restarts is sometimes never enumerated again ("device not accepting address", until the router restarts):
  the hub's translator for full-speed devices hangs. After 25 s without the board, while the port's status says something
  is plugged in, segapd sends the hub a RESET_TT and switches that port off and on (usbfs control requests; the hub's
  other ports, the storage, go on), at most 3 times, 40 s apart. Not in SegAP Lite (Lua has no ioctl).
- **The hand-back brings tethering up exactly once** (0.5.0): `ubus call network reload` (netifd sees it enabled
  again) and `ubus call network.interface up '{"interface":"tethering"}'`, not `/sbin/ifup` (which reloads, then takes
  the interface down and up again: a second "ifup" for the iface hotplug). Bringing an interface up always fires
  GL's `19-tailscale-iface`, which restarts GL's Tailscale: a real hand-back restarts it once, and the management
  connection (over it) reconnects. So the hand-back is the last thing SegAP's stop does (after the Wi-Fi, firewall
  and dnsmasq reloads, and after the board's own sysctls are back); it is logged first ("handing the HaLow board back
  to GL's tethering: GL restarts its Tailscale (the management connection reconnects)") and the server gets the event
  `router.reconnecting` `{reason: "tethering", expectedS: 60, message}`; after the server's `hotspot.stop` it waits
  2 s (`apply.HandBackDelay`, done by the USB pass) so the answer goes out first, and a start in between keeps the
  board SegAP's. Only after a real takeover (the marker): a board SegAP never took tethering from gets nothing back.
- **What the USB part owns:** rules at prefs 950-953 (`from <the router's address on the link>` and `oif <the board's
  interface>`), tables 61000-61003, main-table routes of protocol 83 (the networks behind the boards), the router's
  addresses on the boards' interfaces (in `/tmp/segap/usb.json`), the DHCP clients (`/tmp/segap/udhcpc.<id>.pid`),
  zones `segap_u_<id>` and the `usb_*` chains of `inet segap`. `usb.Cleanup` removes all of it from what the router
  holds (`TestCleanupFromTheRouterState`); it runs at every daemon start, on stop and on package removal.
- **No Wi-Fi reload for USB changes.** The links' own routing is applied item by item by the USB loop (its errors never
  mark the engine dirty); a change of a link only re-renders the firewall: SegAP's nft table, and `fw4 reload` when a
  board's interface changed (a mode switch, a replug).

### The Tailscale part (P3)

- **Rule 1:** no netifd interface for a node. Its namespace, veth pair, addresses, rules and routes are `ip`
  commands (`render.TsNode.NetSteps`); the fw4 zone of its link matches the device (`device sg<N>`), like the
  bridges' zones. Nothing touches GL's own Tailscale (its interface, table 52, rules or settings): tailnet access is
  an ip rule into table 52, a fw4 rule out to `tailscale0` (no zone on `tailscale0`) and SegAP's own masquerade.
- **The router's DNS can't be touched:** every tailscaled runs with `--accept-dns=false` and, inside the mount
  namespace `ip netns exec` makes, with the node's private `/etc` bound over `/etc` (copies of ssl, hosts, passwd,
  group, and its own resolv.conf with the group's public DNS or 1.1.1.1). A state dir on flash (`/etc/segap/ts/<id>`)
  is bound to `/var/run/segap/ts/<id>/state` first, so tailscaled sees it past the private `/etc`. Checked with the
  real 1.106.6 and 1.32.3 in `test/check-tailscale.sh`: the router's `/etc/resolv.conf`,
  `/etc/resolv.pre-tailscale-backup.conf` and the rest of `/etc` stay byte-identical across start, SIGKILL, SIGTERM
  and stop.
- **What it owns:** namespaces `sgts-<id>`, links `sg<N>`/`sg<N>p` (198.18.N.0/30), tables 60001-60250 (`default via
  198.18.N.2`), rules at prefs 901-908, 911-918, 921-928 (`iif br-sg*`) and 931-938, 971-978 (`iif sg<N>`), fw4
  sections `segap_t_*`, `segap_ft_*`, `segap_f_*_exit`, `segap_r_t_*_share`, `segap_r_*_tailnet`, the `srcnat` chain
  of `inet segap`, and `/var/run/segap`. `ts.Cleanup` (processes by pid file, namespaces, links, tables, run files)
  and `Engine.Stop` (rules, sections) remove all of it from what the router holds; logins stay.
- **Only rules change when an exit node comes or goes:** the zones and forwardings depend on the config and the
  slots only, so fw4 is reloaded when a node is added or removed, not when its exit node becomes usable or not
  (`TestExitNodeChangesOnlyRules`).

### The router node (P5b)

A router-level `tailscaled` for the management connection of a router that enrolled through the server's public
address (`internal/ts/router.go`). It runs whether SegAP's networks run or not (the controller's tick), from the
networks' binary on SegAP storage (installed there automatically when it is missing), as:

```sh
sh -c 'export HOME=/var/run/segap/router TS_LOGS_DIR=/var/run/segap/router && exec <storage>/segap/tailscale/tailscaled \
  --tun=tailscale0 --statedir=<storage>/segap/ts/router --socket=/var/run/segap/router/tailscaled.sock --port=0 \
  --no-logs-no-support >>/var/run/segap/router/tailscaled.log 2>&1' &
<storage>/segap/tailscale/tailscale --socket=/var/run/segap/router/tailscaled.sock up --reset --hostname=<name> \
  --accept-dns=false --accept-routes=false --netfilter-mode=off --auth-key=file:/var/run/segap/router/authkey --timeout=120s
```

- **Host namespace, `tailscale0`, table 52:** like the router's own Tailscale would: tailscaled installs table 52 and
  its rules (5210, 5230, 5250, 5270), so the networks' access to the tailnet (rule 90n → table 52, the fw4 rule out to
  `tailscale0`, SegAP's masquerade) works through it unchanged. `--netfilter-mode=off`: no Tailscale chains in the
  router's firewall (fw4 decides, as for GL's).
- **SegAP's two rules** while it runs: `898: iif lo fwmark 0x80000/0xff0000 to 100.64.0.0/10 lookup main` and
  `899: iif lo to 100.64.0.0/10 lookup 52`: the router's own traffic to the tailnet uses table 52 before GL's multi-WAN
  rules (1001+, which would send it out the WAN); tailscaled's own packets (its bypass mark) never do. Removed when the
  node stops. They sit below SegAP's other prefs (900+), which the engine and the USB part own by range.
- **Names that can't clash:** socket `/var/run/segap/router/tailscaled.sock` (not `/var/run/tailscale/…`), run files
  outside `/var/run/segap/ts` (the networks' cleanup removes that), state `<storage>/segap/ts/router` (skipped by the
  networks' gc; "router" is reserved).
- **The router's own Tailscale wins:** the node never starts, and stops if it runs, when the router has a Tailscale of
  its own: a `tailscaled` whose command line isn't SegAP's (`/var/run/segap/`), GL's `tailscale.settings.enabled=1`, or a
  `tailscale0` while the node doesn't run (looked at every 5 s). The connection then goes through the router's own.
- **DNS:** `--accept-dns=false`; no private `/etc` (it isn't in a namespace). The server's name may not resolve, or
  resolve to Funnel's public addresses: the WebSocket then dials the server's tailnet IPs from the enrollment, with TLS
  SNI and Host set to the name.
- **Lifecycle:** started at boot when `mgmt.json` says `routerNode: true`; restarted with the networks' backoff (5 s,
  doubling, 5 min); refused by the memory guard like a node (36 MB, swap counted) but with 24 MB to remain, not 60:
  it is the router's way to the server, and a router with 64 MB of RAM (the GL-MT300N, swap on its drive) never has
  60 MB left; counted as a node (`ts_info.nodes`); taken over after a segapd restart (its pid file); stopped by the service's stop (`segapd stop`:
  procd, package removal; its login stays), not by SegAP's Stop; signed out, stopped and deleted by `mgmt_remove`, and
  by a new public enrollment before it starts again with the new key.
- **The key** stays in RAM until the node is signed in or the key expires (`expiresAt`, at most an hour); it is in a
  0600 file only while `tailscale up` reads it. Without a key the node waits with a login link (status, LuCI).
- **Shown** in `status.tailscale.routerNode` and `ts_info.routerNode`, `mgmt_status.routerNode`, the telemetry's `ts[]`
  (first, `group: "router"`) and LuCI's Management page ("Router Tailscale: started by SegAP").

### The access policy (acl)

The management server compiles its fleet-wide policy into each device's share, the config key `acl`
(`server/ACCESS-POLICY.md`, "Routers"). segapd keeps the key as it came and enforces it with fw4; the hello announces
the cap `acl`.

- **Syntax** is checked with the config (`config/acl.go`): `rev`, and per rule `id`, `action` (allow, deny), `src`
  and `dst` (selectors of exactly one kind: `group` with an optional `mac`, `link` with an optional `cidr`, `self`,
  `internet`, `tailnet`, `cidr`; IPv4 only), `proto` (any, tcp, udp, "tcp udp", icmp), `ports` (tcp/udp; "631",
  "8000-8100"). A malformed share is a config problem (`acl.rules[2].ports[0]: ...`): the config is refused.
- **Sections:** each device rule becomes fw4 rules `segap_acl_<n>` (one per source × destination pair, one per uplink
  zone for the internet), before every other `segap_*` section. fw4 reads every rule before any forwarding, so in a
  zone's chains the policy comes before SegAP's own input rules, the networks' forwardings and the zone's reject: an
  allow (ACCEPT) opens what the settings close, a deny (REJECT) closes what they open. A network is its zone `sg_<id>`,
  a client `src_mac` as a source and, as a destination, an fw4 ipset `segap_acl_c<k>` (its fixed IP and its leases in
  the network: the anti-spoof sets let it use no other); a link is `su_<id>` (with `src_ip`/`dest_ip` for a subnet);
  the router itself is an input rule; the internet is the uplink zones the network's own internet uses, without
  private, tailnet and link-local destinations; the tailnet and other addresses are `dest '*'` + `dest_ip`, or as a
  source `src '*'` + `src_ip`. `proto any` is `proto all` (fw4's default is tcp and udp only).
- **Order:** fw4 matches a `src '*'` rule in its forward chain, before every zone's chain. Where such a subnet holds
  one of SegAP's networks or links, that part becomes a rule in the zone's chain (at its place) and the `'*'` rule
  leaves the subnet out (`src_ip '!…'`), so the first match still decides.
- **Skipped and reported** (status, telemetry `acl.skipped`, "`<id>: <why>`"): a network or link the router doesn't
  have, or that is off or unplugged; the internet or the router as a source; a pair with neither side a network or
  link of the router's (it would act on the router's own traffic: from an outside subnet that holds some of SegAP's
  networks to the router, the internet or another address, only those networks' parts are kept, and "the part of
  `<cidr>` outside this router's networks and links is left out" is reported); a pair inside one network (its devices talk
  through the access point); a link into the tailnet (no tailnet access for links on routers); past 512 sections. A
  client set without an address yet is reported as "`<id>`: no fixed IP or lease for `<mac>` yet" (its rules match
  nothing until then). `applied` is false while SegAP is stopped and when nothing could be applied (`error` says why).
- **Client sets:** their files (`/tmp/segap/acl/c<k>`) are written before `fw4 reload`, which reads them; between
  reloads the engine follows the leases every 2 s and puts the addresses in place in one nft transaction (`flush set` +
  `add element` in `table inet fw4`). A set fw4 doesn't have (its reload failed) is left to its file.
- **What an allow also needs:** a network allowed into the tailnet gets the tailnet route and masquerade of tailnet
  access (rule 900+n, SegAP's `srcnat`), without its blanket ACCEPT; a network, link or subnet allowed into a board
  that is the router passes `usb_out_<id>` (fw4 decides). With a share in force, the LAN and the USB links never reach
  each other (`inet segap` drops it, as it does for the networks): no rule opens the router's LAN.
- Not enforced on the router: a source in the tailnet reaching a network through its shared subnet arrives
  translated to the node's address (198.18.N.2), so such rules are matched by the tailnet policy only (as on phones).
  The selector's `ip` (the server's idea of a client's address) is not used: the router's own fixed IPs and leases are.

### The address plan (addressing)

The management server gives each SegAP device a block of its pool so every SegAP network in the fleet has a subnet
of its own (`server/ADDRESS-PLAN.md`), and renumbers existing networks itself (`config.put`). segapd announces the cap
`addressing` and keeps the config key `{"managed": true, "block": "10.192.8.0/21", "prefix": 24}` as it came (every
save goes through `Marshal`, which keeps unknown keys: LuCI's and ctl's apply, `config.put`, `profile.select`,
`network.enable`, the USB link editing; profiles never carry it). It is read leniently (`config.AddressBlock`: managed,
a private IPv4 block from /8 to /24, networks of /24; anything else is ignored, never a problem). A network created
on the router (LuCI's *Add network*: `common.js` `suggestNewGroup`; `config.NewNetworkSubnet` here and
`Config:newNetworkSubnet` in the lite edition, the same rule) takes the lowest /24 of the block that overlaps none of
the config's networks (switched-off ones too), the USB links' subnets and the networks behind their boards, or the
router's own subnets: gateway .1, DHCP .100-.200. Without the key, or with the block full, the next free
192.168.N.0/24 as before; a fresh config (no key) keeps Home 192.168.10.0/24 and Guest 192.168.20.0/24.

### Devices of one network kept apart

The switch "Devices can see each other" (`devicesSeeEachOther`). hostapd makes an AP/VLAN interface per network and
band (`segap-2g-v2`), and mac80211 forwards a frame from one device on it to another **by itself**: it leaves through
the interface again and never enters the bridge. hostapd's `isolate` doesn't stop that (it is set on the access point's
own interface only, and mac80211 looks at the VLAN interface's), nor do the port's isolation or a bridge filter.
Measured on a GL-AR300M (OpenWrt 22.03, kernel 5.10) and on kernel 6.18. **Until 0.9.2-1 the switch therefore did not
separate devices on the same band of one network. Separate networks always were separated.**

| Switch | hairpin | isolated | filter (`dropLocal`) |
|---|---|---|---|
| off | 0 | 1 | yes |
| on | 0 | 0 | no |

- **The filter** drops, at the port's egress, the frames with protocol number 0x0001 (802_3): only what mac80211
  forwards by itself has it. DHCP, ARP, IP and the router's broadcasts are not touched. Hairpin together with the
  filter would stop unicast on networks whose devices may see each other.
- **How it is set** (`apply/portfilter.go`, `system/tcdrop.go`; lite: `sg/portfilter.lua`): first with traffic control
  (`tc qdisc replace dev PORT clsact`, `tc filter add dev PORT egress protocol 802_3 pref 1 handle 0x5e6a matchall
  action drop`), else with nftables (`table netdev segap`, a chain per port). segapd talks to the kernel itself, so
  the full edition needs only kernel modules; lite runs `tc`. Every set is read back.

  | OpenWrt | Kernel | In the default image | To install: full, launcher | To install: lite |
  |---|---|---|---|---|
  | 22.03 | 5.10 | neither | `kmod-sched-core` (59-62 KB) | `tc-tiny` (136-138 KB) and `kmod-sched-core` |
  | 23.05 | 5.15 | neither | `kmod-sched-core` (65-66 KB) | `tc-tiny` (139-140 KB) and `kmod-sched-core` |
  | 24.10 | 6.6 | nftables' egress (built into the kernel) | nothing | nothing |

  (`sch_ingress`, `cls_matchall` and `act_gact` are all in `kmod-sched-core`; sizes of the .ipk for mips_24kc and
  mipsel_24kc. Lists of 22.03.4, 22.03.7, 23.05.5 and 24.10.4; the 24.10 kernel's configuration is from its SDK for
  ath79/nand.) GL's firmware for the GL-AR300M has `tc` and the modules, for its QoS.
- **Not a dependency of the packages:** an upgrade must not fail because opkg can't fetch a package or a small flash
  has no room for it. `install.sh` installs what is missing when it fits, as its last package: before an
  upgrade it could take the flash the upgrade needs. Without it the network runs as before, and
  SegAP never calls it separated: a warning in the status (LuCI, GL's page, the management server) names the network and the
  package, the network has `notSeparated: true`, and LuCI's badge says so. Once the package is installed, the filter
  is set within a minute, without a restart.
- **Other programs' filters:** SegAP's has a handle of its own (0x5e6a). A preference another program uses is left to
  it, and SegAP takes the next one; one that comes first and could let these frames through is reported. The clsact qdisc is never removed.
- **On a plain Linux** (`cmd/segapd-pi`) package `linux/wifi` keeps the same rule by itself (`apply.PortKeeper`): the engine sets none there.
  See `../PI-DESIGN.md` 6.1.
- **When hostapd starts again** its ports are new and have no filter. Three things set it, whoever is first: segapd,
  which the kernel tells of a new interface (`system.WatchLinks`; full edition), the hotplug script `30-segap`, by
  itself, on every port that is there, before it calls segapd (in the background: procd runs one event after the other,
  and a busy segapd would hold up the next port's), and `EnsurePorts` every 5 s, which also puts back a lost isolation or hairpin
  setting, and a filter another program removed (at once where segapd set it with traffic control; within 30 s in lite and
  with nftables, where looking takes a process). The first two don't wait for an apply that is still running. At boot,
  when the Wi-Fi is up before segapd and there is no port map (`/tmp/segap/ports.json`), the hotplug script reads the
  switch from the settings (port `v<n>` is their network n). It doesn't simply close every port: with the launcher an older
  segapd may run from the storage, and it would never take the filter off.
- **When it can't be set** it is tried again every 30 s, the filter alone and without log lines (one or two commands
  per port; the network stays as it is).
- **The open moment** between hostapd making a port and its filter, measured on the GL-AR300M (650 MHz MIPS, OpenWrt
  22.03, kernel 5.10): 10-40 ms with the full edition's segapd running; 0.3-0.6 s in lite with 2 networks; up to 1.4 s with 8 ports
  made at once while only the hotplug script is there (at boot, before segapd). A device was associated 0.15 s after its port was
  made at the earliest, so in the last two cases a short moment stays open. In the tests two devices sent to each other all the
  time through 15 restarts of the Wi-Fi with segapd running, 5 with lite and 8 with the script alone, and no frame came through. If the
  events are missed: up to 5 s (15 s after a change of the Wi-Fi settings).
- **Ways to have no such moment, not taken:** keeping the port down (hostapd brings its VLAN interfaces up itself, and
  needs them up for the group key); starting with a decoy password and loading the real ones later (every start of
  hostapd, netifd's own too, would leave the Wi-Fi unusable whenever segapd is late or down); nftables rules that wait
  for an interface by name (only newer kernels keep a chain for an interface that isn't there: 6.18 does; those of
  OpenWrt 22.03 to 24.10 don't).
- **Not covered:** Wi-Fi chips whose firmware or hardware forwards between devices by itself (possible with ath10k,
  ath11k and MediaTek's offload) would bypass any filter in the kernel. Tested on routers: the GL-AR300M (ath9k) with both
  editions, and the GL-MT1300's 2.4 GHz radio (MT7615) with hostapd and the same tc filter by hand: the devices reach each other
  without the filter and don't with it.

## Choices the spec left open (or that differ from it)

| What | Why |
|---|---|
| The AP `ifname` is `segap-<band>`, so VLAN ports are `segap-2g-v<n>` (not `wlan<x>-v<n>`). | Explicit names can't clash with GL's fixed ifnames (`wlan0`, `wlan0-1`, …), which come into use when GL's own Wi-Fi is turned on. The hostapd ubus object is then `hostapd.segap-2g`. The hotplug match `*-v*` still applies. |
| `wifi-vlan`/`wifi-station` carry `option iface 'segap_ap_<band>'`. | This is how netifd ties them to the AP (the spec omitted it). |
| SegAP writes hostapd's password and VLAN lists itself (`/etc/segap-wifi/<ifname>.psk`, `.vlan`; `wpa_psk_file`, `vlan_file`). | netifd's own lists come out empty when another interface of the radio goes away (GL's repeater deletes the uplink's section), and every login is refused. The `wifi-station`/`wifi-vlan` sections stay: a changed password still reloads the radio. |
| On a radio switched off in the router's settings, SegAP's access point has `disabled '1'`; the switch is looked at every 30 s. | GL's repeater waits for every enabled access point and otherwise runs `wifi` about every 20 s: the uplink never settles. |
| A radio whose setup netifd gave up (`retry_setup_failed`), or that came up without its uplink, is brought up again (`wifi up` after 45 s, then ever longer pauses), and Tailscale runs at nice 10. | On a GL-AR300M, Tailscale's sign-in made hostapd miss netifd's 30 s limit; the radio, with the router's uplink, stayed down for good. |
| A start waits up to 120 s for the radios, and one that fails is undone. | A GL-AR300M's one radio, with the Wi-Fi uplink on it, took 65 s. Half a start is an access point without addresses. |
| No `interface=br-sg-<id>` in the dnsmasq drop-in unless dnsmasq already has an `interface=` list. | GL's dnsmasq has none: with `bind-dynamic` it serves every interface, and one `interface=` line would restrict it to that bridge and take DHCP and DNS away from the LAN. |
| No `dhcp-authoritative` in the drop-in. | It is a global switch, already on in GL's config, and it can't be scoped to a range. Adding it would change the LAN's DHCP on routers that don't set it. |
| `dhcp-host=<mac>,<ip>` without `set:sg-<id>`. | With the tag, a device with a fixed IP that joins another network would also get the first network's router option. |
| VLAN ports get `isolated` and a filter when `devicesSeeEachOther` is off; hairpin is always off. | With both bands, a network has two ports (2.4 and 5 GHz) in its bridge: `isolated` stops traffic between the two, the filter what mac80211 forwards on one (see "Devices of one network kept apart"). Hairpin only sent every broadcast a second time. |
| An extra rule per pinned group: pref 940+n `iif br-sg-<id> lookup main suppress_prefixlength 0`, before 960+n `lookup 61100+n`. | Otherwise the pinned table's default route would also catch traffic to the other SegAP networks and to the uplinks' own subnets. P2 uses 950+slot, so this stays clear of it. |
| A rule per group: pref 890+n `to <its subnet> lookup main`. | Traffic to a group (replies to its clients, from the router and from the internet) stays on its bridge. Without it, a router whose own Tailscale accepts a tailnet route that covers the subnet (another SegAP sharing the same default 192.168.10.0/24) sends those replies into the tunnel: table 52 is looked up before main (rule 5270, 1370 on GL). On a GL-AXT1800 clients got a lease and nothing else. GL keeps its own LANs local the same way (pref 0). |
| Uplink down and not strict: the pinned table is emptied and the lookup falls through to GL's rules. Strict: `unreachable default`. | |
| Each bridge has a fixed, locally administered MAC from its group id, and `send_redirects=0`. | Fixed MAC: otherwise the gateway's MAC changes when a device joins on the other band. `send_redirects=0`: as on Android. |
| Validation keeps the app's limits (max devices 1-10, the app's channel and power lists). The Android-only fields `bssid`, `iface`, `wifiMode` and `macMode` are not checked. Added router checks: `bands`, `width5`, `uplink` (not `lan`/`loopback`/`segap*`; `usb:<id>` must name a link), `location`, and control characters in the SSID. | The router keeps the app's limits so the server's editor accepts the same configs; the server becomes platform-aware in P5. |
| `apply` normalizes the config: a random BSSID when it isn't valid, and the active profile synced, with `bands`/`width5` copied into it. | This mirrors the app's save. |
| P1 kept and warned about per-network Tailscale (`tailscale`, `exitNodeIp`, `shareSubnet`): P3 runs them (below). A USB link's `tailscale` is still warned about. `otherAppsMayReach` is Android-only (app uids) and ignored. | |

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

**P3 (Tailscale):**

| What | Why |
|---|---|
| The rule prefs are 900+n (tailnet), 910+n (local routes before the exit node), 920+n (the exit node), 930+n / 970+n (a pinned group's node), not the spec's 965+n / 970+n / 975+n. | The spec's overlap P1's 960+n (pinned table) and each other (970+n = 975+m), and its 975+n tailnet rule would come after the exit node's and the pinned table's default routes, so a network with both would lose the tailnet (Android puts it first). The order is the spec's intent: tailnet, exit node, uplink, all before GL's 1001+. |
| An exit network's non-default main routes (SegAP's other networks, the USB links, the router's own subnets) stay local (`lookup main suppress_prefixlength 0` before the exit table). | Its one-way access to other networks keeps working while the exit node is in use. Unlike Android, a destination in the uplink's own LAN goes there directly instead of being dropped (the same as a pinned network). |
| Tailnet access: `to 100.64.0.0/10 lookup 52` (the spec's), a fw4 rule `src sg_<id> dest * device tailscale0 direction out` and a masquerade in `inet segap`, instead of a zone `segap_tsmain` on `tailscale0`. | A zone on `tailscale0` would also decide the router's own tailnet input (SSH, LuCI, the management server). Without one, that stays under the router's firewall defaults, as before. GL has no zone for `tailscale0`. |
| The node's fw4 zone is named `sgt<N>` (slot), its section `segap_t_<id>`. | fw4 zone names stay within 11 characters. |
| The probe every 5 s reads the LocalAPI over the node's socket (`/localapi/v0/status`, `/localapi/v0/prefs`), not `tailscale status --json`. | No 35 MB CLI run (and its 20 MB of RAM) every 5 s per node on a MIPS router. The same JSON; "still offered as an exit node" is the peers' `ExitNodeOption` (what `exit-node list` shows), so it also works with 1.32. Settings are compared with the node's prefs, so `tailscale set` runs only when something differs (at most once a minute for the same values). |
| `ts_install` downloads with the router's curl (else uclient-fetch, else wget) into the storage; the pinned version's SHA-256 is built in (read from the published `.sha256` files for every arch); another version is checked against its published `.sha256`. | In P3 segapd had no TLS; with P5's TLS it still uses the router's tools for this one large download (they stream to the storage). A pinned sum, like the app's TailscalePackage, doesn't depend on the network at install time. |
| Storage must be a disk filesystem (a `/dev/*` mount that isn't the root, overlay, tmpfs, squashfs, jffs2 or ubifs). | An unmounted card leaves an empty `/mnt/segap` on the router's flash: 77 MB there would fill it. |
| A network that no longer needs a node (deleted, or no exit node and no shared subnet any more) has its node signed out and its state and slot removed (flash and storage), a slot the memory guard's refused node got included; only once the apply is confirmed (or with `ts_gc`): while it waits for confirmation the node only stops. A network switched off keeps its node's login and slot. | A rollback may bring the network back with its login. Found in the P3 router test: a node no longer needed left its state dir and `/etc/segap/ts/<id>/slot` behind. |
| A node whose tailscaled keeps exiting shows the reason from its log; tailscaled 1.32.3 (GL's) can't start without `iptables` ("needs iptables: opkg install iptables-nft"). | Found with the real 1.32.3 in the container check: it creates its router with iptables even with `--netfilter-mode=off`. GL firmware has iptables-nft; 1.106.6 doesn't need it. |
| The node's log goes to `/var/run/segap/ts/<id>/tailscaled.log` (RAM, emptied above 1 MB), with `TS_LOGS_DIR` there too. | Nothing of a node's is written to flash but its state. |
| `segap` depends on `kmod-veth`. | Every node needs its veth pair; GL's feed has it (DESIGN.md §2). |
| A USB link's `tailscale` (access to the tailnet for a board's networks) is still not supported (warned). | P3-SPEC covers the networks only. |

**P5 (the management agent):**

| What | Why |
|---|---|
| `config.put`, `profile.select` and `network.enable` while SegAP runs apply at once with the 60 s rollback armed, and the agent confirms the change itself only once the server has been reached again after its answer went out: the pong to a ping sent right after the `res`, or the welcome of a new connection. Without that within 60 s the router restores the previous config by itself, as after LuCI's Save & Apply. While SegAP is stopped the config is only saved (checked against the router), `applied: true`, as the app saves a config while its hotspot is off; `hotspot.start` then applies it. | Not `rollbackS: 0`: a remote change that cuts the router off from the server (its uplink, its own Tailscale) must undo itself, since nobody is there to fix it. A ping/pong costs one round trip; the confirm normally comes within a second. A change whose answer was late (the server already heard "timeout") is not confirmed (it rolls back) and the watcher reports the config as `config.changed`, so the server and the router agree. |
| While LuCI's apply waits for its confirmation, the server's config changes and start/stop are refused with `busy`. | Applying over it would leave LuCI with a token the router no longer knows (and its rollback would undo the server's change). |
| A USB link's direction can't change through `config.put` (`invalid`: use Switch direction). | As the app: the board is switched over its console first. |
| `ts.authkey` answers only once the login has finished: Running or NeedsMachineAuth, read from the node's LocalAPI every second; `failed` with Tailscale's message (keys removed) when `tailscale up` ended without signing in; `timeout` at the request's deadline (the key login itself ends within 2 min). A node already signed in answers its state without using the key. An interactive login waiting for its link is replaced. | The server revokes the key as soon as it hears back. |
| `ts.authkey`'s optional `hostname` (`segap-<device>-<mac4>-<network>`, `server/NODE-NAMING.md`; `[a-z0-9-]`, 1-63, no `-` first or last, else ignored) is the node's name from then on: the key login runs `tailscale up --hostname=<it>`, and it is kept in `/etc/segap/ts/<id>/hostname`, so the node's later logins and settings (`tailscale set --hostname`) and a restart of segapd keep it instead of the config's `segap-<network>`; status shows it. It goes with the node's state (sign-out, gc). A node already signed in takes it with its next settings. Without it, the name stays as it was. | The server names the machine at login; it also renames machines through the Tailscale API afterwards. |
| The hello and the enrollment carry `device.mac`: the router's LAN MAC (network.lan's device, else `br-lan`, else the first physical ethernet interface by name: not virtual, wireless or on USB, never SegAP's bridges or the nodes' links), lower case. Read with the device once, again while it isn't known. The router node keeps the enrollment answer's `tailscale.hostname` (`mgmt.json` `routerHostname`, unchanged). | The server names the router's machines with its last four hex digits. |
| `ts.logout` waits (within its time) for the sign-out to finish and answers `{state: "NeedsLogin", nodeId}` with the node's Tailscale node ID when it was known. | The server can delete the signed-out node from the tailnet. |
| `logs.get` `radio` is logread's Wi-Fi lines (hostapd, wpa_supplicant, mac80211, the segap APs); `usb` is logread's USB lines (the kernel's cdc/rndis, udhcpc, segapd's USB lines, which reach syslog through procd). | The router has no separate radio or USB log; logread holds both. |
| Every phone op is handled; any other op is `unknown_op` (the protocol has no "unsupported" code). | |
| `node.http` goes to the boards of the router's own USB links (by serial, with SegAP's saved login on port 80 only) and the addresses on their links and in the networks segapd routes behind them now (never with a saved login), as the app's NodeHttp. Not the networks a link lists but segapd leaves unrouted (they clash), not an address a board lists in its `/api/clients`. | What units report about themselves picks no target, and a login only goes to the board's web port. |
| HaLowRouter signed management (cap `node.sign`): `node.http` passes the server's `X-HLR-Auth` header through (no other header), never adds Basic auth to a request with it, and returns the answer's `X-HLR-*` headers in `data.headers`. The query goes in key order (`%20` for a space), the answer is asked for unencoded. `/api/factory`, `/api/usb/flashmode` and `/api/mgmt/unpair` need `dangerous: true`. | The server signs what segapd sends and checks the answer's signature itself (docs/MGMT.md §11 in the firmware repo); segapd only relays. |
| `usb.pair` (cap `usb.pair`, `usb/pair.go`): over a board's console (any USB mode, no login), `status` and `config`, then on HaLowRouter 1.9 (`caps.mgmt`) with the server's `serverPub` the console's `mgmt pair`, whose JSON answer goes back unchanged, then one `config set`: `sys.auto_update`, a new admin password (kept as the board's saved login) and a new rescue AP password (not on boards without Wi-Fi). Passwords are random unless the server gives them. The board shows busy meanwhile. | The visit to a unit (bootstrap): auto-update on and unique passwords; pairing happens first, before the restart. The passwords go back to the server only (never logged). |
| Telemetry: `phone.engine.backend` is `segapd`, `iface` the first SegAP AP (`segap-2g`), `channel` its channel; client rates from the byte counters between reports; `router.radios` are SegAP's radios (actual channel) then the router's others; `uplinks` are netifd interfaces with a default route or named wan*, wwan, tethering, modem* (not lan, segap*, tailscale*, guest*); `ts` in every report (`[]` without nodes), with `nodeId`. Every string is clipped to the server schema's limit (a too-long login link is left out). | A field over its limit would drop the whole message on the server. |
| The connection's keepalive: a ping every 15 s; no frame for 30 s means it is dead, and the next attempt is made at once (then the usual backoff). | The server pings every 30 s and PROTOCOL.md's limit is 90 s: a connection killed under the router (GL's Tailscale restarting) went unnoticed for up to 90 s, and a request the server sent meanwhile was lost (it doesn't resend). |
| The CA bundle `/etc/ssl/certs/ca-certificates.crt` is read once (else the system's pool); a certificate "expired or not yet valid" error mentions the router's clock. | Routers without a battery clock may start before NTP. |

**P5b (the router node, the public enrollment):**

| What | Why |
|---|---|
| `needsTailnet` is sent at the request's top level (beside `device`). | The spec names it next to `device.platform`. |
| The public enrollment URL is posted as given when it ends with `/enroll`; a bare host (or another path) gets `/api/v1/agent/enroll` appended. | The link's `p=` is the full URL; a typed host still works. |
| The server's own address gets 10 s before the public one is tried; any answer from it (even a refused code) is final. | "If the router already reaches the server over its own Tailscale, nothing changes." |
| `needsTailnet` only when a router node can run (no Tailscale of the router's own, SegAP storage that can run programs); with the router's own Tailscale the enrollment goes through without a key; without storage it is refused before the code is used. | A key the router can't use would only wait for its expiry; GL's own Tailscale is never logged in by SegAP. |
| No key from the server (`tailscale: null`, `tailscaleReason`): the router node still starts and waits for a login with its link. | The user can sign it in from LuCI. |
| The public enrollment resolves its host over DNS over HTTPS (`internal/mgmt/doh.go`: Google's `https://dns.google/resolve` at 8.8.8.8/8.8.4.4, then Cloudflare's `https://cloudflare-dns.com/dns-query` at 1.1.1.1/1.0.0.1, JSON API, certificates checked) when the router's DNS gives only tailnet addresses, nothing, or addresses that can't be reached, and connects to a public address with SNI and Host = the name. Each DoH attempt has 5 s, everything included, and is logged with its steps' times (TCP, TLS, answer) or why it failed; DoH stops 10 s before the deadline so the connection and the POST have time. These connections offer only X25519 and P-256 (as curl does): Go's default hybrid post-quantum key share makes a 1.5 KB ClientHello and costs time on a small MIPS CPU. The log says which path was used (never the code). `TestRealDoHProviders` resolves example.com at the real providers (skipped with -short or offline). | Upstream resolvers with MagicDNS (a GL router with Tailscale on the way) answer `<server>.ts.net` with its tailnet address even for queries to 8.8.8.8:53; the public answer is Funnel's. |
| The WebSocket dials the tailnet IPs whenever the name doesn't resolve to a tailnet address (not only when it doesn't resolve). | With Funnel on, `<server>.ts.net` resolves publicly to Funnel's addresses, which serve only the enrollment. |
| Rules 898/899 (`iif lo`) for the router's own traffic to the tailnet. | GL's multi-WAN rules (1001+) come before tailscaled's 5270 and would send it out the WAN. |
| `--netfilter-mode=off`, `--accept-routes=false`, `--port=0`. | The router node only carries the management connection (and the networks' tailnet access, which SegAP's own rules handle). |
| Tailscale is installed to SegAP storage by the router node itself when it is missing (once per 10 min until it works). | The enrollment's key is valid for an hour; the AR300M has no Tailscale. |
| The service's stop (`segapd stop`) stops the router node; SegAP's Stop (LuCI, the server's `hotspot.stop`) doesn't. | The management connection must outlive the networks; package removal must leave nothing running. |

**Also (P5b):** the radios' option order. UCI's `set` of a changed value moves the option to the end of its section (seen
with 22.03's uci): the controller saves each radio's option order before SegAP first changes it
(`/etc/segap/radio-order.json`, outside the engine so the golden `commands.sh` is unchanged), and the engine puts the
options back in that order after restoring their values (on stop, and when an apply stops managing a radio). The fake
UCI has `RealOrder` for the tests (`internal/apply/radioorder_test.go`).

## What to verify on the router (lead)

P5b: see the AR300M test plan in the P5b report: `segap-launcher` + `luci-app-segap` on flash, segapd on the USB drive
(`/mnt/segap/segap/bin/segapd`), enrollment through Funnel, the router node signed in (rules 898/899, table 52), the
management connection by tailnet IP; the MT1300 (GL's own Tailscale) unaffected.

P5: see the on-router test plan in the P5 report: enrollment with a code over the router's own Tailscale, telemetry
(router, uplinks, ts), a config round trip, remote start/stop, the automatic Tailscale login with a server key.

P3: see the on-router test plan in the P3 report. In short: the SD card's 1.106.6 is found and its node reaches
NeedsLogin with a link and QR code; after the sign-in, `tailscale set` gives it its name and shared route; an exit
node of the tailnet becomes "in use" (rule 921, table 60001) and falls back (rule gone, `echo <ip> >
/proc/net/nf_conntrack` flushes the devices' flows) when it stops being offered; tailnet access through GL's own
Tailscale (rule 90n, masquerade); the router's `/etc/resolv.conf` and `/etc/resolv.pre-tailscale-backup.conf`
unchanged and GL's own Tailscale undisturbed throughout; stop leaves nothing.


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
6. `devicesSeeEachOther` on/off, with two devices on the same band and with one on each band (off: neither reaches the
   other, also right after `wifi reload`; on: every broadcast arrives once).
7. A group pinned to `wan` while GL's multi-WAN prefers `wwan`: traffic leaves by `wan`. Unplug `wan`: within 5 s the table empties (non-strict) or goes `unreachable` (strict).
8. A rollback without confirm after 60 s, also across a reboot (`pending.json`). `segapd stop` leaves `uci show wireless`/`firewall`, `ip rule`, `nft list tables` and `/tmp/dnsmasq.d` as before.
9. The radio options on radio0 when SegAP is its only user (channel, HT20/HT40, txpower), and their restore on stop.
10. Status: `ubus call hostapd.segap-2g get_clients` has `vlanid`, `signal`, `rate` and `bytes` as parsed here. If they differ, adjust `status.ParseGetClients`.
