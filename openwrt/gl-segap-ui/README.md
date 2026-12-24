# segap-gl-ui: SegAP's page in the GL.iNet web UI

GL.iNet firmware 4.x (OpenWrt 22.03) has its own web UI next to LuCI. This package adds **Applications → SegAP**
to it: SegAP's state with Start / Stop, its networks (subnet, devices, internet, Tailscale node), the devices on its
Wi-Fi, the HaLow boards on USB, the Wi-Fi name and the profile in use (switch it here: applied with the automatic
rollback and confirmed by the page), and the management-server enrollment (paste a router link to enroll; pause,
connect, leave). Links open the LuCI app (Services → SegAP) for every other setting.

GL doesn't document how to add a page. What GL 4.x does, as found on GL 4.3.31:

| File | Use |
|---|---|
| `/usr/share/oui/menu.d/segap.json` | The menu entry: `ui.get_menu_list` reads this folder (view `segap`, under `applications`, router mode only). |
| `/www/views/gl-sdk4-ui-segap.common.js.gz` | The page. GL's app fetches `/views/gl-sdk4-ui-<view>.common.js` (nginx serves the `.gz`) and `eval`s it: the value is a Vue 2 component. GL ships Vue's runtime only (no template compiler), so [`src/segap-view.js`](src/segap-view.js) uses render functions, with GL's own `gl-card` and `gl-button` and plain HTML for the rest. |
| `/usr/lib/oui-httpd/rpc/segap` | The RPC object `segap` (Lua, run by GL's nginx): `get_status`, `config_get`, `apply`, `confirm`, `start`, `stop`, `enroll`, `mgmt_connect`, `mgmt_disconnect`, `mgmt_remove`. GL's `/rpc` admits only a logged-in admin session (`rpc.access`). Each method asks segapd's local API on 127.0.0.1 with the token segapd wrote at its start (as the LuCI app's rpcd plugin does), else runs `segapd ctl <method>`; a call that may have run is never sent twice. |
| `/usr/share/gl-validator.d/segap.lua` | GL's argument check for the object: configs, passwords and enrollment links don't fit GL's default string pattern, so each method checks its own arguments (and segapd validates a config before applying it). |

The config travels between the page and segapd as a JSON string (`config_json`): GL's cjson would turn its empty
arrays into objects. The status summary sends no passwords (the profiles' names and Wi-Fi names only).

Built by `../package/build.sh` (`segap-gl-ui_<version>_all.ipk`, about 11 KB; 8 KB of flash on the GL-AR300M).
It depends on `segap` (any edition: `segap-launcher` and `segap-lite` provide it). The installer adds it on GL
firmware.

**Tested** (2026-12-23) on a GL-MT1300 (segap 0.5.0, GL 4.3.31) and a GL-AR300M (segap-launcher, the full edition from a
USB drive): the page and its menu entry, every card with live data, a profile switch both ways (the radio's SSID
followed each time), Stop and Start, Pause and Connect, and Leave followed by enrolling again with a new router link
(a new device on the server, connected).
