package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// USB link helpers (the app's UsbOps and Models.kt): editing links in a config, the defaults of a new link.

const (
	ModePhoneRouter = "PHONE_ROUTER" // the router is the board's router: the board's USB is its uplink ("wan")
	ModeRC32Router  = "RC32_ROUTER"  // the board is the router: it serves DHCP on its USB LAN ("lan")
)

// Label is the link's name, or its id when it has none (Validation.kt's label).
func (l *UsbLink) Label() string {
	if trimSpace(l.Name) != "" {
		return l.Name
	}
	return l.ID
}

// Netmask is the dotted netmask of the link's prefix.
func (l *UsbLink) Netmask() string { return FormatIPv4(Mask(clampPrefix(l.Prefix))) }

// JSON is the link as the config stores it (unknown keys kept).
func (l *UsbLink) JSON() json.RawMessage {
	out, err := encode(l.toObj())
	if err != nil {
		panic(err)
	}
	return json.RawMessage(strings.TrimSpace(string(out)))
}

// Clone is a deep copy (through JSON, so unknown keys come along).
func (l *UsbLink) Clone() *UsbLink {
	c, _ := ParseUsbLink(l.JSON())
	return c
}

// ParseUsbLink reads one link object (the usbLinks[] entry the LuCI editor sends).
func ParseUsbLink(data []byte) (*UsbLink, error) {
	var o obj
	if err := json.Unmarshal(data, &o); err != nil || o == nil {
		return nil, errors.New("the link must be a JSON object")
	}
	l := usbLinkFromObj(o)
	if l.ID == "" {
		return nil, errors.New("the link has no id")
	}
	return l, nil
}

// NormalizeSerial makes a board serial (also "aa:bb:.." as a board without USB networking reports it) 12
// upper-case hex digits; "" if it isn't one.
func NormalizeSerial(text string) string {
	s := strings.ToUpper(strings.NewReplacer(":", "", "-", "").Replace(trimSpace(text)))
	if !serialRe.MatchString(s) {
		return ""
	}
	return s
}

// UsbLinkBySerial returns the link of the board with serial, or nil.
func (c *Config) UsbLinkBySerial(serial string) *UsbLink {
	for _, l := range c.UsbLinks {
		if l.Serial == serial {
			return l
		}
	}
	return nil
}

// IDTaken reports whether a network or a link has id.
func (c *Config) IDTaken(id string) bool { return c.Group(id) != nil || c.UsbLink(id) != nil }

// NextUsbLinkID is the first free "u<n>" (n from the number of links + 1), as the app's nextUsbLinkId.
func (c *Config) NextUsbLinkID() string {
	n := len(c.UsbLinks) + 1
	for c.IDTaken(fmt.Sprintf("u%d", n)) {
		n++
	}
	return fmt.Sprintf("u%d", n)
}

// SetUsbLink adds the link, or replaces the one with its id (keeping its place in the list).
func (c *Config) SetUsbLink(l *UsbLink) {
	for i, x := range c.UsbLinks {
		if x.ID == l.ID {
			c.UsbLinks[i] = l
			return
		}
	}
	c.UsbLinks = append(c.UsbLinks, l)
}

// RemoveUsbLink deletes link id and every network's and link's access to it (UsbOps.withoutLink).
func (c *Config) RemoveUsbLink(id string) bool {
	found := false
	var keep []*UsbLink
	for _, l := range c.UsbLinks {
		if l.ID == id {
			found = true
			continue
		}
		l.CanReach = without(l.CanReach, id)
		keep = append(keep, l)
	}
	c.UsbLinks = keep
	for _, g := range c.Groups {
		g.CanReach = without(g.CanReach, id)
		if g.Uplink != nil && *g.Uplink == "usb:"+id {
			auto := "auto"
			g.Uplink = &auto
		}
	}
	return found
}

// SetReachFrom makes exactly the networks in groups able to reach link id (the link editor's "can be reached
// from"); access from other links is left as it is.
func (c *Config) SetReachFrom(id string, groups []string) {
	want := map[string]bool{}
	for _, g := range groups {
		want[g] = true
	}
	for _, g := range c.Groups {
		has := containsStr(g.CanReach, id)
		switch {
		case want[g.ID] && !has:
			g.CanReach = append(g.CanReach, id)
		case !want[g.ID] && has:
			g.CanReach = without(g.CanReach, id)
		}
	}
}

// ReachFrom are the networks that may reach link id.
func (c *Config) ReachFrom(id string) []string {
	out := []string{}
	for _, g := range c.Groups {
		if containsStr(g.CanReach, id) {
			out = append(out, g.ID)
		}
	}
	return out
}

func without(list []string, v string) []string {
	out := []string{}
	for _, x := range list {
		if x != v {
			out = append(out, x)
		}
	}
	return out
}

// cidrOf is "a.b.c.d/p" as (network, prefix).
type cidrOf struct {
	ip     uint32
	prefix int
}

// usedSubnets are the networks' subnets and the links' own subnets and remote subnets (usbSubnets).
func (c *Config) usedSubnets() []cidrOf {
	var out []cidrOf
	for _, g := range c.Groups {
		if gw, ok := ParseIPv4(g.Gateway); ok {
			out = append(out, cidrOf{gw, clampPrefix(g.Prefix)})
		}
	}
	for _, l := range c.UsbLinks {
		if gw, ok := ParseIPv4(l.Gateway); ok {
			out = append(out, cidrOf{gw, clampPrefix(l.Prefix)})
		}
		for _, r := range l.RemoteSubnets {
			if ip, p, ok := ParseCIDR(r); ok {
				out = append(out, cidrOf{ip, p})
			}
		}
	}
	return out
}

// SuggestUsbLink is a new link for the board with serial (the app's suggestUsbLink): the next free "u<n>", and
// for the router-is-the-router direction the first free 10.48.K.0/24 (router .1, board .2), kept in the other
// direction too so a switch needs no addressing step. extra are more subnets in use (the router's own).
func (c *Config) SuggestUsbLink(serial, name, mode string, extra []string) *UsbLink {
	taken := c.usedSubnets()
	for _, s := range extra {
		if ip, p, ok := ParseCIDR(s); ok {
			taken = append(taken, cidrOf{ip, p})
		}
	}
	k := 1
	for n := 1; n <= 254; n++ {
		base, _ := ParseIPv4(fmt.Sprintf("10.48.%d.0", n))
		free := true
		for _, t := range taken {
			if Overlaps(base, 24, t.ip, t.prefix) {
				free = false
				break
			}
		}
		if free {
			k = n
			break
		}
	}
	if mode != ModePhoneRouter {
		mode = ModeRC32Router
	}
	if s := NormalizeSerial(serial); s != "" {
		serial = s
	}
	id := c.NextUsbLinkID()
	if trimSpace(name) == "" {
		name = id
	}
	data := fmt.Sprintf(`{"id":%q,"name":%q,"serial":%q,"mode":%q,"enabled":true,"gateway":"10.48.%d.1","prefix":24,`+
		`"peerIp":"10.48.%d.2","dns1":"1.1.1.1","dns2":"8.8.8.8","internet":true,"tailscale":false,"canReach":[],`+
		`"remoteSubnets":[],"internetSource":false,"otherAppsMayReach":false}`, id, name, serial, mode, k, k)
	l, err := ParseUsbLink([]byte(data))
	if err != nil {
		panic(err)
	}
	return l
}

// AddressingChanged reports whether new writes other addressing into the board than old in uplink mode
// (UsbOps.addressingChanged): the board then has to be told.
func AddressingChanged(old, new *UsbLink) bool {
	return old == nil || old.Gateway != new.Gateway || old.Prefix != new.Prefix || old.PeerIP != new.PeerIP ||
		old.DNS1 != new.DNS1 || old.DNS2 != new.DNS2
}
