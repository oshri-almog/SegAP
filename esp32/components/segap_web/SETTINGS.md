# Where each setting is

What can be set or done, on which page of the device (`#/` of the setup page) and where on the management server (the device's tabs there). Keys: `components/segap/CONFIG.md`.
The tests of both pages read this table: `test/page/browser.js` (`run.sh page_browser`) and `server/web/src/test/esp32.settings.test.tsx`. A new row
needs its place in `test/page/keys.js`.

| Setting or action | Setup page | Server |
|---|---|---|
| `groups[]`: name, password, `enabled`, `internet`, `devicesSeeEachOther`, DNS, lease, addresses | `networks` | Networks |
| `on`, `ssid`, `canReach`, `tailscale`, `shareSubnet`, `uplink`, `uplinkStrict` | `networks` | Networks |
| table radio by network | `networks` | Networks |
| `staticLeases`, `blockedMacs` | `fixed`, and from the device lists | Clients, as today |
| `profiles[]`, `activeProfile`, `ssid`, `bands`, channels, widths, power, hidden, `maxClients` | `hotspot` | Profiles |
| `radios.<r>.*` | `hotspot`, and channel in the form "What is this board for?" (`usb`) | Profiles, USB links |
| `esp32.country`, `esp32.security`, `esp32.hotspotFallback` | `hotspot` | Hardware, Radio |
| measure channels | `hotspot` | Profiles |
| Start / Stop | `status` | Overview |
| `usbLinks[]`: name, enabled, `mode`, `internetSource`, `halow.*`, `tailscale`, `shareBoard`, `remoteSubnets`, `canReach`, `internet`, addresses of the link | `usb`: "What is this board for?", and below it "Name, access and addresses" | USB links |
| `esp32.halowRegion` | `usb`, above the boards | USB links |
| login: type, ask again, read over USB, set new over USB | `usb` | Overview (requests, switch), unit page |
| *Try again*, *Choose channels again*, *Use in place of* | `usb` | USB links |
| a board's own settings, restart, firmware | `usb`, *Manage* | unit page, firmware jobs |
| `esp32.usbPort.use`, `.address`, `.offerGateway`, its network as LAN | `usb`, first card | Hardware, Main USB port |
| `esp32.eth.*`, `esp32.usbeth.*`, their network as LAN, look again | `ethernet` | Hardware, Ethernet |
| `esp32.uplinks`, `uplinkFailbackS`, `uplinkCheck`, `uplinkProbe`, `esp32.wifi[]` | `uplinks` | Hardware, WAN / Uplinks |
| *Use now*, back to automatic | `status`, `uplinks` | Overview |
| `location`, `esp32.gps.*`, look again, raw sentences | `location` | Hardware, Location (GPS); raw only on the page |
| `esp32.espnow.*` | `things` | Hardware, ESP-NOW |
| sensors and switches: add, name, format, allow switching, switch, forget, key | `things` | Devices & sensors (the key only on the page) |
| `esp32.update.*`, look for updates, install, firmware for the radio, the switch "Firmware from the management server" | `system` | Hardware, Updates; Software (file and switch only on the page) |
| `esp32.storage.*` | `card` | Hardware, SD card |
| files: list, load, delete; format, remove safely | `card` | Card |
| Tailscale, enrollment, page password | `tailscale`, `server`, `system` | as today |
| remote access switch, console, crash, install, confirm, back | `system`, `logs` | Diagnostics (the switch only on the page) |

- *LAN* on a port asks for its network in the same form, because a port without one is off.
- *Location (GPS)*: the first switch is *Share my position*; the second is the receiver on SegAP. Positions from and to HaLow boards are switches
  of their own and work without a receiver.
- "What is this board for?" (`usb`, a board; on the server USB links) changes the link, the networks' `on`, the channel and the uplinks in one step.
