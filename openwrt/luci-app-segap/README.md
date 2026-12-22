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
| **Networks** | See "The Networks page" below. |
| **Wi-Fi** | See "The Wi-Fi page" below. |
| **Fixed IPs** | Shows a device's fixed address in its network: MAC, network, IP and label. You can pick a connected device to fill the fields. |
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

### The Networks page

It lists the networks, with a switch to turn each on or off, and lets you add, edit or delete one.

The editor has every field of a network:

- name and password (with a "Generate" button), and on/off;
- gateway and prefix, DHCP range, lease time, DNS 1 and 2;
- internet access;
- devices see each other;
- access to other networks (one-way);
- the uplink: `auto`, or one of the router's uplink interfaces, with "strict" so the network has no internet while that uplink is down.

The editor also shows the Tailscale fields. They are disabled with "coming in a later version" and are kept as they are.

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
- **Slow calls.** `apply`, `start`, `stop` and `rollback` reload the firewall and radios, and may start segapd first. They get 60 s in the browser and 45 s in the plugin; other calls get LuCI's 20 s and 10 s.

## Files

| File | Use |
|---|---|
| `htdocs/luci-static/resources/view/segap/status.js` | The Status page. |
| `htdocs/luci-static/resources/view/segap/networks.js` | The Networks page and its editor. |
| `htdocs/luci-static/resources/view/segap/wifi.js` | The Wi-Fi page. |
| `htdocs/luci-static/resources/view/segap/fixedips.js` | The Fixed IPs page. |
| `htdocs/luci-static/resources/view/segap/logs.js` | The Logs page. |
| `htdocs/luci-static/resources/segap/common.js` | Shared code, loaded with `'require segap.common'`. See "What common.js holds" below. |
| `root/usr/share/luci/menu.d/luci-app-segap.json` | The menu: Services → SegAP (`admin/services/segap`, an alias of its Status page) and its five pages. It needs the `luci-app-segap` ACL. |
| `root/usr/share/rpcd/acl.d/luci-app-segap.json` | The ACL. Read: `status`, `config_get`, `logs`. Write: `validate`, `apply`, `confirm`, `rollback`, `start`, `stop`. |
| `root/usr/share/rpcd/ucode/segap.uc` | The rpcd plugin (rpcd-mod-ucode). See "The rpcd plugin" below. |

### What common.js holds

- the rpc declarations;
- the config model, with the app's defaults;
- the app's validation rules;
- the draft;
- the apply flow;
- UI helpers.

### The rpcd plugin

It is the ubus object `segap`. Its methods are `status`, `config_get`, `validate {config}`, `apply {config, rollbackS}`, `confirm {token}`, `rollback`, `start`, `stop` and `logs {lines}`.

Each method runs `/usr/sbin/segapd ctl <method>`. `config_get` runs `ctl config-get`. The arguments go as JSON on stdin, through a file in `/var/run/segap-rpc` (0700), which is deleted at once because it may hold passwords. The plugin returns segapd's JSON.

Failures come back as `{error}`:

- `segapd` is missing;
- the answer is not JSON;
- a non-zero exit;
- the time limit passed.

## Testing

Everything runs in Docker: no router needed. See `openwrt/test/`:

- `check-packages.sh` checks the JavaScript syntax as `luci.js` loads it, the JSON, and the plugin and ACL through rpcd and ubus.
- `check-luci.sh` drives these pages in a real LuCI with headless Chromium and a stub `segapd`.
