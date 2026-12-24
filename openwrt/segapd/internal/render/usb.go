package render

import (
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// HaLow boards on USB (P2-SPEC.md). The USB loop (package usb) finds the boards and runs each link; what it knows
// right now comes in as SysInfo.Usb. From it the renderer makes the links' firewall (a fw4 zone per link, by its
// network interface, and chains in SegAP's nft table), the routes of networks pinned to a board's internet, and
// the links' own addresses, routes and rules (UsbNet, which the USB loop applies).

// UsbInfo is the USB loop's view of the boards and links.
type UsbInfo struct {
	// Netdevs are the network interfaces of every HaLow board on USB, configured or not.
	Netdevs []string      `json:"netdevs,omitempty"`
	Links   []UsbLinkInfo `json:"links,omitempty"`
}

// UsbLinkInfo is one configured link as it runs now.
type UsbLinkInfo struct {
	ID     string `json:"id"`
	Mode   string `json:"mode"`  // PHONE_ROUTER | RC32_ROUTER (the direction set up on the link)
	State  string `json:"state"` // stopped, absent, starting, up, noaddr, error
	Reason string `json:"reason,omitempty"`
	Iface  string `json:"iface,omitempty"` // the board's network interface on the router
	IP     string `json:"ip,omitempty"`    // the router's address on the link
	Prefix int    `json:"prefix,omitempty"`
	Peer   string `json:"peer,omitempty"`   // the board's address (RC32_ROUTER: its DHCP router)
	Subnet string `json:"subnet,omitempty"` // the link's subnet (the lease's or the configured one)
	// Remotes are the networks behind the board that are routed now (those that clash are left out).
	Remotes []string `json:"remotes,omitempty"`
	Inet    bool     `json:"inet,omitempty"`  // an internet source whose board reaches the internet now
	Table   int      `json:"table,omitempty"` // RC32_ROUTER: its routing table
}

// Up is a link carrying traffic: up with an interface.
func (l *UsbLinkInfo) Up() bool { return l != nil && l.State == "up" && l.Iface != "" }

// The links' routing: table 61000+slot ("default via the board"), rules at pref 950+slot (from the router's
// address, and oif the link), and routes in main with protocol 83 so they can be found again after a crash.
const (
	UsbTableFirst, UsbTableLast = 61000, 61003
	UsbPrefFirst, UsbPrefLast   = 950, 953
	UsbRouteProto               = "83"
)

// UsbTable is the routing table of slot k (0..3).
func UsbTable(k int) int { return UsbTableFirst + k }

// UsbZoneName is link id's firewall zone: su_<id>, or suh<hash> for ids longer than 8 characters.
func UsbZoneName(id string) string {
	if len(id) <= 8 {
		return "su_" + id
	}
	return "suh" + hashID(id)[:8]
}

// usbPrivate are never forwarded into a board that is the router, except where allowed (its subnets, for the
// networks that may reach it): its LANs, its admin page, its own upstream's LAN (the app's USB_PRIVATE).
var usbPrivate = []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16", "127.0.0.0/8", "224.0.0.0/3"}

func (r *renderer) usbInfo(id string) *UsbLinkInfo {
	if r.si.Usb == nil {
		return nil
	}
	for i := range r.si.Usb.Links {
		if r.si.Usb.Links[i].ID == id {
			return &r.si.Usb.Links[i]
		}
	}
	return nil
}

// usbLinks are the enabled links that have a network interface now (they get a zone), in config order.
func (r *renderer) usbLinks() []*config.UsbLink {
	var out []*config.UsbLink
	for _, l := range r.c.UsbLinks {
		if li := r.usbInfo(l.ID); l.Enabled && li != nil && li.Iface != "" {
			out = append(out, l)
		}
	}
	return out
}

func (r *renderer) usbZoned(id string) bool {
	for _, l := range r.usbLinks() {
		if l.ID == id {
			return true
		}
	}
	return false
}

// usbFirewall: a zone per link with an interface (input REJECT, the router's ping and, for a board that is the
// router, its DHCP replies allowed; masquerade into such a board, which has no route back), its internet
// (router is the router: forwarded to the wan zone, which masquerades), and its one-way access.
func (r *renderer) usbFirewall(enabled map[string]bool) {
	for _, l := range r.usbLinks() {
		li := r.usbInfo(l.ID)
		id, zone := l.ID, UsbZoneName(l.ID)
		label := "SegAP USB " + id
		rc32 := li.Mode != config.ModePhoneRouter
		z := Section{Config: "firewall", Name: "segap_u_" + id, Type: "zone", Opts: []Opt{
			opt("name", zone), list("device", li.Iface),
			opt("input", "REJECT"), opt("output", "ACCEPT"), opt("forward", "REJECT"),
		}}
		if rc32 {
			z.Opts = append(z.Opts, opt("masq", "1"))
		}
		r.p.Firewall = append(r.p.Firewall, z, Section{Config: "firewall", Name: "segap_r_u_" + id + "_ping", Type: "rule", Opts: []Opt{
			opt("name", label+" ping"), opt("src", zone), opt("family", "ipv4"), opt("proto", "icmp"),
			list("icmp_type", "echo-request"), opt("target", "ACCEPT"),
		}})
		if rc32 {
			r.p.Firewall = append(r.p.Firewall, Section{Config: "firewall", Name: "segap_r_u_" + id + "_dhcp", Type: "rule", Opts: []Opt{
				opt("name", label+" DHCP"), opt("src", zone), opt("family", "ipv4"), opt("proto", "udp"),
				opt("src_port", "67"), opt("dest_port", "68"), opt("target", "ACCEPT"),
			}})
		} else if l.Internet {
			if dest := r.autoZone(); dest != "" {
				r.p.Firewall = append(r.p.Firewall, Section{Config: "firewall", Name: "segap_f_u_" + id + "_wan", Type: "forwarding",
					Opts: []Opt{opt("src", zone), opt("dest", dest)}})
			}
		}
		for _, t := range l.CanReach {
			var dest string
			switch {
			case t == id:
				continue
			case enabled[t]:
				dest = ZoneName(t)
			case r.usbZoned(t):
				dest = UsbZoneName(t)
			default:
				continue // switched off or not plugged in
			}
			r.p.Firewall = append(r.p.Firewall, Section{Config: "firewall", Name: "segap_f_u_" + id + "_to_" + t, Type: "forwarding",
				Opts: []Opt{opt("src", zone), opt("dest", dest)}})
		}
	}
}

// usbNftSet is an nft anonymous set of addresses or names.
func usbNftSet(items []string, quote bool) string {
	q := make([]string, len(items))
	for i, s := range items {
		if quote {
			q[i] = strconv.Quote(s)
		} else {
			q[i] = s
		}
	}
	if len(q) == 1 {
		return q[0]
	}
	return "{ " + strings.Join(q, ", ") + " }"
}

// usbNftChains are the per-link chains: what may come from the board's side (anti-spoof) and, for a board that
// is the router, what may go into it.
func (r *renderer) usbNftChains(b *strings.Builder) {
	for _, l := range r.usbLinks() {
		li := r.usbInfo(l.ID)
		if !li.Up() {
			continue
		}
		own := usbOwnNets(li)
		fmt.Fprintf(b, "\t# USB link %s (%s): what may come from the board's side\n", oneLine(l.Label()), li.Iface)
		fmt.Fprintf(b, "\tchain usb_in_%s {\n", l.ID)
		if li.IP != "" {
			fmt.Fprintf(b, "\t\tip saddr %s counter drop\n", li.IP)
		}
		if len(own) > 0 {
			fmt.Fprintf(b, "\t\tip saddr %s return\n", usbNftSet(own, false))
		}
		if li.Mode != config.ModePhoneRouter && l.InternetSource {
			// The internet's replies, through a board that is an internet source: public sources, replies only.
			fmt.Fprintf(b, "\t\tip saddr %s counter drop\n", usbNftSet(usbPrivate, false))
			b.WriteString("\t\tct state established,related return\n")
		}
		b.WriteString("\t\tcounter drop\n\t}\n\n")
		if li.Mode == config.ModePhoneRouter {
			continue
		}
		fmt.Fprintf(b, "\t# USB link %s: private destinations only for the networks that may reach it\n", oneLine(l.Label()))
		fmt.Fprintf(b, "\tchain usb_out_%s {\n", l.ID)
		b.WriteString("\t\tct state established,related return\n")
		from := r.usbReachers(l.ID)
		if len(from) > 0 && len(own) > 0 {
			fmt.Fprintf(b, "\t\tiifname %s ip daddr %s return\n", usbNftSet(from, true), usbNftSet(own, false))
		}
		r.aclNftReach(b, l.ID, from, own)
		fmt.Fprintf(b, "\t\tip daddr %s counter drop\n", usbNftSet(usbPrivate, false))
		b.WriteString("\t}\n\n")
	}
}

// usbOwnNets are a link's subnet and the networks behind its board that are routed now.
func usbOwnNets(li *UsbLinkInfo) []string {
	var out []string
	if li.Subnet != "" {
		out = append(out, li.Subnet)
	}
	return append(out, li.Remotes...)
}

// usbReachers are the interfaces of the networks that may reach link id: the bridges of enabled groups and the
// interfaces of other up links whose canReach names it.
func (r *renderer) usbReachers(id string) []string {
	var out []string
	for _, a := range r.act {
		if containsStr(a.g.CanReach, id) {
			out = append(out, BridgeName(a.g.ID))
		}
	}
	for _, l := range r.c.UsbLinks {
		if l.ID == id || !l.Enabled || !containsStr(l.CanReach, id) {
			continue
		}
		if li := r.usbInfo(l.ID); li.Up() {
			out = append(out, li.Iface)
		}
	}
	return out
}

func containsStr(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// usbNetdevs are every board's network interface (sorted, without duplicates).
func (r *renderer) usbNetdevs() []string {
	seen := map[string]bool{}
	var out []string
	add := func(n string) {
		if n != "" && !seen[n] {
			seen[n] = true
			out = append(out, n)
		}
	}
	if r.si.Usb != nil {
		for _, n := range r.si.Usb.Netdevs {
			add(n)
		}
		for _, l := range r.si.Usb.Links {
			add(l.Iface)
		}
	}
	sort.Strings(out)
	return out
}

// usbUpIfaces maps the interface of every enabled, up link to its id.
func (r *renderer) usbUpIfaces() map[string]*UsbLinkInfo {
	out := map[string]*UsbLinkInfo{}
	for _, l := range r.usbLinks() {
		if li := r.usbInfo(l.ID); li.Up() {
			out[li.Iface] = li
		}
	}
	return out
}

// usbZonedIfaces are the interfaces of links that have a zone (fw4 handles their input).
func (r *renderer) usbZonedIfaces() map[string]bool {
	out := map[string]bool{}
	for _, l := range r.usbLinks() {
		out[r.usbInfo(l.ID).Iface] = true
	}
	return out
}

// usbNftInput: IPv6 off on every board; a board that no link uses has no way in at all.
func (r *renderer) usbNftInput(b *strings.Builder) {
	devs := r.usbNetdevs()
	if len(devs) == 0 {
		return
	}
	fmt.Fprintf(b, "\t\tiifname %s meta nfproto ipv6 drop\n", usbNftSet(devs, true))
	zoned := r.usbZonedIfaces()
	var loose []string
	for _, d := range devs {
		if !zoned[d] {
			loose = append(loose, d)
		}
	}
	if len(loose) > 0 {
		fmt.Fprintf(b, "\t\tiifname %s counter drop\n", usbNftSet(loose, true))
	}
}

// usbNftForward: IPv6 off; up links through their chains; nothing in or out of a board that isn't an up link.
func (r *renderer) usbNftForward(b *strings.Builder) {
	devs := r.usbNetdevs()
	if len(devs) == 0 {
		return
	}
	set := usbNftSet(devs, true)
	fmt.Fprintf(b, "\t\tiifname %s meta nfproto ipv6 drop\n", set)
	fmt.Fprintf(b, "\t\toifname %s meta nfproto ipv6 drop\n", set)
	up := r.usbUpIfaces()
	var down []string
	for _, d := range devs {
		li := up[d]
		if li == nil {
			down = append(down, d)
			continue
		}
		fmt.Fprintf(b, "\t\tiifname %q jump usb_in_%s\n", d, li.ID)
		if li.Mode != config.ModePhoneRouter {
			fmt.Fprintf(b, "\t\toifname %q jump usb_out_%s\n", d, li.ID)
		}
	}
	if len(down) > 0 {
		s := usbNftSet(down, true)
		fmt.Fprintf(b, "\t\tiifname %s counter drop\n", s)
		fmt.Fprintf(b, "\t\toifname %s counter drop\n", s)
	}
}

// usbNftMSS: the HaLow side's MTU is below 1500.
func (r *renderer) usbNftMSS(b *strings.Builder) {
	up := r.usbUpIfaces()
	var devs []string
	for d := range up {
		devs = append(devs, d)
	}
	if len(devs) == 0 {
		return
	}
	sort.Strings(devs)
	s := usbNftSet(devs, true)
	fmt.Fprintf(b, "\t\tiifname %s tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu\n", s)
	fmt.Fprintf(b, "\t\toifname %s tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu\n", s)
}

// usbUplinkRoute is the default route of a group pinned to usb:<id>: via the board while it has internet.
func (r *renderer) usbUplinkRoute(id string) (via, dev string, ok bool) {
	li := r.usbInfo(id)
	l := r.c.UsbLink(id)
	if l == nil || !l.Enabled || !li.Up() || !li.Inet || li.Peer == "" {
		return "", "", false
	}
	return li.Peer, li.Iface, true
}

// ---------------------------------------------------------------- the links' own routing

// UsbNet is the links' own routing: the router's addresses on the boards' interfaces, the routes to the link
// subnets and the networks behind the boards, each board-is-the-router link's table and its rules.
type UsbNet struct {
	Addrs  []UsbAddr  `json:"addrs,omitempty"`
	Routes []UsbRoute `json:"routes,omitempty"`
	Rules  []UsbRule  `json:"rules,omitempty"`
}

// UsbAddr is an address on a board's interface.
type UsbAddr struct {
	Dev  string `json:"dev"`
	Addr string `json:"addr"` // a.b.c.d/p
}

// UsbRoute is a route: in main (Table 0, protocol 83) or a link's table.
type UsbRoute struct {
	Table int    `json:"table,omitempty"`
	Dst   string `json:"dst"` // "default" or a.b.c.d/p
	Via   string `json:"via,omitempty"`
	Dev   string `json:"dev"`
	Src   string `json:"src,omitempty"`
}

// Args are the ip route arguments after "replace" / "del".
func (r UsbRoute) Args() []string {
	a := []string{r.Dst}
	if r.Via != "" {
		a = append(a, "via", r.Via)
	}
	a = append(a, "dev", r.Dev)
	if r.Src != "" {
		a = append(a, "src", r.Src)
	}
	if r.Table == 0 {
		return append(a, "proto", UsbRouteProto)
	}
	return append(a, "table", strconv.Itoa(r.Table))
}

// UsbRule is a rule into a link's table.
type UsbRule struct {
	Pref  int    `json:"pref"`
	From  string `json:"from,omitempty"`
	Oif   string `json:"oif,omitempty"`
	Table int    `json:"table"`
}

// Args are the ip rule arguments after "add" / "del".
func (r UsbRule) Args() []string {
	a := []string{"pref", strconv.Itoa(r.Pref)}
	if r.From != "" {
		a = append(a, "from", r.From)
	}
	if r.Oif != "" {
		a = append(a, "oif", r.Oif)
	}
	return append(a, "lookup", strconv.Itoa(r.Table))
}

// Empty reports whether the plan sets nothing up.
func (n *UsbNet) Empty() bool { return n == nil || len(n.Addrs)+len(n.Routes)+len(n.Rules) == 0 }

// Script is the plan as the ip commands that set it up from nothing.
func (n *UsbNet) Script() string {
	if n.Empty() {
		return ""
	}
	var b strings.Builder
	b.WriteString("#!/bin/sh\n# The USB links' addresses, routes and rules (the USB loop applies them as they change).\n\n")
	for _, a := range n.Addrs {
		fmt.Fprintf(&b, "ip addr replace %s dev %s\n", a.Addr, a.Dev)
	}
	for _, r := range n.Routes {
		fmt.Fprintf(&b, "ip route replace %s\n", strings.Join(r.Args(), " "))
	}
	for _, r := range n.Rules {
		fmt.Fprintf(&b, "ip rule add %s\n", strings.Join(r.Args(), " "))
	}
	return b.String()
}

// UsbNetFor is the routing of the links that are up now (in config order):
//   - the router's address on the link (a board that is the router: its lease; else the link's gateway);
//   - the networks behind the board via the board, in main (and in the link's table);
//   - a board that is the router: its table holds the link subnet and "default via the board", with rules
//     "from <the router's address>" (the replies to the internet probe, and the router's own traffic from it) and
//     "oif <the link>" (the probe itself, and anything bound to the link).
func UsbNetFor(c *config.Config, u *UsbInfo) *UsbNet {
	n := &UsbNet{}
	if u == nil {
		return n
	}
	for _, l := range c.UsbLinks {
		var li *UsbLinkInfo
		for i := range u.Links {
			if u.Links[i].ID == l.ID {
				li = &u.Links[i]
			}
		}
		if !l.Enabled || !li.Up() || li.IP == "" || li.Prefix <= 0 {
			continue
		}
		n.Addrs = append(n.Addrs, UsbAddr{Dev: li.Iface, Addr: fmt.Sprintf("%s/%d", li.IP, li.Prefix)})
		rc32 := li.Mode != config.ModePhoneRouter && li.Table >= UsbTableFirst && li.Table <= UsbTableLast
		if rc32 && li.Peer != "" {
			n.Routes = append(n.Routes,
				UsbRoute{Table: li.Table, Dst: li.Subnet, Dev: li.Iface, Src: li.IP},
				UsbRoute{Table: li.Table, Dst: "default", Via: li.Peer, Dev: li.Iface},
			)
			pref := UsbPrefFirst + li.Table - UsbTableFirst
			n.Rules = append(n.Rules,
				UsbRule{Pref: pref, From: li.IP, Table: li.Table},
				UsbRule{Pref: pref, Oif: li.Iface, Table: li.Table},
			)
		}
		if li.Peer == "" {
			continue
		}
		for _, rs := range li.Remotes {
			n.Routes = append(n.Routes, UsbRoute{Dst: rs, Via: li.Peer, Dev: li.Iface})
			if rc32 {
				n.Routes = append(n.Routes, UsbRoute{Table: li.Table, Dst: rs, Via: li.Peer, Dev: li.Iface})
			}
		}
	}
	return n
}
