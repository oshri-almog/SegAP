package compile

import (
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/usbport"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// Table inet sgfw does what fw4 does on a router, from the same sections (zone, rule, forwarding, ipset), and judges
// only what enters or leaves an interface of SegAP's:
//
//   - each zone of SegAP's (a network, a board's link, a Tailscale node's link) has a chain for what it sends to the
//     device itself (in_<zone>) and one for what goes through it (fw_<zone>). Both hold fw4's order: replies, the rules in
//     the plan's order (the access policy first), the forwardings, reject;
//   - what comes from elsewhere into SegAP's interfaces goes through to_segap;
//   - every packet it lets pass gets a mark, by which SegAP's rules in other firewalls (ufw, Docker) know it;
//   - the device's own USB port in the role LAN is a zone too (otg), but not one of the renderer's (usbLan).
//
// DNS is redirected from port 53 of a network's gateway to SegAP's own. The rules about the device itself therefore match
// the port the device was asked for (ct original), never the one after the redirect.

// Mark says "sgfw has accepted this packet".
const Mark = "0x01000000"

// FwTable is the table's name, FwDelete the text that removes it.
const (
	FwTable  = "sgfw"
	FwDelete = "table inet sgfw\ndelete table inet sgfw\n"
)

// privateNets are the addresses that are never the internet.
var privateNets = []string{"10.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "198.18.0.0/15"}

// zone is one of SegAP's.
type zone struct {
	name  string
	devs  []string
	masq  bool
	group *config.Group // the network it is ("sg_"), else nil
}

type fw struct {
	*compiler
	zones    []*zone
	uplinks  []render.Zone
	home     []string            // home4
	redirect []string            // the dns chain
	input    map[string][]string // by zone
	forward  map[string][]string
	outside  []string // rules for what comes from elsewhere into SegAP's
	sets     []string
}

// firewall makes the text ("" when SegAP has nothing on the device).
func (k *compiler) firewall() string {
	f := &fw{compiler: k, uplinks: k.si.Zones, home: k.homeNets(), input: map[string][]string{}, forward: map[string][]string{}}
	for _, s := range k.p.Firewall {
		if s.Config == "firewall" && s.Type == "zone" {
			f.zone(s)
		}
	}
	if len(f.zones) == 0 && !k.o.CloseForward && k.o.UsbLan == nil {
		return ""
	}
	// All rules before any forwarding, as fw4 has them.
	for _, s := range k.p.Firewall {
		switch {
		case s.Config == "firewall" && s.Type == "rule":
			f.rule(s)
		case s.Config == "firewall" && s.Type == "ipset":
			f.set(s)
		case s.Config == "firewall" && (s.Type == "zone" || s.Type == "forwarding"):
		default:
			k.problem("", "SegAP on this %s doesn't know the section %s.%s (%s)", config.DeviceWord, s.Config, s.Name, s.Type)
		}
	}
	for _, z := range f.zones {
		// Only when devices see each other: Docker can make bridged frames pass this chain, too.
		if z.group != nil && z.group.DevicesSeeEachOther {
			f.forward[z.name] = append(f.forward[z.name], "oifname "+names(z.devs)+" goto ok")
		}
	}
	for _, s := range k.p.Firewall {
		if s.Config == "firewall" && s.Type == "forwarding" {
			f.forwarding(s)
		}
	}
	return f.text()
}

// homeNets are the home network's possible addresses: every private one, and the subnets of the uplinks that aren't.
func (k *compiler) homeNets() []string {
	out := append([]string{}, privateNets...)
	for _, z := range k.si.Zones {
		for _, i := range k.si.Interfaces {
			if !has(z.Devices, i.Device) {
				continue
			}
			for _, a := range i.Addrs {
				if ip, pfx, ok := config.ParseCIDR(a); ok && pfx > 0 {
					out = append(out, fmt.Sprintf("%s/%d", config.FormatIPv4(config.Network(ip, pfx)), pfx))
				}
			}
		}
	}
	return widestNets(out)
}

func (f *fw) zone(s render.Section) {
	o := f.options(s, "name", "device", "input", "output", "forward", "masq")
	f.want(s, o, "input", "REJECT")
	f.want(s, o, "output", "ACCEPT")
	f.want(s, o, "forward", "REJECT")
	f.want(s, o, "masq", "0", "1")
	z := &zone{name: o.one("name"), devs: o["device"], masq: o.one("masq") == "1"}
	if !ifnameRe.MatchString(z.name) || len(z.devs) == 0 {
		f.unknownValue(s, "name", z.name)
		return
	}
	for _, g := range f.p.Groups {
		if render.ZoneName(g.ID) == z.name {
			z.group = f.c.Group(g.ID)
		}
	}
	f.zones = append(f.zones, z)
}

func (f *fw) set(s render.Section) {
	// The loadfile is fw4's; here nft fills the set (AclElements).
	o := f.options(s, "name", "family", "match", "loadfile")
	f.want(s, o, "name", s.Name)
	f.want(s, o, "family", "ipv4")
	f.want(s, o, "match", "dest_ip")
	f.sets = append(f.sets, s.Name)
}

func (f *fw) local(name string) *zone {
	for _, z := range f.zones {
		if z.name == name {
			return z
		}
	}
	return nil
}

func (f *fw) uplink(name string) *render.Zone {
	for i := range f.uplinks {
		if f.uplinks[i].Name == name {
			return &f.uplinks[i]
		}
	}
	return nil
}

// out is the match for what leaves through zone name ("" if there is no such zone).
func (f *fw) out(name string) string {
	if z := f.local(name); z != nil {
		return "oifname " + names(z.devs)
	}
	if z := f.uplink(name); z != nil {
		if z.Name == wanZone {
			return "oifname @uplinks"
		}
		return "oifname " + names(z.Devices)
	}
	return ""
}

func closed(z *zone) bool { return z.group != nil && !z.group.MayReachUplinkLan() }

func (f *fw) rule(s render.Section) {
	o := f.options(s, "name", "src", "src_mac", "src_ip", "src_port", "dest", "dest_ip", "dest_port", "ipset", "device", "direction",
		"family", "proto", "icmp_type", "target")
	f.want(s, o, "family", "ipv4")
	f.want(s, o, "target", "ACCEPT", "REJECT")
	f.want(s, o, "icmp_type", "echo-request")
	f.want(s, o, "direction", "out")
	src, toSelf := f.local(o.one("src")), o.one("dest") == ""
	if src == nil && (o.one("src") != "*" || toSelf) {
		f.unknownValue(s, "src", o.one("src"))
		return
	}
	accept := o.one("target") == "ACCEPT"

	var m []string
	if v := o.one("src_mac"); v != "" {
		m = append(m, "ether saddr "+v)
	}
	m = append(m, addresses("ip saddr", o["src_ip"])...)
	switch dest := o.one("dest"); {
	case toSelf:
	case dest == "*":
		// An address says where it goes, or one interface (the device's own Tailscale).
		if dev := o.one("device"); dev != "" {
			if !ifnameRe.MatchString(dev) || o.one("direction") != "out" {
				f.unknownValue(s, "device", dev)
			}
			m = append(m, fmt.Sprintf("oifname %q", dev))
		} else if len(o["dest_ip"]) == 0 {
			f.unknownValue(s, "dest", dest)
		}
	case f.out(dest) != "":
		m = append(m, f.out(dest))
		if src != nil && f.uplink(dest) != nil && accept && closed(src) {
			m = append(m, "ip daddr != @home4") // the policy opens the internet, not a closed home network
		}
	default:
		f.unknownValue(s, "dest", dest)
	}
	if _, ok := o["device"]; ok && o.one("dest") != "*" {
		f.unknownValue(s, "device", o.one("device"))
	}

	ports := portList(o.one("dest_port"))
	if ports == nil && o.one("dest_port") != "" {
		f.unknownValue(s, "dest_port", o.one("dest_port"))
	}
	// DHCP comes as a broadcast, before the device has an address, and no redirect touches it.
	dhcp := o.one("dest_port") == "67" || o.one("dest_port") == "68"
	asked := toSelf && !dhcp
	key := "ip daddr"
	if asked {
		key = "ct original ip daddr"
	}
	m = append(m, addresses(key, o["dest_ip"])...)
	if set := o.one("ipset"); set != "" {
		if !has(f.sets, set) {
			f.unknownValue(s, "ipset", set)
		}
		m = append(m, "ip daddr @"+set)
	}
	if !strings.Contains(strings.Join(m, " "), "ip ") {
		m = append([]string{"meta nfproto ipv4"}, m...)
	}
	m = append(m, f.protocol(s, o, ports, asked)...)

	verdict := "goto no"
	if accept {
		verdict = "goto ok"
	}
	text := strings.Join(m, " ") + " " + verdict + comment(o.one("name"))
	switch {
	case src == nil:
		f.outside = append(f.outside, text)
	case toSelf:
		f.input[src.name] = append(f.input[src.name], text)
		f.redirectDNS(o, src, ports)
		f.noteClosedPorts(o, ports, accept)
	default:
		f.forward[src.name] = append(f.forward[src.name], text)
	}
}

// protocol is the match for the rule's protocol and ports. asked: match the port the device was asked for.
func (f *fw) protocol(s render.Section, o options, ports []string, asked bool) []string {
	protos := o["proto"]
	src := portList(o.one("src_port"))
	if (len(ports) > 0 || len(src) > 0) && !only(protos, "tcp", "udp") {
		f.unknownValue(s, "proto", strings.Join(protos, " "))
		return nil
	}
	if o.one("icmp_type") != "" {
		if !only(protos, "icmp") {
			f.unknownValue(s, "proto", strings.Join(protos, " "))
		}
		return []string{"icmp type echo-request"}
	}
	switch {
	case only(protos, "all"):
		return nil
	case !only(protos, "tcp", "udp", "icmp"):
		f.unknownValue(s, "proto", strings.Join(protos, " "))
		return nil
	}
	out := []string{"meta l4proto " + set(protos)}
	if len(src) > 0 {
		out = append(out, "th sport "+set(src))
	}
	if len(ports) > 0 {
		if asked {
			out = append(out, "ct original proto-dst "+set(ports))
		} else {
			out = append(out, "th dport "+set(ports))
		}
	}
	return out
}

// redirectDNS: the renderer's rule that opens port 53 of a network's gateway also says where the DNS is asked.
func (f *fw) redirectDNS(o options, src *zone, ports []string) {
	if src.group == nil || strings.HasPrefix(o.one("name"), "SegAP ACL ") || !only(ports, "53") {
		return
	}
	for _, ip := range o["dest_ip"] {
		f.redirect = append(f.redirect, fmt.Sprintf("iifname %s ip daddr %s meta l4proto %s th dport 53 redirect to :%d",
			names(src.devs), ip, set(o["proto"]), DnsPort))
	}
}

// guarded are the ports no network of SegAP's reaches on the device: the web page and SSH.
func (f *fw) guarded() []string {
	var list []string
	for _, p := range append([]int{f.o.GuiPort}, f.o.SshPorts...) {
		list = append(list, strconv.Itoa(p))
	}
	return portList(strings.Join(list, " "))
}

// noteClosedPorts reports an allow of the access policy that would open them.
func (f *fw) noteClosedPorts(o options, ports []string, accept bool) {
	id, isAcl := strings.CutPrefix(o.one("name"), "SegAP ACL ")
	if !accept || !isAcl || f.p.Acl == nil || !(has(o["proto"], "tcp") || has(o["proto"], "all")) {
		return
	}
	// Both lists are free of overlaps, so together they only get shorter when they share a port.
	all := append(append([]string{}, ports...), f.guarded()...)
	if len(ports) > 0 && len(portList(strings.Join(all, " "))) == len(all) {
		return
	}
	line := id + ": the " + config.DeviceWord + "'s web page and SSH stay closed to SegAP's networks"
	if !has(f.p.Acl.Skipped, line) {
		f.p.Acl.Skipped = append(f.p.Acl.Skipped, line)
	}
}

func (f *fw) forwarding(s render.Section) {
	o := f.options(s, "src", "dest")
	src, out := f.local(o.one("src")), f.out(o.one("dest"))
	if src == nil {
		f.unknownValue(s, "src", o.one("src"))
		return
	}
	if out == "" {
		f.unknownValue(s, "dest", o.one("dest"))
		return
	}
	var lines []string
	up := f.uplink(o.one("dest"))
	if up != nil && closed(src) {
		// Its own DNS servers stay reachable, also in the home network. One pinned to a VPN still finds them at home: the
		// routes there come before the VPN's.
		if dns := f.homeDNS(src.group); len(dns) > 0 {
			ask := fmt.Sprintf(" ip daddr %s meta l4proto { tcp, udp } th dport 53 goto ok", set(dns))
			lines = append(lines, out+ask)
			if up.Name != wanZone {
				lines = append(lines, "oifname @uplinks"+ask)
			}
		}
		lines = append(lines, out+" ip daddr @home4 goto no")
	}
	lines = append(lines, out+" goto ok")
	if up != nil && up.Name != wanZone && src.group != nil && !closed(src) {
		// Pinned to a VPN: its internet goes there, the home network stays where it is.
		lines = append(lines, "oifname @uplinks ip daddr @home4 goto ok")
	}
	for _, l := range lines {
		if !has(f.forward[src.name], l) {
			f.forward[src.name] = append(f.forward[src.name], l)
		}
	}
}

func (f *fw) homeDNS(g *config.Group) []string {
	var out []string
	for _, d := range []string{g.DNS1, g.DNS2} {
		if v, ok := config.ParseIPv4(d); ok && config.FormatIPv4(v) != f.gateway(g.ID) && overlapsAny(config.FormatIPv4(v)+"/32", f.home) &&
			!has(out, config.FormatIPv4(v)) {
			out = append(out, config.FormatIPv4(v))
		}
	}
	return out
}

// sources are the addresses SegAP's networks, boards and nodes send from: they leave the device with its own address.
func (f *fw) sources() []string {
	var out []string
	for _, g := range f.p.Groups {
		out = append(out, g.Subnet)
	}
	if f.si.Usb != nil {
		for _, l := range f.si.Usb.Links {
			for _, z := range f.zones {
				if l.Iface != "" && has(z.devs, l.Iface) {
					if l.Subnet != "" {
						out = append(out, l.Subnet)
					}
					out = append(out, l.Remotes...)
				}
			}
		}
	}
	for _, z := range f.zones {
		if n := z.node(); n > 0 {
			out = append(out, fmt.Sprintf("198.18.%d.0/30", n))
		}
	}
	if f.o.UsbLan != nil {
		out = append(out, f.o.UsbLan.Net)
	}
	return widestNets(out)
}

// node is the slot of the Tailscale node whose link z is (0: it is something else).
func (z *zone) node() int {
	for _, d := range z.devs {
		if n, err := strconv.Atoi(strings.TrimPrefix(d, "sg")); err == nil && render.TsVeth(n) == d {
			return n
		}
	}
	return 0
}

// translated are the matches for the ways out where the sender's address is replaced by the device's own.
func (f *fw) translated() []string {
	var out []string
	for _, z := range f.uplinks {
		if z.Name == wanZone || len(z.Devices) > 0 {
			out = append(out, f.out(z.Name))
		}
	}
	for _, z := range f.zones {
		if z.masq {
			out = append(out, "oifname "+names(z.devs))
		}
	}
	return out
}

func (f *fw) text() string {
	var b strings.Builder
	open := func(format string, a ...any) { fmt.Fprintf(&b, "\n\t"+format+" {\n", a...) }
	line := func(format string, a ...any) { fmt.Fprintf(&b, "\t\t"+format+"\n", a...) }
	end := func() { b.WriteString("\t}\n") }

	b.WriteString("#!/usr/sbin/nft -f\n# SegAP's firewall: written by segapd, do not edit.\n")
	b.WriteString(FwDelete + "\ntable inet " + FwTable + " {\n")
	b.WriteString("\t# the ways to the internet\n\tset uplinks {\n\t\ttype ifname\n")
	if z := f.uplink(wanZone); z != nil && len(z.Devices) > 0 {
		line("elements = { %s }", strings.Join(quoted(z.Devices), ", "))
	}
	end()
	b.WriteString("\n\t# addresses that are not the internet: private ones, and the uplinks' own networks")
	open("set home4")
	line("type ipv4_addr")
	line("flags interval")
	line("auto-merge")
	line("elements = { %s }", strings.Join(f.home, ", "))
	end()
	for _, s := range f.sets {
		open("set %s", s)
		line("type ipv4_addr")
		end()
	}

	open("chain ok")
	line("meta mark set meta mark | %s accept", Mark)
	end()
	open("chain no")
	line("meta l4proto tcp reject with tcp reset")
	line("reject")
	end()

	if len(f.redirect) > 0 {
		open("chain dns")
		line("type nat hook prerouting priority dstnat - 5; policy accept;")
		for _, r := range f.redirect {
			line("%s", r)
		}
		end()
	}

	leaving := f.translated()
	for _, z := range f.zones {
		open("chain in_%s", z.name)
		if f.cutOff(z.group) {
			line("meta l4proto { tcp, udp } ct original proto-dst 53 goto no") // SegAP's DNS asks over the plain uplink
		}
		line("ct state established,related goto ok")
		// Before the access policy: nothing opens these.
		line("meta l4proto tcp ct original proto-dst %s goto no", set(f.guarded()))
		line("tcp dport %s goto no", set(f.guarded())) // also where another program's redirect leads to them
		for _, r := range f.input[z.name] {
			line("%s", r)
		}
		line("goto no")
		end()
		open("chain fw_%s", z.name)
		if f.cutOff(z.group) {
			// Before everything: a connection that is open, an allow of the access policy and a board's link lead out as well.
			line("ip daddr != @home4 goto no")
		}
		line("ct state established,related goto ok")
		// The kernel translates no address of a packet it can't place: it would leave with the sender's own (as in fw4).
		for _, out := range leaving {
			line("ct state invalid %s drop", out)
		}
		if z.node() > 0 {
			// The policy's rules for any source hold for a node too. (In the plan they leave out the networks and the
			// boards, which have rules of their own.)
			for _, r := range f.outside {
				line("%s", r)
			}
		}
		for _, r := range f.forward[z.name] {
			line("%s", r)
		}
		line("goto no")
		end()
	}
	usb := f.o.UsbLan
	if usb != nil {
		f.usbLan(open, line, end)
	}

	open("chain input")
	line("type filter hook input priority filter - 4; policy accept;")
	for _, z := range f.zones {
		line("iifname %s jump in_%s", names(z.devs), z.name)
	}
	if usb != nil {
		line("iifname %q jump in_otg", usbport.Dev)
	}
	f.strays(line)
	end()

	open("chain to_segap")
	line("ct state established,related goto ok")
	for _, r := range f.outside {
		line("%s", r)
	}
	line("goto no")
	end()

	open("chain forward")
	line("type filter hook forward priority filter - 4; policy accept;")
	if usb != nil {
		// First: no rule of a network or of the access policy opens the computer on the cable.
		line("oifname %q jump to_otg", usbport.Dev)
		line("iifname %q jump %s", usbport.Dev, usbport.OnwardChain)
	}
	for _, z := range f.zones {
		line("iifname %s jump fw_%s", names(z.devs), z.name)
	}
	f.strays(line)
	line("oifname \"br-sg*\" jump to_segap")
	for _, z := range f.zones {
		if z.group == nil {
			line("oifname %s jump to_segap", names(z.devs))
		}
	}
	if f.o.CloseForward {
		line("jump others")
	}
	end()

	if f.o.CloseForward {
		b.WriteString("\n\t# SegAP switched routing on: between the device's other networks it stays off, as before")
		open("chain others")
		for _, n := range []string{"docker*", "br-*", "virbr*", "tailscale*"} {
			line("iifname %q return", n)
			line("oifname %q return", n)
		}
		// IPv4 alone: SegAP doesn't switch on IPv6 routing, so where there is some it is the user's.
		line("meta nfproto ipv4 counter drop")
		end()
	}

	f.nat(open, line, end)
	b.WriteString("}\n")
	return b.String()
}

// usbLan are the chains of the board's own USB port in the role LAN. The guard, the port's own table (usbport/guard.go),
// has the last word on what the cable reaches on the board, and is there without segapd too. So in_otg only marks what is
// open, and refuses the rest to the port's subnet alone: after a change of role this table can be an old one, and must not
// lock out who manages the board over the cable then.
func (f *fw) usbLan(open, line func(string, ...any), end func()) {
	z := f.o.UsbLan
	open("chain in_otg")
	line("ct state established,related goto ok")
	line("ip daddr %s meta l4proto 1 goto ok", z.Address) // ICMP, as in the guard
	line("ip6 daddr { fe80::/10, ff02::/16 } meta l4proto 58 goto ok")
	line("meta nfproto ipv4 udp dport 67 goto ok")
	line("ct original ip daddr %s meta l4proto { tcp, udp } ct original proto-dst 53 goto ok", z.Address)
	if len(z.Ports) > 0 {
		ports := portSet(z.Ports)
		line("ip daddr %s tcp dport %s goto ok", z.Address, ports)
		line("ip6 saddr fe80::/10 ip6 daddr fe80::/10 tcp dport %s goto ok", ports)
	}
	line("ip saddr %s goto no", z.Net)
	end()

	open("chain %s", usbport.OnwardChain)
	line("tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu")
	line("ct state established,related goto ok")
	for _, out := range f.translated() {
		line("ct state invalid %s drop", out)
	}
	// Nothing leaves that the masquerade doesn't know. IPv6 is only for managing the board.
	line("meta nfproto ipv6 goto no")
	line("ip saddr != %s goto no", z.Net)
	// The board's owner has ticked these on the board: the access policy, which is about SegAP's networks, isn't asked.
	for _, g := range f.p.Groups {
		if has(z.CanReach, g.ID) {
			line("oifname %q goto ok", g.Bridge)
		}
	}
	switch {
	case z.Internet && z.HomeNetwork:
		line("oifname @uplinks goto ok")
	case z.Internet:
		line("oifname @uplinks ip daddr != @home4 goto ok")
	case z.HomeNetwork:
		line("oifname @uplinks ip daddr @home4 goto ok")
	}
	line("goto no")
	end()

	open("chain to_otg")
	line("tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu")
	line("ct state established,related goto ok")
	line("goto no")
	end()
}

// strays: nothing comes in from a bridge that is no longer in the plan, or from an access point's interface that isn't in
// its bridge yet. (The kernel would answer there on every address the device has.)
func (f *fw) strays(line func(string, ...any)) {
	line("iifname \"br-sg*\" drop")
	line("iifname \"segap-*\" drop")
}

func (f *fw) nat(open func(string, ...any), line func(string, ...any), end func()) {
	var lines []string
	if src := f.sources(); len(src) > 0 {
		for _, z := range f.uplinks {
			if z.Name == wanZone || len(z.Devices) > 0 {
				lines = append(lines, fmt.Sprintf("ip saddr %s %s masquerade", set(src), f.out(z.Name)))
			}
		}
	}
	for _, z := range f.zones {
		if z.masq {
			// A board that is the router has no route back to anything behind this device.
			lines = append(lines, fmt.Sprintf("meta nfproto ipv4 oifname %s masquerade", names(z.devs)))
		}
	}
	if len(lines) == 0 {
		return
	}
	open("chain post")
	line("type nat hook postrouting priority srcnat - 5; policy accept;")
	for _, l := range lines {
		line("%s", l)
	}
	end()
}

// AclElements is the nft text that puts addrs into the access policy's client sets, for use after Plan.Os.Fw in the same
// transaction, or alone while the table is loaded.
func AclElements(sets []render.AclSet, addrs map[string][]string) string {
	var b strings.Builder
	for _, s := range sets {
		fmt.Fprintf(&b, "flush set inet %s %s\n", FwTable, s.Name)
		if a := addrs[s.Name]; len(a) > 0 {
			fmt.Fprintf(&b, "add element inet %s %s { %s }\n", FwTable, s.Name, strings.Join(a, ", "))
		}
	}
	return b.String()
}

// ---------------------------------------------------------------- nft words

func comment(name string) string {
	if name == "" {
		return ""
	}
	// nft has no way to write a quote inside a string, and takes at most 128 characters.
	name = strings.ReplaceAll(oneLine(name), `"`, "'")
	if len(name) > 100 {
		name = name[:100]
	}
	return ` comment "` + name + `"`
}

func quoted(list []string) []string {
	out := make([]string, len(list))
	for i, s := range list {
		out[i] = strconv.Quote(s)
	}
	return out
}

// names is a match value for interfaces, set one for addresses, ports and protocols.
func names(list []string) string { return set(quoted(list)) }

func set(list []string) string {
	if len(list) == 1 {
		return list[0]
	}
	return "{ " + strings.Join(list, ", ") + " }"
}

// addresses are the matches for fw4's address list: any of the plain ones, and none of those with a "!".
func addresses(key string, list []string) []string {
	var pos, neg, out []string
	for _, a := range list {
		if n, ok := strings.CutPrefix(a, "!"); ok {
			neg = append(neg, n)
		} else {
			pos = append(pos, a)
		}
	}
	if len(pos) > 0 {
		out = append(out, key+" "+set(widestNets(pos)))
	}
	if len(neg) > 0 {
		out = append(out, key+" != "+set(widestNets(neg)))
	}
	return out
}

func portSet(ports []int) string {
	var list []string
	for _, p := range ports {
		list = append(list, strconv.Itoa(p))
	}
	return set(portList(strings.Join(list, " ")))
}

func only(list []string, allowed ...string) bool {
	for _, v := range list {
		if !has(allowed, v) {
			return false
		}
	}
	return len(list) > 0
}

// netOf is "a.b.c.d/p" or an address alone.
func netOf(s string) (ip uint32, pfx int, ok bool) {
	if !strings.Contains(s, "/") {
		ip, ok = config.ParseIPv4(s)
		return ip, 32, ok
	}
	return config.ParseCIDR(s)
}

func overlapsAny(n string, list []string) bool {
	ip, pfx, ok := netOf(n)
	for _, x := range list {
		if y, p, good := netOf(x); ok && good && config.Overlaps(ip, pfx, y, p) {
			return true
		}
	}
	return false
}

// widestNets leaves out what another one contains: nft refuses overlapping ranges in a set.
func widestNets(list []string) []string {
	var out []string
	for i, a := range list {
		ip, pfx, ok := netOf(a)
		inside := false
		for j, b := range list {
			y, p, good := netOf(b)
			if i != j && ok && good && config.Overlaps(ip, pfx, y, p) && (p < pfx || p == pfx && j < i) {
				inside = true
			}
		}
		if !inside {
			out = append(out, a)
		}
	}
	return out
}

// portList reads fw4's "80 8000-8100" and joins what overlaps, as nft refuses that too (nil: not a list of ports).
func portList(s string) []string {
	type span struct{ a, b int }
	var spans []span
	for _, f := range strings.Fields(s) {
		p, ok := config.AclPort(f)
		if !ok {
			return nil
		}
		lo, hi, _ := strings.Cut(p, "-")
		a, _ := strconv.Atoi(lo)
		b := a
		if hi != "" {
			b, _ = strconv.Atoi(hi)
		}
		spans = append(spans, span{a, b})
	}
	sort.Slice(spans, func(i, j int) bool { return spans[i].a < spans[j].a })
	var joined []span
	for _, x := range spans {
		if n := len(joined); n > 0 && x.a <= joined[n-1].b {
			joined[n-1].b = max(joined[n-1].b, x.b)
			continue
		}
		joined = append(joined, x)
	}
	var out []string
	for _, x := range joined {
		if x.a == x.b {
			out = append(out, strconv.Itoa(x.a))
		} else {
			out = append(out, fmt.Sprintf("%d-%d", x.a, x.b))
		}
	}
	return out
}
