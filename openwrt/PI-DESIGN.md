# SegAP for Raspberry Pi: design (2026-12-28, after two reviews)

SegAP on a Raspberry Pi does what it does on an OpenWrt router: one Wi-Fi name, a different password per network, and
for every network its own subnet, rules, internet path and optional Tailscale node, plus HaLowRouter boards on USB.
It is the same program (segapd) with a second platform backend for Raspberry Pi OS, and a web GUI that the daemon
serves itself.

**How sure is each statement**

| Mark | Meaning |
|---|---|
| (no mark) | Read in our own code, or a decision of this design |
| **[S]** | Read in a source named next to it or in §16 |
| **[R]** | A public report, not reproduced |
| **[A]** | Assumed; nobody has checked it |
| **(U1)**... | Unproven until it runs; the list is §14 |

The program itself ran on a real Pi (Zero 2 W) three times: version 0.9.3-1 on 30 December 2026, the longest test (§17.8), 0.9.4-1 on
1 January 2027 (§17.9), and 0.9.5-1, where nothing but a small helper runs as root, on 2 January 2027 before its release (§17.10, and with its corrections §17.11). These
sections say what was seen, with the numbers, and what is still open. Whatever is neither there nor in §17.1 to §17.3 hasn't run on a Pi,
only on a PC and in the virtual machine. The tests of 0.9.4-1 and 0.9.5-1 had one device, on 2.4 GHz.

## 1. The decisions that shape the rest

1. **One code base.** `internal/render` stays the only place that decides what a config means. The Pi compiles its plan
   into Linux files (hostapd, dnsmasq, nftables). It does not re-decide anything.
2. **Several networks run on a USB Wi-Fi adapter first.** An adapter with AP/VLAN support separates networks exactly
   as the router does. The built-in Wi-Fi then stays what it is on most Pis: the Pi's own connection.
3. **The built-in chip runs one network in the first release.** It has no AP/VLAN. Several networks on it (§6.3) are a
   separate package that starts only after a test on a real chip passes. Nothing else waits for it.
4. **The GUI is a small React app** that reuses the management server's config editors, embedded in the binary and
   served over HTTPS on port 8443.
5. **On the wire a Pi is `platform: "openwrt"` plus the capability `"linux"`.** "openwrt" means "a SegAP router run by
   segapd". Every server already installed then accepts a Pi.
6. **One release of Debian, 64-bit:** Raspberry Pi OS Trixie, and Debian 13 on other boards, also as Armbian makes it. The
   network may be run by NetworkManager or by systemd-networkd. (The first plan was Raspberry Pi OS alone.)

## 2. Scope: parity, feature by feature

"Same" means the same behaviour as SegAP on OpenWrt.

| Feature | First release |
|---|---|
| One SSID, a password per network, up to 8 networks | Same, on a USB adapter with AP/VLAN. Built-in chip: one network |
| Subnet, gateway, DHCP range, lease, DNS, fixed IPs, blocked devices | Same |
| Internet on/off, one-way reach, see each other, strict isolation, anti-spoof, MSS clamp, access policy from the server | Same on an adapter. On the built-in chip, "see each other: off" rests on the chip's firmware (U1); the GUI says so |
| Reach the home network behind the Pi | On by default, as on routers; a switch per network closes it (§7.4) |
| Bands | One per radio; both bands need two radios (§6.4) |
| Channel | 1, 6 or 11 picked when "auto"; fixed channels allowed by the country, no radar channels |
| Width, transmit power | Only what the driver reports |
| Clients | The adapter's limit (30 reported on RT5370 [R], 8 on ath9k_htc [S]); about 7 on the 43455 chip [R]. The GUI warns |
| Uplink per network (pinned, strict) | Same, by device name: eth0, wlan0, usb0. `wan` and `wwan` are accepted as aliases |
| Tailscale node per network (exit node, share subnet); access through the Pi's own Tailscale | Same |
| HaLow boards on USB: both directions, console, board API, logins, firmware, networks behind, internet source | Same |
| Connected devices: signal, rates, bytes, names | What the driver reports (U6) |
| Profiles, apply with rollback, start, stop, logs | Same |
| Management server: config, sets, policy, address plan, telemetry, upgrades | Same |
| Join QR code per network | New (Android has it, LuCI does not) |

**Later, each on its own merit:** several networks on the built-in chip (§6.3); the built-in chip as uplink and access
point at once (§8.4); Raspberry Pi OS Bookworm, 32-bit and ARMv6, Debian on other computers, Ubuntu, DietPi; firewalld;
WPA3; opening the GUI from a SegAP network; a list of GUI sessions; the Pi's Tailscale certificate; config download and
restore; an apt repository.

**Added since, for other boards** (tested on a MangoPi MQ-Quad, Allwinner H616, with Armbian on Debian 13): systemd-networkd in
place of NetworkManager (§7.3, `PI-NETWORKD.md`); heat protection where the kernel has none, and a repaired driver for the
built-in RTL8723DS radio (§17.5).

**Not on a Pi:** LuCI, the GL.iNet page, segap-lite, segap-launcher, `.ipk` upgrades, GL tethering hand-over,
`tailscaleStorage`, per-radio beacon settings, WireGuard (dropped everywhere). The HaLow board's own web page opens in the
phone app only; neither LuCI nor the Pi's GUI links to it.

## 3. Hardware and system

**System:** Debian 13, 64-bit. The installer stops on anything else and says why. Debian 13 has hostapd 2.10, nftables 1.1.3
and dnsmasq 2.91 [S].

- Raspberry Pi OS Trixie (kernel 6.18), Lite or Desktop. NetworkManager runs its network.
- Debian or Armbian 13 on another board, with systemd-networkd in place of NetworkManager (§7.3, `PI-NETWORKD.md`). Tested on a
  MangoPi MQ-Quad (§17.5). Its built-in radio does AP/VLAN, so it runs several networks without a USB adapter. Other boards are not tested.

| Pi | Built-in radio | What it means |
|---|---|---|
| **Zero 2 W** | 2.4 GHz only, **no Ethernet port, 512 MB, one USB data port** [S] | **Reference for the first release** (§15, question 1). Its Wi-Fi is the uplink, a USB adapter carries SegAP. A HaLow board as well needs a USB hub, better a powered one [A]. One or two Tailscale nodes at most [A] |
| 3B+, 4B, 400, 5, CM4 with Wi-Fi | 2.4 and 5 GHz | Ethernet or built-in Wi-Fi as uplink, adapter for SegAP; or Ethernet as uplink and one network on the built-in chip |
| 3B | 2.4 GHz only | As above |
| 1, 2, Zero, Zero W | – | Not in the first release (32-bit, or untested) |

**USB adapters.** mac80211 adds AP/VLAN to every driver that supports AP and does its own key handling the normal way
[S: net/mac80211/main.c]. segapd decides by what `iw phy` reports whether a radio can be an access point, never by a name
list; names only feed hints and the order of the automatic choice (§6.4). What is known of single ones (U11):

| Adapter | Driver | As an access point |
|---|---|---|
| **RTL8812CU** (and the others of `rtw88_usb`: RTL8822CU, RTL8812BU, RTL8821CU) | `rtw88_8822cu` | **The best one tried**, both bands: 6 good starts of 6, up to 96 Mbit/s, 30 minutes with two devices without a lost ping (§17.8), and 6 of 6 again with 0.9.4-1 (§17.9). At times it starts silent: nobody hears it, and SegAP doesn't notice (§17.11). **But with the kernel's own driver it hears nobody after four USB errors** (§17.2). `sudo segap-rtw88-usb install` repairs that; the repair has survived 1040 errors, in an earlier form |
| **RTL8192CU** | `rtl8192cu` | **Not recommended**, 2.4 GHz only: of ten starts 1 was good in one test and 2 in the next (§17.9, §17.10), and 14 of 32 in the third (§17.11). In the others devices get no data, lose the access point every few seconds, or don't get in at all |
| RT5370 | `rt2800usb` | Not tried. 2.4 GHz only; 30 clients reported [R]; goes on after USB errors [S] |
| MT7612U | `mt76x2u` | Not tried. Both bands, best reports [R]; by its source it stops at the first USB error [S] |
| `mt7921u` | | Not tried. Reports of crashes as an access point [R]; stops at the first USB error [S] |
| `ath9k_htc` | | Not tried. 8 clients at most [S] |
| `mt7601u` | | Can't be an access point [S] |

SegAP warns of `rtl8192cu` and `mt7921u` by the driver's name, and takes one of them by itself only when there is no other (§6.4).

## 4. Architecture

```
 browser ──HTTPS :8443──► internal/web (session, allow-list, masking) ─┐
 management server ◄─WSS─ internal/mgmt (agent) ───────────────────────┤
 segapd ctl ──unix socket──────────────────────────────────────────────┤
                                                                       ▼
                    daemon.Handle ─► apply.Controller ─► apply.Engine (generic steps)
                                        │                    │ calls
              config ─► render.Render ─►│ Plan        apply.Backend
              (pure)                    │              ├─ OpenWrt: uci, fw4, netifd, ubus
                                        ▼              └─ Linux:  hostapd, dnsmasq, nft, iw, systemd
                             linux/compile (pure)
                             Plan ─► Plan.Os: hostapd conf, dnsmasq conf, nft tables
```

hostapd, dnsmasq, nftables, iproute2 and Tailscale do the work. NetworkManager keeps owning the Pi's own connections.
SegAP never edits a file that belongs to the user or to another package.

### 4.1 Code split

| Path | What | Status |
|---|---|---|
| `segapd/internal/{config,render,status}` | Model, plan, status | Shared; small additions (§5.5) |
| `segapd/internal/{apply,daemon,usb,ts,mgmt,remoteup,system}` | Engine and services | Shared, with seams (§5) |
| `segapd/internal/apply/openwrt.go` | The OpenWrt backend | Existing code, moved unchanged |
| `segapd/internal/cli` | run, ctl, render, sysinfo, stop | Moved out of `cmd/segapd/main.go` |
| `segapd/internal/linux/platform` | Neutral types: `platform.json`, `Radio` | New |
| `segapd/internal/linux/compile` | Plan to Linux files. Pure, no I/O | New |
| `segapd/internal/linux/facts` | Reads the Pi: interfaces, uplinks, radios, model, MAC | New |
| `segapd/internal/linux/api` | `net_info`, `platform_get`, `secret_get` | New |
| `segapd/internal/linux/wifi` | hostapd control socket, ports, client lists | New |
| `segapd/internal/linux/host` | NetworkManager, ufw/Docker, sysctls, country, connection guard, what to put back | New |
| `segapd/internal/linux/backend` | Joins the parts above into `apply.Backend` | New |
| `segapd/internal/linux/debup` | Upgrade by `.deb` | New |
| `segapd/internal/web` | HTTPS server, sessions, allow-list, embedded GUI | New |
| `segapd/cmd/segapd-pi` | The Pi's main program, installed as `/usr/sbin/segapd` | New |
| `server/pi-web` | The GUI's source | New |
| `package/linux`, `segapd/build-pi.sh` | `.deb`, units, installer | New |

A separate command rather than build tags: what `cmd/segapd` does not import is not linked. **Guard:** `build.sh` fails
if `go list -deps ./cmd/segapd` lists `net/http`, `internal/linux` or `internal/web`. (Today only tests import `net/http`.)

**Why not a neutral model with two printers.** It would rewrite the renderer and put the router's golden files and the
Lua edition's parity at risk. The renderer's sections are a small closed vocabulary (zone, rule, forwarding, ipset,
wifi-iface, wifi-vlan, wifi-station) that compiles directly.

## 5. Interfaces between the parts

Work package 0 commits these signatures with stubs, so that the others can build in parallel.

### 5.1 The backend (`internal/apply/backend.go`)

```go
// Backend is what differs between OpenWrt and Linux. The Engine keeps the order of steps, bridges, ports, ip rules,
// routes, table inet segap, lease sets and state files.
type Backend interface {
	Name() string // "openwrt" | "linux"

	// Facts.
	Collect(e *Engine) (*render.SysInfo, error)
	AdaptSysInfo(c *config.Config, si *render.SysInfo)            // before Render
	Compile(c *config.Config, si *render.SysInfo, p *render.Plan) // after Render: fills p.Os, adds Problems/Warnings
	RefreshUplinks(si *render.SysInfo, pinned []string) bool      // something changed. Linux: every uplink, always
	RefreshRadios(si *render.SysInfo) bool                        // Linux: also a radio that appeared or went away

	// The platform's own settings, as part of apply and rollback (Linux: platform.json; OpenWrt: nothing).
	Checkpoint(e *Engine, next json.RawMessage) error // keep the old ones, write the new ones (next may be empty)
	Restore(e *Engine) error

	// Steps of an apply, in this order.
	Before(e *Engine, prev, n *render.Plan) error
	Observe(e *Engine, n, into *render.Plan) // what the device holds, when prev is unknown
	DHCP(e *Engine, prev, n *render.Plan, rep *Report) error
	Firewall(e *Engine, prev, n *render.Plan, addrs map[string][]string, force bool, rep *Report) error
	SetAcl(e *Engine, sets []render.AclSet, addrs map[string][]string) error
	Leases(e *Engine, n *render.Plan, elems map[string][]render.Elem) error // Linux: fixed neighbour entries (§7.2)
	Wifi(e *Engine, prev, n *render.Plan, force bool, rep *Report) (reloaded map[string]bool, err error)
	After(e *Engine, n *render.Plan, rep *Report) error // Linux: other firewalls; starts the guard's window

	// Stop works from what the device holds, also after a crash and without the daemon.
	StopWifi(e *Engine) error
	StopDHCP(e *Engine) error
	StopFirewall(e *Engine) error
	StopLast(e *Engine) error // Linux: put the host's settings back

	Ensure(e *Engine, tick int) Verdict // periodic repair and the guard's answer
	Stations(e *Engine, p *render.Plan) Stations
}

// Verdict is what the backend asks of the controller. It never acts on the config itself.
type Verdict struct {
	Do      string // "" | "rollback" | "stop" | "rerender"
	Reason  string // for the log, the GUI and the server
	Guarded bool   // the guard's window is still open: a confirmed change stays reversible
}

// PortKeeper is a Backend that keeps the devices of one port apart by itself (Linux, §6.1): then the engine sets no filter.
type PortKeeper interface {
	PortAppeared(dev string) // the kernel announced an interface; beside everything else, also during an apply
}

type Stations struct {
	Clients map[string][]status.HostapdClient // by band
	Assoc   map[string]status.Assoc           // by MAC
	Up      map[string]bool                   // by band
	Channel map[string]int                    // by band
	Warnings []string                         // what the user should know now; in the status after the plan's own
}
```

- **The Linux backend lives in another package.** So `Engine` exports what a backend needs: `Run`, `Write`,
  `LeaseFile()`, `Hold(d)` (today's `quietUntil`), next to `Sys`, `Paths`, `Logf`, `Now`, `Sleep`, `Applied()`,
  `AclAddrs()`. The radio retry state moves into each backend. Package 0 proves the interface with a small fake backend **in
  another package**.
- As built in stage 1: an apply calls `Checkpoint(e, nil)` (keep the stored settings) and then, if there are new settings,
  `Checkpoint(e, next)`. `validate` takes `platform` too, which reaches the backend as `SysInfo.Platform`; settings that can't be
  used are a Problem from `Compile`. Signs of life go through `cli.App.Alive`.
- An apply writes `state.json` first and takes the mark of an unfinished one (`dirty`) away last. On Linux the mark stays until the first tick
  after the apply: a segapd that ends in between looks at the device itself.
- `Engine` stays a concrete struct (tests set its fields) and gains `OS Backend`; nil means OpenWrt.
- **One `Controller.render(cfg)`** does adapt, render, compile. It replaces the five direct calls of `render.Render`
  (`controller.go:180`, `files.go:25`, `usb.go:42, 92, 105`). No other place may call the renderer.
- **Client sets of the access policy.** On OpenWrt fw4 reads them from files at its reload. On Linux `Firewall` gets the
  addresses and loads rules and set elements in **one nft transaction**; the repair path does the same. Otherwise a reload
  would leave the sets empty until a lease changes, because the engine then believes they are filled.

```go
type Options struct {
	Backend     Backend
	TsPaths     ts.Paths                 // Storage "/var/lib" on a Pi, so nodes are in /var/lib/segap/ts; Binaries: where each program may be
	NoTethering bool                     // no GL tethering hand-over
	ForeignUsb  func(netdev string) bool // a board that is the Pi's own internet connection (§7.5)
}
func NewControllerWith(s system.System, p Paths, o Options, logf func(string, ...any)) *Controller
func (c *Controller) Pending() (id string, secondsLeft int, confirmed bool) // never the token
```

`NewController` is `NewControllerWith` with the OpenWrt defaults.

### 5.2 Apply, confirm, guard: one state

The controller owns the state; the backend only gives verdicts.

- `ApplyParams` gains `baseRev` (refused under the controller's lock if `config.json` changed) and `platform` (the new
  `platform.json`). `ConfigGetResult` gains `rev`. So config, country and radio choice change in **one** apply and go back
  together.
- `Pending` gains `Confirmed`. On a router, confirm ends it, as today. On a Pi, a confirmed change stays pending while the
  guard's window is open (§8.2): it is not rolled back by the deadline any more, but a "rollback" verdict still finds the
  previous config, platform settings **and whether SegAP was running**.
- While it is pending, another apply is refused as "still checking the connection (N s)", as config changes from the server
  already are.
- After a reboot, a confirmed change is kept; an unconfirmed one is rolled back.
- If a change that came from the server is undone, the device's config revision changes and the reason is in its status:
  the server sees both by the normal messages.

### 5.3 A changing world: uplinks, radios, conflicts

On a router the firewall zone `wan` is static and the uplink rarely changes. On a Pi the default route appears after
boot, and moves.

- **Uplinks are always followed**, also when no network is pinned: every interface with a default route, and every
  connected subnet. A netlink socket (Go's `syscall`) only wakes the check; the facts are read with `ip -j`. Fallback: every
  10 seconds. A change renders again, so `@uplinks` and `@home4` are always current.
- **A new uplink overlaps a network of SegAP.** Today a re-render with problems is only logged, and nothing changes. On a
  Pi the bridge's route would then beat the home network's. So the network is **suspended**: `SysInfo.Suspended` (group id
  to reason) makes the renderer treat it as switched off, keeping its number. The others go on. Status, GUI and server show
  why. It returns when the overlap ends.
- **Radios.** An adapter that appears late, is unplugged or comes back causes a new render. A start that failed is tried again
  after 30 seconds, doubling to 10 minutes. On a router both stay as they are.
- **Boot.** SegAP waits up to 30 seconds for a default route, then starts without one.

### 5.4 The compiled plan and the pure parts

```go
// internal/render/types.go: new field Plan.Os, omitted on routers; Bridge gains ProxyArp (omitted when false)
type OsPlan struct {
	Radios []OsRadio `json:"radios"`
	Files  []OsFile  `json:"files"` // hostapd and dnsmasq files; written 0600
	Fw     string    `json:"fw"`    // nft text: table inet sgfw (and bridge sgbr in flat mode)
}
type OsRadio struct {
	Band    string `json:"band"`
	Netdev  string `json:"netdev"`  // wlan1: the radio's own interface
	Ifname  string `json:"ifname"`  // segap-5g: SegAP's access point
	Mode    string `json:"mode"`    // "vlan" | "single" | "flat" (later)
	Channel int    `json:"channel"`
}
type OsFile struct{ Path, Text, Unit string } // Unit: the systemd unit that reads it

// internal/linux/platform: used by facts, compile, wifi, host and web
type Settings struct { // /etc/segap/platform.json
	Country string            `json:"country"`
	Radios  map[string]string `json:"radios"` // band -> the radio's permanent MAC; missing: the default (§6.4)
}
type Radio struct {
	Netdev, Phy, Driver, PermMAC, Bus string
	Bands       map[string][]int // band -> channels an access point may use now
	ApVlan      bool
	ClientLimit int              // 0: not known
	TwoChannels bool             // iw phy: a combination with 2 channels
	InUse       string           // "" | the Pi's own connection or saved profile that uses it (§6.4)
}

// internal/linux/compile
type Options struct {
	Platform platform.Settings
	Radios   []platform.Radio
	GuiPort  int
}
func Adapt(c *config.Config, si *render.SysInfo, o Options)
func Compile(c *config.Config, si *render.SysInfo, p *render.Plan, o Options)

// internal/linux/facts
func Collect(s system.System) (*render.SysInfo, error)
func Radios(s system.System) ([]platform.Radio, error)
func Uplinks(s system.System) ([]render.Iface, error)
func Device(s system.System) mgmt.Device
func DeviceMAC(s system.System) string

// internal/linux/wifi
func (m *Manager) Start(r render.OsRadio) error
func (m *Manager) Stop(ifname string) error
func (m *Manager) ReloadPasswords(ifname string) error
func (m *Manager) Stations(ifname string) ([]status.HostapdClient, error)

// internal/linux/host
func Snapshot(s system.System) (*Saved, error) // before the first change; /run/segap/host.json
func (h *Saved) Restore(s system.System) error
func Coexist(s system.System, devs []string) (warnings []string, err error)
func HoldRadio(s system.System, permMAC string, hold bool) error
func SetCountry(s system.System, cc string) error
func (g *Guard) Open(before Routes, d time.Duration)
func (g *Guard) Check() (ok bool, reason string)
```

Because `Os` is part of the plan, the state file, "what changed" and rollback work as they do today. The golden inputs are
`config.json`, `sysinfo.json`, `platform.json` and `radios.json`.

### 5.5 Daemon, agent, shared types

- `daemon.Daemon.Extra func(method string, p json.RawMessage) (res any, ok bool, err error)`: asked before the release
  and `.ipk` handlers.
- `mgmt.RouterHost.Platform`: hooks `Device`, `SystemLog(n)`, `IsUplink`, `DiskPath`, `BlobDir`. `Agent.Caps` replaces
  the package variable.
- `remoteup.Options` gains `TagPrefix`, `Edition`, `Files(version) []File` and the existing `Launch` hook.
- `system.Real.Private []string`: path prefixes written 0600 (adds `/run/segap/`).
- `internal/cli.App{Version, Paths, NewController, StartService, Extra, Web}`. `cmd/segapd-pi` adds `webui setup-code`,
  `webui fingerprint`, `passwd`, `root-helper`, `upgrade`, `unit-stop` and `unit-teardown`. It reads the web page's port once and gives the same
  number to the page and to the firewall; the guard takes the port segapd really listens on.
- **Config:** `Group.uplinkLan *bool`, "may reach the private networks behind the uplink". Absent means *yes* on
  every platform (the owner's decision; today's behaviour on OpenWrt, no golden changes). The editors write `false` to close
  a network. **A closed network never opens by accident:** when a new config lacks the key for a network (same id) that was
  closed, for example because an older server dropped it, the Pi keeps it closed and says so. Only an explicit `true` opens it.
- **Status:** `platform`, `pending {id, secondsLeft, confirmed}`, `suspended`, and per radio `mode`, `segmented`, `clientLimit`.
- **Wording:** `config.DeviceWord` ("router" by default) replaces the literal word in messages the user sees.

New methods on a Pi, all read only: `net_info` (host name, uplinks, own subnets), `platform_get` (`platform.json`, radios,
countries, warnings), `secret_get` (`kind: "network"`, `id`: one Wi-Fi password, for Show and the QR code).

### 5.6 Files

`/etc/segap`, `/var/lib/segap` and `/run/segap` belong to `segapduser`, which segapd runs as; the files with "root" are the root
helper's (`PI-USERS-DESIGN.md` 14).

| Path | Mode | What |
|---|---|---|
| `/etc/segap/config.json`, `config.prev.json`, `pending.json`, `stopped` | 0600 | As on the router |
| `/etc/segap/platform.json`, `platform.prev.json` | 0600 | Country, radios by permanent MAC. Not in the config, so a config set or the server cannot change it |
| `/etc/segap/webui.json` | 0600 | Port, if it isn't 8443. No password: that is the Linux account's (§11) |
| `/etc/segap/webui-setup.json` | 0600 | The setup code: only its hash, with its tries and its time since boot |
| `/etc/segap/tls/webui.pem` | 0600 | The GUI's certificate and key, in one file, so that a power cut can't part them |
| `/etc/segap/rc32.json` | 0600 | Board logins, as today |
| `/etc/NetworkManager/conf.d/90-segap-radio.conf` | 0644, root | The radios given to SegAP, by permanent MAC (§6.4). Removed on stop |
| `/etc/udev/rules.d/90-segap-boards.rules` | 0644, root | The boards given to SegAP. Removed on stop |
| `/var/lib/segap/ts/<id>/`, `/var/lib/segap/tailscale/` | 0700 | Tailscale logins; the downloaded program |
| `/var/lib/segap/blobs/` | 0700 | Firmware pieces from the server |
| `/var/lib/segap/segapd.log`, `segapd.log.1` | 0600 | A copy of segapd's log (`linux/keptlog`), only where the journal is in memory, as on Raspberry Pi OS: at most 128 KB each. Written when segapd ends, at once after a problem, else at most every 5 minutes. The page shows it as "before the last restart" |
| `/var/lib/segap-root/upgrade/` | 0700, root | Upgrade: plan, script, download, log and result |
| `/var/cache/segap-root/*.deb` | root | The running version's package, for going back |
| `/etc/segap-root/` | 0755, root | The USB port's settings: `usbport.json`, `usbport.prev.json`, `usbport-id.json` |
| `/run/segap-root/` | 0755, root | The root helper's socket, `usbport/` (the port's state), `networkd.conf`, `networkd.reload`, `adapters.json` (drivers that are off for a moment) |
| `/run/segap/` | 0700 | Everything else: state, `wifi/` (hostapd's config, password, VLAN and block lists), `hostapd/` sockets, dnsmasq files, `dhcp.leases`, nft files (`segap.nft`, `sgfw.nft`), `host.json`, `routes.json` (the guard's), `webui-sessions.json` |
| `/run/segap/dirty` | 0600 | An apply or stop is going on, or was cut off. Goes with the first tick after an apply |
| `/run/segap/started-<ifname>` | 0600 | What hostapd was started with: shows a crash between writing its files and its start |
| `/run/segap/country` | 0600 | The country from before the last change, while that can be undone |
| `/run/segap/nft-changed`, `nft-watch.pid` | 0600 | The mark and the process of the nft monitor (§8.3) |
| `/run/segap/segapd.sock` | 0600 | Local API. The loopback HTTP port 7380 is off on a Pi |

Nothing in `/tmp`: it is writable by every user, and on Trixie it is RAM [S].

### 5.7 Names, tables, priorities

| Thing | Name or number |
|---|---|
| Network bridge | `br-sg-<id>` (unchanged) |
| Access point | `segap-2g`, `segap-5g`: added next to the radio's own `wlanN` |
| Port per network | `segap-2g-v<N>`, made by hostapd (vlan). In single mode the access point itself is the port |
| Tailscale link and namespace | `sg<N>`, `sgts-<id>` (unchanged) |
| Routing tables | 60001-60250, 61000-61003, 61101-61108 (unchanged) |
| ip rules | 891-978 (unchanged). New on Linux: **981-988** `iif br-sg-<id> lookup main`, **991-998** `iif sg<N> lookup main` (§7.6) |
| nft `table inet segap` | Unchanged: input and forward at -5, MSS at mangle |
| nft `table inet sgfw` | New: prerouting `dstnat - 5`, input and forward `filter - 4`, postrouting `srcnat - 5` |
| nft `table netdev sgap` | New: egress, priority 0, one chain per port whose devices are kept apart (§6.1). Package `wifi` alone sets it. All other rules, also those for HaLow boards and the USB port, are in `inet` tables: they never meet. A router's filter is at `tc` or in `table netdev segap`, and is never set here |
| Packet mark | `0x01000000`: "sgfw has accepted this". Outside Tailscale's `0xff0000` |
| iptables chains | `SEGAP-IN`, `SEGAP-FWD` in table filter, only when needed (§7.3) |
| systemd units | `segap.service`, `segap-hostapd@<band>.service`, `segap-dnsmasq@dhcp.service`, `segap-dnsmasq@dns.service` |
| Ports | 8443 GUI (TCP); 10053 SegAP's DNS, reachable only through the redirect from 53 |

The firewall table is called `sgfw`, not `segap_fw`: `EnsureNft` and `Stop` search `nft list tables` for the text
"inet segap", and a second name containing it would hide a missing main table.

## 6. How networks are separated

The renderer already plans a port `segap-<band>-v<N>` per network and attaches it to `br-sg-<id>`. Only the maker of
that port differs, so subnets, DHCP, rules, uplinks and Tailscale are the same in every mode.

### 6.1 USB adapter: vlan mode

hostapd with `wpa_psk_file`, `vlan_file` and `dynamic_vlan=2`, as on the router. Every network has a broadcast key of its
own.

**A trap found while writing this.** On OpenWrt segapd attaches the VLAN ports to the bridges itself. On Debian hostapd
does it first: with `CONFIG_FULL_DYNAMIC_VLAN` (on in Debian 13 [S]) and only two columns in the VLAN file, hostapd 2.10
creates its own bridge `brvlan<N>` and puts the port there [S: src/ap/vlan_full.c]. So the file must name our bridge in
the third column, which the parser accepts [S: hostapd/config_file.c]:

```
1 segap-5g-v1 br-sg-g1
2 segap-5g-v2 br-sg-g2
```

hostapd leaves a bridge alone that existed before it [S], and the engine creates the bridges first. segapd still sets
isolation on the port, on an event of hostapd's and in the 5-second check, and switches its IPv6 off: a port that hostapd put into the
right bridge can look finished and still have an IPv6 address. **Hairpin stays off, always** (measured, §17.2; the renderer says so for routers
too): mac80211 forwards between the devices of one network by itself, so hairpin only doubles every broadcast.

**`ap_isolate=1` is not enough here** (measured, §17.2). mac80211 keeps the flag on the access point, not on its AP/VLAN
interfaces, and forwards frames between two devices of one VLAN itself, past the bridge [S: net/mac80211 rx.c, cfg.c]. The plan says which
ports need a filter against that: `render.Port.DropLocal`, for every network whose devices must not see each other (`Isolated` is only the
bridge's part). Each gets, in `table netdev sgap`, a chain
`type filter hook egress device "segap-5g-v1" priority 0` with `meta protocol 0x0001 drop`: only frames forwarded that way carry this
protocol number.

**One rule, two ways to keep it.** The routers have the same filter since 0.9.4 (`apply/portfilter.go`). The rule and its text are shared
(`DropLocal`, `apply.NftDropChain`); who looks after it is not, because the two can't promise the same:

| | Router (engine) | Linux (package `wifi`, `apply.PortKeeper`) |
|---|---|---|
| How | `tc` first, since kernels before 5.16 have no nft egress; else nft | nft alone: every supported kernel has it |
| When | hostapd belongs to the router: as soon as the port appears | before hostapd starts, where the kernel takes it |
| If it can't be set | the network runs, the status warns | the access point doesn't run, the status says why |

On Linux the engine sets no filter, takes none off and has nothing to warn about, so nothing is there twice. The chain survives a restart of
segapd beside running access points (`Adopt` reads it back), and goes after the ports in a stop, in any process.

**Load it before hostapd starts.** On kernel 6.18.71 with nft 1.1.3 the rule was accepted before the port existed and went on working
when hostapd made the ports anew (§17.5; the same on the Pi's 6.18.65, also after `kill -9` and a reload of the driver), so there is no open
moment. One chain per port with its exact name: nft accepts a wildcard such as `sgv-*`, but it matches nothing. A kernel that refuses a rule for
a missing device loses it with the port as well. There segapd sets it when the kernel announces the port (`system.WatchLinks`; within 0.1
seconds, §17.6), also when somebody else starts hostapd again. hostapd makes its ports before it says ENABLED, and a network
counts as up only once the rule was read back. It is read again in the 5-second check.

**A copied MAC.** A device that takes another one's MAC and joins with the password of *another* network got none of its traffic, but the
real device was offline as long as the copy stayed. With the password of the *same* network it took over address and traffic. Firewall rules
cannot stop this. SegAP warns about a MAC that changes its network 4 times within 10 minutes; the documentation names the limit. The counts are in memory only.

**A start that goes badly** (`wifi/trial.go`). With some adapters devices connect and get no data until the access point is started again (§17.8). hostapd
shows them as connected, and the counters that would tell are false: `rtlwifi` reports every frame that went out over USB as acknowledged [S: rtlwifi/usb.c
`_usb_tx_post`], so mac80211's "inactive time" stays small and hostapd's poll is "answered" (seen on the Pi in the bad state). `tx failed` is always 0.
What is true: the frames and bytes *received*, and an answer that only the device can give. So each start is on trial:

- segapd asks every device for its address by ARP, each 3 seconds, and watches ARP and DHCP on the ports (a packet socket with a filter). **The first
  device that still answers 20 seconds after it joined ends the trial for good.** From then on nothing is asked, watched or concluded: a device
  that sleeps, leaves or breaks is no reason to start anything.
- Until then the access point is started again when a device (a) was sent an address by DHCP three times over 10 seconds without taking it, (b) got its
  address, is heard, and answered none of 6 questions in 18 seconds, (c) has a lease and nothing at all was heard of it for 45 seconds and 12 questions,
  (d) the same for 90 seconds and 25 questions after it had answered at first, or (e) connected for the first time, so that no address is known to ask for, and
  was silent for 45 seconds, also spread over several visits.
- **Silence says little.** A sensor that joins, sends its value and switches its radio off looks like (c) or (d), and hostapd lists it for five minutes more. So
  (c), (d) and (e) count with `rtl8192cu`. With other drivers (d) never counts, and (c) and (e) take two such devices. The cure of a deaf radio (§17.2)
  covers those drivers, because they tell the truth about acknowledgements, or it doesn't rely on them (`rtw88`, below).
- Doesn't count: a signal below -70 dBm, a device that was there before the trial (segapd was started again), one that isn't authorized (a wrong password), one
  that has joined SegAP's other access point since (phones change the band without a goodbye, and hostapd lists them for minutes), one that asks by DHCP
  and gets no offer, and everybody while any device answers. When a network gets another subnet during the trial, its devices are judged anew.
- Three starts come at once, the third with the driver loaded anew; then pauses of 5, 10, 20 minutes up to 2 hours, which hold across a restart of segapd. The
  status says that devices get no data, that starting again didn't help, and when it is tried next.
- **A half-bad start** (`wifi/lost.go`, new in version 0.9.5-1). A device gets data for two seconds, no longer hears the access point, leaves, and joins again
  after 3 to 33 seconds, without an end. Each visit begins with good answers, so the rules above see nothing. What tells it is how the visits end. A visit counts as lost when it was
  shorter than 20 seconds and
  - with `rtl8192cu` only: the device gave "I hear nothing of you any more" as the reason of its goodbye (number 4, what Linux sends when it misses the beacons), and was back
    within 35 seconds. Somebody who leaves gives another reason (3 or 8). hostapd tells the reason only to who asks for its messages for the search for faults (`LEVEL 2` after `ATTACH`), or
  - the device had left the last question unanswered, said goodbye at least 0.6 s after it, and was back within 6 seconds (a device that comes back is asked every second), or
  - hostapd hadn't noticed that it was gone, and it joins again within 7 seconds after it was last heard.

  The first rule is from the recorded behaviour of the real adapter, where the other two had noticed none of four such starts (§17.10). **With it all of five were noticed there, after 27 to 67 seconds; starting
  again made one of them good (§17.11).** After five lost visits of one device within 2 minutes an access point with `rtl8192cu` is started again, within the same limits (three at once, then pauses). With
  any other driver the status names the device and says what to do, and nothing is started again: there the device itself is the likelier cause.
- Not counted as lost, each for a reason: a phone at the edge of reach (a signal below -70 dBm empties its count), or one that stays away longer; a sensor that wakes up every few seconds or
  minutes and says goodbye (it answers until then), or sleeps for more than 7 seconds without one; a wrong password and a blocked device (they never get in); one that changed the band
  or its network within the 2 minutes. And nothing is said or done while another device stays for 20 seconds, or has just answered: then the access point holds its devices.
  (The answer of a device whose own last visit was cut short doesn't count for that: in a half-bad start every device answers at first.)
- **A start that nobody gets into any more** (`wifi/shut.go`, new in version 0.9.5-1, `rtl8192cu` only). After a start that SegAP ended itself, a device that had been connected in it begins the
  password exchange three times, at least 8 seconds apart, and it never comes to its end. Then the access point is started again, within the same limits. It doesn't count when anybody has got in since
  (so nobody is thrown out by it), when the passwords are others now, when hostapd says that the device used another password, or when its signal is weak.
  **With the real adapter it has noticed none of four such starts:** the device made two attempts or none within three minutes, as it waits longer after each failure (§17.11). In the virtual machine, where a device
  tries more often, it works.
- In the virtual machine, with the frames stopped at the device: started again 16 to 18 seconds after a device joined whose DHCP answers were lost, and
  after 53 seconds when nothing got through either way.
- **What it can't tell apart:** a device that is switched off without a goodbye for less than 7 seconds, over and over, and is the only one. With `rtl8192cu` that costs
  three restarts, then one after each pause. The same with `rtl8192cu` for a device that hears the access point badly by its own fault, while SegAP hears it well.
- **Somebody outside without the password** can send goodbyes in a device's name, as on every Wi-Fi with WPA2, and so throw it out. With `rtl8192cu`, as long as no device has stayed, SegAP takes that for a
  half-bad start: three new starts, then one after each pause. Once he lets a device stay for 20 seconds that is over (test 14). Of who tries wrong passwords nothing is kept, from however many MACs (`TestStrangersAtTheDoor`).
- **What it can't see:** a start in which no device gets through the password exchange, when nobody was connected before: that looks like a wrong password. A start in which devices don't even
  begin the exchange, or give up after two attempts (all seen on the Pi: §17.9 to §17.11): that looks as if they had gone away. An access point that nobody hears, as the RTL8812CU sometimes is (§17.11): that looks as if nobody were there. A radio that stops moving data after the trial (that is the cure of a deaf radio, §17.2, which is blind with `rtl8192cu` for the reason
  above), and a single silent device on another driver, until that cure acts.

`rtw88` reports data frames as acknowledged too, without knowing it [S: rtw88/usb.c, "always ACK for others"], but waits for the chip's report on hostapd's
polls. The cure of a deaf radio therefore goes by received bytes and poll answers there, not by the inactive time.

**A removed password** needs no restart: write the file, then `RELOAD_WPA_PSK`. hostapd 2.10 disconnects exactly the devices whose
password is gone; the others stay (measured on both kinds of chip).

**A blocked device** needs none either. hostapd's settings always name the block list (`deny_mac_file`), also an empty one. After a change segapd says
`DENY_ACL CLEAR` and `SET deny_mac_file <file>`: hostapd 2.10 adds a file to the list it has, and disconnects the devices on it. If hostapd refuses, the access
point starts again, as it does once when it was started by a version without that line.

### 6.2 Built-in chip: single mode

One plain access point with one network's password, attached to that network's bridge. A config with more than one enabled
network is refused on this radio: "The built-in Wi-Fi can run one network. Use a USB Wi-Fi adapter for more, or switch the
others off." `ap_isolate` follows "devices see each other"; kernel 6.18 hands it to the driver [S], but whether the chip's
firmware obeys is open (U1). RaspAP's documentation says isolation does not work with the 43455 chip [R]; it gives no
date or kernel.

### 6.3 Built-in chip, several networks: flat mode (package N; U1, U3 and U4 passed on a Zero 2 W, see §17)

The driver refuses AP/VLAN interfaces [S: brcmfmac cfg80211.c]. Instead:

1. hostapd runs one plain access point. Each line of its PSK file is `keyid=<id> 00:00:00:00:00:00 <password>`.
2. segapd creates one macvlan per network in **source mode** on the access point and puts it into `br-sg-<id>`. The
   kernel copies a frame to a macvlan only when the sender's MAC is on that macvlan's list, and macvlan does not set the
   flag that forbids bridging [S: macvlan.c].
3. segapd registers a device's MAC on its network's macvlan, and on no other, by the password it used.

**When is a device registered?** Trusting hostapd's keyid as it comes is wrong in two ways:

- During a handshake hostapd copies the *first* password of its list into the station's key before the device has proved
  anything, and the `STA` query names that password's keyid. The list is built backwards, so "first" is the file's last
  line [S: hostapd 2.10 `wpa_auth.c` INITPSK, `config_file.c`, `sta_info.c`]. So **the last line of the file is a random
  decoy key without a keyid**, and a station counts only when it is `[AUTHORIZED]` *and* has a keyid. No keyid: registered
  nowhere.
- A device that associates again with another password without leaving stays authorized, and hostapd sends **no**
  `AP-STA-CONNECTED` [S: `ap_sta_set_authorized` returns early]. So segapd also acts on `EAPOL-4WAY-HS-COMPLETED <mac>` [S],
  asks `STA`, and moves the device. A move also clears its neighbour entry and connections on the old network.
- Every 5 seconds, and first of all after a segapd restart, the lists are compared with hostapd's own.
- **The guard is required, not an extra** (§17.1): on every "new station" event of the kernel the MAC is taken off all lists until its password is
  proven, and each port drops frames to MACs that are not on its list. Without both, a device with a copied MAC read frames of the real one.
- When a password is removed or changed, `RELOAD_WPA_PSK` makes hostapd 2.10 disconnect its devices itself. segapd only has to move or
  disconnect a device when the *same* password now belongs to another network: hostapd does nothing then.
- After a crash of hostapd the access point interface stays for about 2 seconds with old stations and old lists. Clear the lists before the next start.

**If segapd is away, nobody moves devices.** The registration goroutine feeds a systemd watchdog (30 seconds). A crash means a
restart after 5 seconds; five failures in 2 minutes stop the access points (§8.5). In that window a device could keep a
network whose password it used before; the documentation says so. A process of its own for this was considered and left out: more
parts for a window of seconds.

**Rules for this mode**

- Never `nodst` (it takes the frames away from hostapd's socket [S]); never `wpa_passphrase` or `wpa_psk` in the config.
- `ap_isolate=1` always. **Start with only the decoy key loaded**, set and read back the firmware variable, then load the
  real passwords with `RELOAD_WPA_PSK`. Read it back every 5 seconds; stop the access point if it is not 1. A readback
  proves the setting, not the effect.
- Refused when hostapd is 2.11 or newer *and* the driver offers the handshake in firmware (`4WAY_HANDSHAKE_AP_PSK`): hostapd
  then does not start its own handshake for a new station [S: 2.11 hostapd.c]. Debian 13 has 2.10 [S].
- The access point interface has no address and IPv6 off, and nft drops its traffic at prerouting, priority raw: it still
  receives a copy of every frame. `table bridge sgbr` drops everything on flat ports that is not IPv4 or ARP.
- **Devices see each other:** `Compile` sets hairpin off and ports isolated for **every** port of a network that has a flat
  port, also a vlan port on another radio, and `ProxyArp` on its bridge (`proxy_arp_pvlan` only). The Pi then routes between
  the devices. Hairpin would send one network's broadcasts over the air to every network.
- A device can join during an apply, but its traffic starts when the apply ends, as on the router: the (MAC . IP) sets are
  filled under the controller's lock.

**What stays weaker: one shared broadcast key.** A device can put unicast IP packets into broadcast frames and send them
straight to a device of another network. The Pi never sees them. A published test found that macOS, iOS and Android answer such
packets, that Linux has a setting that drops the IPv4 ones, and that a device whose access was revoked can go on until the key
is renewed [S: "AirSnitch", NDSS 2026]. So:

- `disable_dgaf=1` gives each device a random broadcast key of its own; Debian's hostapd has it built in (`CONFIG_HS20` [S]).
  The devices then receive no broadcasts at all. Package 1 tries it with fixed neighbour entries (§7.2). Open: devices that ask
  for their DHCP answer as a broadcast.
- Without it: `wpa_strict_rekey=1` and `wpa_group_rekey=600`, and the GUI says plainly that this mode is **not for guests you
  don't trust**.

There is no second method in reserve. If macvlan fails on the real driver, the built-in chip keeps one network.

### 6.4 Which radio, and who owns it

`platform.json` maps a band to a radio by its **permanent MAC**, because `wlan1` and `wlan2` can swap at boot. The start of the access point goes
by it as well: if the planned name is another radio by then, SegAP looks for the right one, and refuses when that one isn't there or is in use.

- **Default:** a radio with AP/VLAN on USB. The built-in chip is used only when the user picks it.
- **A weak driver** (`facts.weakDrivers`: `rtl8192cu`, §17.8; `mt7921u`) is a fact of the radio (`Radio.Weak`). The page says it where the radio is
  chosen, the answer to a change and the status name it while it is used, and SegAP takes such a radio by itself only when there is no other for the band; plugging in a better one moves the network there.
- **One rule for "in use":** a radio is the Pi's own if it is associated now, or if a saved Wi-Fi profile with autoconnect is
  bound to it. A profile bound to no interface counts for the radio it is active on, else for the built-in chip. The default
  route plays no part. Picking such a radio asks once: "The Pi's own Wi-Fi (*name*) will be off while SegAP runs." It is refused
  while it is the only way to the internet.
- With exactly one radio, and that one on USB, an unbound profile counts for it. The user then picks the radio by hand once. When
  NetworkManager doesn't answer, a radio is "in use: unknown", never free.
- **A radio given to SegAP is taken from NetworkManager for good,** not only at run time: segapd writes `90-segap-radio.conf`
  (`match-device=<SegAP's interface names>,mac:<permanent MAC>`, `managed=0` [S: NetworkManager.conf(5)]) and reloads NetworkManager's configuration.
  Without the file, NetworkManager could join the home Wi-Fi through the *adapter* at the next boot, before SegAP starts. The
  radio's own `wlanN` is not changed otherwise. Stop removes the file. The file also notes the radio's `accept_ra` and
  `addr_gen_mode` from before, and stop puts them back: NetworkManager sets both when it first sees a radio, but not on one
  that it gets later, as after a restart of the Pi with SegAP on the radio (seen with 1.52).
- **Way back:** if SegAP holds a radio that has a saved profile and no other uplink works for 60 seconds, the access point
  stops, the radio goes back to NetworkManager, and the GUI says so. This is the case "set up on a cable, cable removed later".
- **Both bands wanted, one radio** (common in a config set made for routers): 2.4 GHz if the radio has it, else 5 GHz, with a
  warning that names the other band. Losing 5 GHz costs speed; losing 2.4 GHz costs devices.

### 6.5 Country

The country is set for the whole Pi, so it also decides whether the Pi's own Wi-Fi may stay on its channel.
`do_wifi_country` rewrites the kernel command line for good [S: raspi-config], hostapd's `country_code` changes it as well,
and the kernel drops links on forbidden channels **60 seconds later** [S: net/wireless/reg.c].

- The GUI preselects the country already set on the Pi. If it is the same, nothing is written.
- If it differs and the Pi's own Wi-Fi is connected: check that its channel is allowed in the new country; if not, refuse.
- The old value is part of the checkpoint, so rollback restores it. The guard's window is 150 seconds after a change.
- **A blocked radio (rfkill):** SegAP switches on only the radio it was given, after NetworkManager has let go of it, and off again on release if
  it was off before.
- Which channels and widths another country allows comes from `regulatory.db`, before that country is set. The driver may allow less, so the
  radios are read again afterwards.
- Without a country SegAP does not start; status and server show "Set the Wi-Fi country in the Pi's web page".

## 7. DHCP, DNS, firewall and the neighbours

### 7.1 DHCP and DNS

SegAP runs its **own dnsmasq** from the package `dnsmasq-base`, which has no system service [S], as **two processes**:

- **dhcp** (`port=0`): names every bridge, `bind-dynamic`, `dhcp-authoritative` (leases are in RAM; after a reboot devices
  must get their address back at once), and never reads `/etc/dnsmasq.conf`. DHCP option 6 is always written, with the
  gateway when the network has no DNS set.
- **dns** on port 10053: only forwards. It does not know the leases, so a guest cannot look up the device names of other
  networks, or register a name that others resolve. The GUI takes names from the lease file.

`sgfw` redirects port 53 of each network's gateway to 10053. This works next to Pi-hole or AdGuard, which usually hold
port 53 on all addresses, and the redirect runs before Docker's.

Upstream is the Pi's own `/etc/resolv.conf`: a network that uses the gateway as DNS gets Pi-hole's filtering. A network with
public DNS servers asks them directly. `bogus-priv` and `stop-dns-rebind` are on unless some network may reach the home
network or the tailnet; dnsmasq then has to pass private addresses, 100.64.0.0/10 included [S]. In that case names of the home
network can be *looked up* from every network that uses the Pi's DNS, but not reached. The switch's help text says so.

A program holding UDP port 67 on all addresses without address sharing stops the apply, with the program's name.

### 7.2 Firewall

`compile` turns the plan's zone, rule, forwarding and ipset sections into `table inet sgfw`. **An option it does not know
is an error,** so a rule added to the renderer later cannot be lost silently.

```
table inet sgfw {
	set uplinks { type ifname; elements = { "wlan0" } }
	set home4   { type ipv4_addr; flags interval; auto-merge
	              elements = { 10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 198.18.0.0/15 } }
	                         # plus every connected subnet of every uplink
	chain ok { meta mark set meta mark | 0x01000000 accept }
	chain dns {
		type nat hook prerouting priority dstnat - 5; policy accept;
		iifname "br-sg-g1" ip daddr 192.168.10.1 meta l4proto { tcp, udp } th dport 53 redirect to :10053
	}
	chain input {
		type filter hook input priority filter - 4; policy accept;
		iifname "br-sg-g1" jump in_sg_g1
	}
	chain in_sg_g1 {
		ct state established,related goto ok
		# access policy rules, then:
		udp dport 67 goto ok
		ct original ip daddr 192.168.10.1 meta l4proto { tcp, udp } ct original proto-dst 53 goto ok
		ip daddr 192.168.10.1 icmp type echo-request goto ok
		meta l4proto tcp reject with tcp reset
		reject
	}
	chain forward {
		type filter hook forward priority filter - 4; policy accept;
		iifname "br-sg-g1" jump fw_sg_g1
		oifname "br-sg*" jump to_segap
		# only if SegAP switched ip_forward on: nothing else is forwarded (see below)
	}
	chain fw_sg_g1 {
		ct state established,related goto ok
		# access policy rules, then:
		iifname "br-sg-g1" oifname "br-sg-g1" goto ok     # only when its devices see each other
		oifname "br-sg-g2" goto ok                        # can reach
		oifname @uplinks ip daddr @home4 reject           # only when uplinkLan is false
		oifname @uplinks goto ok
		reject
	}
	chain to_segap { ct state established,related goto ok; reject }
	chain post {
		type nat hook postrouting priority srcnat - 5; policy accept;
		ip saddr 192.168.10.0/24 oifname @uplinks masquerade
	}
}
```

- Input rules match the **original** port, because the DNS redirect has already changed it. Port 10053 itself is
  therefore not reachable.
- **Also dropped: everything that comes in directly on `segap-*`**, not through a bridge. Without SegAP's rules a Wi-Fi client reached the board's
  SSH on *all* its addresses, Tailscale's included (measured, §17.5).
- **`sgfw` is loaded before the first access point starts.** If loading fails, none starts.
- **Routing goes on only after `sgfw` is loaded, and off before it is deleted.** If it can't be switched off, the table stays and the stop says so.
- **A pinned network's routes and rules are set before the first access point starts,** and looked at every 10 seconds: the kernel drops the route
  together with the uplink's address.
- It judges only traffic that enters or leaves a SegAP interface. SSH and the Pi's own services are not affected. A device
  in a network reaches nothing on the Pi except DHCP, DNS and ping, whichever of the Pi's addresses it tries.
- The rule "bridge to itself" is needed on every Pi with Docker: Docker can switch on bridge filtering, and bridged frames
  then pass this chain [A].
- **`ip_forward`.** Switching it on makes a Pi forward between *all* its interfaces, for example from the home LAN into a
  VPN. OpenWrt's firewall rejects that by default, a plain Pi does not. So if SegAP switched it on, `sgfw` drops forwarding
  where neither side is SegAP's, except for `docker*`, `br-*`, `virbr*` and `tailscale*`. The rule is not used when the Pi's own
  sysctl files ask for forwarding.
- **Tightened rules end old connections.** `established` comes first in every chain, so for each network whose chain or
  client sets changed, an apply deletes the connections of its subnet with `conntrack`.
- **Neighbour entries.** Each lease and fixed IP becomes a permanent neighbour entry on the network's bridge. A device cannot
  then take another device's incoming traffic with false ARP answers to the Pi.

### 7.3 Neighbours

| Program | What SegAP does |
|---|---|
| **NetworkManager** | Ships `/usr/lib/NetworkManager/conf.d/50-segap.conf`: a `[device-segap]` section with `match-device=interface-name:br-sg*,interface-name:segap-*,interface-name:sg*` and `managed=0`. (`sg1`, `sg2`...: the links to the Tailscale nodes. Without them NetworkManager took such a link for a cable, asked for an address there and set routes.) netplan, which Raspberry Pi OS uses, has a file in `/run` that manages every Wi-Fi and cable and wins over this one [seen on the test Pi]. So the file for the held radio in `/etc` names SegAP's interfaces too. `postinst` runs `nmcli general reload conf`; segapd checks that the interface is unmanaged before hostapd starts. Never touches a connection profile |
| **systemd-networkd** (Armbian, netplan) | Supported in place of NetworkManager; `PI-NETWORKD.md` has all of it. Before its first interface segapd writes files of its own, in front of netplan's: networkd keeps off SegAP's interfaces, radios and boards, and doesn't delete its `ip rule` entries. The first time that takes one restart of networkd, which costs no connection; where it would, SegAP doesn't start and says why. A HaLow board that nobody uses becomes the last way to the internet. With NetworkManager only a file for udev is written (`03-segap.link`: an access point keeps its name) |
| **ufw, Docker** | An accept in our table cannot undo a later drop [S]. When iptables' INPUT or FORWARD policy is DROP, or ufw is active, segapd inserts jumps to `SEGAP-IN` and `SEGAP-FWD` at the top. They accept **only packets with sgfw's mark**, so without `sgfw` they accept nothing. Checked every 10 seconds. No file or policy of theirs is changed |
| **Something on port 53** (Pi-hole, AdGuard, Docker) | Works side by side (§7.1). Its DHCP server must be off, or limited to its own interface |
| **ModemManager** | A udev rule tells it to ignore HaLow boards |
| **firewalld, NetworkManager and systemd-networkd both active, a radio that a `wpa_supplicant` unit of the device's own uses (without NetworkManager), RaspAP, a NetworkManager hotspot, an active `hostapd.service` or `hostapd@<interface>.service`, the user's own nftables chain with a drop policy** | Detected. The installer or the apply stops and says which one |

### 7.4 The home network

A Pi's uplink usually *is* the home network. "Internet" would then also open every device at home. So on a Pi a network
with internet reaches the home network by default (the owner's decision, 2026-12-28), and the switch "May reach the home
network" closes it per network: then it does **not** reach private addresses or the uplink's own subnets. The GUI recommends
closing it for guests, in the editor and when a network is created. Open or closed, no SegAP network reaches the Pi's own GUI
or SSH on any of its addresses. A DNS server that the network's own settings name stays reachable on port 53. The home router's *public* address also
stays reachable; the documentation says so.

### 7.5 HaLow boards

Today the renderer cuts off **every** board on USB that no link uses: input dropped, forwarding dropped. That is right on
a router. On a Pi it would cut the internet of someone who already uses a board as the Pi's connection, at the first apply.

- A board that carries an active NetworkManager connection or a default route that is not SegAP's is **foreign**: it is left
  out of the board list the renderer gets, and treated as a normal uplink. A golden case covers it.
- While NetworkManager doesn't answer, a board that has a default route or addresses that aren't SegAP's counts as foreign.
- Raspberry Pi OS has one wired profile that is bound to no adapter. Seen on the test Pi: after a USB re-plug the board took
  it and became the default route, and the real network cable got none (§17). So a board that holds only such an unbound
  profile, while another wired adapter exists, is not foreign, and the GUI offers to keep it out of NetworkManager.
- The first plan of a start is made before the USB loop has looked, which it does up to 2 seconds after the start is done (and a start
  waits for the access points). No link works before that in any case. The plan counts every board that is plugged in as one without
  a link, so all of them are closed until the loop knows better. (Before, a segapd that took over from a crashed one took the rules away for about
  3 seconds, and a board with a default route counted as a way out.)
- A board becomes unmanaged by NetworkManager only when its serial is in an enabled SegAP link; segapd writes that into its
  udev rule file. Making a link for a foreign board says that the Pi loses that connection, and is refused if it is the only one.

### 7.6 The Pi's own Tailscale and VPNs

- The Pi's own `tailscaled` is never started, stopped or reconfigured. It may be the user's way in.
- SegAP's "router node" for the management connection runs only when the Pi has no Tailscale of its own.
- If the Pi uses an exit node, its Tailscale catches all traffic at rule 5270. New rules 981-988 and 991-998 send
  SegAP's networks to the main table first, so they **stay on the Pi's normal connection**. To use a VPN of the Pi,
  pin the network to it (for example uplink `wg0`).
- Per-network nodes use the installed official package if there is one. Its two programs are in different folders
  (`/usr/bin/tailscale`, `/usr/sbin/tailscaled` [S]), so each is looked up by itself. Else segapd downloads the pinned
  build. Always `TS_DEBUG_FIREWALL_MODE=nftables`.

## 8. Safety: never lose the user's connection to the Pi

### 8.1 Rules without exception

1. No edit to eth0, `wlanN`, their profiles, the default route, `/etc/resolv.conf`, ssh, ufw, Docker or Tailscale.
2. Installing changes no network setting. SegAP starts only after the user has set a country and applied a config.
3. Every config change goes through apply, confirm, rollback.
4. Stop puts back everything (§8.6).

### 8.2 The connection guard

Confirming in the browser proves that *the browser's* path works. A second check protects the Pi's own paths:

- Before an apply or a start: note every default route in the main table (device, gateway, is the gateway reachable) and the
  local address and interface of every established SSH and GUI connection, read with `ss`.
- Afterwards, for 60 seconds (150 after a country change): if a route that worked is gone, its gateway has not answered for
  20 seconds, or one of those addresses is gone, the verdict is "rollback".
- The kernel calls a gateway reachable for up to 45 seconds after its last sign of life. So of one that has answered pings, only a sign from the last
  5 seconds counts beside them: a silent gateway is noticed after 23 to 30 seconds (measured), not after up to 65. Without such a sign
  SegAP tells the kernel to ask the gateway at once (`ip neigh change ... nud probe`). A lost ping alone proves nothing: with a cable and
  Wi-Fi to the same router, the answers for one may come in by the other for 15 to 30 seconds, and a good change was undone for it.
- After a start there is nothing to roll back to: the verdict is "stop". SegAP shows the reason and tries again after
  10 minutes, at most three times. At boot the window opens when the first default route appears.
- An unplugged cable (no carrier) does not count against SegAP.
- After a rollback the connection has 45 seconds to come back; only then does SegAP stop.
- A segapd that is started again and only takes over what runs opens no new window. One that was open goes on.
- Undoing a change never fails because of a conflicting program or a silent NetworkManager while access points run: then it is only a warning.

### 8.3 If the nft tables vanish

`nft flush ruleset` removes them; Debian's `nftables.service` runs exactly that when it stops [S]. On a Pi without another
firewall everything would then be open.

- segapd listens for ruleset changes and loads both tables again at once, with their set elements, not after 10 seconds. `nft monitor` runs beside
  it and leaves a mark that is looked for every second; without the monitor the tables are checked every 2 seconds. A failing `nft list tables` counts as "gone", not as "fine" as today (on Linux only).
- `segap-hostapd@` has `PartOf=nftables.service`, so stopping or restarting that service also stops or restarts the access
  points, **also when segapd is down**. Its `ExecStartPre` refuses to start without both tables.
- If the tables cannot be loaded, segapd stops the access points.
- The marks (§7.3) keep ufw's and Docker's side closed in the meantime.

nft's `owner` flag would protect the tables from other programs, but only while one process keeps its netlink connection
open. That is more machinery than the case is worth.

### 8.4 Wi-Fi uplink and access point on the same chip: not in the first release

The message names the alternatives: a USB adapter, Ethernet, a HaLow board. What is known, for later:

- One channel for both. On firmware without RSDB or MCHAN, starting an access point takes the whole chip down and up, which
  breaks the uplink [S: `brcmf_ap_owns_radio`, kernel 6.18]. It could be offered only if `iw phy` shows a combination with
  two channels, which this driver sets for the same features [S].
- Reports: a crash with ESP32 clients on kernel 6.12 [R], very few clients while the uplink is connected [R]. RaspAP offers the
  mode on the Zero W and Zero 2 W and calls it experimental and unsupported [S].

### 8.5 Crash, power loss, full card

| Event | Result |
|---|---|
| segapd crashes or hangs | hostapd and dnsmasq run in units of their own, so the Wi-Fi stays. systemd restarts segapd after 5 seconds (hang: 30-second watchdog); it takes over the running state |
| segapd fails 5 times in 2 minutes | `OnFailure=segap-teardown.service` takes SegAP down as Stop does: no access point without anyone in charge |
| hostapd or dnsmasq dies | segapd starts it again. A hostapd that ran is started at once, since its devices believe they are still connected; if it dies again, the pause doubles from 45 seconds to 30 minutes. Start, or a change, doesn't wait for the pause. Only segapd restarts them, not systemd |
| Somebody deletes a bridge | Everything is set up again within about 5 seconds, with pauses if it keeps happening |
| Out of memory | `OOMPolicy=continue`: one killed Tailscale node does not take the service down |
| Power loss while running | Kernel state and `/run` are gone. At boot SegAP starts from `/etc/segap` |
| Power loss before a confirm | `pending.json` has another boot id: the previous config and platform settings come back |
| Power loss while writing | Files are written aside, synced, renamed; on a Pi the folder is synced as well |
| Read-only system (overlay) | Detected. A permanent banner says that settings are lost at reboot |

### 8.6 What stop and removal put back

`segapd stop` works without the daemon and after a crash. It removes the access points, ports, bridges, rules, routing
tables, nft tables, iptables chains, namespaces, nodes, the udev rule file and the NetworkManager radio file. Where
systemd-networkd or udev has files of SegAP's, they go as well: `/etc/systemd/network/03-segap*` (its own interfaces, the radios and boards it
holds, and their names), `/etc/systemd/network/05-segap-halow.network` (unused boards come last) and
`/etc/systemd/networkd.conf.d/90-segap.conf`; while the device shuts down they stay, for the next boot. From
`/run/segap/host.json` it restores `ip_forward`, `rp_filter` of uplinks, and power saving. Writing `ip_forward` also changes
`conf.all.accept_redirects` and `forwarding` of every interface [S: net/ipv4/devinet.c], so these are saved and restored too.
`ip_forward` returns to 0 only if SegAP switched it on and no Docker, libvirt or Tailscale needs it. The country stays: it is
the Pi's own setting.

`apt remove` does the same and keeps `/etc/segap`. `apt purge` also deletes `/etc/segap`, `/var/lib/segap`, root's own folders
(`segap-root` in the same places and in `/var/cache`) and the two accounts, and says that Tailscale machines may remain in the tailnet.

### 8.7 The units

```ini
# segap.service
[Unit]
After=network-pre.target dbus.service NetworkManager.service systemd-networkd.service nftables.service ufw.service docker.service segap-root.service segap-teardown.service
Wants=segap-root.service
OnFailure=segap-teardown.service
StartLimitIntervalSec=120
StartLimitBurst=5
[Service]
Type=exec
User=segapduser
AmbientCapabilities=CAP_NET_ADMIN CAP_NET_RAW CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_RAW CAP_NET_BIND_SERVICE
LimitNICE=+0
ExecStartPre=+/usr/lib/segap/folders.sh adopt
ExecStart=/usr/sbin/segapd run
ExecStop=/usr/sbin/segapd unit-stop
TimeoutStopSec=200
Restart=on-failure
RestartSec=5
RestartMode=direct
WatchdogSec=30
NotifyAccess=main
KillMode=process
OOMPolicy=continue
UMask=0077
NoNewPrivileges=yes
LockPersonality=yes
RestrictRealtime=yes
[Install]
WantedBy=multi-user.target
```

- `Wants=segap-root.service`, not `Requires=`: with `Requires=` a restart of the crashed helper also restarted segapd. This
  replaces what `PI-USERS-DESIGN.md` 12.6 says.
- `User=segapduser` with three rights: `PI-USERS-DESIGN.md` 14. hostapd and dnsmasq run as the same user, as their settings are
  segapduser's: as root, dnsmasq would run any program its settings name.
- `Type=exec`: a program that can't be started at all is a failure of the start.
- `RestartMode=direct`: a crash that systemd follows with a restart doesn't count as failed yet, so `OnFailure=` waits for the
  fifth one in two minutes.
- `TimeoutStopSec=200`: a stop takes everything down one after the other, which can last longer than the usual 90 seconds.
- `unit-stop` tears down only after a clean stop. It decides by `$SERVICE_RESULT` (U9), in case `ExecStop=` also runs after a
  crash [S]. systemd 257 did not run it then.
- An upgrade stops the service cleanly, so the Wi-Fi is off for its duration. The GUI says so before it starts.
- `KillMode=process`: Tailscale nodes and DHCP clients outlive a segapd restart, as under procd.
- Left out on purpose, with a comment in the file: ProtectSystem, ProtectHome, PrivateTmp, PrivateDevices,
  ProtectKernelTunables, ProtectKernelModules, RestrictNamespaces. The first four give the service its own mount
  namespace, which hid `/run/netns` from the rest of the system [S] (since segapd runs without root it makes none there:
  PI-USERS-DESIGN 14.8); the others block what segapd has to do.

## 9. The web GUI

### 9.1 What it is built from

`server/pi-web`: React, Mantine, react-query, Vite. It imports the server's editors by alias from `server/web/src`:
networks, profiles, USB links, fixed IPs, blocked devices, validation, tables, diff view, QR code, theme. No files move.
No charts, no MapLibre, no xyflow: the map is a tree. All files are local, since a Pi may be offline. The bundle is built in a
Node container, gzipped, and embedded with the build tag `webui`. It is not committed.

The [live demo](https://oshri-almog.github.io/SegAP/raspberry-pi/) is the same page with the pretend Pi of `mock/` inside it (`demo/`,
`npm run build:demo -w pi-web`, built by `.github/workflows/demo.yml`). Nothing of it is in the page that goes into segapd.

Chosen over running the LuCI pages through a shim (fixed light colours, poor on phones, about 20 LuCI functions to
imitate) and over a new app without a framework (a third copy of every form and rule).

### 9.2 HTTP interface

| Request | Session | What |
|---|---|---|
| `GET /`, `GET /assets/*` | no | The app; no data in it |
| `GET /api/session` | no | `{state: "setup"\|"login"\|"ok", version}`; when logged in also the host name and the certificate's fingerprint |
| `POST /api/setup` | code | `{code, password}`: the first password |
| `POST /api/login`, `/api/logout` | – | `{password}` |
| `POST /api/password` | yes | `{current, new}`; ends all other sessions |
| `POST /api/keep` | yes | `{id}`: confirms the pending apply. The token itself never leaves the Pi, so a reloaded page can still confirm |
| `POST /api/rpc/<method>` | yes | A daemon method from the allow-list; unknown arguments are refused |

**Allow-list**

- Read: `status`, `config_get`, `logs`, `logs_before`, `usb_status`, `board_get`, `watch`, `ts_info`, `ts_exit_nodes`, `mgmt_status`,
  `upgrade_status`, `upgrade_releases`, `net_info`, `platform_get`, `secret_get`, `usb_port_get`.
- Write: `validate`, `apply`, `rollback`, `start`, `stop`, `usb_link_save`, `usb_link_delete`, `usb_direction`,
  `usb_enable_networking`, `usb_move_subnet`, `board_set`, `board_reboot`, `board_fw`, `board_login`,
  `board_password_reset`, `ts_install`, `ts_login`, `ts_logout`, `ts_auth_key`, `ts_restart`, `ts_gc`, `mgmt_enroll`,
  `mgmt_connect`, `mgmt_disconnect`, `mgmt_remove`, `upgrade_release` (version only), `usb_port_set`, `usb_port_keep`, `usb_port_revert`.
- Never: `confirm` (use `/api/keep`), `usb_console`, `teardown`, `port_hotplug`, `usb_hotplug`, `usb_dhcp_event`,
  `upgrade`, and `upgrade_release`'s `base`, which would fetch from any address.

`apply` carries `baseRev`, the revision the page started from. If the management server changed the config meanwhile, the
answer is a conflict, and the page offers "Load the new settings" or "Keep mine". It is required here, and `rollbackS` must be 20 to 600. The answer
has the change's `id` for `/api/keep`, never the token.

**Errors** are `{error, code, details, triesLeft, waitS}`; the page goes by the code. 401 login; 403 wrong password or code, or not allowed; 404
unknown method; 409 only a conflict; 410 too late to keep; 423 busy (another change waits, or another program holds the password files): the same
request again, later; 429 wait; 503 the root helper doesn't answer; 400 everything else.

### 9.3 Security

| Subject | Decision |
|---|---|
| First visit | Needs a **one-time setup code** printed by the installer. `sudo segapd webui setup-code` prints a new one. Valid 30 minutes and until a reboot, 5 wrong tries, once; a change that failed leaves it as it was. No default password |
| Reset | `sudo segapd passwd` on the Pi, or a new password from the management server |
| Password | The Linux password of `segapduser`, checked and set through the root helper (`PI-USERS-DESIGN.md` 3). The helper takes a *first* password without proof, so the web server checks the setup code before it calls `Set` |
| Session | 32 random bytes, stored hashed in `/run/segap`. 12 hours idle, 7 days in all. Cookie `__Host-segap`: Secure, HttpOnly, SameSite=Strict |
| Every POST | JSON content type, header `x-requested-with: segap-ui`, matching Origin and Sec-Fetch-Site when present. No CORS |
| Host header | Must be the address the connection arrived on, the host name, `<name>.local`, or the Pi's Tailscale name. This stops DNS rebinding |
| Wrong passwords | 5 free tries per address, then a delay that doubles to 5 minutes. No permanent lock. Counted by the root helper |
| HTTPS | Always, port 8443, self-signed. The installer and the System page show the fingerprint. It names the host and the addresses the page had when it was made, so these can be read before the login |
| Where it listens | Physical interfaces that are not SegAP's (with a private address) and the Pi's Tailscale. Not on Docker, libvirt or VPN interfaces, SegAP's networks or board links, nor on public addresses. One listener per address, tied to its interface: elsewhere the kernel refuses the connection before any handshake. A browser on the Pi itself uses the Pi's address, not localhost. A Pi carried to a foreign Wi-Fi shows its login page there; the documentation says so |
| Second layer | `sgfw` rejects the port from SegAP's networks. A guest cannot open the GUI through any address of the Pi |
| Passwords in answers | Wi-Fi and board passwords are replaced by the mask the editors already know. On save the stored value is put back by network id. A mask without a stored value is an error |
| Logs | Auth keys and login links are blanked |

### 9.4 Pages

Menu: Status, Devices, Networks, USB, Wi-Fi, Profiles, Fixed IPs, Tailscale, Management, System, Logs. On a
phone: a bottom bar with the first four and "More"; tables become cards. Light and dark.

| Page | Content |
|---|---|
| Setup, Login | Code and new password; password |
| First steps | Once: country (preselected); radio and band, 5 GHz first when the Pi's own Wi-Fi is on 2.4 GHz (§17.2); Wi-Fi name and which networks to begin with |
| Status | State, version, Start, Stop, Restart; networks, also suspended ones and why; radios with mode and limit; uplinks; board links; warnings |
| Devices | Table (name, MAC, IP, network, signal, rates, data, since) with search, filter and sort; tree map; Fixed IP, Block |
| Networks | List with switch, live devices, Join QR; editor: password, addresses, access, home network, internet path, Tailscale |
| USB | The Pi's own USB port, where it can be a device; HaLow boards: links, boards on USB, units, board settings, firmware, logins |
| Wi-Fi | SSID, hidden, band, channel, width (only those the adapter has), power, clients; which radio; country |
| Profiles, Fixed IPs | As in LuCI; the blocked devices are on Fixed IPs |
| Tailscale | Program, a card per node with sign-in link and QR; the Pi's own Tailscale, read only |
| Management | Phase, server, enroll, disconnect, remove |
| System | Upgrade; password; certificate fingerprint |
| Logs | Lines, refresh, find, download |

**Saving.** Networks, Wi-Fi, Profiles and Fixed IPs share one draft. *Save & Apply* validates, shows the differences,
applies, then asks for the status on new connections every 2 seconds. When the state is "running" without an error it
confirms by itself, as LuCI does, and the page shows "Checking the Pi's connection: N s". Else a bar shows "Settings go back in
N s" with **Keep** and **Roll back now**. If the page cannot be reached, it says that the Pi returns to the old settings by
itself. Actions without a rollback (deleting a board link, Stop, board settings, leaving the server) ask first and say so.

## 10. Management server

**The wire stays the same.** `PLATFORMS` is a strict list and the database checks it. A third value would need a
migration, would be refused by every older server, and would get no network from any existing config set. So a Pi sends
`platform: "openwrt"`, its real `model`, `os` and `arch`, and all router capabilities plus `"linux"`.

| Side | Change |
|---|---|
| Agent facts | Model from the device tree, **with its trailing NUL removed** (PostgreSQL refuses it). OS from `/etc/os-release`. Arch from `dpkg --print-architecture`, not `uname -m` |
| Device MAC | On Linux only: end0/eth0 also when it sits on USB, never a HaLow board; else the built-in Wi-Fi's permanent MAC. The router's choice stays as it is, because it names the device's Tailscale machines |
| Uplinks | Every interface with a default route, not only `wan*` names |
| Telemetry | Radios gain `segmented`, networks `suspended`; older servers ignore them |
| `shared/src/protocol.ts` | `CAP_LINUX`, comments |
| `shared/src/api.ts`, `api/src/services/devices.ts`, `routes/overview.ts`, `services/geo.ts` | `system: "linux" \| null`, derived from the capabilities. No migration |
| `shared/src/segapConfig.ts`, `web/src/lib/phoneConfig.ts`, `NetworksEditor.tsx` | `uplinkLan`, shown for Linux |
| Device pages, map, topology | Type "Raspberry Pi" (from the model) or "Linux", own icon; "Disk free" in place of flash; no Tailscale storage field; "both bands" only with two radios |
| Enrollment page | "Router or Raspberry Pi"; the command with `sudo` |
| Demo, agent simulator, `PROTOCOL.md`, `API.md`, `DESIGN.md` | One Pi; what "openwrt" plus "linux" means |

A new Pi works with an old server: it appears as a router with its own model name. A Pi used only through the server still needs
one visit for the country, unless Raspberry Pi Imager already set it.

**The device's MAC** (names its Tailscale machines): not simply eth0's, because names swap. A built-in or PCI port first; a MAC given by software
counts on a wired port that isn't on USB, unless the kernel made it up. In the first two minutes after boot none from a USB adapter: the
answer is then empty and is asked again.

## 11. Packages and updates

**Users.** From version 0.9.5-1 on segapd runs as `segapduser` with a small root helper; the management server, a package of its own, runs as
`segapmanaguser`, each with its own password (the owner's request, 2026-12-28; `PI-USERS-DESIGN.md`). The first public package was to wait for
that; on 1 January 2027 the owner had everything published at once, so in version 0.9.4-1 segapd still runs as root, and its release notes say
so. An upgrade from there, and the way back, were tried on a real Pi (§17.10). The web page asks for `segapduser`'s password and has none of its own; the list of allowed
methods with the masking of passwords is one package, `linux/gate`, for the web page and the USB console.

**One package:** `segap_<version>_arm64.deb`, with segapd and the GUI inside. An `amd64` package is built for the test machine
only and not released. The version is `package/VERSION`, shared with the router.

- Depends: hostapd, dnsmasq-base, nftables, iproute2, iw, wireless-regdb, udhcpc, conntrack, iputils-ping, procps, kmod, usb-modeswitch,
  ca-certificates, passwd, libpam-modules-bin, systemd, udev. Suggests: network-manager (recommended, it would be installed and started on a device
  without it). Tailscale is not a dependency.
- Debian masks `hostapd.service` when it has no config [S]. That is the wanted state; SegAP leaves it alone.
- `config.json` is not a conffile: segapd writes it.
- `postinst` reloads NetworkManager's configuration, then enables and starts the service. segapd serves the GUI and brings up
  no network until it is set up.

**Installer:** `package/linux/install.sh`, from the repository's raw address, run with `sudo sh`. The docs also show the
manual way: download, check the sum, `apt install ./segap_....deb`. It checks the system version, architecture, systemd,
free space, a radio with AP mode, and clashes (§7.3). Without a USB adapter it says what the built-in chip can and cannot do.
At the end it prints the GUI's address, the certificate's fingerprint and the setup code. `--dry-run` only checks.

**Releases** use the tag `linux-v<version>`, next to `openwrt-v<version>` from the same commit, with the package,
`install.sh` and `SHA256SUMS`. All families share GitHub's release list, and today segapd reads its first 30 entries. It
will read up to 5 pages of 30 and stop at 10 releases of its own family. One request for 100 entries would pass the 1 MiB
limit on an answer and then fail to parse.

**Upgrade,** the same from the GUI and from the server:

1. Fetch and check the sum (the existing code).
2. Make sure the *running* version's package is in `/var/cache/segap-root`; if not, it is fetched from its release. Without it there is no upgrade.
3. Run the installer step in a unit of its own (`segap-upgrade.service`, enabled at boot, so a power cut doesn't leave it half done).
4. Download everything first, while SegAP still runs; if that fails, `apt-get update` and once more. Then `apt-get install -y --no-remove` with a lock
   timeout: another package is never removed. No `--allow-downgrades`: only newer versions, from SegAP's own releases.
5. Good means: installed, the version matches, the service is active, and the local API answers within 60 seconds.
   Else `dpkg` installs the kept package again; while another program holds dpkg's lock it goes on trying for up to 30 minutes. The result goes to
   `result.json`, in today's format.

The sum comes from the same release: it protects against a broken download, not against a stolen GitHub account.

## 12. Test plan

### 12.1 On any computer

| Test | Proves |
|---|---|
| `testdata/golden` unchanged | The router's rendering and first apply did not change |
| Existing `engine_test.go`, `controller_test.go` and the others pass **without edits to what they expect** | Nor did stop, re-apply, crash recovery and repair, which the golden files do not cover |
| `openwrt/test/check-*.sh` (OpenWrt container) | The same, in a real OpenWrt |
| A fake backend in another package | The interface is usable from outside |
| `testdata/golden-linux/<case>/` | The Pi's files. In: `config.json`, `sysinfo.json`, `platform.json`, `radios.json`. Out: `hostapd-*.conf`, `*.psk`, `*.vlan`, `dnsmasq-*.conf`, `segap.nft`, `sgfw.nft`, `commands.sh`, `usb.sh`, `ts.sh`, `warnings.txt`, `problems.txt` |
| Every valid router golden config also compiles for Linux | No option is unknown to the compiler |
| Controller tests with a fake clock | No uplink at boot, then one; a second uplink; an overlap that comes and goes; an adapter plugged in late; confirm, then a "rollback" verdict; the same when SegAP was stopped before |
| Apply with an access policy, then read the set elements | They are filled without a lease change, also after a flush |
| Fakes for hostapd's socket, `ip -j`, `iw`, systemctl | Start, stop, password removed; the guard; restore |
| Go tests of `internal/web` | Two setups at once, wrong or old code, wrong Host, cross-site POST, unlisted method, extra argument, no secret in any answer |
| Browser test on the existing stub daemon | Order validate, apply, status, keep; conflict; rollback; 1280 and 375 pixels; light and dark |
| Parity check | Every method the GUI calls exists; every config field segapd accepts is in the editors |

### 12.2 A Debian 13 virtual machine with simulated radios

`openwrt/test/linux/`. A **virtual machine**, not a container: `mac80211_hwsim` needs its own kernel module, and systemd,
NetworkManager and reboots must be real. QEMU runs inside a Docker container (KVM when available), amd64, the full kernel
(`mac80211_hwsim` is a module in Debian's kernel config [S]).

Radios: two for SegAP, one as the Pi's own Wi-Fi uplink, four as clients, each client in its own network namespace with
wpa_supplicant and udhcpc.

1. **vlan mode:** two passwords give two subnets; ports are in `br-sg-*`; no `brvlan*` exists; a device switches password without
   leaving.
2. **Isolation, tested where the risk is.** Put B's MAC into A's neighbour table by hand, send **unicast** to B, and watch
   with `tcpdump -e` on B: nothing arrives. Within one network and across two. **Control:** with isolation off the same frame
   must arrive, else the test proves nothing.
3. Every access rule: internet, home network off and on, can reach (one way), see each other, blocked, fixed IP, policy; a
   running download ends when its permission is removed; no device names of other networks in DNS.
4. The Pi's side: boot before DHCP; a second uplink; an uplink with a SegAP subnet, at run time and at boot; reboot with a saved
   Wi-Fi profile that fits both radios (it must use the Pi's own); Ethernet removed; adapter unplugged and back.
5. Neighbours: ufw on; Docker started before and after; something on `0.0.0.0:53`; `nft flush ruleset`; `systemctl restart
   nftables` with segapd running and stopped, with and without ufw; NetworkManager restarted; a host on the LAN tries to route
   through the Pi into a VPN.
6. Safety: no confirm; `kill -9` of segapd (once, and in a loop), hostapd and dnsmasq; power cut (VM reset) during an apply;
   uplink lost during an apply and after the confirm; a country that forbids the uplink's channel.
7. **Before and after:** links, addresses, rules, routes, nft, iptables, sysctls and NetworkManager's device list are the same
   after `stop` as before the first start.
8. Package: install, upgrade, failed upgrade that goes back, remove, purge.
9. A guest cannot open port 8443 on any address of the Pi.
10. The first network, a restart of networkd, a stop and a boot on a machine that systemd-networkd runs, without NetworkManager.
11. The web page in a real browser: first steps, changes, conflicts, an update.

**State:** all of it is written (`openwrt/test/linux/vm`, one test per point or less; its README lists them) and passed; §17.7 has the results
and what this machine can't show.

**For flat mode, on the same radios (package 1, then N):** steps 1 to 3; a rekey every 30 seconds for 10 minutes; associate again
with another password without leaving; stall message 2 of the handshake; both again with segapd killed; `disable_dgaf=1` with
several DHCP clients. The simulated radio is mac80211: it proves everything **except** the built-in chip's firmware.

### 12.3 The built-in chip, early (package P)

A shell script of §6.3 on a real Pi, as soon as one may be used. It decides whether package N is built.

The built-in chip becomes the access point, so the Pi needs another way to the network: a USB adapter as Wi-Fi client, a USB
network adapter, or Ethernet. The script first sets a reboot in 15 minutes (`systemd-run --on-active=15m`) and changes nothing
that survives it.

1. **Chip facts.** `iw list`: AP/VLAN (expected: absent), interface combinations, handshake in firmware for an access point.
2. **Isolation,** as in 12.2 step 2, with the control. Again after 30 minutes and after B changes to A's password.
3. **macvlan:** two networks by password; DHCP; frames to the bridge's MAC; a rekey.
4. A unicast IP packet inside a broadcast frame, from A to B of the other network, with and without `disable_dgaf=1`.

### 12.4 A real Pi, at the end (package L)

Needed: the reference Pi with a USB adapter (and a hub for the HaLow steps), two phones or laptops, a HaLowRouter board, and a
second way in for step 6.

1. **Baseline.** `uname -r; dpkg -l hostapd; iw list; ip -j addr; ip rule; sudo nft list ruleset`. Save it.
2. **Install** with `install.sh` while connected through the built-in Wi-Fi; open the printed address; enter the code; keep the
   country; choose the adapter. SSH must survive all of it.
3. **Two networks on the adapter:** right subnets, isolation as in 12.2 step 2, `ls /sys/class/net | grep brvlan` finds nothing.
4. Reboot three times: the Pi's own Wi-Fi returns on the built-in chip, SegAP on the adapter. Unplug and replug the adapter.
5. **HaLow board** in both directions, a network pinned to it. **Tailscale:** the Pi's own, plus a node with an exit node.
6. **Faults:** `sudo kill -9` of segapd (the Wi-Fi stays); the plug pulled during an unconfirmed apply (the old settings
   return); another country while on Wi-Fi, then wait 3 minutes.
7. **Load:** clients added until one is refused; an `iperf3` run; memory with two nodes; one GUI login timed.
8. **One network on the built-in chip,** with a cable or another uplink.
9. **Stop, then purge.** Compare with step 1.
10. Steps 1 to 4 on a second model, if there is one.

**State (30 December 2026, a Zero 2 W with two USB adapters, results in §17.8):**

| Step | Done | Not done |
|---|---|---|
| 1 Baseline | Yes | |
| 2 Install | From the package's file with apt, over the network; SSH stayed | `install.sh` with a download (there is no release yet); the first steps in the web page: they were set up with `segapd ctl` |
| 3 Two networks | Yes, with two devices and the control | The frames from one network into the other: only pings and connections were tried |
| 4 Reboots | Four, three of them with SegAP running: it was on the right adapter, although the names had swapped | An adapter pulled out and put in. Only its driver was loaded again |
| 5 HaLow board, Tailscale | The Pi's own Tailscale goes on | A board; a node of SegAP's |
| 6 Faults | segapd, hostapd and dnsmasq killed; the firewall emptied; an unconfirmed change; a silent router | The plug pulled during an apply; another country chosen by the user |
| 7 Load | Up to 43 Mbit/s with one or two devices; 30 minutes with light traffic | The limit of devices, `iperf3`, nodes, the login |
| 8 Built-in chip | | All of it (only the script of §12.3 ran) |
| 9 Stop, purge | Yes | |
| 10 A second model | | All of it |

Since then (§17.9 to §17.11), on the same Pi: `install.sh` with a real download (0.9.4-1), and a node of SegAP's up to its login link, without a
login (0.9.5-1). Everything else in the column "Not done" is still open.

Before the first router release that contains package 0: apply, rollback, stop and an upgrade on one real router.

## 13. Work packages

Rules: an agent edits only its own files. A change needed elsewhere is asked of that file's owner. Every package ends
with `go vet`, its tests, and unchanged router golden files. Sizes are relative guesses. `linux/` below is
`openwrt/segapd/internal/linux/`.

### Stage 1: no shared files

| # | Package | Needs | Owns | Done when |
|---|---|---|---|---|
| **0** | **Seams** (L). §5, in two commits: (a) code moved, nothing changed; (b) hooks and new fields. `internal/cli`, fixed paths made settable, `uplinkLan`, `DeviceWord`, `Plan.Os`, `ProxyArp`, `Suspended`, `Confirmed`, `baseRev` and `rev`, ip rule ranges 981-998, release paging, stubs of every `linux/*` package and of `internal/web` | – | All existing Go files under `openwrt/segapd`, `openwrt/segapd/build.sh`, the new `internal/apply/{backend,openwrt}.go` and `internal/cli/**`, the first version of the stubs | The first four rows of 12.1; the import guard works; the size of the router binary before and after is reported |
| **1** | **Wi-Fi proof** (M). The virtual machine; shell versions of §6.1 and §6.3 | – | `openwrt/test/linux/vm/**`, `openwrt/test/linux/proto/**` | 12.2 steps 1 and 2, and the flat-mode list, pass by script, or the report says what failed |
| **2** | **Shared editors** (M). Loose ends in `server/web/src` that tie the editors to the server app; `uplinkLan` in schema, checks and editor; `server/pi-web` as a workspace, with a mock API | – | `server/web/src/pages/devices/config/**`, `server/web/src/lib/phoneConfig*`, `server/web/src/components/common.tsx`, `server/web/src/pages/config/FromSetBadge.tsx`, `server/shared/src/segapConfig.ts`, `server/package.json`, `server/package-lock.json`, `server/Dockerfile`, `server/pi-web/**` (skeleton) | The server's tests pass; **the server image builds**; the Networks editor opens in `pi-web` |
| **P** | **Chip proof** (S). 12.3 | 1's script; a Pi that may be used | Its report only (sent to 0's owner, added here as §17) | U1, U3, U4 have an answer |

**Gate.** 0 is merged before stage 2 starts. Package 0's owner stays for its files until the first release, and package 2's
owner for its own. P does not block stages 2 and 3.

### Stage 2: in parallel, after 0 (F also after 2)

| # | Package | Owns | Done when |
|---|---|---|---|
| **A** | **Compiler** (L): vlan and single mode | `linux/compile/**` (not `flat*.go`), `openwrt/segapd/testdata/golden-linux/**` (not `flat-*`, not `*/commands.sh`) | Golden cases for both modes, one radio with two bands, policy, USB with a foreign board, Tailscale, a suspended network; an unknown option fails; every router config compiles |
| **B** | **Facts** (M) | `linux/facts/**`, `linux/platform/**`, `linux/api/**` | Tests on recorded outputs: Wi-Fi uplink plus adapter, Ethernet, two uplinks, Docker present, saved profiles (§6.4), NUL in the model |
| **C** | **Wi-Fi manager** (M): vlan and single mode | `linux/wifi/**` (not `flat*.go`) | Fake socket: start, stop, password removed, hostapd dies, interface not yet unmanaged |
| **D** | **Host** (L) | `linux/host/**` | Restore gives the saved state back; ufw and Docker cases; guard cases; country cases; a radio held and given back |
| **E** | **Web server** (M) | `openwrt/segapd/internal/web/**` | The security tests of 12.1 |
| **F** | **GUI pages** (L) | `server/pi-web/**`, taken over from 2 | Browser test in both widths and themes; parity check |
| **G** | **Server** (M) | `server/shared/**`, `server/api/**`, `server/web/**` except package 2's files; `server/tools/**`; `server/*.md` | Server tests pass; a simulated Pi shows with type and icon; an old-style router is unchanged |
| **H** | **Packages and upgrade** (M) | `openwrt/package/linux/**`, `openwrt/segapd/build-pi.sh`, `openwrt/segapd/cmd/segapd-pi/**`, `linux/debup/**` | The `.deb` builds; right files, modes and scripts; purge leaves no file behind (Debian 13 container). The service itself is tested in J |

### Stage 3: in this order

| # | Package | Needs | Owns | Done when |
|---|---|---|---|---|
| **I** | **Backend** (M) | A to D | `linux/backend/**`, `testdata/golden-linux/*/commands.sh` | `segapd run` works in the virtual machine |
| **J** | **Integration** (L) | I, E, F, H, 1 | `openwrt/test/linux/**` | All of 12.2 |
| **K** | **CI** (S) | H | `.github/workflows/linux.yml`, `openwrt/test/linux/ci.sh` | Go tests and the package on a push; release files on a `linux-v*` tag, as a draft that the owner publishes |
| **L** | **Real Pi** (M) | J | Fixes go to the file's owner | 12.4, with the results added here as §17 |
| **M** | **Docs** (S) | L | `README.md`, `openwrt/README.md`, `openwrt/package/README.md`, `openwrt/DESIGN.md` (a link), wiki pages "Install SegAP on a Raspberry Pi", "Managing a Raspberry Pi" and "Raspberry Pi: troubleshooting" | A new user can follow them; they state the limits L found |

Then the first release, marked as a pre-release.

### Stage 4: only if P passed

| # | Package | Needs | Owns | Done when |
|---|---|---|---|---|
| **N** | **Several networks on the built-in chip** (L), §6.3 | L, P | `linux/compile/flat*.go`, `linux/wifi/flat*.go`, `testdata/golden-linux/flat-*/**`, `openwrt/test/linux/flat/**` | The flat-mode list of 12.2; 12.3 again with the real program |

### Changes in shared code, and whom they touch

| Where | Change | Routers |
|---|---|---|
| `remoteup` | Pages of 30 instead of the first 30 entries | Yes: Linux releases would push router releases off the list |
| `ts/bin.go` | Each Tailscale program is looked up by itself | Only through the new `Binaries` option |
| `system/mac.go` | MAC when Ethernet is on USB | No: `linux/facts` has its own |
| `apply/tailscale.go` | Clearing connections with `conntrack` first | No: Linux hook. Today's write to `/proc/net/nf_conntrack` stays for OpenWrt |
| `apply/engine.go` | `EnsureRules`: puts back a deleted ip rule | No: called by the Linux backend (a periodic command costs on small routers) |
| `system/system.go` | Folder synced after a rename | No: an option of `system.Real`, on for the Pi |

## 14. Unproven until it runs

| # | Question | Where | If the answer is no |
|---|---|---|---|
| **U1** | Does the built-in chip's firmware really isolate devices? | P | One network there, and "see each other: off" is not offered on it |
| **U3** | Do several passwords with keyid work on the built-in chip, with rekeying and a changed password? | P | No package N |
| **U4** | Does a macvlan in source mode work as a bridge port: in general, and on this driver? | 1, then P | No package N |
| **U6** | Client limits, and which signal and rate values the drivers give | L | Adjust warnings; leave columns empty |
| **U7** | Can SegAP's access point run beside an idle `wlan0` on the built-in chip? | P | Use `wlan0` itself while SegAP holds the radio |
| **U8** | Do the NetworkManager files keep it away from the first moment, also at boot? **Yes, since the file in `/etc` names SegAP's interfaces too (§7.3)** | J, L | Also run `nmcli device set` right after creation |
| **U9** | `$SERVICE_RESULT` inside `ExecStop`; netns and nodes surviving a restart | J | A marker file written on a clean stop |
| **U10** | `iw`, hostapd and the rfkill state on a fresh Trixie image | L | Installer text |
| **U11** | Which USB adapter is stable as an access point on kernel 6.18, and on the Zero 2 W's USB power. **Not the RTL8192CU. The RTL8812CU was for 30 minutes without USB errors; with them it goes deaf, which `segap-rtw88-usb` repairs (§17.2). At times it starts silent, cause unknown (§17.11)** | L | Change the recommendation |
| **U12** | The GUI on the slowest supported Pi: login time, memory, bundle size; `.local` names and the certificate on phones | L | Fewer rounds are not an option; hash at low priority and show progress |
| **U14** | Is `disable_dgaf=1` usable: DHCP answers, ARP, sleeping phones? | 1, P | Flat mode is not for untrusted guests |

(U2, U5 and U13 went with Bookworm, the shared radio and ARMv6.)

## 15. Questions for the owner

The work does not wait for these; the default is used until the owner says otherwise.

| # | Question | Default | Affects |
|---|---|---|---|
| 1 | Which Pi matters most? | Zero 2 W with a USB Wi-Fi adapter for SegAP and its own Wi-Fi as uplink; then Pi 4 and 5 | B, L |
| 2 | Is one network on the built-in Wi-Fi enough for the first release? | Yes; several networks there later, if the chip test passes | N |
| 3 | May the test Pi be used early for the chip proof, although its built-in Wi-Fi is then the access point and it needs another way in? | Yes, with the 15-minute reboot as safety; else it waits for L | P |
| 4 | May a SegAP network with internet reach the devices at home? | **Answered 2026-12-28: yes,** open by default, with a switch per network to close it | 0, A |
| 5 | Trixie 64-bit only at first? | Yes | H |

Chosen without asking, and easy to change: accept rules in front of ufw and Docker, only for packets SegAP's firewall has
accepted; SegAP's networks do not follow the Pi's own exit node; HTTPS with a self-signed certificate, port 8443, one
administrator; no GUI from SegAP's networks; the name "Raspberry Pi" on the server; install by script, with the manual way
beside it; 2.4 GHz when one radio is asked for both bands.

## 16. Sources

Read on 2026-12-28.

- hostapd, tags hostap_2_10 and hostap_2_11 (w1.fi): `src/ap/{wpa_auth,wpa_auth_glue,sta_info,ap_config,ctrl_iface_ap,hostapd,
  vlan_full}.c`, `hostapd/{config_file,ctrl_iface}.c`, `hostapd/hostapd.conf`; Debian's build config for 2:2.10-24
- Raspberry Pi's kernel, rpi-6.12.y and rpi-6.18.y: `brcmfmac` (`cfg80211.c`, `feature.c`), `drivers/net/macvlan.c`,
  `net/bridge/br_if.c`, `net/mac80211/main.c`, `net/wireless/reg.c`, `net/ipv4/{arp,devinet}.c`,
  `net/netfilter/nf_tables_api.c`
- raspi-config, branch trixie; Debian's `nftables.service`; package versions from qa.debian.org; dnsmasq `src/rfc1035.c`
- NetworkManager.conf(5), nmcli(1), systemd.service(5), systemd.exec(5), nft(8), Docker's firewall pages
- "AirSnitch: Demystifying and Breaking Client Isolation in Wi-Fi Networks", NDSS 2026
- Raspberry Pi Zero 2 W product page; RaspAP's documentation on AP-STA mode (read) and AP isolation (search excerpt only)
- OWASP Password Storage Cheat Sheet
- Reports: raspberrypi/linux issues 3010, 3619, 7092; raspberrypi/firmware issue 1991

## 17. Results on the test boards

Measured on 2026-12-28: two Zero 2 W boards, Raspberry Pi OS Trixie, kernel 6.18, 415 MB RAM (§17.5: another board). Shell prototypes, not the
real program. Tests with several real phones are still to come.

### 17.1 Built-in chip (43430b0): several networks work

| Question | Answer |
|---|---|
| U1 isolation | Yes with `ap_isolate=1`, on both boards. Repeated with two physical clients, one of them a PC, in all four layouts: nothing got through; the control run without it leaked in every direction |
| Is there an open moment at the start? | No: isolation read 1 at ENABLED (0.15 s), the first client connected after 0.26 s |
| Copied MAC, password of the same network | 2035 frames of the real device read without protection, 8 to 20 per attack with the port filter alone, 0 with filter *and* guard (§6.3) |
| 15 minutes, two clients | No error, memory flat, at most 48 C; after a restart of the access point the clients were back in 1 to 4 s |
| U3 passwords with keyid | Yes |
| U4 macvlan in source mode as a bridge port | Yes: DHCP, internet, about 42 to 45 Mbit/s down |
| U7 access point beside the Pi's own Wi-Fi | Yes, on the uplink's channel; restarting the access point did not drop the uplink |

One good client got 38 Mbit/s. The 5 to 8 Mbit/s seen with two clients came from a slow test client. Open: two real phones downloading at once,
the client limit, the 43455 chip. What package N must keep to:

- `ap_isolate` read back right after a start gave 0, 0, 0 and then 1. It counts only once hostapd says ENABLED. No real password
  is loaded before that, and it is checked again at every comparison.
- A keyid counts only together with `[AUTHORIZED]`. Devices are disconnected when a password changes.
- No `wpa_ptk_rekey`; `ieee80211w=0`; a fixed MAC of our own for the access point interface; permanent neighbour entries.
- Bridges `arp_ignore=1`, plus a rule against using another network's gateway. Access point interface: `arp_ignore=8`, no address, dropped by nft.

### 17.2 USB adapters

- **AP/VLAN with two networks works** on an RTL8812CU (rtw88_8822cu), up to 96 Mbit/s. An RTL8192CU (rtl8192cu, 2.4 GHz only) ran as
  an access point too.
- **Devices of one network, AP/VLAN:** with `ap_isolate=1` alone they reached each other (4 of 4 pings). With the egress rule of §6.1: 0 of 4, no
  frame arrived. Two physical radios, with a control. Different networks were separate in both cases.
- **Repeated with two physical clients:** the same result in both networks and directions, and different networks separate in every case. With
  hairpin on, every broadcast arrived twice.
- **An adapter can go deaf.** `rtw88_usb` never submits a receive request again after it ended with a USB error (-71). After four
  of them it still sends beacons but hears nobody until its driver is loaded again. Seen with injected and with real errors. Not fixed in any
  kernel as of 30 December 2026. Our fix, with three kernel commits, survived 1040 real errors in 28.6 minutes. `segap-rtw88-usb` builds it on the
  device when the user asks for it, as one module instead of four (`package/linux/rtw88-usb/README.md`). That form runs in Raspberry Pi OS's own
  kernels in QEMU, against a played USB bus, where the kernel's own code goes deaf after four errors. On the real adapter it has run since, with traffic and over restarts (§17.9 to §17.11), but no USB error was seen then.
- **Second fault, not cured by the fix:** on a badly disturbed bus the adapter stops *sending*, or drops off the bus and comes back.
- **So SegAP watches for both.** Deaf: no client frame for a minute, then a monitor interface on the radio for 5 to 10 seconds; no frame twice in a
  row, *and* clients were lost. Not sending: clients that were active answer no ARP for 60 seconds. The remedy is one: stop hostapd, load the driver of
  **that one adapter** again (only if no other adapter uses it), start. A restart of hostapd alone did not help. Never a reset of the hub or of another
  device. In a disturbed phase the adapter was deaf again 8 to 30 seconds after each reload, about 80 times in one evening. So after three times in
  30 minutes SegAP waits 5 and then 15 minutes and tries again, because calm phases return, and the status says: the USB connection is
  disturbed, use another port or a powered hub.
- **With the original driver this adapter is only as good as the USB connection:** with USB errors a 30-minute run failed twice, with or without a
  HaLow board; without errors one of 30 minutes was faultless (§17.8). The package and `segap-rtw88-usb status` say so and name the repair.
- After hostapd is killed the devices believe they are still connected: start it again at once.
- An adapter that dropped off and came back needs hostapd, ports and rules anew, although the old hostapd process still runs.
- NetworkManager's `driver:rtw88_*` did not hold it off the adapter; the permanent MAC does (§6.4).
- Set the country before the first start of an access point, not through hostapd: starts take 1 to 3 seconds instead of 5 to 10, and the RTL8192CU
  blocked the 2.4 GHz band around it twice exactly then.
- Channels offered on 5 GHz: 36 to 48, and 149 up where the country allows; none that needs radar detection.
- **Another country announced by the home router:** the kernel then uses what both countries allow (`iw reg get` says 98), every start takes about
  5 seconds longer, and `iw reg set` changes nothing until the next restart. The GUI says "Your router announces country X, the Pi is set to Y".
- **`country_code` always stands in hostapd's config, and the transmit power is read back after the start.** Without the line the kernel took the
  router's country over, and the adapter was set to 30 dBm instead of the 20 dBm allowed. Above the limit: set it down, or stop.
- `tx retries` and `tx failed` are always 0 with these drivers: not shown.
- By their source, MT7612U and MT7921AU stop at the *first* such error; RT5370, ath9k and rtlwifi recover. Untested. Of the two that were tried,
  the RTL8812CU with the repaired driver is the one to take, and the RTL8192CU isn't (§17.8, §17.11).
- **Measured with a real load on the air:** an adapter that sends without a pause on 2.4 GHz cost the Pi's own Wi-Fi 20 to 40 % of its packets, also
  on another channel; the same on 5 GHz 0 to 0.2 %.
- **5 GHz is the default on an adapter that has it** while the Pi's own Wi-Fi is on 2.4 GHz: an access point on 2.4 GHz next to it made the
  Pi lose its home Wi-Fi several times. This overrides "2.4 GHz if the radio has it" in §6.4 for that case; the warning about devices
  that know only 2.4 GHz stays.
- Some adapters first appear as a driver CD (0bda:1a2b). The package depends on `usb-modeswitch`, and the GUI names an adapter that is stuck there.

### 17.3 USB and power

- With an unsuitable supply the hub reported "bus powered", and the kernel refused the adapter and the HaLow board ("rejected 1 configuration due to
  insufficient available bus power"). **The facts list refused USB devices**, and the GUI says: use a hub with its own plain 5 V supply
  (3 A), or a USB-A charger with an A-to-C cable. A USB-C laptop charger may give such a hub nothing.
- **USB errors (-71): the cause is open.** They hit every device on the bus. A HaLow board is not needed for them, and neither is load: on the board
  with the hub hat, without a HaLow board and with both USB radios switched off, 373 of 640 transfers of the cable adapter failed in 20 seconds.
  They come in phases of minutes. The cable adapter hides them (1 of 1650 pings lost); a Wi-Fi adapter does not. Almost all of them sit on a
  102.4 ms raster, the length of a Wi-Fi beacon interval, which drifts like the home router's clock: the Pi's own Wi-Fi chip is a suspect, not proven.
  With a HaLow board the rhythm was another one (30/60 ms). To separate by hand, during a phase: the Pi's own Wi-Fi off for two minutes; the same
  devices without the hub hat; other cables; the HaLow board by itself.
- `ethN` names swap between boots and re-plugs, and so do `wlanN`. Every device is known by its MAC.
- At one boot `cdc_ncm` failed to bind the cable adapter; binding it again helped. This is the Pi's own connection, so SegAP only reports it.

### 17.4 NetworkManager

The `[device-*]` sections of §6.4 and §7.3 stay the way. Where `unmanaged-devices` is used at all, it is `+=`, never `=`, which would
drop the user's own entries. The files are written and reloaded **before** an
interface is created.

### 17.5 Another board: Allwinner H616 with a built-in RTL8723DS (SDIO), Armbian

A MangoPi MQ-Quad. Measured by one tester and repeated by a second one with a set-up of their own. Kernel 6.18.71, hostapd 2.10, nft 1.1.3.

- AP/VLAN works on this chip as on a USB adapter: two passwords, two subnets, DHCP, internet. The flat mode is not needed.
- `ap_isolate=1` does not separate the devices of one network here either. The egress rule of §6.1 does: 0 of 300 frames each way, also while a
  client changed networks and over two restarts of hostapd.
- `wpa_ptk_rekey` works here and failed on the Pi's chip: it stays out everywhere.
- **systemd-networkd deletes foreign `ip rule` entries** whenever one of its interfaces is set up, also with a protocol number of their own.
  `ManageForeignRoutingPolicyRules=no` and `ManageForeignRoutes=no` in `networkd.conf.d` keep them, after a restart of networkd. A file
  `03-segap.network` with SegAP's names and `Unmanaged=yes` keeps it off SegAP's interfaces. A user's file with `Name=*` takes the address off
  `tailscale0`. SegAP does all of this now and warns about the last (`PI-NETWORKD.md`).
- **A deaf built-in chip:** a patch in Armbian's kernel ("wifi: rtw88: sdio: Fix RCU stalls / interrupt storm") makes the radio deaf after 6 to 45
  seconds as an access point; the module from the plain 6.18.71 source does not have the fault. Look there first when an SDIO rtw88 radio goes deaf.
  `segap-rtw88-sdio` finds the fault in the driver's machine code, and builds the repaired module on the board when the user asks for it
  (`package/linux/rtw88-sdio/README.md`): 600 seconds under load without a lost ping.
- **Heat:** the kernel had no cooling bound to this processor: 92 C after 20 seconds of full load, off at 110 C. `segap-heat.service` lowers its
  highest speed before that, and ends by itself on a board that doesn't need it (`package/linux/heat/README.md`).
- **The sign to trust for a deaf radio** is connected devices that stop answering ARP. A monitor interface once showed nothing on a healthy radio,
  so by itself it never triggers the remedy of §17.2.

### 17.6 The filter's open moment on Linux

Measured in a Debian 13 container (kernel 6.18.58, nft 1.1.3) on a busy PC, with real frames out of `veth` ports; not on a board, and not over the air.

- The kernel takes the chain before there is a port, and it stops the frames of a port that comes later, also when the port is made anew: no
  open moment.
- Without that, as on a kernel that refuses it (tried by emptying the rules while a port is made): at most 0.1 seconds from the port's
  creation to the chain, 20 tries. Before, only the next look set it: 200 ms apart during a start, 5 seconds apart later.

### 17.7 The virtual machine

30 December 2026: all tests of §12.2 passed on one version of the package (amd64, Debian 13, kernel 6.12, simulated radios).

| Question | Answer |
|---|---|
| Devices of one network on one access point, all sending without a pause, unicast to the other's MAC | 0 frames at the receiver's radio: while running, over three starts, with hostapd, segapd and both killed, and when the switch is turned. In the same moments 250 to 700 frames went between two devices that may see each other |
| After `nft flush ruleset` | 7 to 12 frames (20 a second sent) within a network until the rules were back after 0.4 to 0.7 s; none into another network |
| Beside systemd-networkd | Its restart and reload cost a device no packet, SegAP's rules stay; without SegAP's settings networkd deletes a foreign rule. After a stop everything is as before |
| `stop`, `apt remove` and `apt purge` | Links, addresses, rules, routes, firewalls, sysctls, NetworkManager's list, files and accounts are as before |
| The power goes during an apply (five moments) or an upgrade (two phases) | The confirmed settings, or one whole version, each time |
| A silent gateway | The change goes back after 23 to 30 s; before a correction it took up to 65 s |
| A cable that was out for a moment | It is used again within 5 s; before a correction it took up to 15 s |
| Cable and own Wi-Fi to the same router, whose packets for the Wi-Fi come in by the cable for a while | Nothing is undone. Before a correction the first start was undone for "a silent gateway" |
| Hostapd killed three times in a row | The device is back after about 6, 55 and 102 s: each new start waits longer |
| An upgrade in the web page | The device has the internet again 14 to 17 s after the click |
| Memory (its own part, amd64) | segapd 18 to 21 MB, root helper 7, each hostapd 1.2, each dnsmasq 0.6, `nft monitor` 5 |
| At rest | 1.3 programs a second (1.7 since the transmit power is read again every 5 seconds, two radios), 0.6 to 1 s of processor time in two minutes |

Seen there, and left as it is:

- **A new device's first question to the DNS server can be lost.** Its address is let through when segapd next reads the leases, up to 2 seconds
  after DHCP. Programs ask again, most after 5 seconds.
- A change of what a network may reach ends *all* its connections (§7.2), downloads from the internet too. Other networks' go on.
- A new connection of the Pi, or one that comes back, is used by the networks within 5 seconds.
- After a first start that was undone the Pi has no country again, and SegAP can't be started by hand until the first steps are done anew. The status
  says both.
- `iw dev`, `iw reg` and `iw phy` make the kernel look for modules named after these words, two short programs per call. Harmless.

**Only a real Pi can show** (§17.8 has the first results): the built-in chip and USB adapters with their firmware and drivers, USB errors, a hub that lacks power, a radio that goes deaf,
real signals and interference, a home router that announces a country, arm64 with kernel 6.18, memory and times there, the SD card in a power
cut, HaLow boards, Tailscale over the internet, the USB port, heat.

### 17.8 The program on a real Pi

30 December 2026: a Zero 2 W (415 MB, Raspberry Pi OS Trixie, kernel 6.18, NetworkManager with netplan) that is reached only over its network: a USB
cable adapter and its own Wi-Fi. An RTL8192CU and an RTL8812CU on a powered hub. The devices: a PC with a USB Wi-Fi adapter, and a router's
radio as a station, both 2.4 GHz only. The set-up went through `segapd ctl`, not the web page.

**Seen to work**

| Question | Answer |
|---|---|
| Installation, first network, stop, purge | The Pi could be reached all the time: the way in over the cable never failed. (Its own Wi-Fi did, several times, with the RTL8192CU: below.) After the purge addresses, routes, rules, firewall and forwarding are as before; the country stays until the next restart |
| A password per network | Right subnet, address and DNS with both; internet, over the cable only |
| A guest network, IPv4 | No way to the home, the other network, or the Pi's SSH and web page at any of its addresses. With the rules opened for 22 seconds the home, SSH and pings answered. The page didn't: it doesn't listen on SegAP's networks |
| The same by IPv6 | The Pi's own addresses don't answer; with the rules opened its link-local one did. The home by IPv6 wasn't tried |
| Two devices of one network, not to see each other | 0 frames each way: running, after segapd or hostapd was killed, after stop and start (RTL8192CU), and on the RTL8812CU. By IPv6 0 of 4 pings (a first count of 4 was the test's: it took Windows' "Request timed out" for answers). With the switch on, 583 and 594 frames arrived at one of them, and 291 and 294 of 300 datagrams at the other. That control ran on a quiet access point; the one with a killed hostapd failed, because the device didn't come back (RTL8192CU) |
| segapd killed | Back after 7.4 s; hostapd ran on |
| Our tables deleted, or everything (`nft flush ruleset`) | Back after 0.5 and 0.9 s |
| A silent home router | Noticed after 27 s, the change taken back after 37 s |
| Upgrade, way back by hand, way back by itself from a broken version | The settings stay. (The upgrade's plan was written by hand: there is no release to fetch) |
| Restart | Both ways in and SegAP come back; an adapter whose name had changed was found by its MAC |
| 30 minutes, two devices, light traffic, RTL8812CU | 1800 of 1800 pings each, no new USB error, memory flat |

**Numbers**

| What | Value |
|---|---|
| Package; installed | 3.8 MB; 12.2 MB |
| apt until the service runs | 46 s |
| An apply until the access point is up | 10.8 s |
| Restart: SSH; the page; a device has the internet again | 44 to 56 s; 46 s; 60 s |
| Hostapd killed: the access point; a device is back | 8 s; 8 to 12 s |
| Upgrade: the Wi-Fi is away | about 33 s |
| segapd; root helper; hostapd (resident) | 22 to 24 MB; 9 to 12 MB; 8 to 9 MB |
| Memory available: before the installation, with two networks, under load | 229, 214, 200 MB |
| Processor at rest: segapd; the whole Pi | 3 % of one core; 1.3 % of four |
| One device down / up, 2.4 GHz, 20 MHz (RTL8192CU) | 32 / 28 and 37 / 41 Mbit/s, two at once 23 + 20 down; the Pi's processor at 4 to 7 % |

**Found there and corrected**

- "iw dev ... set txpower" succeeds and changes nothing while an access point of these adapters runs. SegAP looks at the result and sets the
  whole radio, if that is its own alone, already before hostapd starts. The power is read again with every look, because the country can change
  when the Pi's own Wi-Fi connects again.
- netplan's file for NetworkManager wins over the package's: §7.3.
- The first blocked device, and the last one that was unblocked, made the access point start again: 8 seconds without Wi-Fi for everybody. The
  block list changes without a restart now (§6.1; seen in the virtual machine, and on the Pi on 1 January 2027).

**Not good enough, and open**

- **The RTL8192CU is no good as an access point.** With one device 2 of 7 starts, with two about half of them went wrong: devices connect and get
  no data, and at times the Pi's own Wi-Fi loses the home at the same moment. hostapd alone, without SegAP, did it too (1 of 6). The RTL8812CU
  on the same channel: 6 good starts of 6, but it has a fault of its own after USB errors, which didn't come that day (§17.2). The cause isn't known. SegAP showed such an access point as up and did nothing about it. Now it warns of the
  adapter, takes another one by itself, and starts a bad one again (§6.1). That was tested with a fault made at the device, in the virtual machine; what it does
  with this adapter is in §17.9 to §17.11.
- With the RTL8192CU on 2.4 GHz the Pi's own Wi-Fi lost the home several times. The guard then takes the last change back, or stops SegAP for 10
  minutes: as designed, but hard to understand for a user.
- **The bus itself is still not to be trusted.** An hour after the tests, with SegAP stopped, the powered hub dropped off twice within 5 seconds, with
  both adapters and the cable adapter; the cable's connection was back after 12 seconds. No error came before it; the cause isn't known. The Pi's
  own Wi-Fi went on. How a running SegAP gets through that, with devices, wasn't seen.
- Raspberry Pi OS keeps the journal in memory only: after a restart SegAP's log from before was gone, also when that restart was the user's remedy.
  SegAP keeps a small copy on the card since then (§5.6; seen on the Pi: §17.9).
- **Not tried:** a phone, a device on 5 GHz (the access point ran there for 8 minutes without one), the remedy for a deaf radio, the devices'
  internet when the cable fails, and what else §12.4 names.

### 17.9 Version 0.9.4-1 on the Raspberry Pi, 1 January 2027

The Zero 2 W of §17.8, kernel 6.18.65, one device (the Pi's other adapter in a network namespace, so a few centimetres away), 2.4 GHz.

**Seen**

- Upgrade from 0.9.3-1 and, after a purge, `install.sh` with the public download (48 s): the Pi's own network was the same before and after.
- RTL8812CU: 6 of 6 starts good. Two networks: joined after 0.6 s, address after 0.7 to 4 s. The guest reached nothing at home, and neither SSH nor the
  page of the Pi (IPv4). In the first 1 to 2 s after the address some pings to the gateway get lost; the cause isn't known.
- Blocking: off after about 1 s, hostapd's process the same.
- `segap-rtw88-usb install`: 51 s and 48 s, at least 93 MB of memory left, the page answered 23 of 23 requests. Loaded without a restart the access point was
  back 28 s after the stop. 10 minutes of traffic (175 MB each way): gateway 600 of 600 pings, no false restart, no kernel message. There were no USB errors
  that evening, so the cure itself wasn't seen again. `remove` left nothing.
- A restart with two networks on: page after 54 s, both networks back, the log from before it is there.

**RTL8192CU as an access point:** of ten starts 1 was good, 5 gave no data, 4 were half bad. Eight more, 30 s each: 3 good, 1 without data, 3 without any connection, 1 half bad.

- The starts without data were noticed each time, 18 to 57 s after the access point was up; 3 of 5 worked after the restart. Once three restarts didn't
  help, the third with the driver loaded again.
- **Half-bad starts weren't noticed.** The device joins, gets data for about 2 s, loses the access point (reason 4) and joins again: 40 times in 300 s, and nothing
  in the log. In `wifi/trial.go` each visit answers at first, so TryFresh holds the verdict back, and `sample()` begins anew with every visit. The version after
  0.9.4-1 counts such visits and starts again (§6.1). As first written it noticed none of four with this adapter (§17.10); corrected, it noticed all of five (§17.11).
- **Open:** a start in which the password exchange never ends isn't noticed either; it looks like a wrong password. (0.9.5-1 has a rule for it when a device was connected in the start before, §6.1, which noticed none of four with this adapter: §17.11.)
- Choosing this adapter gave no warning in the answer to `apply` or in `status`, only in `platform_get`. The version after 0.9.4-1 gives it in all three, in the same words.

**Not repeated with this version on the Pi:** two devices at once, so their separation; the PC's test adapter was switched off.

### 17.10 Version 0.9.5-1, without root, on the Raspberry Pi, 2 January 2027

Before its release: the package of GitHub's run for commit 823054f, on the Zero 2 W of §17.8, with one device on 2.4 GHz. Installed with apt from
the file. The USB hub didn't drop out, the kernel reported no WARNING, BUG or Oops, and the way in was never lost.

**As it was tested it couldn't be released, because of fault 1 below. Faults 1 and 2 were corrected on the same day, and the corrections were then tried on this Pi: §17.11.**
Everything else about running without root worked.

**Seen, with the RTL8812CU**

| Question | Answer |
|---|---|
| Upgrade from 0.9.4-1 with three networks on, one with a Tailscale of its own (not signed in) | 54 s. Access point away for 34.5 s, a device without its network for 38 s, the page for about 16 s. The SSH session stayed. Settings, the node's machine key, firewall rules and routes as before |
| Who runs as what | segapd, hostapd, dnsmasq and the node's tailscaled as `segapduser`; only the root helper as root. segapd and dnsmasq have three rights, hostapd and tailscaled two. The three folders are `segapduser`'s, 0700 |
| Two networks | Address, DNS and internet in both. The guest reached neither the home, nor the other network, nor SSH and the page at any of the Pi's IPv4 addresses |
| Blocking | The device is thrown out and gets in with neither password; hostapd's process stays the same |
| A change that nobody confirms (limit 30 s) | Taken back after 34 s |
| Stop | 2.3 s. Addresses, rules, routes, firewall, sysctls, DNS and the files in `/etc` as before |
| A node without root | "Needs login" after 16 s, and a login link (not opened). It has a user and a network namespace of its own, and sees neither `/etc/segap` nor the sockets of segapd and the helper. Until somebody signs in, its network has the normal internet, and the status says that the exit node isn't in use |
| The repaired driver | It stays through the upgrade. `remove` 14 s, `install` 62 s with at least 98 MB of memory left, the page answered 124 of 124 requests. Loaded again through the root helper: 1 s, the access point back after about 10 s |
| A restart with the networks on | Page after 52 s, SSH after 55 s, all three networks back, the log from before it is there, no failed unit |
| 10 minutes | 588 of 588 pings, no false restart |
| `kill -9`, once each | segapd runs again after 5.3 s, the root helper after 2.2 s, tailscaled after 6.9 s. No ping was lost, and the guest got no answer from the home in about 800 tries while segapd and the helper were killed |
| Back to 0.9.4-1 (`dpkg -i --force-downgrade`), and up again | 19 s and 62 s; a device without its network for 27.7 s and 38 s. Same settings and machine key, nothing of `segapduser`'s runs on under the old version, all three networks work each time |
| Purge with the networks on, then a new installation | 76 s and 47 s. The network as before, the user and both groups gone, no file without an owner |

| At rest, three networks | 0.9.4-1 | 0.9.5-1 |
|---|---|---|
| segapd: processor, resident memory | 1.5 % of a core, 19 MB | 1.6 %, 22 MB |
| Root helper | 7 MB | 14 MB |
| The whole Pi: processor, memory available | 1.4 %, 208 MB | 1.5 %, 177 MB |
| The page's answer | 0.03 to 0.045 s | 0.03 to 0.07 s |

The node's tailscaled takes 38 MB (its own part 26 to 30), and `tailscale up` about 20 MB more while it waits for the login.

**Fault 1, corrected since: a node that leaves one question unanswered is lost.** The network's Tailscale stays at "starting" and its login
link is gone, until the node is started again. By the code an exit node that is in use counts as unusable after 15 seconds, so that network then goes out by the
normal internet for good; not seen, as there was no login (seen since in the virtual machine). 0.9.4-1 doesn't have this fault.

- It came by itself once in about 20 starts of a node, right after signing out and in again, and didn't end in over a minute. 12 restarts in a row, counted
  separately, were all good. It comes every time when tailscaled is paused for 12 seconds (`SIGSTOP`): 180 seconds after it went on, the node was still at
  "starting", while `tailscale status` at the same socket answered.
- The cause is in `ts/manager.go`. After any error `probe()` takes the node's socket anew: `takeSocket` makes a second name for it and moves that over the
  first one with `mv -f -T`. If tailscaled is still the same, both names are the same file already, and `mv` refuses ("are the same file", coreutils 9.7).
  That counts as no answer, so each later round ends the same way.
- Corrected: when both names are the same file there is nothing to do, and the third name is deleted. When no new name can be made (Tailscale has put a link there, or its socket is gone), segapd
  asks at the one it has. Only one at a time takes a socket, so none can move what another one has looked at. `TestTheSocketOfANodeIsItsOwn` has all these states with real files and Debian's `ln` and `mv`;
  16 pauses the stand-in for 12 and for 40 seconds with the exit node in use, 17 the real Tailscale.
  After 12 seconds the network's internet went on through the exit node within 0.1 s; in one of four such pauses it also had the normal internet for about 3 s, probably
  because the 15 seconds of the next point were over by then. After 40 it had had the normal internet from about the twelfth second on, and was back at the
  exit node after 2 s. Without the correction 16 shows the network at the normal internet until Tailscale is started again.
- **One slow answer doesn't cost the exit node.** segapd asks every 5 seconds and waits 5 seconds for the answer; after a failure it asks again at once. Only when nothing was answered for 15 seconds, which takes two or
  three questions in a row, is the exit node no longer used, and the first answer brings it back. So it was in 0.9.4-1. (While Tailscale is paused nothing goes through the exit node either way.)
- No other `mv` or `ln` of SegAP's can meet two names of one file: each moves a file that it has just written or copied.

**Fault 2, corrected since: half-bad starts of the RTL8192CU weren't noticed.** Of ten starts 2 were good, 4 gave no data, 4 were half bad (20 to 24 losses in 240 s).

- **No data:** noticed each time, 18, 18, 133 and 151 s after the device began to try. Starting again made 1 of the 4 good. One was half bad afterwards, and
  after two nobody could connect any more, which SegAP didn't notice. Since then there is a rule for it (§6.1), which doesn't help with this adapter (§17.11). (One more start without data, beside the ten, was
  noticed and good afterwards.)
- **Half bad:** none of 4 noticed; log and status had only the general warning about this adapter. By hostapd's times each visit lasts 1.9 to 2.0 s and ends with
  the device's goodbye. `begins()` in `wifi/lost.go` counts such a visit only when SegAP's last question stayed unanswered and the device is back within
  6 seconds. But the real device answered each question within about 1 ms until it left, and about half of the time it came back later, up to 33 s.
- **Corrected** by what the device says: by the device's own log each of these goodbyes had the reason 4, "I hear nothing of you any more", and somebody who leaves gives 3 or 8. So with
  this driver a short visit with that goodbye counts, when the device is back within 35 seconds (§6.1). To count every short visit with a goodbye, whatever its reason, would also have worked for the
  recorded times (115, 59, 59 and 46 s, and never in the two good starts), but with a sensor that wakes up every few seconds the access point would have been started again and again.
- With returns as recorded, the unit tests notice it after 83 seconds at the latest. In the machine (test 14: the same visits over the air, Debian's hostapd) it took 50 to 65 seconds, and a start
  that nobody gets into was noticed after 27 to 48; a device that leaves as often because it wants to changes nothing. What it does with the adapter itself is in §17.11.
- No false alarm in a good start; one that was left on for 10 minutes had 587 of 587 pings.

**GitHub's run for that commit is red,** for a fault of its message: it names the machine's test "73", and `vm.py` takes only the full name, `73-from-root`. So that
test didn't run on this commit, and the upgrade that is cut at every step was skipped. Every other job that ran was green.

**Not tried:** a real login and an exit node in use; the board's own node of SegAP's (the Pi has a Tailscale of its own, and then SegAP starts none); an upgrade with a
download, by the page or `install.sh` (there was no release to fetch); the guest's way to the home and the Pi by IPv6; two devices at once, so their separation; a phone;
5 GHz; a HaLow board; the board's own USB port; a power cut during the upgrade. The raw records were deleted on the Pi before they were copied; the numbers are
from the notes made during the test.

### 17.11 The corrections of 0.9.5-1 on the Raspberry Pi, 2 January 2027

Before the release: the package of GitHub's run for commit bc897e3, on the Zero 2 W of §17.8 with kernel 6.18.65, one device on 2.4 GHz, five hours. The program
that was installed and ran had the checksum of the one in the package.

**Both corrections of §17.10 work with the real parts, and nothing was found in them that stands against a release.** Two things stay open: a start of the
RTL8192CU that nobody gets into isn't noticed, and the RTL8812CU has a fault of its own that is older than this version.

**Fault 1, a node that leaves a question unanswered**

| Done | Seen |
|---|---|
| tailscaled paused for 12 s, 4 times (once after the upgrade below), and for 40 s, 3 times | The state was back within 0.1 s each time, with the same process and the same login link, and stayed. In the long pauses the status said "starting" after 11 to 13 s. The log shows the corrected path each time |
| Signed out and in again, 10 times; and 10 times with a login that came too early and was refused | A new link after 2.9 to 3.9 s, and after 8.4 to 9.1 s. None stayed at "starting" |
| tailscaled killed, 5 times; paused for 8, 11 and 14 s and then killed | Back each time, with a link about 7 s after its new start. That start waits longer each time, by design (5 to 80 s) |
| segapd killed, 5 times | Runs again after 5.3 s, the link is there after 9.4 s, the same tailscaled |

During the kills 2186 of 2186 pings were answered. Nobody signed in, so what an exit node in use does meanwhile has been seen in the virtual machine only.

**Fault 2, the RTL8192CU:** 32 complete starts, each with a device that tries to get in. (8 more were cut off: below.)

| The first start was | Starts | Noticed | Good after SegAP's new starts |
|---|---|---|---|
| good | 14 | – | none was started again |
| without data | 11 | 11, after 11 to 187 s | 10: after the first new start 5, the second 4, the third (driver loaded again) 1 |
| half bad | 5 | 5, after 27, 28, 28, 34 and 67 s | 1, after the first |
| one that nobody gets into | 2 | 0, as §6.1 says | – |

- The times count from the device's first try. hostapd does receive the goodbyes with reason 4 from real devices, five of five in each of these half-bad starts, and
  `wifi/lost.go` noticed them by five lost visits. In the morning, without its first rule, it had noticed none of 4.
- So starting again helps against a start without data, and rarely against a half-bad one. Of the 5 that didn't become good, one was half bad again after three new starts;
  SegAP said so and named the time of its next try. In the other four nobody got in any more after a new start.
- **A start that nobody gets into any more wasn't noticed: 0 of these 4, in 151 to 208 s.** `wifi/shut.go` wants three attempts at the password exchange. The device made two in three of
  the cases and none in the fourth: it waits longer after each failure. Whether SegAP notices it later is unknown, as the case didn't come again while it was watched for longer. With two
  attempts as the limit it might have noticed three of the four; what false alarms that brings hasn't been looked at.
- **No false alarm.** None of the 25 starts that were good, at once or later, was started again. A good one was left on for 11 minutes while the device left and came back six times (5 to 60 s away, with and
  without its radio switched off): 517 of 517 pings, the same hostapd. The harder case, six visits of 6 to 15 s before any device had stayed for 20 s: 294 of 294. With the RTL8812CU: 482 of 482 and 173 of 173.
- **The Pi's own Wi-Fi** lost its connection in the 8 starts that were cut off, and SegAP stopped itself, as it should. That began after the Pi had moved to another, weaker network by itself: there
  4 of 15 starts, before that 0 of 14 (counted up to 11:18). Both were on 2.4 GHz; SegAP warns about that.

**New: the RTL8812CU sometimes starts silent.** The status says "running" and hostapd says ENABLED, but neither the device nor the Pi's own Wi-Fi hears the access point. The adapter still
receives: it heard other devices, and 22 to 23 networks when it was asked for a scan. SegAP doesn't notice.

- First seen in 12 starts in a row, after the adapter had been the test's *device* for three hours and then one good start. Stopping and starting didn't help. After a scan with the adapter as a station, while
  SegAP was stopped, the next start was heard again.
- Then 30 starts in a row, with stops in between: all good.
- On purpose, the adapter used as a device first and then started as an access point: 7 of 18 starts were silent, and **5 of 18 with the public 0.9.4-1. So it isn't a fault of this version.** The start after a silent one was good in 4 of 6 cases.
- In some of these starts, not in all, the kernel says "failed to do dpk calibration". 9 of these 12 silent starts (7 and 5) came when SegAP was started about 5 s after a stop, but so were the 30 good ones. It looks like the driver or the
  chip; **the cause isn't known**, and whether loading the driver again or plugging the adapter in again helps hasn't been tried.
- The repaired driver (`segap-rtw88-usb`) was in use the whole time. Whether the kernel's own does it too wasn't tried.
- An idea for a later version: after a start, let another radio listen for the access point's beacons where there is one.

**Package**

| Question | Answer |
|---|---|
| Purge | 70 s, nothing left |
| Upgrade from the public 0.9.4-1 with three networks on, one with a Tailscale of its own (not signed in) | 60 s. Access point away for 36.7 s, a device without its network for 40 s, the page for about 12 s. Settings and the node's machine key as before, no failed unit, everything but the helper as `segapduser` |
| A restart with the networks on | SSH after 62 s, all three networks and the node back, no failed unit |

**The USB hub** had dropped out two hours before the test began ("disabled by hub (EMI?)"), with both adapters and the cable adapter, and came back only when the Pi was restarted. It didn't
happen during the test. The cause still isn't known.

**Small, and open:** the first answer to `apply` after SegAP had been stopped warned that the Pi's own Tailscale isn't running, although it was. The warning was gone from the status at once.

**Not tried:** what §17.10 names, except the pauses. Also: a device that disappears without a goodbye; somebody outside who forges goodbyes, with the real adapter.
