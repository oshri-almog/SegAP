package render

import (
	"fmt"
	"path"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

var bandLabel = map[string]string{"2g": "2.4 GHz", "5g": "5 GHz", "6g": "6 GHz"}

// active is an enabled group with its 1-based position in the whole list (its VLAN id, table slot).
type active struct {
	g *config.Group
	n int
	i int // 0-based index in config.Groups (for problem paths)
}

type renderer struct {
	c   *config.Config
	si  *SysInfo
	p   *Plan
	act []active
	acl *aclState // the access policy's share (acl.go)
}

// Render makes the plan for c on the router si. Problems (p.Problems) are things the router can't run, such as a
// subnet that overlaps one of the router's own networks; config validation (config.Validate) is separate.
func Render(c *config.Config, si *SysInfo) *Plan {
	r := &renderer{c: c, si: si, p: &Plan{ConfigSHA: c.SHA(), RadioOrig: map[string]RadioSettings{}}}
	for i, g := range c.Groups {
		if g.Enabled && si.Suspended[g.ID] == "" {
			r.act = append(r.act, active{g, i + 1, i})
		}
	}
	r.conflicts()
	r.groupsInfo()
	r.aclRender()
	r.wireless()
	r.firewall()
	// The access policy first: in fw4's chains it then comes before SegAP's own rules (see acl.go).
	r.p.Firewall = append(append([]Section{}, r.acl.sections...), r.p.Firewall...)
	r.dnsmasq()
	r.bridges()
	r.localRules()
	r.uplinks()
	r.tsRules()
	r.nft()
	r.otherWarnings()
	if len(r.p.RadioOrig) == 0 {
		r.p.RadioOrig = nil
	}
	return r.p
}

func (r *renderer) warn(format string, a ...any) {
	r.p.Warnings = append(r.p.Warnings, fmt.Sprintf(format, a...))
}

// conflicts: a group subnet that overlaps a network the router already has (LAN, an uplink's subnet...).
func (r *renderer) conflicts() {
	for _, a := range r.act {
		gw, ok := config.ParseIPv4(a.g.Gateway)
		if !ok {
			continue
		}
		for _, ifc := range r.si.Interfaces {
			for _, addr := range ifc.Addrs {
				ip, pfx, ok := config.ParseCIDR(addr)
				if !ok {
					continue
				}
				if config.Overlaps(gw, a.g.Prefix, ip, pfx) {
					r.p.Problems = append(r.p.Problems, config.Problem{
						Path:    fmt.Sprintf("groups[%d].gateway", a.i),
						Message: fmt.Sprintf("%s: %s overlaps the "+config.DeviceWord+"'s network %s (%s)", a.g.Name, a.g.CIDR(), ifc.Name, addr),
					})
				}
			}
		}
	}
}

func (r *renderer) groupsInfo() {
	for _, a := range r.act {
		r.p.Groups = append(r.p.Groups, GroupInfo{
			ID: a.g.ID, Name: a.g.Name, Index: a.n, Bridge: BridgeName(a.g.ID), Subnet: a.g.CIDR(), Uplink: a.g.UplinkName(),
			Tailnet: a.g.Tailscale,
		})
	}
}

func (r *renderer) radioFor(band string) *Radio {
	for i := range r.si.Radios {
		if r.si.Radios[i].Band == band {
			return &r.si.Radios[i]
		}
	}
	return nil
}

func opt(name string, values ...string) Opt { return Opt{Name: name, Values: values} }

func list(name string, values ...string) Opt { return Opt{Name: name, Values: values, List: true} }

func b01(v bool) string {
	if v {
		return "1"
	}
	return "0"
}

func (r *renderer) wireless() {
	if len(r.act) == 0 {
		return
	}
	blocked := r.c.SortedBlocked()
	for _, band := range r.c.EffectiveBands() {
		radio := r.radioFor(band)
		if radio == nil {
			r.warn("This "+config.DeviceWord+" has no %s radio: SegAP's %s network is not set up", bandLabel[band], bandLabel[band])
			continue
		}
		if radio.Disabled {
			r.warn("%s (%s) is switched off in the "+config.DeviceWord+"'s Wi-Fi settings: SegAP's %s network runs once it is switched on",
				radio.Name, bandLabel[band], bandLabel[band])
		}
		ap := "segap_ap_" + band
		r.p.Bands = append(r.p.Bands, BandAP{Band: band, Radio: radio.Name, Ifname: APIfname(band), Shared: radio.Sta() != nil})
		s := Section{Config: "wireless", Name: ap, Type: "wifi-iface", Radio: radio.Name, Opts: []Opt{
			opt("device", radio.Name),
			opt("mode", "ap"),
			opt("ifname", APIfname(band)),
			opt("ssid", r.c.SSID),
			opt("hidden", b01(r.c.Hidden)),
			opt("maxassoc", strconv.Itoa(r.c.MaxClients)),
			opt("isolate", b01(r.c.StrictIsolation)),
			opt("encryption", "psk2"),
			// The AP's own key is the first network's password (hostapd needs one); with dynamic_vlan 2 a device
			// is only let in with a VLAN, which every password in the PSK list carries.
			opt("key", r.act[0].g.Password),
			opt("dynamic_vlan", "2"),
			opt("wpa_psk_file", WifiDir+"/"+APIfname(band)+".psk"),
			opt("vlan_file", WifiDir+"/"+APIfname(band)+".vlan"),
		}}
		if radio.Disabled {
			// Not left enabled on a radio that is off: GL's repeater waits for every enabled access point and, as this
			// one never comes, restarts all Wi-Fi every 20 s.
			s.Opts = append(s.Opts, opt("disabled", "1"))
		}
		if len(blocked) > 0 {
			s.Opts = append(s.Opts, opt("macfilter", "deny"), list("maclist", blocked...))
		}
		r.p.Wireless = append(r.p.Wireless, s)
		var psk, vlan strings.Builder
		for _, a := range r.act {
			fmt.Fprintf(&psk, "vlanid=%d 00:00:00:00:00:00 %s\n", a.n, a.g.Password)
			fmt.Fprintf(&vlan, "%d %s-v%d\n", a.n, APIfname(band), a.n)
			r.p.Wireless = append(r.p.Wireless,
				Section{Config: "wireless", Name: fmt.Sprintf("segap_v_%s_%d", band, a.n), Type: "wifi-vlan", Radio: radio.Name,
					Opts: []Opt{opt("iface", ap), opt("name", fmt.Sprintf("v%d", a.n)), opt("vid", strconv.Itoa(a.n))}},
				Section{Config: "wireless", Name: fmt.Sprintf("segap_s_%s_%d", band, a.n), Type: "wifi-station", Radio: radio.Name,
					Opts: []Opt{opt("iface", ap), opt("key", a.g.Password), opt("vid", strconv.Itoa(a.n))}},
			)
		}
		r.p.WifiFiles = append(r.p.WifiFiles,
			WifiFile{Path: WifiDir + "/" + APIfname(band) + ".psk", Radio: radio.Name, Text: psk.String()},
			WifiFile{Path: WifiDir + "/" + APIfname(band) + ".vlan", Radio: radio.Name, Text: vlan.String()})
		r.radioSettings(band, radio)
	}
}

// radioSettings: channel, width and power are written only when SegAP is the radio's only user.
func (r *renderer) radioSettings(band string, radio *Radio) {
	if sta := radio.Sta(); sta != nil {
		r.warn("%s (%s) also carries the "+config.DeviceWord+"'s Wi-Fi uplink (%s): SegAP's %s network follows the uplink's channel, "+
			"and its channel, width and power settings are not applied. A change to SegAP's %s Wi-Fi reloads %s and briefly drops that uplink",
			radio.Name, bandLabel[band], ifaceLabel(sta), bandLabel[band], bandLabel[band], radio.Name)
		return
	}
	if len(radio.Ifaces) > 0 {
		var names []string
		for _, i := range radio.Ifaces {
			names = append(names, i.Section)
		}
		r.warn("%s (%s) also carries the "+config.DeviceWord+"'s own Wi-Fi (%s): SegAP leaves its channel, width and power as they are",
			radio.Name, bandLabel[band], strings.Join(names, ", "))
		if bi, err := strconv.Atoi(strings.TrimSpace(radio.BeaconInt)); err == nil && bi > 0 && bi < 100 {
			r.warn("%s's beacon interval is %d: some Wi-Fi drivers (ath11k, on the GL-AXT1800) can't run a second network "+
				"beside the "+config.DeviceWord+"'s own below 100, so SegAP's network may not start (the apply then fails and rolls back). "+
				"Set %s's beacon interval to 100", radio.Name, bi, radio.Name)
		}
		return
	}
	orig := RadioSettings{Channel: radio.Channel, Htmode: radio.Htmode, Txpower: radio.Txpower}
	want := orig
	family := "HT"
	if strings.HasPrefix(orig.Htmode, "HE") {
		family = "HE"
	}
	if band == "2g" {
		want.Channel = "auto"
		if r.c.Channel != 0 {
			want.Channel = strconv.Itoa(r.c.Channel)
		}
		switch {
		case r.c.KeepWidth24: // as the radio is set
		case r.c.Bandwidth40:
			want.Htmode = family + "40"
		default:
			want.Htmode = family + "20"
		}
	} else {
		want.Channel = "auto"
		if r.c.Channel5 != 0 {
			want.Channel = strconv.Itoa(r.c.Channel5)
		}
		if r.c.Width5 != nil {
			w := *r.c.Width5
			switch {
			case family == "HE":
				want.Htmode = fmt.Sprintf("HE%d", w)
			case strings.HasPrefix(orig.Htmode, "HT") && w == 80:
				want.Htmode = "HT40"
				r.warn("%s supports at most 40 MHz (HT): SegAP's 5 GHz network uses 40 MHz", radio.Name)
			case strings.HasPrefix(orig.Htmode, "HT"):
				want.Htmode = fmt.Sprintf("HT%d", w)
			default:
				want.Htmode = fmt.Sprintf("VHT%d", w)
			}
		}
	}
	if r.c.TxPower > 0 {
		want.Txpower = strconv.Itoa(r.c.TxPower)
	}
	r.p.RadioOrig[radio.Name] = orig
	for _, name := range RadioOptionNames {
		r.p.RadioOpts = append(r.p.RadioOpts, RadioOpt{Radio: radio.Name, Option: name, Value: want.Get(name)})
	}
}

func ifaceLabel(w *WifiIface) string {
	if w.Network != "" {
		return w.Network
	}
	return w.Section
}

// zoneOfNetwork is the zone whose network list holds name ("" if none).
func (r *renderer) zoneOfNetwork(name string) string {
	for _, z := range r.si.Zones {
		for _, n := range z.Networks {
			if n == name {
				return z.Name
			}
		}
	}
	return ""
}

// autoZone is the zone of the router's normal internet: "wan", or the zone holding the wan network.
func (r *renderer) autoZone() string {
	for _, z := range r.si.Zones {
		if z.Name == "wan" {
			return "wan"
		}
	}
	return r.zoneOfNetwork("wan")
}

// uplinkZone is the zone a group's internet forwarding goes to.
func (r *renderer) uplinkZone(g *config.Group) string {
	u := g.UplinkName()
	if u == "auto" || strings.HasPrefix(u, "usb:") {
		return r.autoZone()
	}
	if z := r.zoneOfNetwork(u); z != "" {
		return z
	}
	z := r.autoZone()
	if r.iface(u) != nil {
		r.warn("%s: uplink %s is in no firewall zone; its internet forwarding goes to the %s zone", g.Name, u, z)
	}
	return z
}

func (r *renderer) firewall() {
	enabled := map[string]bool{}
	for _, a := range r.act {
		enabled[a.g.ID] = true
	}
	for _, a := range r.act {
		g, id, zone := a.g, a.g.ID, ZoneName(a.g.ID)
		label := "SegAP " + id
		r.p.Firewall = append(r.p.Firewall,
			Section{Config: "firewall", Name: "segap_z_" + id, Type: "zone", Opts: []Opt{
				opt("name", zone), list("device", BridgeName(id)),
				opt("input", "REJECT"), opt("output", "ACCEPT"), opt("forward", "REJECT"),
			}},
			Section{Config: "firewall", Name: "segap_r_" + id + "_dhcp", Type: "rule", Opts: []Opt{
				opt("name", label+" DHCP"), opt("src", zone), opt("family", "ipv4"), opt("proto", "udp"),
				opt("dest_port", "67"), opt("target", "ACCEPT"),
			}},
			Section{Config: "firewall", Name: "segap_r_" + id + "_dns", Type: "rule", Opts: []Opt{
				opt("name", label+" DNS"), opt("src", zone), opt("family", "ipv4"), list("proto", "tcp", "udp"),
				opt("dest_ip", canonIP(g.Gateway)), opt("dest_port", "53"), opt("target", "ACCEPT"),
			}},
			Section{Config: "firewall", Name: "segap_r_" + id + "_ping", Type: "rule", Opts: []Opt{
				opt("name", label+" ping"), opt("src", zone), opt("family", "ipv4"), opt("proto", "icmp"),
				list("icmp_type", "echo-request"), opt("dest_ip", canonIP(g.Gateway)), opt("target", "ACCEPT"),
			}},
		)
		if g.Internet {
			u := g.UplinkName()
			usbUp := strings.HasPrefix(u, "usb:")
			if usbUp && r.usbZoned(strings.TrimPrefix(u, "usb:")) {
				// Pinned to a board's internet: into its link (the routes decide when).
				r.p.Firewall = append(r.p.Firewall, Section{Config: "firewall", Name: "segap_f_" + id + "_usb", Type: "forwarding",
					Opts: []Opt{opt("src", zone), opt("dest", UsbZoneName(strings.TrimPrefix(u, "usb:")))}})
			}
			// Strict on a board: never the router's own uplinks.
			if !(usbUp && g.Strict()) {
				if dest := r.uplinkZone(g); dest != "" {
					r.p.Firewall = append(r.p.Firewall, Section{Config: "firewall", Name: "segap_f_" + id + "_wan", Type: "forwarding",
						Opts: []Opt{opt("src", zone), opt("dest", dest)}})
				} else {
					r.warn("%s: the "+config.DeviceWord+" has no wan firewall zone, so the network has no internet", g.Name)
				}
			}
		}
		// One-way access: fw4 lets the replies back through its established/related rule.
		for _, t := range g.CanReach {
			var dest string
			switch {
			case t == id:
				continue
			case enabled[t]:
				dest = ZoneName(t)
			case r.usbZoned(t):
				dest = UsbZoneName(t) // a USB link that is plugged in
			default:
				continue // switched off, unplugged (or gone): nothing to reach, as the app's active()
			}
			r.p.Firewall = append(r.p.Firewall, Section{Config: "firewall", Name: "segap_f_" + id + "_to_" + t, Type: "forwarding",
				Opts: []Opt{opt("src", zone), opt("dest", dest)}})
		}
	}
	r.usbFirewall(enabled)
	r.tsFirewall()
}

func (r *renderer) dnsmasq() {
	dir := r.si.Dnsmasq.ConfDir
	if dir == "" {
		dir = "/tmp/dnsmasq.d"
	}
	r.p.DnsmasqPath = path.Join(dir, "segap.conf")
	if len(r.act) == 0 {
		return
	}
	var b strings.Builder
	b.WriteString("# SegAP networks: written by segapd, do not edit.\n")
	listOnly := len(r.si.Dnsmasq.Interfaces) > 0
	for _, a := range r.act {
		g, tag := a.g, "sg-"+a.g.ID
		b.WriteString("\n# " + shortName(g.Name) + " (" + g.CIDR() + ")\n")
		if listOnly {
			// dnsmasq listens only on its interface= list: add the bridge. Without such a list it listens on every
			// interface (bind-dynamic), and an interface= line here would take the LAN away from it.
			b.WriteString("interface=" + BridgeName(g.ID) + "\n")
		}
		fmt.Fprintf(&b, "dhcp-range=set:%s,%s,%s,%s,%dh\n", tag, canonIP(g.DhcpStart), canonIP(g.DhcpEnd), g.Netmask(), g.LeaseHours)
		fmt.Fprintf(&b, "dhcp-option=tag:%s,3,%s\n", tag, canonIP(g.Gateway))
		dns := []string{}
		for _, d := range []string{g.DNS1, g.DNS2} {
			if config.ValidIPv4(d) {
				dns = append(dns, canonIP(d))
			}
		}
		if len(dns) > 0 {
			fmt.Fprintf(&b, "dhcp-option=tag:%s,6,%s\n", tag, strings.Join(dns, ","))
		}
		for _, l := range r.fixed(g) {
			// No set: tag: a device with a fixed IP here that joins another network gets that network's options.
			fmt.Fprintf(&b, "dhcp-host=%s,%s\n", l.MAC, l.IP)
		}
	}
	r.p.Dnsmasq = b.String()
}

// fixed are the group's fixed IPs (valid ones), sorted by MAC.
func (r *renderer) fixed(g *config.Group) []Elem {
	var out []Elem
	for _, l := range r.c.StaticLeases {
		if l.GroupID != g.ID {
			continue
		}
		m, ok := config.NormalizeMAC(l.MAC)
		if !ok || !config.ValidIPv4(l.IP) {
			continue
		}
		out = append(out, Elem{MAC: m, IP: canonIP(l.IP)})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].MAC < out[j].MAC })
	return out
}

// canonIP is the dotted-quad form of an address (validation already checked it).
func canonIP(s string) string {
	if v, ok := config.ParseIPv4(s); ok {
		return config.FormatIPv4(v)
	}
	return strings.TrimSpace(s)
}

func oneLine(s string) string { return strings.NewReplacer("\n", " ", "\r", " ").Replace(s) }

// maxComment is far below the 1024 bytes dnsmasq reads of a line, and enough for 100 letters of any script.
const maxComment = 512

// shortName is a network's name for a comment in dnsmasq's file. A name has no limit, and dnsmasq takes the rest of a
// line that is too long for the next one, so a long name could add options.
func shortName(s string) string {
	s = oneLine(s)
	if len(s) <= maxComment {
		return s
	}
	cut := maxComment
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut-- // not in the middle of a letter
	}
	return s[:cut]
}

func (r *renderer) bridges() {
	for _, a := range r.act {
		r.p.Bridges = append(r.p.Bridges, Bridge{
			Name: BridgeName(a.g.ID), Group: a.g.ID, Addr: fmt.Sprintf("%s/%d", canonIP(a.g.Gateway), a.g.Prefix), MAC: BridgeMAC(a.g.ID),
		})
	}
	for _, b := range r.p.Bands {
		for _, a := range r.act {
			// devicesSeeEachOther: mac80211 forwards between the devices on one port by itself, whatever the AP's
			// isolate says (it looks at the VLAN interface, isolate is only set on the AP's own), and the bridge
			// forwards between the bands. Off: DropLocal stops the first, Isolated the second. Hairpin is never on:
			// it would only send every broadcast a second time.
			r.p.Ports = append(r.p.Ports, Port{
				Name: PortName(b.Band, a.n), Bridge: BridgeName(a.g.ID),
				Isolated: !a.g.DevicesSeeEachOther, DropLocal: !a.g.DevicesSeeEachOther,
			})
		}
	}
}

func (r *renderer) iface(name string) *Iface {
	for i := range r.si.Interfaces {
		if r.si.Interfaces[i].Name == name {
			return &r.si.Interfaces[i]
		}
	}
	return nil
}

// localRules: traffic to a group's subnet stays on its bridge (see LocalRulePref).
func (r *renderer) localRules() {
	for _, a := range r.act {
		r.p.Rules = append(r.p.Rules, Rule{Pref: LocalRulePref(a.n), To: a.g.CIDR(), Table: "main"})
	}
}

// uplinks: a group pinned to an uplink gets its own table (default route via that uplink) and two rules before
// GL's (multi-WAN 1001-1101, Tailscale 1370): its non-default routes from main, then its table.
func (r *renderer) uplinks() {
	for _, a := range r.act {
		u := a.g.UplinkName()
		if u == "auto" {
			continue
		}
		br, table := BridgeName(a.g.ID), Table(a.n)
		r.p.Rules = append(r.p.Rules,
			Rule{Pref: MainRulePref(a.n), Iif: br, Table: "main", Suppress: true},
			Rule{Pref: RulePref(a.n), Iif: br, Table: strconv.Itoa(table)},
		)
		r.p.Tables = append(r.p.Tables, table)
		if strings.HasPrefix(u, "usb:") {
			r.usbUplink(a, table)
			continue
		}
		ifc := r.iface(u)
		switch {
		case ifc == nil:
			r.warn("%s: uplink %s doesn't exist on this "+config.DeviceWord, a.g.Name, u)
		case ifc.Up && ifc.Device != "":
			r.p.Routes = append(r.p.Routes, Route{Table: table, Type: "unicast", Via: ifc.Gateway, Dev: ifc.Device})
			continue
		}
		if a.g.Strict() {
			r.p.Routes = append(r.p.Routes, Route{Table: table, Type: "unreachable"})
			if ifc != nil {
				r.warn("%s: uplink %s is down, so the network has no internet (strict)", a.g.Name, u)
			}
		} else if ifc != nil {
			r.warn("%s: uplink %s is down; the network uses the "+config.DeviceWord+"'s main route until it is back", a.g.Name, u)
		}
	}
}

// usbUplink: a group pinned to a board's internet uses the board while it reaches the internet (the USB loop's
// health check); otherwise the router's main route, or nothing when strict.
func (r *renderer) usbUplink(a active, table int) {
	id := strings.TrimPrefix(a.g.UplinkName(), "usb:")
	name := id
	if l := r.c.UsbLink(id); l != nil {
		name = l.Label()
		if !l.Enabled {
			r.warn("%s: its uplink, the USB link %s, is switched off", a.g.Name, name)
		}
	}
	if via, dev, ok := r.usbUplinkRoute(id); ok {
		r.p.Routes = append(r.p.Routes, Route{Table: table, Type: "unicast", Via: via, Dev: dev})
		return
	}
	if a.g.Strict() {
		r.p.Routes = append(r.p.Routes, Route{Table: table, Type: "unreachable"})
		r.warn("%s: the HaLow board of %s has no internet now, so the network has none (strict)", a.g.Name, name)
	} else {
		r.warn("%s: the HaLow board of %s has no internet now; the network uses the "+config.DeviceWord+"'s main route until it has", a.g.Name, name)
	}
}

func (r *renderer) nft() {
	if len(r.act) == 0 {
		return
	}
	var b strings.Builder
	b.WriteString("#!/usr/sbin/nft -f\n# SegAP: written by segapd, do not edit.\n")
	b.WriteString("table inet segap\ndelete table inet segap\n\ntable inet segap {\n")
	for _, a := range r.act {
		set := Set{Name: "ok_" + a.g.ID, Group: a.g.ID, Bridge: BridgeName(a.g.ID), Subnet: a.g.CIDR(), Fixed: r.fixed(a.g)}
		r.p.Sets = append(r.p.Sets, set)
		fmt.Fprintf(&b, "\t# %s: (MAC . IP) pairs from fixed IPs and DHCP leases\n", oneLine(a.g.Name))
		fmt.Fprintf(&b, "\tset %s {\n\t\ttype ether_addr . ipv4_addr\n", set.Name)
		if len(set.Fixed) > 0 {
			var el []string
			for _, e := range set.Fixed {
				el = append(el, e.MAC+" . "+e.IP)
			}
			fmt.Fprintf(&b, "\t\telements = { %s }\n", strings.Join(el, ", "))
		}
		b.WriteString("\t}\n\n")
		fmt.Fprintf(&b, "\tchain src_%s {\n", a.g.ID)
		b.WriteString("\t\tudp sport 68 udp dport 67 return\n")
		fmt.Fprintf(&b, "\t\tether saddr . ip saddr @%s return\n", set.Name)
		b.WriteString("\t\tcounter drop\n\t}\n\n")
	}
	r.usbNftChains(&b)
	b.WriteString("\tchain input {\n\t\ttype filter hook input priority -5; policy accept;\n")
	b.WriteString("\t\tiifname \"br-sg*\" meta nfproto ipv6 drop\n")
	for _, a := range r.act {
		fmt.Fprintf(&b, "\t\tiifname %q jump src_%s\n", BridgeName(a.g.ID), a.g.ID)
	}
	r.usbNftInput(&b)
	b.WriteString("\t}\n\n")
	b.WriteString("\tchain forward {\n\t\ttype filter hook forward priority -5; policy accept;\n")
	b.WriteString("\t\tiifname \"br-sg*\" meta nfproto ipv6 drop\n")
	b.WriteString("\t\toifname \"br-sg*\" meta nfproto ipv6 drop\n")
	for _, a := range r.act {
		fmt.Fprintf(&b, "\t\tiifname %q jump src_%s\n", BridgeName(a.g.ID), a.g.ID)
	}
	if lan := r.si.LanDevice; lan != "" {
		fmt.Fprintf(&b, "\t\tiifname \"br-sg*\" oifname %q counter drop\n", lan)
		fmt.Fprintf(&b, "\t\tiifname %q oifname \"br-sg*\" counter drop\n", lan)
	}
	r.aclNftLan(&b)
	r.usbNftForward(&b)
	b.WriteString("\t}\n\n")
	b.WriteString("\tchain mangle_forward {\n\t\ttype filter hook forward priority mangle; policy accept;\n")
	b.WriteString("\t\tiifname \"br-sg*\" tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu\n")
	b.WriteString("\t\toifname \"br-sg*\" tcp flags & (syn | rst) == syn tcp option maxseg size set rt mtu\n")
	r.usbNftMSS(&b)
	b.WriteString("\t}\n")
	r.tsNftNat(&b)
	b.WriteString("}\n")
	r.p.Nft = b.String()
}

func (r *renderer) otherWarnings() {
	r.p.Warnings = append(r.p.Warnings, config.UsbWarnings(r.c)...)
	r.tsWarnings()
}
