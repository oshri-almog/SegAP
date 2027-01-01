# P1 spec: segapd core, LuCI basics, packaging (2026-12-22)

This spec implements phase P1 of `DESIGN.md`. It is the contract between the parts built in parallel.

**Read first:**
- `DESIGN.md`, especially §10, the P0 results on real hardware.
- The Android model: `app/src/main/java/com/oshri/multihotspot/model/Models.kt`, `Validation.kt` and `data/ConfigStore.kt`.
- The server's reader of the same JSON: `server/web/src/lib/phoneConfig.ts`.
- The feature inventory: `C:\Users\oshria\AppData\Local\Temp\claude\s\868195970333\scratchpad\openwrt\segap-inventory.md`.

## Hard rules from P0 (GL firmware)
1. **Never create netifd interfaces and never reload netifd.** GL's `/etc/hotplug.d/iface/19-tailscale-iface` restarts the router's Tailscale on every interface `ifup`. A netifd reload also restarts it. So SegAP networks are not netifd interfaces. segapd itself creates them:
   - bridges `br-sg-<id>` (`ip link add … type bridge`);
   - addresses;
   - VLAN ports, attached when hostapd creates them;
   - DHCP through a dnsmasq drop-in.

   `ifup`, `ifdown`, `/etc/init.d/network reload` and `ubus call network reload` are all forbidden.
2. **Allowed reloads:**
   - `wifi reload <radio>`, only when that radio's SegAP settings changed;
   - `fw4 reload`, which `/etc/init.d/firewall reload` runs; it triggers no ifup;
   - dnsmasq reload or restart.

   Warn in the UI when a change reloads a radio that also carries the router's Wi-Fi uplink (a `sta` wifi-iface on it). On the GL-MT1300 that is radio1, 5 GHz.
3. **Never touch** sections SegAP does not own (GL's lan, wan, wwan, guest, tethering, tailscale, modem) or `lan`/`br-lan`. SegAP owns only UCI sections named `segap_*` and files under `/tmp/segap`, `/etc/segap`, and `/tmp/dnsmasq.d/segap.conf`.
4. **Stop removes everything** SegAP created, and the router is as before (`segapd stop`, and on package removal).

## Config (JSON, `/etc/segap/config.json`)
The exact same JSON object as the app's ConfigStore and the server's `PhoneConfig`.

- **Fields:** groups, staticLeases, blockedMacs, profiles, activeProfile and usbLinks, plus the hotspot settings ssid, channel, hidden, maxClients, strictIsolation, band5, channel5, txPower, bandwidth40, …
- **Unknown keys** are preserved on save. The app and server ignore the router fields below, but the router preserves the app's fields.
- **Validation:** port `Validation.kt`'s rules (limits, address and DHCP rules, overlaps, passwords, ids `^[a-z0-9]{1,16}$`, …). Apply returns `{ok:false, problems:[{path, message}]}` on failure. Android-only fields (iface, wifiMode, macMode, bssid, engineMode) are kept but ignored.

**Router fields** (optional; the defaults reproduce the app's behaviour):
- `bands`: `["2g"]` | `["5g"]` | `["2g","5g"]`. Default: `["5g"]` if `band5`, else `["2g"]`. 2.4 GHz uses `channel` (0 = automatic: UCI `auto`) and `bandwidth40` (HT40 vs HT20); with `keepWidth24: true` the radio's own htmode stays. 5 GHz uses `channel5` and HT/VHT80 (whatever the radio's current htmode is, unless `width5` is set: 20|40|80). `txPower` applies to both, 0 meaning default.
- Per group `uplink`: `"auto"` (default: the router's main routing table, whatever GL's multi-WAN picks) or the name of a netifd interface that is an uplink (`wan`, `wwan`, `tethering`, `modem_*`). A pinned group uses `ip rule iif br-sg-<id> lookup <table>`. segapd keeps that table's default route equal to the interface's current gateway, read from `ubus call network.interface.<name> status` and its events. If the uplink is down, it falls back to main unless `uplinkStrict` is true (then: no internet).
- `location`: `{lat, lon}` | null (P5 sends it; stored only).

## How each part is rendered
- **Wi-Fi (UCI wireless):**
  - Per active band, one `wifi-iface` `segap_ap_<band>` on the radio of that band (found by `band` option): mode ap, ssid, `hidden`, `maxassoc`, `isolate = strictIsolation`, encryption psk2, key = the first enabled group's password (fallback), `dynamic_vlan 2`, no `network`.
  - One `wifi-vlan` `segap_v_<band>_<n>` per enabled group: `vid = n` (1..8 by group order), `name = v<n>`, no `network`.
  - One `wifi-station` `segap_s_<band>_<n>`: `key = group password`, `vid = n`.
  - Blocked MACs go in `macfilter deny` + `maclist`. Radio channel, htmode and txpower are only written when SegAP is the radio's sole AP user. Otherwise the radio's settings are left and a warning is shown.
- **VLAN ports:**
  - hostapd creates `wlan<x>-v<n>`. segapd attaches it to `br-sg-<groupId>`, on start and from `/etc/hotplug.d/net/30-segap` (ACTION add, DEVICENAME matching `*-v*`) calling `segapd hotplug`.
  - Bridge port settings (0.9.4): `hairpin` always off (mac80211 forwards between devices on one port by itself; hairpin only doubled every broadcast). `devicesSeeEachOther` off: `isolated` on, and a filter on the port that drops what mac80211 forwards by itself, set before the port is bridged. On: neither.
- **Addresses:** the gateway on the bridge. IPv6 is disabled on SegAP bridges (`disable_ipv6`), as on Android.
- **DHCP:** `/tmp/dnsmasq.d/segap.conf`. GL's dnsmasq runs with `bind-dynamic` and `conf-dir=/tmp/dnsmasq.d` (seen on the GL-MT1300; it runs in a ujail). Fall back to a `segap_conf` list entry if `confdir` differs. The file holds:
  - `interface=br-sg-<id>`;
  - `dhcp-range=set:sg-<id>,<start>,<end>,<mask>,<lease>h`;
  - `dhcp-option=tag:sg-<id>,3,<gw>` and `…,6,<dns1>,<dns2>`;
  - `dhcp-host=<mac>,set:sg-<id>,<ip>` for fixed IPs;
  - plus `dhcp-authoritative` scoped to those ranges.

  Then reload dnsmasq.
- **Firewall:**
  - UCI firewall: one zone `segap_z_<id>` per group, with `device br-sg-<id>`: input REJECT plus rules allowing DHCP (67/udp) and DNS (53) to the router, output ACCEPT, forward REJECT.
  - `forwarding segap_f_<id>_wan` to the zone holding `wan` when `internet` is on. Find it: the zone whose network list contains the group's uplink, or `wan` for auto.
  - `canReach` becomes `forwarding` from this group's zone to the target's zone. It is one-way: fw4 lets replies back through its established rule.
  - Own nft table `inet segap` (an nft include file `/etc/nftables.d/segap.nft`, or `nft -f` after every fw4 reload via `/etc/hotplug.d`/firewall include), for:
    - anti-spoof: per group, the set of (MAC . IP) from leases and fixed IPs; drop forwarded and input packets from `br-sg-<id>` whose source IP is in the group's subnet but whose pair is not in the set (except DHCP);
    - MSS clamp on SegAP bridges;
    - drop everything else from SegAP bridges to `br-lan` (belt and braces).
- **Uplink tables:** 61100+n per pinned group (n = group index), plus ip rule prefs **960+n**. They must come before GL's rules:
  - multi-WAN at 1001-1101 (`iif wan lookup 1`, `lookup main suppress_prefixlength 0`, `lookup 8000`);
  - Tailscale's `lookup 52` at 1370.

  An `auto` group adds no rule, so its traffic follows GL's own multi-WAN choice (rule 1101 → table 8000). Real `ip rule` output is in `scratchpad/openwrt/samples/mt1300-samples.txt`.
- **sysctl:** `net.ipv4.ip_forward=1`, already on with GL.

## Status (`segapd ctl status`)
```json
{ "running": true, "applied": "<sha of config>", "pendingApply": false,
  "groups": [ { "id","name","bridge","up":true,"clients":3,"subnet":"10.211.1.0/24","uplink":"auto","uplinkUp":true } ],
  "clients": [ { "mac","group","ip","hostname","band":"2g","rssi":-52,"txRate":72000,"rxRate":65000,"txBytes":0,"rxBytes":0,"connectedSec":120 } ],
  "radios": [ { "radio":"radio0","band":"2g","channel":6,"sharedWithUplink":false } ],
  "warnings": [ "..." ] }
```
Clients come from `ubus call hostapd.<ifname> get_clients` (per-client `vlanid`, gives the group), `iwinfo <if> assoclist` (rssi and rates), the dnsmasq leases file (ip and hostname) and the bridge FDB.

## Local API (the contract for LuCI and later the agent)
CLI: `segapd ctl <method>`. JSON in on stdin, if any. JSON out on stdout. Exit code 0 on success, 1 with `{"error":"..."}` otherwise. Methods:

| Method | In | Out |
|---|---|---|
| `status` | – | status JSON above |
| `config-get` | – | `{config, applied: bool}`. Secrets in full: local root only; the agent masks them later. |
| `validate` | `{config}` | `{ok, problems:[{path,message}]}` |
| `apply` | `{config, rollbackS?: 60}` | `{ok, token, problems?, warnings?}`: saves `config.prev.json`, applies, and arms the rollback |
| `confirm` | `{token}` | `{ok}`: keeps the applied config |
| `rollback` | – | `{ok}`: restores the previous config at once |
| `start` / `stop` | – | `{ok}` |
| `logs` | `{lines?:200}` | `{lines:[...]}` |

The daemon (`segapd run`, under procd) owns state and timers. `segapd ctl` talks to it over the unix socket `/var/run/segapd.sock`, using newline-delimited JSON `{method, params}` → `{result}`|`{error}`. When the daemon is not running, `ctl status` says so (`running:false`).

## LuCI (luci-app-segap, JS views)
- **Menu:** Services → SegAP. Pages:
  - **Status:** networks, clients (with group), radios, warnings, Start/Stop.
  - **Networks:** list, add, edit and delete; every group field with the app's validation messages; enable/disable.
  - **Wi-Fi:** SSID, bands, channels, width, tx power, hidden, max clients, strict isolation, blocked MACs.
  - **Fixed IPs.**
  - **Logs.**
- **Apply:** a Save & Apply bar calls `apply`, then `confirm` after reloading the page within the rollback time (60 s), like LuCI's own apply. If the router drops off, segapd rolls back by itself.
- **Backend:** rpcd ucode plugin `/usr/share/rpcd/ucode/segap.uc` exposing ubus object `segap` with the methods above, each running `segapd ctl <method>`. ACL `/usr/share/rpcd/acl.d/luci-app-segap.json`: read = status, config-get, logs; write = the rest.

## Packaging
- **`segap_<ver>_<arch>.ipk`:**
  - `/usr/sbin/segapd`: UPX, mipsel_24kc and mips_24kc in P1.
  - `/etc/init.d/segap`: procd, respawn, `start_service` runs `segapd run`; `stop_service` runs `segapd stop`, which removes everything.
  - `/etc/hotplug.d/net/30-segap`.
  - `/etc/segap/` (config.json created with defaults if absent).
  - conffiles `/etc/segap/config.json`.
  - postinst enables the service but does **not** start it until a config exists. prerm stops it and removes everything.
  - Depends: wpad (full) or hostapd with `wpa_psk_file` support, dnsmasq, firewall4, ip-full. kmod-veth, kmod-wireguard and tailscale come in later phases.
- **`luci-app-segap_<ver>_all.ipk`:** the views, the menu JSON, the rpcd plugin and the ACL.
- **Build:** a Docker script (`openwrt/package/build.sh`) that cross-compiles segapd and assembles the ipks with a small `ipkg-build` (control.tar.gz + data.tar.gz + debian-binary). No OpenWrt SDK.

## Tests
- **Go unit tests:**
  - validation (port the app's cases);
  - every renderer, with golden files under `segapd/testdata/golden/<case>/` (expected UCI batch, dnsmasq conf, nft file and ip rule/route commands for given configs, including 1 group, 8 groups, both bands, pinned uplink, reach graph, fixed IPs, blocked MACs, bad configs);
  - the apply/rollback state machine with a fake system layer;
  - the status parser with captured ubus/iwinfo/leases samples. Sample outputs come from the GL-MT1300; the captures are under `scratchpad/openwrt/` if present, else realistic ones.
- **OpenWrt container check** (`openwrt/test/`): in the `openwrt/rootfs:x86-64-22.03.4` image (or the closest available), load the rendered UCI batch with `uci batch` and check `nft -c -f` on the nft file. This catches syntax errors that golden files can't.
- **No test may touch the real routers.** On-router testing is done later by the lead, with the user's approval.
