# segapd: SegAP for OpenWrt (P1 core)

`segapd` is a single static Go binary (no dependencies beyond the standard library). It runs SegAP's
networks on an OpenWrt 22.03+ router:

- one SSID with one password per network (hostapd PPSK through `wifi-vlan`/`wifi-station` sections);
- one bridge, subnet, DHCP pool and firewall zone per network;
- isolation, one-way reach, anti-spoof, MSS clamp;
- a fixed or automatic uplink per network.

It implements `../P1-SPEC.md`; the design is `../DESIGN.md`.

## Layout

| Path | What |
|---|---|
| `cmd/segapd` | The CLI: `run`, `ctl`, `stop`, `hotplug`, `render`, `sysinfo`, `version`. |
| `internal/config` | The config model. It is the same JSON as the app's `ConfigStore` and the server's `PhoneConfig`, with the same names and defaults, and unknown keys survive a round trip. Also the router fields (`bands`, `width5`, per group `uplink` and `uplinkStrict`, `location`), the default config, `Normalize` (the app's `syncedProfiles`, plus a valid BSSID), and validation ported from `Validation.kt` (`config.put` = forStart + forSave + usbLinks), with JSON paths. |
| `internal/render` | Pure: config + `SysInfo` → `Plan`. The plan holds the UCI sections (`segap_*` in wireless and firewall only), radio options, the dnsmasq drop-in, the nft table, bridges, VLAN ports, ip rules and routes, and warnings and problems. |
| `internal/system` | The `System` interface (`Query`/`Exec`/`ExecInput`/files/`ListDir`/`MkdirAll`) and `Real` (`os/exec`). Also `Fake`: it records changes as shell lines, has an in-memory UCI that runs `uci batch` and answers `uci show`, and simulates bridges. It also holds the collectors and parsers: `uci show`, `ubus network.interface dump`/`status`, `ip rule`, the dnsmasq config, and leases. |
| `internal/apply` | `Engine` diffs the applied plan against the new one, applies only what changed, in a safe order, and stops (removing everything). `Controller` handles apply, confirm and rollback, start and stop, status, and the once-a-second tick. `RenderFiles` produces the `render` command's output. |
| `internal/status` | Parsers for `ubus call hostapd.<if> get_clients`, `iwinfo assoclist`/`info` and `brforward`, and `Build`, which makes the status JSON. |
| `internal/daemon` | The unix socket server (`/var/run/segapd.sock`, newline-delimited JSON `{method, params}` → `{result}` or `{error}`), the log ring buffer, and the client `Call`. |
| `testdata/golden/<case>/` | `config.json` and `sysinfo.json` in. `uci.batch`, `dnsmasq.conf`, `segap.nft`, `commands.sh` and `warnings.txt` out, or `problems.txt` for invalid configs. |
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

Sizes (go1.27.5, `-trimpath -s -w`, UPX `--best --lzma`):

- mipsel_24kc: 4.85 MB stripped, 1.22 MB with UPX;
- mips_24kc: 4.85 MB stripped, 1.20 MB with UPX.

The golden outputs were also checked in `openwrt/rootfs:x86-64-22.03.4` (nftables 1.0.2):

- every `uci.batch` loads with `uci batch`;
- `fw4 print` with the SegAP zones passes `nft -c`;
- every `segap.nft` passes `nft -c -f`;
- the table loads, the lease set is updated, and the table is deleted in a real kernel.

## CLI

```
segapd run                       the daemon (procd: /etc/init.d/segap)
segapd ctl <method> [json]       local API; JSON params on stdin (or as the argument), JSON out, exit 1 with {"error"}
segapd stop                      the service's stop: remove everything SegAP set up (works without the daemon)
segapd hotplug                   /etc/hotplug.d/net/30-segap: ACTION=add DEVICENAME=segap-<band>-v<n> → attach to its bridge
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

`apply`, `confirm`, `rollback` and `start` start the service (`/etc/init.d/segap start`) when the daemon isn't running.

**Files:**

- `/etc/segap/`:
  - `config.json` (0600);
  - `config.prev.json`;
  - `pending.json` (an unconfirmed apply; it survives a reboot and is rolled back at the next start);
  - `radio-orig.json` (the router's radio settings before SegAP changed them);
  - `stopped`.
- `/tmp/segap/`:
  - `state.json` (the applied plan);
  - `ports.json` (for hotplug);
  - `segap.nft`;
  - `.uci/` (SegAP's own `uci -t` save directory);
  - `dirty`.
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
| Not supported in P1, kept and warned about: per-network Tailscale (`tailscale`, `exitNodeIp`, `shareSubnet`), USB links, and `uplink: "usb:<id>"`. | |

## What to verify on the router (lead)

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
