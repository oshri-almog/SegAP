# USB port role (LAN / WAN / Off) for SegAP on Linux boards

Read from source on 28 Dec 2026. No device was contacted and nothing was changed. `seg/` = `mh-pi/openwrt/segapd/internal`. `compile`, `facts` and `host` are the uncommitted packages in `mh-pi-compile`, `mh-pi-facts` and `mh-pi-host`, so their line numbers will move. "Unproven" means nobody has run it.

## 1. Result in short

- The board always shows one USB device with a **console and a network adapter**. Only the network's role changes: **Off, LAN or WAN**, the HaLowRouter's `usb.mode` values.
- **Default: Off.** Off keeps today's rescue link: 10.55.0.1, SSH and console, nothing onward.
- The role can be changed in the board's own web page, or in the SegAP app of the phone or router it is plugged into. The app uses the console commands it already uses for the HaLowRouter.
- A change that does not work goes back by itself after 90 s. The console with a password login works in every role, also when segapd is dead.
- The management server shows the role but does not change it in the first version.

## 2. Corrections to the collected facts

1. **The rescue link is installed and tested** on the MangoPi (the PC gets an address, SSH and console work, about 7-9 MB/s). The earlier "not installed" is out of date. Network plus console therefore fits the MangoPi's 4 endpoints in practice.
2. **The console must be the first USB function.** The Android engine looks only under interface 1.0 (`mh_engine.sh:1475`, `$sc_n:1.0/tty/`). The rescue script links the network first (`usb-rescue:80-81`), so Android would not find its console. The HaLowRouter has the console on interfaces 0-1 (`firmware/README.md`, "Descriptors").
3. **`platform.json` plus the normal apply is the wrong home for the role.** An apply removes the "stopped" marker and starts SegAP (`seg/apply/controller.go:600`), and it is refused while another change waits. A role change would start networks the user had stopped. The port gets its own small file and its own confirm (section 5).
4. **No HTTP answerer on port 80 is needed.** Status and role go over the console. All other settings open the board's own HTTPS page. This avoids an unencrypted password.
5. **Android accepts the board's network class.** Google's common kernel for Android 15 (6.6) lists `cdc_ncm`, `cdc_ether`, `cdc_eem` and `cdc-acm` as modules (`modules.bzl:35-37, 45`). In Linux, NCM and ECM are on by default with usbnet and RNDIS is not (`drivers/net/usb/Kconfig:218-264, 402`). Configs of Android 12 to 16 do not switch NCM off. Phone makers can differ. The rooted S10 already runs NCM with the HaLowRouter.

## 3. What the roles mean

| | Off (default) | LAN | WAN |
|---|---|---|---|
| In words | Rescue link only | The board serves the computer, phone or router on the cable | The board gets its internet from the computer, phone or router |
| HaLowRouter / SegAP host | `off` / – | `lan` / RC32_ROUTER, "The board is the router" | `wan` / PHONE_ROUTER, "The router is the board's router" |
| Board's address | 10.55.0.1/28 | 192.168.N.1/24 | DHCP client, or the static address a SegAP host writes |
| DHCP server on the board | yes, without gateway or DNS | yes, .100-.199, gateway optional, board is DNS; 5 minutes, so that the host soon learns when they go. Windows gets the metric 5000 for the gateway (option 43), else it divides its connections between the board and its own internet | none |
| Internet over the cable | none | host to the board's uplink | board to the host |
| Console with login | yes | yes | yes |

**One difference from the HaLowRouter:** its Off has no USB network at all. Here Off keeps the management-only network, because this port may be the only way in.

**Screen texts**
- "LAN: give the connected device internet"
- "WAN: get internet from the connected device"
- "Off: only for managing this board"

The phone and router apps add the words LAN and WAN to their existing "who is the router" choice.

## 4. The USB device

New package `seg/linux/usbport`, used by both the boot unit and segapd.

- **Gadget:** console (ACM) first, then network (NCM). There is room for nothing more on the MangoPi: its driver sets 4 endpoints each way (`musb/sunxi.c:645-655`) and this pair uses all 4 device-to-host ones. NCM only: no ECM or RNDIS switch until a real host needs one.
- **Name `usbotg0`.** A name starting with `segap` could never be an uplink (`facts/links.go:133, 293-296`). Names starting with `usb` count as wired (`compile/uplink.go:114-116`).
- **USB id:** 1d6b:0104 with manufacturer "SegAP" and its own product text. Do not reuse 303a:4071: old apps would offer HaLow firmware for it. Raise `bcdDevice` over the rescue link's, because Windows remembers descriptors per id and version.
- **Serial:** 12 hex digits from the board's permanent MAC, saved on first use. A new USB Wi-Fi adapter then never changes it, and host links are keyed by it.
- **Board-side MAC:** always locally administered. Otherwise the port would count as the board's own Ethernet and could change the name of its Tailscale machines (`facts/device.go`, `DeviceMAC`).
- **Host-side MAC:** as on the HaLowRouter, because Linux and Android name the interface by it (`usbnet.c:1768-1794`).
  - LAN, and WAN with DHCP: universal, so `ethN`. Android's own Ethernet service can then use it without SegAP.
  - WAN with a static address, and Off: locally administered, so `usbN`. Android then leaves it to SegAP.
- **A role change re-plugs the device.** The host MAC cannot be changed while the function is in use (`u_ether_configfs.h:86`). The host sees an unplug of a few seconds. The board itself does not restart.
- **Who runs the interface:** SegAP alone. NetworkManager leaves gadgets alone by default (`85-nm-unmanaged.rules:36`). For systemd-networkd the package ships an "unmanaged" file for `usbotg*`.

**Boot unit `segap-usbport.service`** runs `segapd usbport up`. It creates the gadget, address, DHCP and guard firewall for the stored role, without the daemon. If segapd is dead, the link, SSH and console still work and only onward traffic is missing.

## 5. Switching without lockout

**State:** `/etc/segap-root/usbport.json` and the previous copy. A change that waits is only in `/run/segap-root/usbport/pending.json`;
`usbport.json` keeps the old settings until the change is kept. A restart or a power cut then has nothing to undo.

```json
{"role":"lan",
 "lan":{"ip":"","offerGateway":true,"internet":true,"homeNetwork":true,"homeRoute":false,"canReach":[]},
 "wan":{"dhcp":true,"ip":"","prefix":24,"gateway":"","dns1":"","dns2":"","prefer":"last"},
 "manage":true,
 "hostMaySwitch":true}
```

An empty `lan.ip` means automatic. A missing file means Off. Neither a config set nor the server can change this file.

**Steps of a change**
1. Check it, and refuse it while a settings change waits for its confirm or the connection guard's window is open.
2. Save the pending note, make sure that the watcher (`segap-usbport-watch.service`) runs, and answer the caller. The watcher
   waits 2 s so the answer gets out, then re-plugs in the new role. Without a running watcher nothing changes.
   What doesn't touch how the board is reached (home network, networks to reach, `hostMaySwitch`, the settings of a role that
   isn't in use) is stored at once, without a confirm. Switching `internet` in LAN does need one while the gateway is
   offered: the host learns of the gateway only by a re-plug. With "Internet" off the same goes for the routes it gets instead
   (`homeRoute`, `canReach`): Windows drops a gateway or a route only at a re-plug, not when its lease is renewed without
   it. The page decides the same (`usbPort.ts`, `needsKeep`).
   When such settings are stored but the port can't take them now, the answer is a success with a `warning`; the port's
   notice says so, too, and the watcher tries again every minute.
3. Wait for a confirm:

| Started from | Kept when | Otherwise |
|---|---|---|
| The host's app (console) | The link proves itself. LAN: the host took a lease and answers. WAN: a lease came and the gateway answers, or the static gateway answers | Old role after 90 s |
| The board's page | The user presses **Keep** | Old role after 180 s |

- **Never use the USB state as proof.** The board cannot sense an unplug and the last state stays (`usb-rescue:96`).
- A power cut before the confirm brings the old role back at boot, the same rule as for settings.
- If the page itself was opened over the cable, it shows the new address before the change and asks to press Keep there. In WAN with DHCP the new address is not known in advance, so the page then recommends another way in.

**Ways in that stay**
1. Console in every role: `status`, `config`, `config set`, `help`, and `login` for the normal password prompt. It is its own small unit. If it fails, systemd starts the plain login prompt instead. Another login prompt on the same terminal (`serial-getty@ttyGS0`, `getty@ttyGS0`) isn't started while SegAP has the port.
2. SSH: in Off always; in LAN and WAN unless "Allow management over USB" is switched off. SSH over the IPv6 link-local address does not depend on the IPv4 role.
3. SegAP's *Stop* leaves the port in its role but ends onward traffic. It never removes the way in.

## 6. Addresses

- **LAN:** the HaLowRouter's rule, 192.168.N.0/24 with N = 170 + hash of the MAC % 80, never 178 (`config.cpp:357-374`). It is outside 10.192.0.0/12.
- **The board skips** an N that overlaps its networks, its uplinks, its own USB links or a HaLow board on its host port. If an uplink later gets the same subnet, an automatic address moves on. A fixed one is suspended with a reason and the port acts as Off.
- **Two boards on one host** share N in about 1 of 80 cases. The host's existing "move the board's subnet" fixes it (`usb/ops.go` `FreeOctet`, `usb/console.go:132`). The board accepts the same command.
- **The host's own networks:** the board cannot see them. A SegAP host already detects the clash and offers the move. For other hosts, the page has the address field.
- **WAN:** static 10.48.K.2 with gateway 10.48.K.1, written by a SegAP host as today (`usb/console.go:115-127`); DHCP for a PC, router or phone without SegAP.
  Only private addresses with a subnet size of 16 to 30, and none in a network the board has elsewhere: a small or a very
  wide network on USB would take over the traffic of the board's other connections, whatever its metric. Such an address
  waits until the network is free.
- **Off:** 10.55.0.1/28 on every board, so the address is always known. Two boards in Off on one host clash: use the console, or put one in LAN.

## 7. Firewall

Two layers that fail closed:

1. **Guard, table `inet sgusb`**, loaded by the boot unit. (Not `segap_usb`: `seg/apply/engine.go` looks for the text
   "inet segap" in `nft list tables` to see whether its main table is there, so such a name would hide a missing one.) It decides what the cable reaches on the board itself. Its forward chain runs after `sgfw`.
   - Off and LAN: drop everything onward that lacks `sgfw`'s mark (`compile/firewall.go:26, 427`).
   - LAN: to the cable go only answers, also with the mark. After a change from WAN `sgfw` is the old one until segapd has
     a new plan (without end when segapd is dead), and still takes the port for a way to the internet.
   - WAN: from the host come only answers. What it had opened itself into a SegAP network in LAN ends with the change.
2. **`sgfw`** gets a zone `otg` in LAN that grants the onward traffic.

| From the cable | Off | LAN | WAN |
|---|---|---|---|
| Ping | the board's address on the cable (and the link-local one) | the same | the same |
| DHCP to the board | yes | yes | no |
| DNS to the board | no | yes | no |
| SSH | yes | if management is on | only from the host itself (its gateway address) or link-local |
| Web page, 8443 | no | if management is on | only from the host itself |
| Internet | no | if on (default) | – |
| Home network behind the board | no | switch, open by default like the SegAP networks. With "Internet" off the host gets no gateway; it gets a route to it (DHCP option 121) only when `homeRoute` is on | – |
| SegAP networks | no | only those ticked, none by default | never |

- In WAN, a SegAP network with "May reach the home network" off cannot reach the host's subnet either. That follows from existing code, which adds the uplinks' subnets (`compile/firewall.go:94-110`).
- **The ports of SSH and of the web page** are those of `sshd_config` and `webui.json`. The watcher opens a new one within
  about 5 seconds, in the guard and through `LanZone` in `sgfw`. It closes none: a service listens on its old port until it
  is started again, and in Off, which has no rule for open connections, the login that changed the port would be cut off. An
  old port closes at the next start of the board, or after `segapd usbport down` and `up`.
- **Required code changes**
  - `host/coexist.go:370`: no change for `inet sgusb`: its chains at the hooks neither have a drop policy nor drop without a
    condition. Until the move, `inet usb_rescue` must be exempt.
  - `compile/firewall.go` (done): zone `otg`, made from `usbport.LanZone` in the role LAN alone.
    - `fw_otg`: from the cable to the internet, the home network and the ticked SegAP networks. It is also what the port
      waits for before it offers a gateway and DNS. Only the port's own subnet, and no IPv6.
    - `to_otg`: to the cable go only replies. It is the first rule, so neither a network nor the access policy opens the
      computer on the cable. The policy isn't asked about what the owner ticked on the board either.
    - `in_otg`: marks what the guard lets in, so that ufw lets it in too. It refuses the rest only to the LAN subnet:
      with segapd dead after a change of role this table is an old one, and must not close SSH in Off or WAN.
    - Off needs nothing in `sgfw`, the guard drops everything. WAN needs nothing of its own: the port is an uplink there.
  - `seg/apply/engine.go` (done): routing is on also when the plan has the port in LAN (`OsPlan.UsbLan`) but no network runs
    (`Plan.Forwards`). The backend asks the same before it closes the way between the board's other networks at a first
    start, and when it finds routing switched off.
  - `linux/backend` (done): it looks at the port's files every 5 seconds and asks for a new plan when the port
    isn't as the applied plan has it (`OsPlan.UsbLan`), with growing pauses while such a plan is refused. With the new plan
    the connections of `compile.UsbLanEnds` end, as for a network whose rules became tighter. ufw and Docker let the port's
    traffic through like a network's.
  - `facts/links.go`: a kind of its own for the port, so it is not taken for a network cable.
- The port's DHCP and DNS run in their own dnsmasq, so the networks' dnsmasq code does not change.

**LAN and SegAP's state:** internet over the cable needs SegAP running. On a board that was never set up SegAP can start
with the port in LAN alone: without a Wi-Fi country every network is suspended, with that reason. When such
a board's port gets another role, SegAP goes on with nothing to serve and the way between the board's other networks closed
(`compile.Options.Idle`), so LAN has internet again within seconds. Choosing LAN doesn't start a stopped SegAP yet. If the user stopped SegAP, the page and the console say "No internet over USB while SegAP is stopped".

## 8. WAN priority

- Linux picks the lowest route metric. NetworkManager uses about 100 for cable and 600 for Wi-Fi; networkd uses 1024. The USB route gets **2000**: last, like the HaLowRouter's default order.
- "Use USB first" sets metric 50.
- A cable that is out loses its route, so USB takes over. NetworkManager also moves a connection without internet back. **networkd does not**: a cable that is plugged in but has no internet keeps priority there. The HaLowRouter's internet probing has no counterpart in SegAP on Linux; that is a later item.
- A single network can be pinned to `usbotg0` with the existing uplink choice (`seg/config/validate.go:20-21`).

## 9. The board's web page

- A **USB port** card on the page now called "HaLow boards", renamed "USB". It holds the three choices, the address, the host's name and address, the state ("last seen"), the switches of section 5, and Keep / Go back with the time left.
- Status gets one line; the uplink list in Networks shows the port by itself.
- New methods next to `platform_get`: `usb_port_get`, `usb_port_set`, `usb_port_keep`, `usb_port_revert`. They go on the allow-list, behind the normal login.
- On a Pi without an active device port, the card names the missing `config.txt` line. Where the port works as a host (`dr_mode=host`, or
  something is plugged into a Zero's only port), it says so first, and that the change cuts off what is plugged in, the board's own cable too. It asks before writing it and restarting, and warns on a Zero 2 W that everything on that USB port stops working.

## 10. Phone and OpenWrt app

**Finding it:** id 1d6b:0104 **and** manufacturer "SegAP". That id is generic, so without the second check SegAP would type into other people's login prompts.

**Console protocol, unchanged:**
- `status` returns `sys.fw`, `sys.kind:"linux"`, name, model, MAC, `caps.usb_modes:["lan","wan"]` and the `usb` object. Existing parsers accept that (`usb/board.go:137`, `Rc32Status.kt:152-155`).
- `config` returns only the USB part and always includes `wan_admin`.
- `usb.host_may_switch` says whether the connected device may change the role. `usb.internet` is what the board gives the
  host, so it is `none` in Off and WAN.
- `wan.ifs.usb.dns1` and `dns2` count only with a fixed address, as on the HaLowRouter.
- `config set` accepts only `usb.mode`, `usb.lan.*`, `usb.wan_admin` and `wan.ifs.usb.*`, and answers `OK saved, rebooting`. Anything else gets `ERR`. It cannot open the home network, SegAP networks, passwords or `hostMaySwitch`.
- The console does not echo and stays silent until asked, so old text never mixes into an answer.

**Login:** none for the role, as on the HaLowRouter; the cable is the proof. "The connected device may switch the role" turns that off. Everything else needs the board's password on its own page.

**On the host, for kind `linux`:**
- Shown: name, model, role, address, internet, LAN / WAN choice, move subnet, "Open the board's page".
- Hidden: HaLow, firmware, pairing, password reset. HTTP polling is off; status is read over the console on plug-in, after a change, and while its screen is open.
- "Add" on a board in Off also sets the role. Otherwise the host would keep a link on the rescue address.
- Texts say "reconnects (a few seconds)", not "restarts (about 15 s)".

**Without SegAP on the host:** LAN works on any PC, router or phone with an NCM driver. WAN needs the host to share its internet (Windows: Internet Connection Sharing). Whether stock Android's Ethernet tethering works with the board was not checked.

## 11. Management server

- The board reports role, address, state and host in its telemetry; the device page shows it read only. The schemas I read have no strict mode, so an older server should ignore the new field.
- A host's link to a Linux board stays in its `usbLinks`. It must not be listed as a HaLow unit, and pairing is refused.
- Switching from the server is left out: it can cut the board's only connection, and the server cannot switch directions on phones or routers today either.

## 12. Boards and power

| Board | Device port | Power and limits |
|---|---|---|
| MangoPi MQ-Quad | OTG USB-C, already a device port | It is also the power input: use the adapter with its own supply, or a host that can feed the board. HaLow boards and Wi-Fi adapters stay on the HOST port |
| Pi Zero 2 W | Data port, `dtoverlay=dwc2` and a restart | Its only data port: no USB Wi-Fi, HaLow board or cable adapter at the same time, so one network on the built-in Wi-Fi. The test Pi is set to host mode with a hub, so it cannot be used as it is |
| Pi 4, 5 | USB-C power port, `dtoverlay=dwc2,dr_mode=peripheral` | Power through the GPIO header; USB-A ports stay usable |
| CM4 | OTG interface, same overlay | Depends on the carrier board |
| Pi A, B, 2B, 3B, 3B+ | none | The card says so |

- Detection is by `/sys/class/udc`, not by model.
- A phone may not be able to feed a whole board with its access point on. Use a powered adapter that passes data; whether a given phone accepts it must be tried.
- A board that asks for 500 mA can be refused by an unpowered hub. The test Pi's kernel refused USB devices for that reason (PI-DESIGN 17.3).

## 13. Tests on the MangoPi

Tailscale over the cable adapter on the HOST port is the second way in and must work before each test. **Nothing runs while the user is moving the power and adapter;** start only after the user says it is connected again.

**Possible now, with the PC on the OTG port:**
1. After the reconnect: PC gets 10.55.0.x, SSH and console work, PC's own internet unchanged.
2. New gadget by hand, console first: Windows finds both parts. The COM number may change.
3. LAN: the PC gets 192.168.N.x and internet through the board; other networks stay closed. With the gateway offered, the PC's default route may move, so test first with it off.
4. WAN with no DHCP on the PC: the old role must be back within 90 s. This is the most important test.
5. Restart in the middle of an unconfirmed change: the old role returns.
6. segapd stopped or killed: console, SSH and address stay; onward traffic ends.
7. 50 role changes in a row: no hang when the gadget is removed.
8. `nft` tables removed: nothing opens.

**Needs the cable moved by the user:** WAN and LAN on the rooted S10, on an OpenWrt router's USB port, and on a phone without SegAP; two boards on one host; a full power cut.

**Without hardware:** Go tests with a fake sysfs, golden firewall cases (`segapd/testdata/golden-linux-otg`, whose `check.sh` also sends packets through them), and console transcripts replayed through the existing Go, Kotlin and Lua parsers.

## 14. Order

Pieces 2, 4 and 5 can start now: they touch only new files. Pieces 1 and 3 wait until the compile, facts and host packages are merged, because another session is editing them. The Android piece can be written any time after piece 4.

## 15. Settled by default

- Off as the default role; NCM only; `usbotg0`; metric 2000
- 90 s and 180 s for the automatic return
- Home network open with a switch (the owner's answer of 28 Dec for the networks)
- No access to SegAP networks unless ticked
- networkd supported in SegAP, rather than installing NetworkManager on the MangoPi, which could cut its connection
- The rescue link replaced by the package, with the old installer's `remove` run first, over Tailscale