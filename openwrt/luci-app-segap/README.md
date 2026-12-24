# luci-app-segap

These are the LuCI pages for SegAP on OpenWrt, under Services → SegAP. They are client-side JavaScript views in the LuCI 22.03 style. They talk to `segapd` through a small rpcd plugin.

## Build, install, uninstall

`openwrt/package/build.sh` packs this folder into `luci-app-segap_<version>_all.ipk`. See `openwrt/package/README.md` for the build.

To install, copy the packages to the router and install them together:

```sh
opkg install ./segap_*_mipsel_24kc.ipk ./luci-app-segap_*_all.ipk
```

The package needs these:

- `luci-base` and `rpcd`;
- `rpcd-mod-ucode`, which runs the plugin. GL firmware has it in its feed but doesn't install it, so the router needs `opkg update` and internet access the first time.
- `segap`.

After installing, reload LuCI in the browser.

To uninstall:

```sh
opkg remove luci-app-segap
```

Its postrm clears LuCI's caches and sends SIGHUP to rpcd, so the menu entry and the ubus object `segap` go away.

## Pages

| Page | What it does |
|---|---|
| **Status** | See "The Status page" below. It refreshes every 5 s. |
| **Devices** | See "The Devices page" below. It refreshes every 5 s. |
| **Networks** | See "The Networks page" below. |
| **HaLow (USB)** | See "The HaLow (USB) page" below. |
| **Wi-Fi** | See "The Wi-Fi page" below. |
| **Profiles** | See "The Profiles page" below. |
| **Fixed IPs** | Shows a device's fixed address in its network: MAC, network, IP and label. You can pick a connected device to fill the fields. |
| **Management** | See "The Management page" below. It refreshes every 5 s. |
| **Logs** | Shows segapd's recent log lines (100 to 1000), with optional refresh every 5 s. |

### The Status page

It shows:

- SegAP's state (running, stopped or error, with segapd's error);
- whether the `segapd` daemon runs;
- the applied config's hash;
- an apply that is waiting for confirmation;
- the networks: bridge, subnet, up or down, number of devices, and the uplink and whether it is up;
- the connected devices: MAC, network, IP, hostname, band, signal, rates, data and connected time;
- the radios, and whether each also carries the router's Wi-Fi uplink;
- segapd's warnings.

It has Start, Stop (asks first) and Restart buttons.

It also shows the HaLow boards on USB (each link's state and its board, and boards without a link) and the devices
"via HaLow" (the HaLow networks' devices, from the boards' `/api/clients`).

A **Tailscale** block shows each network's own node (as in the network editor: login link and QR code, new link,
auth key, approval, exit node in use or fallback, the shared subnet's approval, restart, sign-out), the networks with
access to the tailnet, the Tailscale binary (version, SegAP storage or the router's own, whether it has `tailscale
set`), SegAP storage (path, filesystem, free space) with **Install Tailscale 1.106.6** (`ts_install`; its progress
follows in the status), the router's own Tailscale, and the memory (with the free swap and the part of it the guard counts, when there is swap; whether another node, about
36 MB, can start with 60 MB to spare, and whether only by counting swap). The nodes are drawn again only when they changed, so an open QR code or a typed key stays.

### The Devices page

Every device SegAP knows of, in one table: the devices on SegAP's Wi-Fi networks (name, MAC, IP, network, band,
signal, rates, data, connected time) and the devices in the HaLow networks of the boards on USB ("Via HaLow: <link>",
with the unit and interface they are attached to, and when they were last seen if they are not active now).

- **Search** by name, MAC or IP, a **network filter** (each network, each HaLow link), and **sorting** by any column
  (click its title; again for the other order).
- **Fixed IP** and **Block** on a Wi-Fi device: the change goes into the draft and opens the Fixed IPs or Wi-Fi page,
  where "Save & Apply" applies it.
- **Map:** the same as a tree. The router, its networks (subnet, bridge, state, Tailscale node) with their devices,
  then each HaLow link with the HaLow network its board sees, by topology: an access point above its stations, each
  unit with its address, firmware, uplink signal and ping time, and the devices attached to it. The board on the
  router's USB is marked "(this board)" wherever it sits in the network.

### The Profiles page

A profile is a saved set of Wi-Fi settings, as in the app: the Wi-Fi name, bands, channels and widths, power, hidden,
max devices, isolation. The profile in use always holds the current settings; networks, fixed IPs and HaLow links are
shared by every profile.

- **Use** makes a profile's settings the current ones and applies them at once, with the automatic rollback.
- **Save current settings as a new profile** (a name, unique, at most 32 characters).
- **Rename** and **Delete** (not the profile in use). Each change applies at once, with the rollback.

### The Management page

The router's connection to a SegAP management server (P5), like the app's Management screen:

- **Connection:** the state (not enrolled, connecting, connected since…, not connected with the reason and the next
  attempt, switched off, removed by the server), the server (name and address), this router's name and id on the
  server, reports waiting while offline, the last report, whether the server is watching the router.
- **Keep connected:** off disconnects (the server shows the router offline; the enrollment stays), on connects at once
  (`mgmt_connect` / `mgmt_disconnect`).
- **Remove the enrollment…:** asks in place, then forgets the server (`mgmt_remove`).
- **Enroll** (or **Enroll again**, which replaces the enrollment): the server's address and the enrollment code from the
  server's *Admin → Enrollment*; the address field also takes the enrollment link `segap://mgmt/enroll?u=…&c=…[&p=…]`,
  which holds the code. `mgmt_enroll` gets 60 s in the browser and 45 s in the plugin (HTTPS to the server). A refused
  code, an unreachable server or a TLS problem shows the reason.
- **Public enrollment address** (P5b, optional): for a router without Tailscale, the server's enrollment published with
  Tailscale Funnel (`https://<server>.ts.net:8443/api/v1/agent/enroll`; the link's `p=`). It is used only when the
  server's own address can't be reached; segapd then starts a router-level Tailscale from the SD card or USB drive with
  the one-off key the server answers with.
- **Router Tailscale** (P5b): that node, "started by SegAP", with its state, 100.x address, name and memory, a
  **Sign in…** link when it waits for a login (the server gave no key), and its error; or "the router's own" when the
  router runs its own Tailscale (SegAP's then never starts). `mgmt_remove` gets 30 s: it waits a few seconds for the
  node's sign-out.

The token the server gives the router stays in segapd (`/etc/segap/mgmt.json`, 0600): it is never sent to the browser.

### The HaLow (USB) page

HaLowRouter boards on the router's USB and SegAP's links to them (the app's USB section, link editor and Manage RC32).
It refreshes every 3 s, and while it is open it asks segapd to watch the boards (`watch`: fresh status every 5 s,
devices with `?watch=1`).

- **USB links:** name, serial and firmware; the direction ("Board is the router" / "Router is the router"),
  internet source or internet; the state in the app's words (with the reason: waiting for the board, wrong mode,
  no lease, subnet clash...); the board's summary (hostname, firmware, HaLow mode, SSID, signal) or the API's error.
  Buttons: **Edit**, **Manage board** (when the board answers on the link), **Switch direction**, **Set up the board**
  / **Switch the board to LAN mode** (when it is in the wrong mode), **Move the board's subnet** (when its subnet
  clashes), **Reset the board's password** (when SegAP's login is refused), **Delete**. An operation in progress shows
  instead of the buttons; a failed one shows its error.
- **Add link** (at most 4): the editor with a suggested link.
- **Boards on USB:** every HaLowRouter board (303a:4071 with USB networking, 303a:1001 without): serial, USB
  networking, firmware, interface, what its console said (for boards without a link), its link. Buttons: **Add link**
  (fills the name, serial and "networks behind the board" from the board), **Turn on USB networking** (with the
  direction; the link is added when the board is back), **Reset password** (over the console).
- **HaLow network:** per link, the units its board sees (1.8.1+: interfaces with their roles, battery, GPS, uptime,
  uplink signal), and the devices via HaLow (each MAC once).

The link editor has every field of a link: name, serial, on/off, the direction (only for a new link; an existing
link changes it with "Switch direction", which tells the board first), for "Router is the router" the router's and
the board's addresses, prefix, the board's DNS and internet; for "Board is the router" the internet source; the
networks behind the board ("Fill from the board"), access to other networks and "can be reached from". Saving
applies the link at once (`usb_link_save`), without Save & Apply.

**Manage board** reads the board's config (`board_get`) and changes only what was edited (`board_set`): name, HaLow
mode, SSID, password and region (the board's own lists when it reports them), its 2.4 GHz Wi-Fi mode, access point
name and password, and its admin password (kept by SegAP as its login). It also restarts the board, checks for and
installs firmware (`board_fw`), and tests and saves SegAP's login for the board (`board_login`).

### The Networks page

It lists the networks, with a switch to turn each on or off, and lets you add, edit or delete one.

A new network gets the next free 192.168.N.0/24. On a router whose networks the management server numbers (the
config key `addressing`, see `../../server/ADDRESS-PLAN.md`), it gets the lowest free /24 of the router's block
instead (shown above *Add network*), and the server moves networks outside the block into it.

The editor has every field of a network:

- name and password (with a "Generate" button), and on/off;
- gateway and prefix, DHCP range, lease time, DNS 1 and 2;
- internet access;
- devices see each other;
- access to other networks (one-way);
- the uplink: `auto`, one of the router's uplink interfaces, or a HaLow board that is the router and an internet
  source (`usb:<link>`), with "strict" so the network has no internet while that uplink is down.

The editor's **Tailscale** section (P3, the app's TailscaleSection):

- **Access to the tailnet:** the network reaches the tailnet's devices (100.x) through the router's own Tailscale.
- **Use a Tailscale exit node:** the network's internet goes out through an exit node of the tailnet. A picker lists
  the tailnet's exit nodes (`ts_exit_nodes`, once the network's node is signed in: online first, with their OS), or
  an exit node's Tailscale IP can be typed; the picked node's name is kept as `exitNodeName`. Needs Internet access.
- **Share this network with your tailnet:** a subnet route through the network's node (`segap-<name>`).
- **This network's node:** what the status says about it, followed every 5 s while the editor is open: its state,
  the login link with **Sign in**, its **QR code** and **New login link**, an **auth key** field, "waiting for
  approval" with the admin console's link, the exit node in use or not (fallback), the shared subnet approved or not
  (with the admin console's link), **Restart node** and **Sign this network out of Tailscale** (confirmed in place;
  it turns the exit node and sharing off in the draft, as the app does). The node itself starts after Save & Apply.

The list shows badges for the tailnet, the exit node, sharing and the node's state.

The editor checks each change with the app's rules and messages (`model/Validation.kt`). It also refuses a subnet that overlaps one of the router's own networks.

### The Wi-Fi page

It has these settings:

- **Wi-Fi name (SSID):** with "hidden".
- **Bands:** 2.4 GHz, 5 GHz or both.
- **2.4 GHz:** channel, and 20 or 40 MHz width.
- **5 GHz:** channel (Auto or a non-DFS channel), and width (the radio's current one, 20, 40 or 80 MHz).
- **Both bands:** transmit power and max devices.
- **Strict isolation.**
- **Blocked devices:** MACs; you can pick a connected device.

The page shows segapd's warnings. For example, a chosen radio that also carries the router's Wi-Fi uplink: applying reloads it, and SegAP's channel, width and power settings aren't used on it.

## How saving works

- **The draft.** Edits go into a draft that is kept in the browser's sessionStorage, so it survives moving between the SegAP pages. A banner shows when there are unsaved changes.
  - "Reset" drops the draft.
  - If the config on the router changed in the meantime (another session, or the management server), the draft is dropped and the page says so.
- **Save & Apply.** It does these steps in order:
  1. `validate`: shows segapd's problems, if any.
  2. `apply` with `rollbackS: 60`: segapd saves `config.prev.json`, applies, and arms the rollback.
  3. The page waits until `status` answers again, then sends `confirm` with apply's token. The token is also kept in sessionStorage.

  If the page can't confirm, it says that the router restores the previous settings by itself within 60 s. Reasons include:
  - the router can't be reached any more, for example because the change cut the Wi-Fi you are on;
  - the call failed;
  - segapd refused the token.

  While an apply waits for confirmation, every page offers "Keep the new settings" (only in the browser that has the token) and "Roll back now".
- **What is sent.** The whole config JSON goes to segapd.
  - Unknown keys and the app's Android-only fields are kept as they are.
  - The profile in use gets the current Wi-Fi settings, as the app's `syncedProfiles` does.
- **Slow calls.** `apply`, `start`, `stop`, `rollback` and the USB link edits reload the firewall and radios, and may start segapd first. They get 60 s in the browser and 45 s in the plugin. The board API calls (`board_*`) get 60 s and 30 s (two logins of up to 8 s each). Other calls get LuCI's 20 s and 10 s; the console operations only start in segapd and are followed through `usb_status`.

## Files

| File | Use |
|---|---|
| `htdocs/luci-static/resources/view/segap/status.js` | The Status page. |
| `htdocs/luci-static/resources/view/segap/networks.js` | The Networks page and its editor. |
| `htdocs/luci-static/resources/view/segap/usb.js` | The HaLow (USB) page, its link editor and Manage board. |
| `htdocs/luci-static/resources/view/segap/wifi.js` | The Wi-Fi page. |
| `htdocs/luci-static/resources/view/segap/fixedips.js` | The Fixed IPs page. |
| `htdocs/luci-static/resources/view/segap/logs.js` | The Logs page. |
| `htdocs/luci-static/resources/view/segap/management.js` | The Management page (P5). |
| `htdocs/luci-static/resources/segap/common.js` | Shared code, loaded with `'require segap.common'`. See "What common.js holds" below. |
| `htdocs/luci-static/resources/segap/qr.js` | A QR code encoder (byte mode, level M, versions 1-40, after Project Nayuki's, MIT): the Tailscale login link's QR code as an SVG image. LuCI 22.03 has none, and the router no qrencode. `test/qr-check.js` decodes its output with jsQR. |
| `root/usr/share/luci/menu.d/luci-app-segap.json` | The menu: Services → SegAP (`admin/services/segap`, an alias of its Status page) and its seven pages. It needs the `luci-app-segap` ACL. |
| `root/usr/share/rpcd/acl.d/luci-app-segap.json` | The ACL. Read: `status`, `config_get`, `logs`, `usb_status`, `board_get`, `watch`, `ts_info`, `ts_exit_nodes`, `mgmt_status`. Write: `validate`, `apply`, `confirm`, `rollback`, `start`, `stop`, `usb_link_save`, `usb_link_delete`, `usb_direction`, `usb_enable_networking`, `usb_move_subnet`, `board_set`, `board_reboot`, `board_fw`, `board_login`, `board_password_reset`, `ts_install`, `ts_login`, `ts_logout`, `ts_auth_key`, `ts_restart`, `ts_gc`, `mgmt_enroll`, `mgmt_connect`, `mgmt_disconnect`, `mgmt_remove`. |
| `root/usr/share/rpcd/ucode/segap.uc` | The rpcd plugin (rpcd-mod-ucode). See "The rpcd plugin" below. |

### What common.js holds

- the rpc declarations;
- the config model, with the app's defaults;
- the app's validation rules;
- the draft;
- the apply flow;
- UI helpers;
- the Tailscale views (`tsNodeView`: a network's node with its actions; `tsInfoView`: binary, storage, install,
  memory) and `tsHostname`, the app's `Group.tailscaleHostname`.

### The rpcd plugin

It is the ubus object `segap`. Its methods are `status`, `config_get`, `validate {config}`, `apply {config, rollbackS}`, `confirm {token}`, `rollback`, `start`, `stop` and `logs {lines}`, and for the HaLow boards `usb_status`, `usb_link_save {link, reachFrom}`, `usb_link_delete {id}`, `usb_direction {id, mode}`, `usb_enable_networking {serial, mode}`, `usb_move_subnet {id}`, `board_get {id, what}`, `board_set {id, changes}`, `board_reboot {id}`, `board_fw {id, action, version}`, `board_login {id, serial, user, pass, test}`, `board_password_reset {id, serial, password}` and `watch {on, seconds}`, and for Tailscale per network `ts_info` (20 s: it may run the binary once), `ts_install {version}`, `ts_login {id}`, `ts_logout {id}`, `ts_auth_key {id, key}`, `ts_exit_nodes {id}` (15 s), `ts_restart {id}` and `ts_gc`, and for the management server `mgmt_status`, `mgmt_enroll {serverUrl, code, link, publicUrl}` (45 s: HTTPS to the server), `mgmt_connect`, `mgmt_disconnect` and `mgmt_remove` (30 s).

Each method asks segapd's local API over HTTP on 127.0.0.1. The whole HTTP/1.0 request, with the arguments and the daemon's token (`/var/run/segapd/token`), goes in a file in `/var/run/segap-rpc` (0700; the file 0600, deleted at once because it may hold passwords) that is piped into BusyBox `nc` (about 10 ms on the GL-MT1300); without nc, uclient-fetch posts it (0.3-0.4 s there). ucode's `system()` bounds the call (nc has no time-out). When the daemon isn't listening on its port (`/proc/net/tcp`), can't be connected to, or refuses the request (4xx: nothing ran), the method runs `/usr/sbin/segapd ctl <method>` with the arguments as JSON on stdin instead (about 0.7 s there; `config_get` runs `ctl config-get`). A call that may have run (a time-out, a connection cut after the request went out) is an error and is never sent twice. The plugin returns segapd's JSON.

Failures come back as `{error}`:

- `segapd` is missing;
- the answer is not JSON;
- a non-zero exit;
- the time limit passed.

## Testing

Everything runs in Docker: no router needed. See `openwrt/test/`:

- `check-packages.sh` checks the JavaScript syntax as `luci.js` loads it, the JSON, and the plugin and ACL through rpcd and ubus.
- `check-luci.sh` drives these pages in a real LuCI with headless Chromium and a stub `segapd`.
