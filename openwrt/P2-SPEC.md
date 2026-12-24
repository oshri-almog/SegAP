# P2 spec: HaLowRouter boards on USB (segapd + LuCI), 2026-12-22

P2 ports the Android engine's USB part to segapd. It builds on P1's packages and hard rules (no netifd interfaces or
reloads; SegAP owns only `segap_*` UCI sections and its own files).

**Read first:**
- `segap-inventory.md` §3 (scratchpad/openwrt), which covers the Android behaviour: modes, firewall, loop, console,
  HTTP API, logins, polling, and the networks behind the RC32.
- `DESIGN.md` §10, the P0 results:
  - both USB directions worked on the GL-MT1300 with board rc32-ddc4;
  - the board came back as `usb0` in uplink mode and as `eth1` in LAN mode;
  - console 115200 raw.

## Config
`usbLinks[]`, exactly as in the app and the server (`UsbLink`):
- id, name, serial, mode (`PHONE_ROUTER` | `RC32_ROUTER`), enabled;
- gateway, prefix, peerIp, dns1, dns2;
- internet, tailscale, canReach, remoteSubnets, internetSource, otherAppsMayReach.

On a router, `PHONE_ROUTER` means "the router is the board's router" (the label in the UIs says *Router is the router*). Validation is ported from `Validation.kt` (USB rules) together with P1's group rules.

## Detection (every 2 s, plus `/etc/hotplug.d/usb/32-segap`)
- Walk `/sys/bus/usb/devices/*` for vendor 303a, product 4071 (networking) or 1001 (serial/JTAG only: networking off, or flashing):
  - serial = `serial` (factory MAC, upper-case hex);
  - fw = `bcdDevice` in BCD;
  - net iface = `<dev>:1.*/net/*`, never by name;
  - tty = `<dev>:1.*/tty/*`.
- A link is matched by serial. An unconfigured board shows in status as "detected" with an *Add link* action.

## GL's USB tethering (decision 4: SegAP owns HaLow boards)
GL's `/etc/hotplug.d/usb/31-tethering` takes the last USB net device as `network.tethering.ifname`, then runs `network reload`. SegAP's loop corrects it:

- **When `tethering.ifname` is a HaLow board's netdev:**
  - If another USB netdev exists (a phone, a modem), set `tethering.ifname` to it.
  - Otherwise set `network.tethering.disabled=1` and record that SegAP did it in `/etc/segap/state/tethering-off`.
  - In both cases, `uci commit network` then `ifdown tethering`. `ifdown` does not restart GL's Tailscale; `ifup` and reload do.
- **When no HaLow board is left, or on `segapd stop`:** if SegAP turned tethering off, remove `disabled` and run `ifup tethering`. That restarts GL's Tailscale once, which is acceptable on stop.
- **Never** edit GL's scripts.

## Link handling (per link, every 2 s; like `usb_rc32_pass` / `usb_phone_pass`)
- **RC32_ROUTER (the board serves DHCP):**
  - Bring the netdev up (P0: it can be down after GL's ifdown).
  - Run `udhcpc -i <if> -s /usr/libexec/segap/udhcpc.sh -b -t 5 -T 3 -A 10 -x hostname:segap`. The script notifies segapd (`segapd usb-dhcp-event`), and segapd sets:
    - the address;
    - `default via <board> table 61000+slot`;
    - rule pref 950+slot for `from <our ip>` and `oif <if>`;
    - routes to the link subnet and the `remoteSubnets` via the board.

    The lease prefix must be /16-/30.
  - Internet source: a health ping to 1.1.1.1 / 8.8.8.8 bound to the interface, every 10 s; 1 success = healthy, 2 failures = unhealthy. While healthy, groups whose `uplink` is `usb:<linkId>` use table 61000+slot.
- **PHONE_ROUTER (the board's USB is its uplink, static):**
  - Our address is `gateway/prefix` on the netdev. There is no DHCP server.
  - Peer liveness from `ip neigh`, or a ping every 10 s. Reasons: `no_peer_yet` (<20 s), then `no_peer_wrong_mode`.
  - Internet: NAT the link out of the router's uplinks, through a fw4 zone `segap_u_<id>` forwarded to `wan` when `internet`.
- **Conflicts:** a subnet or remote subnet that overlaps anything the router uses (its own interfaces, SegAP groups, other links) is skipped, with reason `subnet_conflict` / `remote_conflict`.
- **Firewall** (fw4 zones by device, plus the `inet segap` table):
  - reach in and out per `canReach`, and groups' `canReach` to links;
  - NAT into RC32_ROUTER links, because the board has no route back;
  - anti-spoof on PHONE_ROUTER links;
  - private destinations into RC32_ROUTER links dropped, except the link subnet, remote subnets and reach targets (Android's `USB_PRIVATE`);
  - DHCP replies always allowed;
  - IPv6 off and `rp_filter=2` on board netdevs.
- **Link state** as on Android:
  - states: stopped, absent, starting, up, noaddr, error;
  - reasons: no_peer_yet, no_peer_wrong_mode, no_lease, no_lease_wrong_mode, subnet_conflict, remote_conflict, no_dhcp_client;
  - fields: iface, ip, peer, prefix, inet, table.

## Console (Go termios, never 1200 baud)
- `/dev/ttyACM*` of the board: 115200, raw, no echo. One conversation at a time per board.
- Write `"\n<line>\n"`, read for up to 4 s. The reply is the last `OK…`/`ERR…` line or the last JSON line (P0: the leading `\n` yields `ERR unknown command`, which is ignored).
- Commands as in the app:
  - `status`;
  - `config`;
  - `config set {...}` for usb mode lan/wan (with `wan.ifs.usb`), LAN subnet moves (K in 170-249, never 178), and admin password reset.
- After "OK saved, rebooting", track the operation until the link is back (at most 60 s).

## Board HTTP API (like `Rc32Api`)
- Host: only an up link's peer. Headers: Basic auth, `X-Requested-With: SegAP`, `Cache-Control: no-cache`. Timeouts: 3 s connect, 5 s read; 8 s on the AR300M class.
- Endpoints:
  - `GET /api/status`, `GET /api/clients[?watch=1]`;
  - `GET`/`POST /api/config`;
  - `POST /api/reboot`;
  - `GET /api/fwup`, `POST /api/fwup/check`, `POST /api/fwup/install?version=`.
- Logins per serial in `/etc/segap/rc32.json` (mode 0600), default admin/admin. A pending password is tried after a 401, then the one that works is kept, as in `Rc32Store`. The server can push a login later (P5: `rc32.login.set`).
- Polling per up link: clients every 5 s; status every 15 s, or 5 s while watched (`watch` from LuCI's map or the agent). One call in flight per link. Devices are merged across links by MAC, and the router's own USB MAC is excluded.

## Operations (LuCI, and later the agent)
- **Add link** from a detected board. Defaults: RC32_ROUTER with the board's LAN subnet ("fill from the board"); PHONE_ROUTER 10.48.K.0/24 (router .1, board .2).
- **Change direction:** the board is told first (console), and the link is saved only after it confirms.
- **Enable USB networking** on a 1001 board: console. Then the link is added automatically when the 4071 device appears, within 2 minutes.
- **Manage board:**
  - hostname, admin password;
  - HaLow mode/SSID/password/region;
  - Wi-Fi mode/AP SSID/password;
  - reboot, firmware check and install.

  These go through the HTTP API with the stored login. Password reset goes over the console.
- **Status:** links with state/reason, each board's status summary, the HaLow units behind each board (from `/api/clients` units[], with the 1.8.1 details: interfaces, battery, GPS, uptime) and the devices behind them.

## LuCI
- A *HaLow (USB)* page with:
  - the link list with state;
  - the link editor (all fields, direction switch);
  - *Manage board*;
  - firmware;
  - the devices behind each board.
- The Status page gains the board links and the "via HaLow" devices.
- Local API additions: `usb_status`, `usb_link_save`, `usb_direction`, `usb_enable_networking`, `board_get`, `board_set`, `board_reboot`, `board_fw`, and `watch {on, seconds}`.

## Tests
- **Unit:**
  - a fake sysfs tree (both product ids, re-enumeration to usb0/eth1);
  - a fake console with captured replies from rc32-ddc4 (`p0/rc32-ddc4-config-*.txt`, status);
  - a fake board HTTP server;
  - the tethering-correction state machine;
  - the link state machine (every reason);
  - the firewall/route renderers with golden files.
- **On the GL-MT1300** (rc32-ddc4 on its USB), run by the lead:
  - both directions, with ping and API through each;
  - tethering correction and restore;
  - internet source;
  - remote subnets (the board's HaLow LAN 192.168.150.0/24);
  - manage-board operations, restoring the board's config afterwards (keep `p0/rc32-ddc4-config-before.txt` as the reference).
