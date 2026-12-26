package config

import (
	"fmt"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"
)

// Problem is one thing to fix before the config can be applied: the JSON path of the field and the app's message.
type Problem struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

var (
	idRe     = regexp.MustCompile(`^[a-z0-9]{1,16}$`)
	serialRe = regexp.MustCompile(`^[0-9A-F]{12}$`)
	// uplinkRe: a netifd interface name (wan, wwan, tethering, modem_1_1_2...), or usb:<linkId> (P2).
	uplinkRe = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$`)
)

// rc32LanOctets are the third octets of 192.168.x.0/24 subnets HaLowRouter boards use by default.
func rc32LanOctets() []int {
	out := []int{4, 110, 150}
	for o := 170; o <= 249; o++ {
		out = append(out, o)
	}
	return out
}

type problems struct {
	list []Problem
	seen map[string]bool
}

// add keeps the first of identical messages, like forSave's distinct().
func (p *problems) add(path, msg string) {
	if p.seen == nil {
		p.seen = map[string]bool{}
	}
	if p.seen[msg] {
		return
	}
	p.seen[msg] = true
	p.list = append(p.list, Problem{path, msg})
}

// Validate is what the app checks when a whole config is saved and started (config.put: forStart + forSave +
// usbLinks), without the Android-only fields (bssid, iface, wifiMode, macMode, engineMode), plus the router
// fields. Empty = OK to apply.
func Validate(c *Config) []Problem {
	var p problems
	if len(c.Groups) > 0 && !anyEnabled(c) {
		p.add("groups", "All networks are switched off - switch one on (Networks tab)")
	}
	validateConfig(c, &p)
	validateProfiles(c, &p)
	validateUsbLinks(c, &p)
	validateRouter(c, &p)
	// The access policy's share: syntax only (what this router can't enforce is skipped by the renderer).
	for _, ap := range c.aclProblems {
		p.add(ap.Path, ap.Message)
	}
	return p.list
}

func anyEnabled(c *Config) bool {
	for _, g := range c.Groups {
		if g.Enabled {
			return true
		}
	}
	return false
}

// ValidateSSID is Validation.ssid.
func ValidateSSID(ssid string) string {
	switch {
	case ssid == "":
		return "Network name is empty"
	case len(ssid) > 32:
		return "Network name is longer than 32 bytes"
	}
	return ""
}

// ValidatePassword is Validation.password.
func ValidatePassword(pw string) string {
	switch {
	case len([]rune(pw)) < 8:
		return "Password must be at least 8 characters"
	case len([]rune(pw)) > 63:
		return "Password must be at most 63 characters"
	}
	for _, r := range pw {
		if r < 32 || r > 126 {
			return "Use plain ASCII characters only"
		}
	}
	if pw[0] == ' ' || pw[len(pw)-1] == ' ' {
		return "Password can't start or end with a space"
	}
	return ""
}

type fieldMsg struct{ field, msg string }

// gatewayProblems is Validation.gateway: the router's address and prefix on a subnet it serves.
func gatewayProblems(gateway string, prefix int) []fieldMsg {
	var out []fieldMsg
	if prefix < 16 || prefix > 30 {
		out = append(out, fieldMsg{"prefix", "Prefix must be between /16 and /30"})
	}
	gw, ok := ParseIPv4(gateway)
	if !ok {
		return append(out, fieldMsg{"gateway", "Gateway is not a valid IPv4 address"})
	}
	if !IsPrivate(gw) {
		out = append(out, fieldMsg{"gateway", "Gateway must be a private address (10.x, 172.16-31.x, 192.168.x)"})
	}
	if gw == Network(gw, prefix) || gw == Broadcast(gw, prefix) {
		out = append(out, fieldMsg{"gateway", "Gateway can't be the network or broadcast address"})
	}
	return out
}

// GroupProblems is Validation.group: field-level problems of one network.
func GroupProblems(g *Group) []fieldMsg {
	var out []fieldMsg
	if trimSpace(g.Name) == "" {
		out = append(out, fieldMsg{"name", "Name is empty"})
	}
	if m := ValidatePassword(g.Password); m != "" {
		out = append(out, fieldMsg{"password", m})
	}
	out = append(out, gatewayProblems(g.Gateway, g.Prefix)...)
	gw, ok := ParseIPv4(g.Gateway)
	if !ok {
		return out
	}
	net, bc := Network(gw, g.Prefix), Broadcast(gw, g.Prefix)
	ds, okS := ParseIPv4(g.DhcpStart)
	de, okE := ParseIPv4(g.DhcpEnd)
	switch {
	case !okS || !okE:
		f := "dhcpStart"
		if okS {
			f = "dhcpEnd"
		}
		out = append(out, fieldMsg{f, "DHCP range is not valid"})
	case !InSubnet(ds, gw, g.Prefix) || !InSubnet(de, gw, g.Prefix):
		f := "dhcpStart"
		if InSubnet(ds, gw, g.Prefix) {
			f = "dhcpEnd"
		}
		out = append(out, fieldMsg{f, "DHCP range must be inside " + g.CIDR()})
	case ds > de:
		out = append(out, fieldMsg{"dhcpStart", "DHCP start must be before DHCP end"})
	case ds == net || de == bc:
		f := "dhcpStart"
		if ds != net {
			f = "dhcpEnd"
		}
		out = append(out, fieldMsg{f, "DHCP range can't include the network or broadcast address"})
	case gw >= ds && gw <= de:
		out = append(out, fieldMsg{"gateway", "Gateway must be outside the DHCP range"})
	}
	if g.LeaseHours < 1 || g.LeaseHours > 168 {
		out = append(out, fieldMsg{"leaseHours", "Lease time must be 1-168 hours"})
	}
	if !ValidIPv4(g.DNS1) {
		out = append(out, fieldMsg{"dns1", "DNS 1 is not a valid IPv4 address"})
	}
	if trimSpace(g.DNS2) != "" && !ValidIPv4(g.DNS2) {
		out = append(out, fieldMsg{"dns2", "DNS 2 is not a valid IPv4 address"})
	}
	if trimSpace(g.ExitNodeIP) != "" {
		tailnet, _ := ParseIPv4("100.64.0.0")
		ip, ok := ParseIPv4(g.ExitNodeIP)
		if !ok || !InSubnet(ip, tailnet, 10) {
			out = append(out, fieldMsg{"exitNodeIp", "Exit node must be a Tailscale address (100.64.0.0/10)"})
		}
		if !g.Internet {
			out = append(out, fieldMsg{"internet", "An exit node needs Internet access turned on"})
		}
		for i, d := range []string{g.DNS1, g.DNS2} {
			if trimSpace(d) == "" {
				continue
			}
			if a, ok := ParseIPv4(d); ok && !IsPublic(a) {
				out = append(out, fieldMsg{fmt.Sprintf("dns%d", i+1),
					fmt.Sprintf("With an exit node, use public DNS servers (like 1.1.1.1): %s wouldn't go through it", d)})
			}
		}
	}
	return out
}

func gpath(i int, field string) string {
	if field == "" {
		return fmt.Sprintf("groups[%d]", i)
	}
	return fmt.Sprintf("groups[%d].%s", i, field)
}

// validateConfig is Validation.config without the Android-only checks (bssid, iface, wifiMode).
func validateConfig(c *Config, p *problems) {
	if m := ValidateSSID(c.SSID); m != "" {
		p.add("ssid", m)
	}
	if c.Channel != 0 && !contains(Channels24, c.Channel) { // 0: automatic
		p.add("channel", "Channel must be 1-13")
	}
	if c.Channel5 != 0 && !contains(Channels5, c.Channel5) {
		p.add("channel5", fmt.Sprintf("5 GHz channel %d isn't supported", c.Channel5))
	}
	if c.TxPower != 0 && !contains(TxPowers, c.TxPower) {
		p.add("txPower", fmt.Sprintf("Transmit power %d dBm isn't one of the choices", c.TxPower))
	}
	if c.MaxClients < 1 || c.MaxClients > MaxClients {
		p.add("maxClients", fmt.Sprintf("Max devices must be 1-%d", MaxClients))
	}
	if len(c.Groups) == 0 {
		p.add("groups", "Add at least one network")
	}
	if len(c.Groups) > MaxGroups {
		p.add("groups", fmt.Sprintf("At most %d networks", MaxGroups))
	}

	for i, g := range c.Groups {
		for _, e := range GroupProblems(g) {
			p.add(gpath(i, e.field), g.Name+": "+e.msg)
		}
	}
	for i, g := range c.Groups {
		for _, id := range g.CanReach {
			if id == g.ID || (c.Group(id) == nil && c.UsbLink(id) == nil) {
				p.add(gpath(i, "canReach"), g.Name+": allowed to reach a network that no longer exists")
			}
		}
	}
	idCount := map[string]int{}
	for i, g := range c.Groups {
		idCount[g.ID]++
		if idCount[g.ID] == 2 {
			p.add(gpath(i, "id"), "Duplicate network id "+g.ID)
		}
	}
	for i, g := range c.Groups {
		if !idRe.MatchString(g.ID) {
			p.add(gpath(i, "id"), g.Name+": bad internal id")
		}
	}
	byPw := map[string][]int{}
	var pwOrder []string
	for i, g := range c.Groups {
		if _, ok := byPw[g.Password]; !ok {
			pwOrder = append(pwOrder, g.Password)
		}
		byPw[g.Password] = append(byPw[g.Password], i)
	}
	for _, pw := range pwOrder {
		idx := byPw[pw]
		if len(idx) < 2 {
			continue
		}
		names := make([]string, len(idx))
		for k, i := range idx {
			names[k] = c.Groups[i].Name
		}
		p.add(gpath(idx[1], "password"), strings.Join(names, " & ")+" use the same password - each network needs its own")
	}
	for i := range c.Groups {
		for j := i + 1; j < len(c.Groups); j++ {
			a, b := c.Groups[i], c.Groups[j]
			ga, okA := ParseIPv4(a.Gateway)
			gb, okB := ParseIPv4(b.Gateway)
			if !okA || !okB {
				continue
			}
			if Overlaps(ga, a.Prefix, gb, b.Prefix) {
				p.add(gpath(j, "gateway"), a.Name+" and "+b.Name+" have overlapping subnets")
			}
		}
	}

	for i, l := range c.StaticLeases {
		path := fmt.Sprintf("staticLeases[%d]", i)
		g := c.Group(l.GroupID)
		ip, ipOK := ParseIPv4(l.IP)
		_, macOK := NormalizeMAC(l.MAC)
		switch {
		case !macOK:
			p.add(path+".mac", fmt.Sprintf("Fixed IP: '%s' is not a MAC address", l.MAC))
		case g == nil && c.UsbLink(l.GroupID) != nil:
			p.add(path+".groupId", fmt.Sprintf("Fixed IP for %s: fixed IPs are only for Wi-Fi networks", l.MAC))
		case g == nil:
			p.add(path+".groupId", fmt.Sprintf("Fixed IP for %s: its network no longer exists", l.MAC))
		case !ipOK:
			p.add(path+".ip", fmt.Sprintf("Fixed IP for %s: '%s' is not valid", l.MAC, l.IP))
		case !inGroup(ip, g):
			p.add(path+".ip", fmt.Sprintf("Fixed IP %s is outside %s (%s)", l.IP, g.Name, g.CIDR()))
		case l.IP == g.Gateway:
			p.add(path+".ip", fmt.Sprintf("Fixed IP %s is the gateway of %s", l.IP, g.Name))
		}
	}
	ipCount := map[string]int{}
	for i, l := range c.StaticLeases {
		ipCount[l.IP]++
		if ipCount[l.IP] == 2 {
			p.add(fmt.Sprintf("staticLeases[%d].ip", i), fmt.Sprintf("Fixed IP %s is used twice", l.IP))
		}
	}
	macCount := map[string]int{}
	for i, l := range c.StaticLeases {
		m, ok := NormalizeMAC(l.MAC)
		if !ok {
			continue
		}
		macCount[m]++
		if macCount[m] == 2 {
			p.add(fmt.Sprintf("staticLeases[%d].mac", i), fmt.Sprintf("Device %s has more than one fixed IP", m))
		}
	}
	for i, m := range c.BlockedMacs {
		if _, ok := NormalizeMAC(m); !ok {
			p.add(fmt.Sprintf("blockedMacs[%d]", i), fmt.Sprintf("Blocked device '%s' is not a MAC address", m))
		}
	}
}

func inGroup(ip uint32, g *Group) bool {
	gw, _ := ParseIPv4(g.Gateway)
	return InSubnet(ip, gw, g.Prefix)
}

// validateProfiles is the profile part of Validation.forSave (the wlan0 check is Android-only).
func validateProfiles(c *Config, p *problems) {
	var inUse string
	for _, pr := range c.Profiles {
		if pr.ID == c.ActiveProfile {
			inUse = pr.ID
		}
	}
	if inUse == "" && len(c.Profiles) > 0 {
		inUse = c.Profiles[0].ID
	}
	for i, pr := range c.Profiles {
		if trimSpace(pr.ID) == "" {
			p.add(fmt.Sprintf("profiles[%d].id", i), "Profile "+pr.Name+": no id")
		}
	}
	count := map[string]int{}
	for i, pr := range c.Profiles {
		count[pr.ID]++
		if trimSpace(pr.ID) != "" && count[pr.ID] == 2 {
			p.add(fmt.Sprintf("profiles[%d].id", i), "Duplicate profile id "+pr.ID)
		}
	}
	for i, pr := range c.Profiles {
		label := "Profile " + pr.Name
		if trimSpace(pr.Name) == "" {
			label = "Profile " + pr.ID
		}
		var others []string
		for _, o := range c.Profiles[:i] {
			others = append(others, o.Name)
		}
		if m := profileName(pr.Name, others); m != "" {
			p.add(fmt.Sprintf("profiles[%d].name", i), label+": "+m)
		}
		if pr.ID == inUse {
			continue
		}
		if m := ValidateSSID(pr.SSID()); m != "" {
			p.add(fmt.Sprintf("profiles[%d].ssid", i), label+": "+m)
		}
	}
}

func profileName(name string, others []string) string {
	n := trimSpace(name)
	switch {
	case n == "":
		return "Give the profile a name"
	case utf8.RuneCountInString(n) > 30:
		return "At most 30 characters"
	}
	for _, o := range others {
		if strings.EqualFold(o, n) {
			return "There is already a profile with that name"
		}
	}
	return ""
}

// validateUsbLinks is Validation.usbLinks. Each problem starts with "<link name>: ".
func validateUsbLinks(c *Config, p *problems) {
	links := c.UsbLinks
	if len(links) > MaxUsbLinks {
		p.add("usbLinks", fmt.Sprintf("At most %d USB links", MaxUsbLinks))
	}
	var allIDs []string
	for _, g := range c.Groups {
		allIDs = append(allIDs, g.ID)
	}
	for _, l := range links {
		allIDs = append(allIDs, l.ID)
	}
	type net struct {
		link   int
		text   string
		ip     uint32
		prefix int
	}
	var groupNets, phoneNets, remotes []net
	for _, g := range c.Groups {
		if ip, ok := ParseIPv4(g.Gateway); ok {
			groupNets = append(groupNets, net{-1, g.Name, ip, g.Prefix})
		}
	}
	for i, l := range links {
		if l.IsPhoneRouter() && l.Prefix >= 16 && l.Prefix <= 30 {
			if ip, ok := ParseIPv4(l.Gateway); ok {
				phoneNets = append(phoneNets, net{i, l.CIDR(), ip, l.Prefix})
			}
		}
	}
	for i, l := range links {
		seen := map[string]bool{}
		for _, s := range l.RemoteSubnets {
			if remoteSubnet(s) != "" || seen[s] {
				continue
			}
			seen[s] = true
			ip, pr, _ := ParseCIDR(s)
			remotes = append(remotes, net{i, trimSpace(s), ip, pr})
		}
	}
	ov := func(a, b net) bool { return Overlaps(a.ip, a.prefix, b.ip, b.prefix) }
	label := func(l *UsbLink) string {
		if trimSpace(l.Name) != "" {
			return l.Name
		}
		return l.ID
	}

	for i, l := range links {
		path := fmt.Sprintf("usbLinks[%d]", i)
		name := label(l)
		err := func(msg string) { p.add(path, name+": "+msg) }
		if trimSpace(l.Name) == "" {
			err("Name is empty")
		}
		if !idRe.MatchString(l.ID) {
			err("bad internal id")
		}
		n := 0
		for _, id := range allIDs {
			if id == l.ID {
				n++
			}
		}
		first := -1
		for k, x := range links {
			if x.ID == l.ID {
				first = k
				break
			}
		}
		if n > 1 && first == i {
			err(fmt.Sprintf("internal id %s is used twice", l.ID))
		}
		if !serialRe.MatchString(l.Serial) {
			err(fmt.Sprintf("'%s' is not an RC32 serial number (12 hex digits)", l.Serial))
		}
		for _, o := range links[i+1:] {
			if o.Serial == l.Serial {
				err("is the same RC32 as " + label(o) + " - each RC32 has one USB link")
			}
		}
		for _, id := range l.CanReach {
			if id == l.ID || !containsStr(allIDs, id) {
				err("allowed to reach a network that no longer exists")
			}
		}
		cnt := map[string]int{}
		var order []string
		for _, s := range l.RemoteSubnets {
			t := trimSpace(s)
			if cnt[t] == 0 {
				order = append(order, t)
			}
			cnt[t]++
		}
		for _, t := range order {
			if cnt[t] > 1 {
				err("network behind the RC32 " + t + " is listed twice")
			}
		}
		for _, s := range l.RemoteSubnets {
			if m := remoteSubnet(s); m != "" {
				err(m)
			}
		}
		for _, r := range remotes {
			if r.link != i {
				continue
			}
			for _, g := range groupNets {
				if ov(r, g) {
					err("network behind the RC32 " + r.text + " overlaps " + g.text)
				}
			}
			for _, pn := range phoneNets {
				if ov(r, pn) {
					if pn.link == i {
						err("network behind the RC32 " + r.text + " overlaps the link's own subnet")
					} else {
						err("network behind the RC32 " + r.text + " overlaps " + label(links[pn.link]))
					}
				}
			}
			for _, o := range remotes {
				if o.link > i && ov(r, o) {
					err("network behind the RC32 " + r.text + " overlaps " + o.text + " behind " + label(links[o.link]))
				}
			}
		}
		if !l.IsPhoneRouter() {
			continue
		}
		for _, e := range gatewayProblems(l.Gateway, l.Prefix) {
			err(e.msg)
		}
		gw, gwOK := ParseIPv4(l.Gateway)
		peer, peerOK := ParseIPv4(l.PeerIP)
		if !peerOK {
			err("RC32 address is not a valid IPv4 address")
		}
		if gwOK && peerOK && l.Prefix >= 16 && l.Prefix <= 30 {
			switch {
			case !InSubnet(peer, gw, l.Prefix):
				err("RC32 address must be inside " + l.CIDR())
			case peer == gw:
				err("RC32 address can't be the phone's address (the gateway)")
			case peer == Network(gw, l.Prefix) || peer == Broadcast(gw, l.Prefix):
				err("RC32 address can't be the network or broadcast address")
			}
		}
		if trimSpace(l.DNS1) != "" && !ValidIPv4(l.DNS1) {
			err("DNS 1 is not a valid IPv4 address")
		}
		if trimSpace(l.DNS2) != "" && !ValidIPv4(l.DNS2) {
			err("DNS 2 is not a valid IPv4 address")
		}
		var own *net
		for k := range phoneNets {
			if phoneNets[k].link == i {
				own = &phoneNets[k]
				break
			}
		}
		if own == nil {
			continue
		}
		for _, g := range groupNets {
			if ov(*own, g) {
				err("subnet " + own.text + " overlaps " + g.text)
			}
		}
		for _, pn := range phoneNets {
			if pn.link > i && ov(*own, pn) {
				err("subnet " + own.text + " overlaps " + label(links[pn.link]))
			}
		}
		for _, o := range rc32LanOctets() {
			base, _ := ParseIPv4(fmt.Sprintf("192.168.%d.0", o))
			if Overlaps(own.ip, own.prefix, base, 24) {
				err(l.CIDR() + " is in a range RC32 boards use for their own networks (192.168.4, 110, 150 and 170-249) - pick another subnet")
				break
			}
		}
	}
}

// remoteSubnet checks a network behind an RC32: a private subnet, /16../30, written as its network address.
func remoteSubnet(s string) string {
	ip, pr, ok := ParseCIDR(s)
	switch {
	case !ok:
		return fmt.Sprintf("network behind the RC32 '%s' is not a subnet (like 192.168.150.0/24)", s)
	case pr < 16 || pr > 30:
		return fmt.Sprintf("network behind the RC32 %s: prefix must be between /16 and /30", s)
	case !IsPrivate(ip):
		return fmt.Sprintf("network behind the RC32 %s must be private (10.x, 172.16-31.x, 192.168.x)", s)
	case Network(ip, pr) != ip:
		return fmt.Sprintf("network behind the RC32 %s: use its network address (%s/%d)", s, FormatIPv4(Network(ip, pr)), pr)
	}
	return ""
}

// UsbWarnings is Validation.usbWarnings: groups in the range RC32 boards pick their USB network from.
func UsbWarnings(c *Config) []string {
	any := false
	for _, l := range c.UsbLinks {
		if l.Enabled && !l.IsPhoneRouter() {
			any = true
		}
	}
	if !any {
		return nil
	}
	var out []string
	for _, g := range c.Groups {
		gw, ok := ParseIPv4(g.Gateway)
		if !ok {
			continue
		}
		for o := 170; o <= 249; o++ {
			base, _ := ParseIPv4(fmt.Sprintf("192.168.%d.0", o))
			if Overlaps(gw, clampPrefix(g.Prefix), base, 24) {
				out = append(out, g.Name+": "+g.CIDR()+" is in the range RC32 boards pick their USB network from (192.168.170-249.x) - if an RC32 picks the same one, its USB link can't work")
				break
			}
		}
	}
	return out
}

// validateRouter checks the router fields and what the router can't express.
func validateRouter(c *Config, p *problems) {
	for _, tp := range c.typeProblems {
		p.add(tp.Path, tp.Message)
	}
	for _, r := range c.SSID {
		if r < 32 || r == 127 || r == utf8.RuneError {
			p.add("ssid", "Network name can't contain control characters")
			break
		}
	}
	if c.Bands != nil {
		seen := map[string]bool{}
		bad := len(c.Bands) == 0
		for _, b := range c.Bands {
			if (b != "2g" && b != "5g") || seen[b] {
				bad = true
			}
			seen[b] = true
		}
		if bad {
			p.add("bands", `Bands must be "2g", "5g" or both`)
		}
	}
	if c.Width5 != nil && *c.Width5 != 20 && *c.Width5 != 40 && *c.Width5 != 80 {
		p.add("width5", "5 GHz width must be 20, 40 or 80 MHz")
	}
	for i, g := range c.Groups {
		if g.Uplink == nil {
			continue
		}
		u := *g.Uplink
		switch {
		case u == "" || u == "auto":
		case strings.HasPrefix(u, "usb:"):
			l := c.UsbLink(strings.TrimPrefix(u, "usb:"))
			switch {
			case l == nil:
				p.add(gpath(i, "uplink"), g.Name+": the uplink USB link "+strings.TrimPrefix(u, "usb:")+" doesn't exist")
			case l.IsPhoneRouter() || !l.InternetSource:
				// Only a board that is the router has internet to share, and only when the link says so.
				p.add(gpath(i, "uplink"), g.Name+": the USB link "+l.Label()+" is not an internet source (the board must be the router, with \"Internet source\" on)")
			}
		case !uplinkRe.MatchString(u):
			p.add(gpath(i, "uplink"), g.Name+": uplink '"+u+"' is not an interface name")
		case u == "lan" || u == "loopback" || strings.HasPrefix(u, "segap"):
			p.add(gpath(i, "uplink"), g.Name+": "+u+" can't be an uplink")
		}
	}
	if m := storageProblem(c); m != "" {
		p.add("tailscaleStorage", m)
	}
	if raw := c.Raw("location"); raw != nil && kind(raw) != 'z' {
		var loc map[string]any
		ok := kind(raw) == 'o' && jsonUnmarshal(raw, &loc) == nil
		if ok {
			lat, okLat := loc["lat"].(float64)
			lon, okLon := loc["lon"].(float64)
			ok = okLat && okLon && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180
		}
		if !ok {
			p.add("location", "Location must be {lat, lon} in degrees, or null")
		}
	}
}

func contains(list []int, v int) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

func containsStr(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// SortedBlocked are the blocked MACs, normalized, without duplicates or invalid entries, sorted.
func (c *Config) SortedBlocked() []string {
	seen := map[string]bool{}
	var out []string
	for _, m := range c.BlockedMacs {
		if n, ok := NormalizeMAC(m); ok && !seen[n] {
			seen[n] = true
			out = append(out, n)
		}
	}
	sort.Strings(out)
	return out
}
