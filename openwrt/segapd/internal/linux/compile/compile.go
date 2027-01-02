// Package compile turns the rendered plan into what a plain Linux runs (Plan.Os): hostapd's and dnsmasq's files and
// the nft tables. It is pure: no files, no commands.
//
// It reads the renderer's own sections (firewall zones, rules and forwardings, the access points, dnsmasq's lines) and
// decides nothing the renderer has decided. Their vocabulary is small and closed: a section, option or value that is not
// known here is a Problem, so a rule added to the renderer later can't get lost silently.
package compile

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/usbport"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// Options are the facts of the device a plan is made for.
type Options struct {
	Platform platform.Settings
	Radios   []platform.Radio // facts.RadiosIn with Platform.Country: a new country changes the channels
	GuiPort  int              // the web GUI's port, closed to SegAP's networks (0: platform.GuiPort)

	// SshPorts are sshd's ports, closed to SegAP's networks as well (none: 22).
	SshPorts []int
	// Auto is the channel to take for "auto" on a band: the one in use while SegAP runs (a new choice restarts the
	// access point), else the quietest by a scan. Missing or not allowed: compile picks one without a scan.
	Auto map[string]int
	// Running are the radios SegAP's access points run on now (band -> permanent MAC). A choice that is SegAP's own stays
	// with them: another one would only throw everybody out.
	Running map[string]string
	// CloseForward: SegAP switched ip_forward on, and nobody else asks for it: the device must not start to route
	// between its other interfaces.
	CloseForward bool
	// UsbLan is the board's own USB port in the role LAN (usbport.LanZone; nil: it isn't in that role, or there is none).
	UsbLan *usbport.Zone
	// NoNodes is why SegAP can't run the networks' Tailscale nodes on this device at all, as the end of a sentence ("": it can). A
	// network with an exit node then has no internet: it must not go out by the way its exit node was chosen to avoid. (An exit
	// node that is only out of reach is another matter: until it is back the network uses the normal internet, as on a router.)
	NoNodes string
	// Idle: SegAP runs without a Wi-Fi country, for the USB port, which isn't in the role LAN now. The plan serves nothing.
	Idle bool
}

// The files and the systemd units that read them. The password and block lists can be read again without a restart.
const (
	DhcpConf = platform.RunDir + "/dnsmasq-dhcp.conf"
	DnsConf  = platform.RunDir + "/dnsmasq-dns.conf"
	DhcpUnit = "segap-dnsmasq@dhcp.service"
	DnsUnit  = "segap-dnsmasq@dns.service"
	// DnsPort is where SegAP's DNS listens; devices reach it only through the redirect from port 53.
	DnsPort = 10053
)

// ApUnit is the systemd unit of the access point on band.
func ApUnit(band string) string { return "segap-hostapd@" + band + ".service" }

// ApConf is its hostapd config.
func ApConf(band string) string { return platform.WifiDir + "/hostapd-" + band + ".conf" }

// PskFile, VlanFile and DenyFile are the lists that config names.
func PskFile(ifname string) string { return platform.WifiDir + "/" + ifname + ".psk" }

// VlanFile: see PskFile.
func VlanFile(ifname string) string { return platform.WifiDir + "/" + ifname + ".vlan" }

// DenyFile: see PskFile.
func DenyFile(ifname string) string { return platform.WifiDir + "/" + ifname + ".deny" }

// Adapt changes the facts before the renderer gets them: the radios SegAP uses, the wan zone made of the uplinks, the
// networks that can't run (si.Suspended).
func Adapt(c *config.Config, si *render.SysInfo, o Options) {
	if o.Platform.Country == "" && (o.UsbLan != nil || o.Idle) {
		waitForCountry(c, si)
	}
	adaptInterfaces(c, si, o)
	adaptRadios(c, si, o)
	// dnsmasq is SegAP's own: it listens where its own config says.
	si.Dnsmasq.Interfaces = nil
}

// waitForCountry suspends every network: a board that nobody has set up yet can serve its USB port all the same.
func waitForCountry(c *config.Config, si *render.SysInfo) {
	if si.Suspended == nil {
		si.Suspended = map[string]string{}
	}
	for _, g := range c.Groups {
		if g.Enabled {
			si.Suspended[g.ID] = "the Wi-Fi country isn't set"
		}
	}
}

// Compile fills p.Os from the rendered sections and adds Problems and Warnings. It leaves p.Os nil when there are
// problems, and also (without adding any) for a config that config.Validate refuses: everything below relies on that
// check, for example on names and passwords that can't hold a line break.
//
// Of the renderer's plan it also changes what a router does differently: the ports of the access points, the
// rules that keep SegAP's networks off the device's own policy routing, and the paths that only a router has.
func Compile(c *config.Config, si *render.SysInfo, p *render.Plan, o Options) {
	p.Os, p.WifiFiles = nil, nil
	if p.Acl != nil {
		for i := range p.Acl.Sets {
			p.Acl.Sets[i].File = "" // the sets are filled with nft alone (AclElements)
		}
	}
	if len(config.Validate(c)) > 0 {
		return
	}
	if o.GuiPort == 0 {
		o.GuiPort = platform.GuiPort
	}
	if len(o.SshPorts) == 0 {
		o.SshPorts = []int{22}
	}
	k := &compiler{c: c, si: si, p: p, o: o, os: &render.OsPlan{UsbLan: o.UsbLan.String()}}
	k.settings()
	k.names()
	k.suspended()
	k.withoutExit()
	k.accessPoints()
	k.dnsmasq()
	k.os.Fw = k.firewall()
	k.mainRules()
	if len(k.probs) > 0 {
		p.Problems = append(p.Problems, k.probs...)
		return
	}
	p.Os = k.os
}

// UsbLanEnds is the subnet whose open connections have to end when plan n takes the place of prev, "" for none: the USB
// port's, when it is another one now or may reach something else ("established" comes first in its chains), or when it isn't
// known what it could reach until now.
func UsbLanEnds(prev, n *render.Plan) string {
	of := func(p *render.Plan) string {
		if p == nil || p.Os == nil {
			return ""
		}
		return p.Os.UsbLan
	}
	z := usbport.Zone{}
	was := of(prev)
	if prev == nil || prev.Os == nil {
		was = of(n)
	} else if was == of(n) {
		return ""
	}
	if was == "" || json.Unmarshal([]byte(was), &z) != nil {
		return ""
	}
	return z.Net
}

type compiler struct {
	c     *config.Config
	si    *render.SysInfo
	p     *render.Plan
	o     Options
	os    *render.OsPlan
	probs []config.Problem
	own   []int // the channels of the device's own Wi-Fi beside SegAP
}

// problem keeps the first of identical ones.
func (k *compiler) problem(path, format string, a ...any) {
	n := config.Problem{Path: path, Message: fmt.Sprintf(format, a...)}
	for _, x := range k.probs {
		if x == n {
			return
		}
	}
	k.probs = append(k.probs, n)
}

func (k *compiler) warn(format string, a ...any) {
	k.p.Warnings = append(k.p.Warnings, fmt.Sprintf(format, a...))
}

func (k *compiler) file(path, text, unit string) {
	k.os.Files = append(k.os.Files, render.OsFile{Path: path, Text: text, Unit: unit})
}

var (
	countryRe = regexp.MustCompile(`^[A-Z]{2}$`)
	// ifnameRe is stricter than the kernel: these names go into nft text and hostapd's and dnsmasq's files.
	ifnameRe = regexp.MustCompile(`^[A-Za-z0-9_.@-]{1,15}$`)
)

// settings checks platform.json.
func (k *compiler) settings() {
	switch cc := k.o.Platform.Country; {
	case cc == "" && (k.o.UsbLan != nil || k.o.Idle):
		// At most the USB port is served, which needs no Wi-Fi: Adapt has suspended the networks.
	case cc == "":
		k.problem("platform.country", "Set the Wi-Fi country in the %s's web page", config.DeviceWord)
	case !countryRe.MatchString(cc):
		k.problem("platform.country", "Wi-Fi country %q must be two capital letters, such as US", cc)
	}
	bands := make([]string, 0, len(k.o.Platform.Radios))
	for band := range k.o.Platform.Radios {
		bands = append(bands, band)
	}
	sort.Strings(bands)
	for _, band := range bands {
		if bandName[band] == "" {
			k.problem("platform.radios", "Wi-Fi radio: %q is not a band (2g or 5g)", band)
		}
		if _, ok := config.NormalizeMAC(k.o.Platform.Radios[band]); !ok {
			k.problem("platform.radios", "Wi-Fi radio for %s: %q is not a MAC address", band, k.o.Platform.Radios[band])
		}
	}
}

// names checks the interface names of the device before they go into any text.
func (k *compiler) names() {
	check := func(n string) {
		if n != "" && !ifnameRe.MatchString(n) {
			k.problem("", "SegAP can't use the network interface %q: its name has unusual characters", n)
		}
	}
	for _, r := range k.si.Radios {
		check(r.Name)
	}
	for _, z := range k.si.Zones {
		for _, d := range z.Devices {
			check(d)
		}
	}
	if k.si.Usb != nil {
		for _, l := range k.si.Usb.Links {
			check(l.Iface)
		}
	}
}

// suspended says which networks are left out for now, and why.
func (k *compiler) suspended() {
	for _, g := range k.c.Groups {
		if why := k.si.Suspended[g.ID]; g.Enabled && why != "" {
			k.warn("%s is suspended: %s", g.Name, why)
		}
	}
}

// cutOff: network g's internet goes through an exit node, and no node can run.
func (k *compiler) cutOff(g *config.Group) bool {
	return k.o.NoNodes != "" && g != nil && g.UsesExitNode()
}

// withoutExit says which networks have no internet for that reason.
func (k *compiler) withoutExit() {
	for _, x := range k.p.Groups {
		if g := k.c.Group(x.ID); k.cutOff(g) {
			k.warn("%s has no internet: it is set to an exit node, and SegAP can't run Tailscale for a network on this %s: %s. "+
				"Nothing of it goes out another way. For the normal internet, take the exit node out of its settings", g.Name, config.DeviceWord, k.o.NoNodes)
		}
	}
}

// mainRules sends SegAP's networks and their Tailscale nodes to the main table before the device's own policy rules (an
// exit node of its own Tailscale, a VPN). They come after every rule of SegAP's.
func (k *compiler) mainRules() {
	for _, g := range k.p.Groups {
		k.p.Rules = append(k.p.Rules, render.Rule{Pref: render.NetMainRulePref(g.Index), Iif: g.Bridge, Table: "main"})
	}
	for _, g := range k.p.Groups {
		if slot := k.nodeSlot(g.ID); slot > 0 {
			k.p.Rules = append(k.p.Rules, render.Rule{Pref: render.NodeMainRulePref(g.Index), Iif: render.TsVeth(slot), Table: "main"})
		}
	}
}

// nodeSlot is the slot of network id's own Tailscale node (0: it has none).
func (k *compiler) nodeSlot(id string) int {
	g := k.c.Group(id)
	if k.si.Ts == nil || g == nil || !g.HasTsNode() {
		return 0
	}
	for _, n := range k.si.Ts.Nodes {
		if n.ID == id && n.Slot >= 1 && n.Slot <= render.TsMaxSlot {
			return n.Slot
		}
	}
	return 0
}

// ---------------------------------------------------------------- the renderer's sections

// options are a section's, by name.
type options map[string][]string

// one is the value of a single option ("" without it).
func (o options) one(name string) string {
	if len(o[name]) == 0 {
		return ""
	}
	return o[name][0]
}

// options reads s; an option that is not among known is a Problem.
func (k *compiler) options(s render.Section, known ...string) options {
	out := options{}
	for _, o := range s.Opts {
		if !has(known, o.Name) {
			k.problem("", "SegAP on this %s doesn't know the option %s of %s.%s (%s)", config.DeviceWord, o.Name, s.Config, s.Name, s.Type)
			continue
		}
		out[o.Name] = o.Values
	}
	return out
}

// want: the option may only have one of these values.
func (k *compiler) want(s render.Section, o options, name string, allowed ...string) {
	if v, ok := o[name]; ok && !has(allowed, strings.Join(v, " ")) {
		k.unknownValue(s, name, strings.Join(v, " "))
	}
}

func (k *compiler) unknownValue(s render.Section, name, value string) {
	k.problem("", "SegAP on this %s doesn't know the value %q of %s.%s.%s", config.DeviceWord, value, s.Config, s.Name, name)
}

func has(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}
