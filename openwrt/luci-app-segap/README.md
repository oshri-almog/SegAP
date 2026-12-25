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

Status, Devices, Networks, HaLow (USB), Wi-Fi, Profiles, Fixed IPs, Management and Logs. What each page does, and how
saving works (the draft, Save & Apply with its automatic rollback), is in the wiki:
[Managing an OpenWrt router](https://github.com/oshri-almog/SegAP/wiki/Managing-an-OpenWrt-router#luci-services--segap).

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
