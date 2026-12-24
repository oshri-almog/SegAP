package config

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
)

// The access policy (server/ACCESS-POLICY.md): the management server compiles one fleet-wide policy into each
// device's share, the config key `acl`. The router keeps the key as it came (Marshal never rewrites it) and reads
// it here. Malformed syntax is a config problem (the config is refused, like any other); a rule that names a
// network or link this router doesn't have, or a pair it can't enforce, is not: the renderer skips it and reports it
// (status, telemetry).

// Acl is this router's share of the access policy.
type Acl struct {
	// Rev is the policy revision and a short hash of the share ("7.3f2a"); a number is taken as its decimal text.
	Rev   string
	Rules []*AclRule
}

// AclRule is one device rule: any source to any destination, first match wins.
type AclRule struct {
	ID     string
	Action string // allow | deny
	Src    []AclSelector
	Dst    []AclSelector
	Proto  string   // any | tcp | udp | "tcp udp" | icmp
	Ports  []string // destination ports and ranges ("631", "8000-8100"), tcp/udp only; empty = all
}

// Allow reports whether the rule opens (allow) rather than closes (deny).
func (r *AclRule) Allow() bool { return r.Action == "allow" }

// Selector kinds.
const (
	AclGroup    = "group"    // a network (with MAC: one client of it)
	AclLink     = "link"     // a USB link to a HaLow board (with CIDR: a subnet behind the board)
	AclSelf     = "self"     // the router itself
	AclInternet = "internet" // out through an uplink, not to a private, tailnet or SegAP address
	AclTailnet  = "tailnet"  // tailnet addresses (CIDR)
	AclCIDR     = "cidr"     // any other address (CIDR)
)

// AclSelector is one side of a rule, in this router's terms. Exactly one kind.
type AclSelector struct {
	Kind  string
	Group string // group
	MAC   string // group: one client (lower case, colons)
	IP    string // group + MAC: the server's idea of the client's address (informative: the router uses its own leases)
	Link  string // link
	CIDR  string // tailnet, cidr, or link: "a.b.c.d/p" with the network address
}

// aclIDRe: a rule id is part of the fw4 rule's name (a UCI value and an nft comment): plain characters only.
var aclIDRe = regexp.MustCompile(`^[A-Za-z0-9_.:#@+-]{1,64}$`)

// aclKinds are the keys that make a selector's kind, in the order they are looked for.
var aclKinds = []string{AclGroup, AclLink, AclSelf, AclInternet, AclTailnet, AclCIDR}

// ACL is the config's share of the access policy (nil without an `acl` key, or with one that isn't an object).
func (c *Config) ACL() *Acl { return c.acl }

// parseAcl reads the `acl` key; its syntax problems go to c.aclProblems (paths from "acl").
func (c *Config) parseAcl(o obj) {
	raw, ok := o["acl"]
	if !ok || kind(raw) == 'z' {
		return
	}
	add := func(path, msg string) { c.aclProblems = append(c.aclProblems, Problem{path, msg}) }
	var a obj
	if kind(raw) != 'o' || json.Unmarshal(raw, &a) != nil {
		add("acl", "The access policy (acl) must be an object")
		return
	}
	acl := &Acl{}
	c.acl = acl
	if v, ok := a["rev"]; ok && kind(v) != 'z' {
		switch kind(v) {
		case 's':
			acl.Rev = a.str("rev", "")
		case 'n':
			acl.Rev = numText(v)
		default:
			add("acl.rev", "The access policy's rev must be a string")
		}
	}
	rv, ok := a["rules"]
	if !ok || kind(rv) == 'z' {
		return
	}
	var rules []json.RawMessage
	if kind(rv) != 'a' || json.Unmarshal(rv, &rules) != nil {
		add("acl.rules", "The access policy's rules must be a list")
		return
	}
	for i, er := range rules {
		path := fmt.Sprintf("acl.rules[%d]", i)
		var ro obj
		if kind(er) != 'o' || json.Unmarshal(er, &ro) != nil {
			add(path, fmt.Sprintf("Access policy rule %d must be an object", i+1))
			continue
		}
		if r := parseAclRule(ro, i, path, add); r != nil {
			acl.Rules = append(acl.Rules, r)
		}
	}
}

// numText is a JSON number as text: an integer without a fraction, else its shortest form.
func numText(v json.RawMessage) string {
	var f float64
	if json.Unmarshal(v, &f) != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return ""
	}
	if f == math.Trunc(f) && math.Abs(f) < 1e15 {
		return strconv.FormatInt(int64(f), 10)
	}
	return strconv.FormatFloat(f, 'g', -1, 64)
}

// parseAclRule reads one rule; nil when it has problems (they are added).
func parseAclRule(ro obj, i int, path string, add func(path, msg string)) *AclRule {
	bad := false
	note := func(p, msg string) {
		bad = true
		add(p, msg)
	}
	r := &AclRule{}
	label := fmt.Sprintf("Access policy rule %d", i+1)
	switch v, ok := ro["id"]; {
	case !ok || kind(v) == 'z' || (kind(v) == 's' && ro.str("id", "") == ""):
		note(path+".id", label+": id is missing")
	case kind(v) != 's' || !aclIDRe.MatchString(ro.str("id", "")):
		note(path+".id", label+": id must be 1-64 letters, digits or _ . : # @ + -")
	default:
		r.ID = ro.str("id", "")
		label = "Access policy rule " + r.ID
	}
	r.Action = ro.str("action", "")
	if r.Action != "allow" && r.Action != "deny" {
		note(path+".action", label+": action must be allow or deny")
	}
	r.Proto = "any"
	if ro.has("proto") {
		switch p := ro.str("proto", ""); p {
		case "any", "tcp", "udp", "icmp":
			r.Proto = p
		case "tcp udp", "udp tcp":
			r.Proto = "tcp udp"
		default:
			note(path+".proto", label+`: proto must be any, tcp, udp, "tcp udp" or icmp`)
		}
	}
	if ro.has("ports") {
		var ports []json.RawMessage
		if kind(ro["ports"]) != 'a' || json.Unmarshal(ro["ports"], &ports) != nil {
			note(path+".ports", label+": ports must be a list")
		} else {
			for k, pv := range ports {
				var text string
				if kind(pv) != 's' || json.Unmarshal(pv, &text) != nil {
					note(fmt.Sprintf("%s.ports[%d]", path, k), label+`: each port must be a string such as "631" or "8000-8100"`)
					continue
				}
				p, ok := AclPort(text)
				if !ok {
					note(fmt.Sprintf("%s.ports[%d]", path, k), label+fmt.Sprintf(": port '%s' must be a port or a range such as 8000-8100 (1-65535)", text))
					continue
				}
				r.Ports = append(r.Ports, p)
			}
			if len(ports) > 0 && r.Proto != "tcp" && r.Proto != "udp" && r.Proto != "tcp udp" {
				note(path+".ports", label+`: ports need proto tcp, udp or "tcp udp"`)
			}
		}
	}
	for _, side := range []string{"src", "dst"} {
		var list []json.RawMessage
		if kind(ro[side]) != 'a' || json.Unmarshal(ro[side], &list) != nil || len(list) == 0 {
			note(path+"."+side, label+": "+side+" must be a list of at least one selector")
			continue
		}
		for k, sv := range list {
			sp := fmt.Sprintf("%s.%s[%d]", path, side, k)
			sl := fmt.Sprintf("%s: %s[%d]", label, side, k)
			s, ok := parseAclSelector(sv, sp, sl, note)
			if !ok {
				continue
			}
			if side == "src" {
				r.Src = append(r.Src, s)
			} else {
				r.Dst = append(r.Dst, s)
			}
		}
	}
	if bad {
		return nil
	}
	return r
}

// AclPort reads a destination port ("631") or range ("8000-8100") within 1-65535, as fw4's dest_port takes it.
func AclPort(text string) (string, bool) {
	num := func(s string) (int, bool) {
		if s == "" || len(s) > 5 || (len(s) > 1 && s[0] == '0') {
			return 0, false
		}
		for _, ch := range s {
			if ch < '0' || ch > '9' {
				return 0, false
			}
		}
		n, _ := strconv.Atoi(s)
		return n, n >= 1 && n <= 65535
	}
	lo, hi, isRange := strings.Cut(strings.TrimSpace(text), "-")
	a, ok := num(lo)
	if !ok {
		return "", false
	}
	if !isRange {
		return strconv.Itoa(a), true
	}
	b, ok := num(hi)
	if !ok || b < a {
		return "", false
	}
	if a == b {
		return strconv.Itoa(a), true
	}
	return fmt.Sprintf("%d-%d", a, b), true
}

// ParseAclCIDR reads an IPv4 subnet ("a.b.c.d/p", or an address alone: /32) as "network/prefix".
func ParseAclCIDR(text string) (string, bool) {
	t := strings.TrimSpace(text)
	if !strings.Contains(t, "/") {
		ip, ok := ParseIPv4(t)
		if !ok {
			return "", false
		}
		return FormatIPv4(ip) + "/32", true
	}
	ip, pfx, ok := ParseCIDR(t)
	if !ok {
		return "", false
	}
	return fmt.Sprintf("%s/%d", FormatIPv4(Network(ip, pfx)), pfx), true
}

func parseAclSelector(v json.RawMessage, path, label string, note func(path, msg string)) (AclSelector, bool) {
	var so obj
	if kind(v) != 'o' || json.Unmarshal(v, &so) != nil {
		note(path, label+" must be an object")
		return AclSelector{}, false
	}
	var kinds []string
	for _, k := range aclKinds {
		// A link's cidr is a subnet behind its board, not a kind of its own.
		if so.has(k) && !(k == AclCIDR && so.has(AclLink)) {
			kinds = append(kinds, k)
		}
	}
	if len(kinds) != 1 {
		note(path, label+" must have exactly one of group, link, self, internet, tailnet or cidr")
		return AclSelector{}, false
	}
	s := AclSelector{Kind: kinds[0]}
	ok := true
	fail := func(field, msg string) {
		ok = false
		note(path+"."+field, label+": "+msg)
	}
	// text is a string field's value; what (a noun) names it in the message when it is not a string.
	text := func(field string) (string, bool) {
		if kind(so[field]) != 's' {
			return "", false
		}
		return so.str(field, ""), true
	}
	cidr := func(field, example string) string {
		t, isStr := text(field)
		if c, good := ParseAclCIDR(t); isStr && good {
			return c
		}
		if isStr {
			fail(field, fmt.Sprintf("'%s' is not an IPv4 subnet (like %s)", t, example))
		} else {
			fail(field, fmt.Sprintf("%s must be an IPv4 subnet (like %s)", field, example))
		}
		return ""
	}
	id := func(field, what string) string {
		t, isStr := text(field)
		switch {
		case isStr && idRe.MatchString(t):
			return t
		case isStr:
			fail(field, fmt.Sprintf("'%s' is not a %s id", t, what))
		default:
			fail(field, fmt.Sprintf("%s must be a %s id", field, what))
		}
		return ""
	}
	switch s.Kind {
	case AclGroup:
		s.Group = id(AclGroup, "network")
	case AclLink:
		s.Link = id(AclLink, "USB link")
		if so.has(AclCIDR) {
			s.CIDR = cidr(AclCIDR, "192.168.150.0/24")
		}
	case AclSelf, AclInternet:
		if kind(so[s.Kind]) != 'b' || !so.boolean(s.Kind, false) {
			fail(s.Kind, s.Kind+" must be true")
		}
	case AclTailnet:
		s.CIDR = cidr(AclTailnet, "100.64.0.0/10")
	case AclCIDR:
		s.CIDR = cidr(AclCIDR, "192.168.1.0/24")
	}
	if so.has("mac") {
		m, isStr := text("mac")
		norm, good := NormalizeMAC(m)
		switch {
		case s.Kind != AclGroup:
			fail("mac", "mac goes only with group")
		case isStr && good:
			s.MAC = norm
		case isStr:
			fail("mac", fmt.Sprintf("'%s' is not a MAC address", m))
		default:
			fail("mac", "mac must be a MAC address")
		}
	}
	if so.has("ip") {
		ip, isStr := text("ip")
		v, good := ParseIPv4(ip)
		switch {
		case s.Kind != AclGroup || !so.has("mac"):
			fail("ip", "ip goes only with group and mac")
		case isStr && good:
			s.IP = FormatIPv4(v)
		case isStr:
			fail("ip", fmt.Sprintf("'%s' is not an IPv4 address", ip))
		default:
			fail("ip", "ip must be an IPv4 address")
		}
	}
	return s, ok
}
