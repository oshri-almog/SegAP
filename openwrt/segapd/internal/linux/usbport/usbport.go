// Package usbport runs the board's own USB device port (OTG): to the computer, phone or router on the cable the board
// is one USB device with a console and a network adapter. The network's role is off, lan or wan, the HaLowRouter's
// usb.mode values; the console is there in every role (openwrt/PI-USB-PORT-DESIGN.md).
//
// Nothing here needs the daemon: the boot unit brings the port up (`segapd usbport up`), a second unit watches it
// (`segapd usbport watch`: the way back from a change nobody confirmed, a clash of addresses, a lost firewall table),
// and a third answers on the console. The daemon and the command line only write what they want into Pending.
//
// Files:
//
//	usbport.go  the settings, their checks and files
//	address.go  the port's address and what it must not clash with
//	ident.go    the serial number and the MACs
//	gadget.go   the USB device in configfs
//	guard.go    the firewall table of the port
//	dhcp.go     the DHCP server (dnsmasq), the DHCP client (udhcpc), the WAN role's route and DNS
//	port.go     bring the port into a role; set, keep, revert, get
//	zone.go     what SegAP's firewall has to know of the port
//	watch.go    the watcher's step
//	console.go  the console's commands
//	cli.go, *_linux.go  the command line and what needs the kernel
package usbport

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"regexp"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// Dev is the port's network interface. The name doesn't start with "segap": such an interface could never be an uplink.
const Dev = "usbotg0"

// The roles.
const (
	Off = "off" // the network is only for managing the board
	Lan = "lan" // the board serves the device on the cable
	Wan = "wan" // the board gets its internet from the device on the cable
)

// The places of the port. They are root's, as the port is: segapd only reads them. A change that waits for its confirm is only in RunDir: File keeps the old settings until the
// change is kept, so a restart or a power cut brings the old role back without anything having to undo it.
const (
	File     = platform.RootEtcDir + "/usbport.json"
	PrevFile = platform.RootEtcDir + "/usbport.prev.json"
	IDFile   = platform.RootEtcDir + "/usbport-id.json"
	RunDir   = platform.RootRunDir + "/usbport"

	stateFile   = RunDir + "/state.json"
	pendingFile = RunDir + "/pending.json"
	seenFile    = RunDir + "/seen"
	noticeFile  = RunDir + "/notice"
	downFile    = RunDir + "/down"
	lockFile    = RunDir + "/lock"
	guardFile   = RunDir + "/guard.nft"
	dnsmasqConf = RunDir + "/dnsmasq.conf"
	leaseFile   = RunDir + "/dhcp.leases"
	wanFile     = RunDir + "/wan.json"
)

// LanConfig is the role lan.
type LanConfig struct {
	IP           string   `json:"ip"` // the board's address, always /24; "": SegAP chooses one
	OfferGateway bool     `json:"offerGateway"`
	Internet     bool     `json:"internet"`
	HomeNetwork  bool     `json:"homeNetwork"`
	HomeRoute    bool     `json:"homeRoute"` // without internet: tell the connected device the way to the home network
	CanReach     []string `json:"canReach"`  // ids of SegAP networks
}

// gateway: the board offers itself as the way to the internet.
func (l LanConfig) gateway() bool { return l.OfferGateway && l.Internet }

// routes: it gives routes to single networks instead.
func (l LanConfig) routes() bool { return l.OfferGateway && !l.Internet }

// WanConfig is the role wan.
type WanConfig struct {
	DHCP    bool   `json:"dhcp"`
	IP      string `json:"ip"`
	Prefix  int    `json:"prefix"`
	Gateway string `json:"gateway"`
	DNS1    string `json:"dns1"`
	DNS2    string `json:"dns2"`
	Prefer  string `json:"prefer"` // last | first: before or after the board's other ways to the internet
}

// inForce is w without what DHCP leaves unused: the address and, as on the HaLowRouter, the DNS servers.
func (w WanConfig) inForce() WanConfig {
	if w.DHCP {
		return WanConfig{DHCP: true, Prefer: w.Prefer}
	}
	return w
}

// Config is usbport.json. It belongs to the board: neither a config set nor the server changes it.
type Config struct {
	Role          string    `json:"role"`
	Lan           LanConfig `json:"lan"`
	Wan           WanConfig `json:"wan"`
	Manage        bool      `json:"manage"`        // SSH and the web page over USB in lan and wan
	HostMaySwitch bool      `json:"hostMaySwitch"` // the device on the cable may change the role over the console
}

// Default is the port without a settings file.
func Default() Config {
	return Config{
		Role:   Off,
		Lan:    LanConfig{OfferGateway: true, Internet: true, HomeNetwork: true, CanReach: []string{}},
		Wan:    WanConfig{DHCP: true, Prefix: 24, Prefer: "last"},
		Manage: true, HostMaySwitch: true,
	}
}

// Load reads the stored settings: those that are kept, not a change that still waits. Without a file they are the
// default; with an unreadable one too, and the error says so.
func Load(s system.System) (Config, error) {
	data, err := s.ReadFile(File)
	if system.IsNotExist(err) {
		return Default(), nil
	}
	if err == nil {
		var c Config
		if c, err = Merge(Default(), data); err == nil {
			err = c.Check()
		}
		if err == nil {
			return c, nil
		}
	}
	return Default(), fmt.Errorf("the USB port's settings can't be read, it stays off: %w", err)
}

// Current are the settings in force: those of a change that waits for its confirm, once it is made, else the stored.
func Current(s system.System) Config {
	if p := loadPending(s); p != nil && p.Switched > 0 && !p.Undo {
		return p.To
	}
	c, _ := Load(s)
	return c
}

// Merge is base with the keys of data over it. An unknown key is an error.
func Merge(base Config, data []byte) (Config, error) {
	c := base
	c.Lan.CanReach = append([]string{}, base.Lan.CanReach...)
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&c); err != nil {
		return base, err
	}
	if dec.More() {
		return base, errors.New("more than one JSON value")
	}
	return c.normal(), nil
}

func (c Config) normal() Config {
	c.Lan.IP = strings.TrimSpace(c.Lan.IP)
	seen := map[string]bool{}
	reach := []string{}
	for _, id := range c.Lan.CanReach {
		if !seen[id] {
			seen[id] = true
			reach = append(reach, id)
		}
	}
	c.Lan.CanReach = reach
	w := &c.Wan
	for _, v := range []*string{&w.IP, &w.Gateway, &w.DNS1, &w.DNS2} {
		*v = strings.TrimSpace(*v)
	}
	return c
}

var idRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// Check says what is wrong with the settings themselves; whether an address is free now is Port.Set's to know.
func (c Config) Check() error {
	switch c.Role {
	case Off, Lan, Wan:
	default:
		return errors.New("the role must be off, lan or wan")
	}
	if c.Lan.IP != "" {
		ip, ok := config.ParseIPv4(c.Lan.IP)
		if last := ip & 255; !ok || !config.IsPrivate(ip) {
			return errors.New("the address for LAN must be a private one like 192.168.180.1, or empty for automatic")
		} else if last == 0 || last == 255 || last >= dhcpFirst && last <= dhcpLast {
			return fmt.Errorf("the address for LAN can't end in %d: .0 and .255 are no addresses, .%d to .%d are for the connected device",
				last, dhcpFirst, dhcpLast)
		}
	}
	for _, id := range c.Lan.CanReach {
		if !idRe.MatchString(id) {
			return errors.New("a network the connected device may reach has no valid id")
		}
	}
	w := c.Wan
	if w.Prefer != "last" && w.Prefer != "first" {
		return errors.New("prefer must be last or first")
	}
	if !w.DHCP {
		ip, ok := config.ParseIPv4(w.IP)
		gw, gok := config.ParseIPv4(w.Gateway)
		switch {
		case !ok || !gok:
			return errors.New("WAN without DHCP needs the board's address and the gateway")
		case checkWan(ip, w.Prefix) != nil:
			return checkWan(ip, w.Prefix)
		case !hostAddress(gw, w.Prefix):
			return errors.New("the gateway for WAN can't be used by a device")
		case ip == gw || !config.InSubnet(gw, ip, w.Prefix):
			return errors.New("the gateway for WAN must be another address in the same subnet")
		}
	}
	for _, d := range []string{w.DNS1, w.DNS2} {
		if d != "" && !config.ValidIPv4(d) {
			return errors.New("a DNS server for WAN is not an address")
		}
	}
	return nil
}

func hostAddress(ip uint32, prefix int) bool {
	return ip>>24 != 0 && ip>>24 != 127 && ip>>28 < 14 && ip != config.Network(ip, prefix) && ip != config.Broadcast(ip, prefix)
}

// checkWan says why the board doesn't take ip/prefix as its address in the role wan. The cable's subnet gets a route, which
// goes before the default route of the board's other connections whatever its metric is. A wide or a public network would
// draw their traffic onto the cable.
func checkWan(ip uint32, prefix int) error {
	switch {
	case prefix < 16 || prefix > 30:
		return errors.New("the subnet size for WAN must be 16 to 30")
	case !config.IsPrivate(ip) && ip>>22 != 100<<2|1 && ip>>16 != 169<<8|254: // and 100.64.0.0/10, 169.254.0.0/16
		return errors.New("the address for WAN must be a private one like 192.168.137.2")
	case !hostAddress(ip, prefix):
		return errors.New("the address for WAN can't be used by a device")
	}
	return nil
}

// needsConfirm: going from c to n changes how the board can be reached. Everything else is stored at once. (The page
// decides the same before it asks: server/pi-web/src/pages/usbport/usbPort.ts, needsKeep.)
func (c Config) needsConfirm(n Config) bool {
	reach := func(x Config) Config {
		r := Config{Role: x.Role, Manage: x.Manage}
		switch x.Role {
		case Off:
			r.Manage = false // SSH always is open there
		case Lan:
			r.Lan = LanConfig{IP: x.Lan.IP, OfferGateway: x.Lan.gateway()}
			if x.Lan.routes() { // a route that is taken back needs a re-plug
				r.Lan.HomeRoute, r.Lan.CanReach = x.Lan.HomeNetwork && x.Lan.HomeRoute, x.Lan.CanReach
			}
		case Wan:
			r.Wan = x.Wan.inForce()
		}
		return r
	}
	return !reflect.DeepEqual(reach(c), reach(n))
}

// Pending is a change that still can go back by itself.
type Pending struct {
	From     Config  `json:"from"`
	To       Config  `json:"to"`
	By       string  `json:"by"`       // ByHost | ByUser
	Made     float64 `json:"made"`     // these are seconds since boot: a board has no clock at boot
	Switched float64 `json:"switched"` // 0: not yet
	Deadline float64 `json:"deadline"` // of a change that is made
	Address  string  `json:"address"`  // the new one, "" when it isn't known
	Tries    int     `json:"tries"`
	Undo     bool    `json:"undo"` // it is going back
	Why      string  `json:"why"`
}

// Who asked for a change, which decides how it is confirmed.
const (
	ByHost = "host" // the device on the cable, over the console: kept when the new link works
	ByUser = "user" // a person, on the web page or a command line: kept with Keep
)

const (
	switchDelay = 2.0 // the answer gets out before the link goes
	hostWait    = 90.0
	userWait    = 180.0
)

func (p *Pending) wait() float64 {
	if p.By == ByHost {
		return hostWait
	}
	return userWait
}

func loadPending(s system.System) *Pending {
	p := &Pending{}
	if !readJSON(s, pendingFile, p) || p.To.Role == "" {
		return nil
	}
	return p
}

func readJSON(s system.System, path string, v any) bool {
	data, err := s.ReadFile(path)
	return err == nil && json.Unmarshal(data, v) == nil
}

func writeJSON(s system.System, path string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	return s.WriteFile(path, append(data, '\n'))
}

func readTrim(s system.System, path string) string {
	data, err := s.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.Trim(string(data), "\x00 \t\r\n")
}
