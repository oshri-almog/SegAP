package render

import (
	"fmt"
	"sort"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// The access policy's share (server/ACCESS-POLICY.md, "Routers"): each device rule becomes fw4 rule sections
// segap_acl_<n>, in order, one per source x destination pair (and per uplink zone for the internet). They come
// before SegAP's other sections, and fw4 reads every rule before any forwarding, so in a zone's chains the policy
// comes before SegAP's own input rules (DHCP, DNS, ping), the networks' forwardings (can reach, internet) and the
// zone's reject: an allow (ACCEPT) opens what the settings close, a deny (REJECT) closes what they open.
//
//   - a network is its zone sg_<id>; a client of it is src_mac as a source, and as a destination an fw4 ipset
//     segap_acl_c<k> (its fixed IP and its current leases in the network, kept filled by the engine from the DHCP
//     leases through the set's loadfile and nft); a USB link is its zone su_<id> (with a subnet: src_ip/dest_ip);
//   - the router itself is an input rule (no dest); the internet is the uplink zones the network's own internet
//     forwarding uses, without private, tailnet and link-local destinations; the tailnet and any other address are
//     dest '*' with dest_ip, or as a source src '*' with src_ip. Such a source is matched in fw4's forward chain,
//     ahead of every zone's chain: where its subnet holds one of SegAP's networks or links, that part becomes a rule
//     in that zone's chain (in order) and the '*' rule leaves the subnet out;
//   - the router enforces only pairs with a side of its own (a network or a link): the internet or the router as a
//     source, or a pair between two outside addresses, is skipped and reported (from an outside subnet that holds some
//     of SegAP's networks to the router, the internet or another address, only those networks' parts are kept), as
//     are networks and links it doesn't have (or that are off or unplugged) and pairs inside one network (its devices
//     talk through the access point).
//
// What else follows from an allow: a network sent to the tailnet is routed there and masqueraded as with tailnet
// access (only the allowed traffic passes fw4); a network or link sent into a board that is the router passes
// SegAP's own check of private destinations (usb_out_<id>, fw4 decides). The router's LAN stays out of reach of
// SegAP's networks and links whatever the rules say (SegAP's nft table drops it).

// AclDir holds the client sets' files (fw4's ipset loadfile): one per set, an address per line.
const AclDir = "/tmp/segap/acl"

// MaxAclSections is the most fw4 rule sections a share may become on a router; rules past it are skipped.
const MaxAclSections = 512

// AclName is the n-th (1-based) fw4 rule section of the access policy.
func AclName(n int) string { return fmt.Sprintf("segap_acl_%d", n) }

// AclSetName is the k-th (1-based) client set: its UCI section and its fw4 set name.
func AclSetName(k int) string { return fmt.Sprintf("segap_acl_c%d", k) }

// AclSetFile is the k-th client set's loadfile.
func AclSetFile(k int) string { return fmt.Sprintf("%s/c%d", AclDir, k) }

// aclNotInternet are the destinations "the internet" leaves out: private, tailnet and link-local addresses.
var aclNotInternet = []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16"}

// AclPlan is what the plan holds about the access policy's share: what status reports, and the client sets the
// engine fills.
type AclPlan struct {
	Rev      string   `json:"rev"`
	Rules    int      `json:"rules"`    // device rules in the share
	Sections int      `json:"sections"` // fw4 rule sections they became
	Skipped  []string `json:"skipped,omitempty"`
	Sets     []AclSet `json:"sets,omitempty"`
}

// AclSet is a client as a destination: an fw4 ipset of its addresses in its network.
type AclSet struct {
	Name   string   `json:"name"` // segap_acl_c<k>: the UCI section and the set in table inet fw4
	Group  string   `json:"group"`
	MAC    string   `json:"mac"`
	Subnet string   `json:"subnet"`          // the network's: only leases in it count
	Fixed  []string `json:"fixed,omitempty"` // its fixed IP in the network
	File   string   `json:"file"`            // the loadfile
	Rules  []string `json:"rules"`           // the rule ids that use it (for the report while it is empty)
}

// aclState is what the rest of the renderer needs from the share.
type aclState struct {
	sections []Section           // the ipsets, then the rules
	tailnet  map[string]bool     // groups an allow sends to the tailnet: routed and masqueraded like tailnet access
	reach    map[string][]string // link id -> interfaces an allow sends into it (usb_out)
	reachNet map[string][]string // link id -> outside sources an allow sends into it (usb_out)
}

func (r *renderer) aclTailnet(id string) bool { return r.acl != nil && r.acl.tailnet[id] }

// aclPart is one fw4 rule section before it is named.
type aclPart struct {
	src, srcMAC string
	srcIP       []string // positive, then negated ("!a.b.c.d/p")
	dest        string   // a zone, "*", or "" (the router itself: an input rule)
	destIP      []string
	client      *config.AclSelector // a client as the destination: its set
	srcIface    string              // the source's interface (a bridge, a board's), "" for '*'
	srcNet      string              // a '*' source's subnet
	intoLink    string              // the link it goes into
	tailnet     string              // the group an allow sends to the tailnet
}

// aclEnd is a resolved source: a zone of SegAP's (local) or an outside subnet.
type aclEnd struct {
	local bool
	zone  string
	iface string
	group string
	link  string
	mac   string
	ip    []string
	cidr  string
}

// aclLocal is one of SegAP's zones and the addresses its traffic comes from.
type aclLocal struct {
	zone, iface, group, link string
	nets                     []string
}

func (r *renderer) aclLocals() []aclLocal {
	var out []aclLocal
	for _, a := range r.act {
		out = append(out, aclLocal{zone: ZoneName(a.g.ID), iface: BridgeName(a.g.ID), group: a.g.ID, nets: []string{a.g.CIDR()}})
	}
	for _, l := range r.usbLinks() {
		li := r.usbInfo(l.ID)
		out = append(out, aclLocal{zone: UsbZoneName(l.ID), iface: li.Iface, link: l.ID, nets: usbOwnNets(li)})
	}
	return out
}

func (r *renderer) aclGroup(id string) (*config.Group, string) {
	g := r.c.Group(id)
	switch {
	case g == nil:
		return nil, "network " + id + " isn't on this " + config.DeviceWord
	case !g.Enabled:
		return nil, "network " + id + " is switched off"
	case r.si.Suspended[id] != "":
		return nil, "network " + id + " is suspended: " + r.si.Suspended[id]
	}
	return g, ""
}

func (r *renderer) aclLink(id string) (*UsbLinkInfo, string) {
	l := r.c.UsbLink(id)
	switch {
	case l == nil:
		return nil, "USB link " + id + " isn't on this " + config.DeviceWord
	case !l.Enabled:
		return nil, "USB link " + id + " is switched off"
	case !r.usbZoned(id):
		return nil, "USB link " + id + " isn't plugged in"
	}
	return r.usbInfo(id), ""
}

func (r *renderer) aclSource(s config.AclSelector) (aclEnd, string) {
	switch s.Kind {
	case config.AclGroup:
		if _, why := r.aclGroup(s.Group); why != "" {
			return aclEnd{}, why
		}
		return aclEnd{local: true, zone: ZoneName(s.Group), iface: BridgeName(s.Group), group: s.Group, mac: s.MAC}, ""
	case config.AclLink:
		li, why := r.aclLink(s.Link)
		if why != "" {
			return aclEnd{}, why
		}
		e := aclEnd{local: true, zone: UsbZoneName(s.Link), iface: li.Iface, link: s.Link}
		if s.CIDR != "" {
			e.ip = []string{s.CIDR}
		}
		return e, ""
	case config.AclSelf:
		return aclEnd{}, "the " + config.DeviceWord + " itself can't be a source"
	case config.AclInternet:
		return aclEnd{}, "the internet can't be a source"
	}
	return aclEnd{cidr: s.CIDR}, ""
}

// isTailnet: a destination in the tailnet (100.64.0.0/10), which only the router's own Tailscale reaches.
func isTailnet(s config.AclSelector) bool {
	if s.Kind == config.AclTailnet {
		return true
	}
	ip, pfx, ok := config.ParseCIDR(s.CIDR)
	t, _ := config.ParseIPv4("100.64.0.0")
	return s.Kind == config.AclCIDR && ok && config.Overlaps(ip, pfx, t, 10)
}

// aclPair is the sections of one source x destination pair, and why the router skips it (or part of it).
func (r *renderer) aclPair(rule *config.AclRule, s, d config.AclSelector) ([]aclPart, []string) {
	src, why := r.aclSource(s)
	if why != "" {
		return nil, []string{why}
	}
	if src.local || d.Kind == config.AclGroup || d.Kind == config.AclLink {
		parts, why := r.aclTo(rule, src, d)
		switch {
		case why != "":
			return nil, []string{why}
		case src.local:
			return parts, nil
		}
		return r.aclSplit(parts[0], src, d)
	}
	// From an outside subnet to the router itself, the internet or another address: only the parts of the subnet that
	// are SegAP's networks and links (the rest is the router's own traffic, not SegAP's).
	sip, spfx, _ := config.ParseCIDR(src.cidr)
	var out []aclPart
	var whys []string
	rest := true
	for _, l := range r.aclLocals() {
		hit := false
		for _, n := range l.nets {
			if nip, npfx, ok := config.ParseCIDR(n); ok && config.Overlaps(sip, spfx, nip, npfx) {
				hit = true
				rest = rest && spfx < npfx
			}
		}
		if !hit {
			continue
		}
		parts, why := r.aclTo(rule, aclEnd{local: true, zone: l.zone, iface: l.iface, group: l.group, link: l.link, ip: []string{src.cidr}}, d)
		if why != "" {
			whys = append(whys, why)
		}
		out = append(out, parts...)
	}
	switch {
	case len(out) == 0 && len(whys) == 0:
		whys = append(whys, "neither side is a network or HaLow link of this "+config.DeviceWord)
	case rest:
		whys = append(whys, "the part of "+src.cidr+" outside this "+config.DeviceWord+"'s networks and links is left out")
	}
	return out, whys
}

// aclTo is the sections from src (one of SegAP's zones, or an outside subnet into a network or link: its '*' rule,
// which aclSplit finishes) to d, or why the router skips the pair.
func (r *renderer) aclTo(rule *config.AclRule, src aclEnd, d config.AclSelector) ([]aclPart, string) {
	p := aclPart{src: src.zone, srcMAC: src.mac, srcIP: src.ip, srcIface: src.iface}
	switch d.Kind {
	case config.AclGroup:
		if _, why := r.aclGroup(d.Group); why != "" {
			return nil, why
		}
		if src.group == d.Group {
			return nil, "both sides are on network " + d.Group + ": its devices reach each other directly, not through the firewall"
		}
		p.dest = ZoneName(d.Group)
		if d.MAC != "" {
			c := d
			p.client = &c
		}
	case config.AclLink:
		if _, why := r.aclLink(d.Link); why != "" {
			return nil, why
		}
		if src.link == d.Link {
			return nil, "both sides are behind USB link " + d.Link
		}
		p.dest, p.intoLink = UsbZoneName(d.Link), d.Link
		if d.CIDR != "" {
			p.destIP = []string{d.CIDR}
		}
	case config.AclSelf:
	case config.AclInternet:
		var zones []string
		if src.group != "" {
			zones = r.tsUplinkZones(r.c.Group(src.group))
		} else if z := r.autoZone(); z != "" {
			zones = []string{z}
		}
		if len(zones) == 0 {
			return nil, "the " + config.DeviceWord + " has no firewall zone for its uplinks"
		}
		var out []aclPart
		for _, z := range zones {
			q := p
			q.dest, q.destIP = z, nil
			for _, n := range aclNotInternet {
				q.destIP = append(q.destIP, "!"+n)
			}
			out = append(out, q)
		}
		return out, ""
	default: // the tailnet, another address
		if rule.Allow() && isTailnet(d) {
			switch {
			case src.group != "":
				p.tailnet = src.group
			case d.Kind == config.AclTailnet:
				return nil, "a HaLow link has no access to the tailnet on a " + config.DeviceWord
			}
		}
		p.dest, p.destIP = "*", []string{d.CIDR}
	}
	return []aclPart{p}, ""
}

// aclSplit finishes an outside source's rule into a network or link. fw4 matches src '*' in its forward chain, before
// every zone's chain: the parts of the subnet that are SegAP's networks or links become rules in their zones' chains
// (in order), and the '*' rule leaves them out.
func (r *renderer) aclSplit(p aclPart, src aclEnd, d config.AclSelector) ([]aclPart, []string) {
	sip, spfx, _ := config.ParseCIDR(src.cidr)
	var out []aclPart
	var neg []string
	inside := false
	for _, l := range r.aclLocals() {
		hit := false
		for _, n := range l.nets {
			nip, npfx, ok := config.ParseCIDR(n)
			if !ok || !config.Overlaps(sip, spfx, nip, npfx) {
				continue
			}
			hit = true
			if spfx >= npfx {
				inside = true
			} else {
				neg = append(neg, "!"+n)
			}
		}
		if !hit || (l.group != "" && l.group == d.Group && d.Kind == config.AclGroup) || (l.link != "" && l.link == p.intoLink) {
			continue
		}
		q := p
		q.src, q.srcIP, q.srcIface = l.zone, []string{src.cidr}, l.iface
		out = append(out, q)
	}
	if !inside {
		q := p
		q.src, q.srcIP, q.srcNet = "*", append([]string{src.cidr}, neg...), src.cidr
		out = append(out, q)
	}
	if len(out) == 0 {
		return nil, []string{"its source is inside the destination"}
	}
	return out, nil
}

// aclRender makes the share's sections (r.acl) and the plan's report (p.Acl).
func (r *renderer) aclRender() {
	st := &aclState{tailnet: map[string]bool{}, reach: map[string][]string{}, reachNet: map[string][]string{}}
	r.acl = st
	acl := r.c.ACL()
	if acl == nil {
		return
	}
	ap := &AclPlan{Rev: acl.Rev, Rules: len(acl.Rules)}
	r.p.Acl = ap
	seen := map[string]bool{}
	skip := func(id, why string) {
		if s := id + ": " + why; !seen[s] {
			seen[s] = true
			ap.Skipped = append(ap.Skipped, s)
		}
	}
	sets := map[string]int{} // group + " " + mac -> index in ap.Sets
	var rules []Section
	for _, rule := range acl.Rules {
		for _, s := range rule.Src {
			for _, d := range rule.Dst {
				parts, whys := r.aclPair(rule, s, d)
				for _, why := range whys {
					skip(rule.ID, why)
				}
				for _, p := range parts {
					if len(rules) >= MaxAclSections {
						skip(rule.ID, fmt.Sprintf("over this "+config.DeviceWord+"'s limit of %d access rules", MaxAclSections))
						break
					}
					set := ""
					if p.client != nil {
						key := p.client.Group + " " + p.client.MAC
						k, ok := sets[key]
						if !ok {
							k = len(ap.Sets)
							sets[key] = k
							ap.Sets = append(ap.Sets, r.aclSet(k+1, p.client))
						}
						if rs := ap.Sets[k].Rules; len(rs) == 0 || rs[len(rs)-1] != rule.ID {
							ap.Sets[k].Rules = append(ap.Sets[k].Rules, rule.ID)
						}
						set = ap.Sets[k].Name
					}
					rules = append(rules, aclSection(len(rules)+1, rule, p, set))
					r.aclNote(rule, p)
				}
			}
		}
	}
	ap.Sections = len(rules)
	for _, s := range ap.Sets {
		st.sections = append(st.sections, Section{Config: "firewall", Name: s.Name, Type: "ipset", Opts: []Opt{
			opt("name", s.Name), opt("family", "ipv4"), list("match", "dest_ip"), opt("loadfile", s.File),
		}})
	}
	st.sections = append(st.sections, rules...)
}

// aclNote keeps what the rest of the plan needs from an allow.
func (r *renderer) aclNote(rule *config.AclRule, p aclPart) {
	if !rule.Allow() {
		return
	}
	if p.tailnet != "" {
		r.acl.tailnet[p.tailnet] = true
	}
	if p.intoLink == "" {
		return
	}
	if p.srcIface != "" && !containsStr(r.acl.reach[p.intoLink], p.srcIface) {
		r.acl.reach[p.intoLink] = append(r.acl.reach[p.intoLink], p.srcIface)
	}
	if p.srcNet != "" && !containsStr(r.acl.reachNet[p.intoLink], p.srcNet) {
		r.acl.reachNet[p.intoLink] = append(r.acl.reachNet[p.intoLink], p.srcNet)
	}
}

func (r *renderer) aclSet(k int, c *config.AclSelector) AclSet {
	g := r.c.Group(c.Group)
	s := AclSet{Name: AclSetName(k), Group: c.Group, MAC: c.MAC, Subnet: g.CIDR(), File: AclSetFile(k)}
	for _, f := range r.fixed(g) {
		if f.MAC == c.MAC {
			s.Fixed = append(s.Fixed, f.IP)
		}
	}
	return s
}

func aclSection(n int, rule *config.AclRule, p aclPart, set string) Section {
	opts := []Opt{opt("name", "SegAP ACL "+rule.ID), opt("src", p.src)}
	if p.srcMAC != "" {
		opts = append(opts, opt("src_mac", p.srcMAC))
	}
	if len(p.srcIP) > 0 {
		opts = append(opts, list("src_ip", p.srcIP...))
	}
	if p.dest != "" {
		opts = append(opts, opt("dest", p.dest))
	}
	if len(p.destIP) > 0 {
		opts = append(opts, list("dest_ip", p.destIP...))
	}
	if set != "" {
		opts = append(opts, opt("ipset", set))
	}
	opts = append(opts, opt("family", "ipv4"))
	switch rule.Proto {
	case "tcp udp":
		opts = append(opts, list("proto", "tcp", "udp"))
	case "any":
		// fw4's default is tcp and udp only.
		opts = append(opts, opt("proto", "all"))
	default:
		opts = append(opts, opt("proto", rule.Proto))
	}
	if len(rule.Ports) > 0 {
		opts = append(opts, opt("dest_port", strings.Join(rule.Ports, " ")))
	}
	target := "REJECT"
	if rule.Allow() {
		target = "ACCEPT"
	}
	opts = append(opts, opt("target", target))
	return Section{Config: "firewall", Name: AclName(n), Type: "rule", Opts: opts}
}

// aclNftReach is usb_out_<id>'s exception for what the share allows into a board that is the router: fw4 decides.
func (r *renderer) aclNftReach(b *strings.Builder, id string, from []string, own []string) {
	if r.acl == nil || len(own) == 0 {
		return
	}
	var extra []string
	for _, i := range r.acl.reach[id] {
		if !containsStr(from, i) {
			extra = append(extra, i)
		}
	}
	if len(extra) > 0 {
		fmt.Fprintf(b, "\t\tiifname %s ip daddr %s return\n", usbNftSet(extra, true), usbNftSet(own, false))
	}
	if nets := r.acl.reachNet[id]; len(nets) > 0 {
		fmt.Fprintf(b, "\t\tip saddr %s ip daddr %s return\n", usbNftSet(nets, false), usbNftSet(own, false))
	}
}

// aclNftLan: with an access policy in place, the router's LAN and SegAP's USB links never reach each other either
// (a rule naming an address in the LAN can't open it).
func (r *renderer) aclNftLan(b *strings.Builder) {
	lan := r.si.LanDevice
	if r.acl == nil || len(r.acl.sections) == 0 || lan == "" {
		return
	}
	var devs []string
	for d := range r.usbZonedIfaces() {
		devs = append(devs, d)
	}
	if len(devs) == 0 {
		return
	}
	sort.Strings(devs)
	s := usbNftSet(devs, true)
	fmt.Fprintf(b, "\t\tiifname %s oifname %q counter drop\n", s, lan)
	fmt.Fprintf(b, "\t\tiifname %q oifname %s counter drop\n", lan, s)
}
