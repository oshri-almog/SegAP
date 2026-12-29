// Package config is SegAP's configuration: the same JSON object as the Android app's ConfigStore and the
// management server's PhoneConfig (field names and defaults match), plus the router fields of P1-SPEC.md.
// Keys segapd doesn't know are kept on save.
package config

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
)

// Limits from the app's Validation.kt.
const (
	MaxGroups   = 8
	MaxClients  = 10
	MaxUsbLinks = 4
)

var (
	Channels24 = []int{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13}
	// Channels5 are the non-DFS 5 GHz channels the app offers.
	Channels5 = []int{36, 40, 44, 48, 149, 153, 157, 161, 165}
	// TxPowers are the transmit power limits offered (dBm); 0 = no limit.
	TxPowers = []int{17, 14, 11, 8, 5}
)

// Group is one network: one password on the shared SSID, its own subnet and rules (the app's Group).
type Group struct {
	raw obj

	ID                  string
	Name                string
	Password            string
	Gateway             string
	Prefix              int
	DhcpStart           string
	DhcpEnd             string
	LeaseHours          int
	Internet            bool
	DevicesSeeEachOther bool
	DNS1                string
	DNS2                string
	Tailscale           bool
	CanReach            []string
	ExitNodeIP          string
	ExitNodeName        string
	ShareSubnet         bool
	Enabled             bool

	// Router fields: nil when absent.
	Uplink       *string // "auto" or a netifd interface name (wan, wwan, tethering, modem_*), or "usb:<linkId>" (P2)
	UplinkStrict *bool   // when the pinned uplink is down: no internet (true) or the router's main route (false)
	UplinkLan    *bool   // may reach the private networks behind the uplink; nil: the platform's default (yes on a router)
}

// UplinkName is the group's uplink choice, "auto" when not set.
func (g *Group) UplinkName() string {
	if g.Uplink == nil || *g.Uplink == "" {
		return "auto"
	}
	return *g.Uplink
}

// Strict reports uplinkStrict.
func (g *Group) Strict() bool { return g.UplinkStrict != nil && *g.UplinkStrict }

// MayReachUplinkLan reports uplinkLan: yes unless the config says no.
func (g *Group) MayReachUplinkLan() bool { return g.UplinkLan == nil || *g.UplinkLan }

// KeepClosed closes the networks of next that don't say uplinkLan and were closed in old (same id), and returns them:
// a config from an editor that doesn't know the key must not open a network. Only an explicit true does.
func KeepClosed(old, next *Config) []*Group {
	var kept []*Group
	for _, g := range next.Groups {
		if g.UplinkLan != nil {
			continue
		}
		for _, o := range old.Groups {
			if o.ID == g.ID && !o.MayReachUplinkLan() {
				no := false
				g.UplinkLan = &no
				kept = append(kept, g)
				break
			}
		}
	}
	return kept
}

// CIDR is the group's subnet ("" if the gateway is not valid).
func (g *Group) CIDR() string { return CIDR(g.Gateway, g.Prefix) }

// Netmask is the dotted netmask of the group's prefix.
func (g *Group) Netmask() string { return FormatIPv4(Mask(g.Prefix)) }

// StaticLease is a fixed address for one device in one group.
type StaticLease struct {
	raw     obj
	MAC     string
	GroupID string
	IP      string
	Label   string
}

// Profile is a saved set of hotspot settings (app-side; kept as-is apart from syncing the one in use).
type Profile struct {
	raw  obj
	ID   string
	Name string
}

// UsbLink is a HaLowRouter board on USB (the app's UsbLink). P1 keeps and validates it; P2 runs it.
type UsbLink struct {
	raw               obj
	ID                string
	Name              string
	Serial            string
	Mode              string // PHONE_ROUTER | RC32_ROUTER
	Enabled           bool
	Gateway           string
	Prefix            int
	PeerIP            string
	DNS1              string
	DNS2              string
	Internet          bool
	Tailscale         bool
	CanReach          []string
	RemoteSubnets     []string
	InternetSource    bool
	OtherAppsMayReach bool
}

// IsPhoneRouter is true when the router (the "phone" side) owns the link's subnet.
func (l *UsbLink) IsPhoneRouter() bool { return l.Mode == "PHONE_ROUTER" }

// CIDR is the link's own subnet ("" if the gateway or prefix is not valid).
func (l *UsbLink) CIDR() string {
	if l.Prefix < 0 || l.Prefix > 32 {
		return ""
	}
	return CIDR(l.Gateway, l.Prefix)
}

// Config is the whole configuration.
type Config struct {
	raw obj

	SSID            string
	Channel         int
	Hidden          bool
	MaxClients      int
	BSSID           string // Android-only: kept, ignored
	Iface           string // Android-only
	WifiMode        string // Android-only
	StrictIsolation bool
	Groups          []*Group
	StaticLeases    []*StaticLease
	BlockedMacs     []string
	Band5           bool
	Channel5        int
	TxPower         int
	Bandwidth40     bool
	MacMode         string // Android-only
	EngineMode      string // Android-only; "" = absent
	Profiles        []*Profile
	ActiveProfile   string
	UsbLinks        []*UsbLink

	// Router fields: nil when absent (then the defaults reproduce the app's behaviour).
	Bands  []string // "2g" and/or "5g"; default ["5g"] if band5 else ["2g"]
	Width5 *int     // 20 | 40 | 80; default: the 5 GHz radio's current width
	// KeepWidth24 leaves the 2.4 GHz radio's width as the router has it (Bandwidth40 is then not used).
	KeepWidth24 bool

	typeProblems []Problem
	// acl is the access policy's share (acl.go); aclProblems its syntax problems.
	acl         *Acl
	aclProblems []Problem
}

// EffectiveBands are the bands the SSID runs on.
func (c *Config) EffectiveBands() []string {
	if c.Bands != nil {
		return c.Bands
	}
	if c.Band5 {
		return []string{"5g"}
	}
	return []string{"2g"}
}

// Group returns the group with id, or nil.
func (c *Config) Group(id string) *Group {
	for _, g := range c.Groups {
		if g.ID == id {
			return g
		}
	}
	return nil
}

// UsbLink returns the USB link with id, or nil.
func (c *Config) UsbLink(id string) *UsbLink {
	for _, l := range c.UsbLinks {
		if l.ID == id {
			return l
		}
	}
	return nil
}

// GroupIndex is the 1-based position of group id in the list (its VLAN id), 0 if absent.
func (c *Config) GroupIndex(id string) int {
	for i, g := range c.Groups {
		if g.ID == id {
			return i + 1
		}
	}
	return 0
}

// Parse reads a config object. Fields of the wrong type read as their defaults, as the server's reader does.
func Parse(data []byte) (*Config, error) {
	var o obj
	if err := json.Unmarshal(data, &o); err != nil {
		return nil, fmt.Errorf("config is not valid JSON: %w", err)
	}
	if o == nil {
		return nil, errors.New("config must be a JSON object")
	}
	return fromObj(o), nil
}

func fromObj(o obj) *Config {
	c := &Config{
		raw:             o,
		SSID:            o.str("ssid", ""),
		Channel:         o.num("channel", 6),
		Hidden:          o.boolean("hidden", false),
		MaxClients:      o.num("maxClients", 10),
		BSSID:           o.str("bssid", ""),
		Iface:           o.str("iface", "swlan0"),
		WifiMode:        oneOf(o.str("wifiMode", "KEEP"), "KEEP", "KEEP", "OFF"),
		StrictIsolation: o.boolean("strictIsolation", true),
		BlockedMacs:     o.strings("blockedMacs"),
		Band5:           o.boolean("band5", false),
		Channel5:        o.num("channel5", 0),
		TxPower:         o.num("txPower", 0),
		Bandwidth40:     o.boolean("bandwidth40", false),
		KeepWidth24:     o.boolean("keepWidth24", false),
		MacMode:         oneOf(o.str("macMode", "RANDOM"), "RANDOM", "RANDOM", "HARDWARE"),
		EngineMode:      oneOf(o.str("engineMode", ""), "", "AUTO", "ROOT", "SHIZUKU"),
		ActiveProfile:   o.str("activeProfile", ""),
	}
	for _, g := range o.objects("groups") {
		c.Groups = append(c.Groups, groupFromObj(g, &c.typeProblems, len(c.Groups)))
	}
	for _, l := range o.objects("staticLeases") {
		c.StaticLeases = append(c.StaticLeases, &StaticLease{
			raw: l, MAC: l.str("mac", ""), GroupID: l.str("groupId", ""), IP: l.str("ip", ""), Label: l.str("label", ""),
		})
	}
	for _, p := range o.objects("profiles") {
		c.Profiles = append(c.Profiles, &Profile{raw: p, ID: p.str("id", ""), Name: p.str("name", "")})
	}
	for _, l := range o.objects("usbLinks") {
		// A bad link must never cost the whole config: entries without an id are dropped, as the app does.
		if link := usbLinkFromObj(l); link.ID != "" {
			c.UsbLinks = append(c.UsbLinks, link)
		}
	}
	if o.has("bands") {
		if kind(o["bands"]) != 'a' {
			c.typeProblems = append(c.typeProblems, Problem{"bands", `Bands must be a list such as ["2g","5g"]`})
		} else {
			c.Bands = o.strings("bands")
		}
	}
	if o.has("width5") {
		if kind(o["width5"]) != 'n' {
			c.typeProblems = append(c.typeProblems, Problem{"width5", "5 GHz width must be 20, 40 or 80 MHz"})
		} else {
			w := o.num("width5", 0)
			c.Width5 = &w
		}
	}
	c.parseAcl(o)
	return c
}

func oneOf(v, def string, allowed ...string) string {
	for _, a := range allowed {
		if v == a {
			return v
		}
	}
	return def
}

func groupFromObj(g obj, problems *[]Problem, i int) *Group {
	gr := &Group{
		raw:                 g,
		ID:                  g.str("id", ""),
		Name:                g.str("name", ""),
		Password:            g.str("password", ""),
		Gateway:             g.str("gateway", ""),
		Prefix:              g.num("prefix", 24),
		DhcpStart:           g.str("dhcpStart", ""),
		DhcpEnd:             g.str("dhcpEnd", ""),
		LeaseHours:          g.num("leaseHours", 12),
		Internet:            g.boolean("internet", true),
		DevicesSeeEachOther: g.boolean("devicesSeeEachOther", true),
		DNS1:                g.str("dns1", "1.1.1.1"),
		DNS2:                g.str("dns2", ""),
		Tailscale:           g.boolean("tailscale", false),
		CanReach:            g.strings("canReach"),
		ExitNodeIP:          g.str("exitNodeIp", ""),
		ExitNodeName:        g.str("exitNodeName", ""),
		ShareSubnet:         g.boolean("shareSubnet", false),
		Enabled:             g.boolean("enabled", true),
	}
	if g.has("uplink") {
		if kind(g["uplink"]) != 's' {
			*problems = append(*problems, Problem{fmt.Sprintf("groups[%d].uplink", i), "Uplink must be \"auto\" or an interface name"})
		} else {
			u := g.str("uplink", "auto")
			gr.Uplink = &u
		}
	}
	if g.has("uplinkStrict") {
		if kind(g["uplinkStrict"]) != 'b' {
			*problems = append(*problems, Problem{fmt.Sprintf("groups[%d].uplinkStrict", i), "uplinkStrict must be true or false"})
		} else {
			b := g.boolean("uplinkStrict", false)
			gr.UplinkStrict = &b
		}
	}
	if g.has("uplinkLan") {
		if kind(g["uplinkLan"]) != 'b' {
			*problems = append(*problems, Problem{fmt.Sprintf("groups[%d].uplinkLan", i), "uplinkLan must be true or false"})
		} else {
			b := g.boolean("uplinkLan", false)
			gr.UplinkLan = &b
		}
	}
	return gr
}

func usbLinkFromObj(l obj) *UsbLink {
	id := trimSpace(l.str("id", ""))
	return &UsbLink{
		raw:               l,
		ID:                id,
		Name:              l.str("name", id),
		Serial:            l.str("serial", ""),
		Mode:              oneOf(l.str("mode", "RC32_ROUTER"), "RC32_ROUTER", "PHONE_ROUTER", "RC32_ROUTER"),
		Enabled:           l.boolean("enabled", true),
		Gateway:           l.str("gateway", ""),
		Prefix:            l.num("prefix", 24),
		PeerIP:            l.str("peerIp", ""),
		DNS1:              l.str("dns1", "1.1.1.1"),
		DNS2:              l.str("dns2", "8.8.8.8"),
		Internet:          l.boolean("internet", true),
		Tailscale:         l.boolean("tailscale", false),
		CanReach:          nonBlank(l.strings("canReach")),
		RemoteSubnets:     nonBlank(l.strings("remoteSubnets")),
		InternetSource:    l.boolean("internetSource", false),
		OtherAppsMayReach: l.boolean("otherAppsMayReach", false),
	}
}

func nonBlank(in []string) []string {
	out := []string{}
	for _, s := range in {
		if trimSpace(s) != "" {
			out = append(out, s)
		}
	}
	return out
}

// Marshal writes the config as the app's ConfigStore does (every known field), keeping unknown keys. Router
// fields are written only when set.
func (c *Config) Marshal() []byte {
	o := c.raw.clone()
	if o == nil {
		o = obj{}
	}
	o.set("ssid", c.SSID)
	o.set("channel", c.Channel)
	o.set("hidden", c.Hidden)
	o.set("maxClients", c.MaxClients)
	o.set("bssid", c.BSSID)
	o.set("iface", c.Iface)
	o.set("wifiMode", c.WifiMode)
	o.set("strictIsolation", c.StrictIsolation)
	groups := make([]obj, 0, len(c.Groups))
	for _, g := range c.Groups {
		groups = append(groups, g.toObj())
	}
	o.set("groups", groups)
	leases := make([]obj, 0, len(c.StaticLeases))
	for _, l := range c.StaticLeases {
		lo := l.raw.clone()
		if lo == nil {
			lo = obj{}
		}
		lo.set("mac", l.MAC)
		lo.set("groupId", l.GroupID)
		lo.set("ip", l.IP)
		lo.set("label", l.Label)
		leases = append(leases, lo)
	}
	o.set("staticLeases", leases)
	o.set("blockedMacs", nonNil(c.BlockedMacs))
	o.set("band5", c.Band5)
	o.set("channel5", c.Channel5)
	o.set("txPower", c.TxPower)
	o.set("bandwidth40", c.Bandwidth40)
	if c.KeepWidth24 {
		o.set("keepWidth24", true)
	} else {
		delete(o, "keepWidth24")
	}
	o.set("macMode", c.MacMode)
	if c.EngineMode != "" {
		o.set("engineMode", c.EngineMode)
	} else {
		delete(o, "engineMode")
	}
	profiles := make([]obj, 0, len(c.Profiles))
	for _, p := range c.Profiles {
		po := p.raw.clone()
		if po == nil {
			po = obj{}
		}
		po.set("id", p.ID)
		po.set("name", p.Name)
		profiles = append(profiles, po)
	}
	o.set("profiles", profiles)
	o.set("activeProfile", c.ActiveProfile)
	links := make([]obj, 0, len(c.UsbLinks))
	for _, l := range c.UsbLinks {
		links = append(links, l.toObj())
	}
	o.set("usbLinks", links)
	if c.Bands != nil {
		o.set("bands", c.Bands)
	} else {
		delete(o, "bands")
	}
	if c.Width5 != nil {
		o.set("width5", *c.Width5)
	} else {
		delete(o, "width5")
	}
	out, err := encode(o)
	if err != nil {
		panic(err)
	}
	return out
}

func (g *Group) toObj() obj {
	o := g.raw.clone()
	if o == nil {
		o = obj{}
	}
	o.set("id", g.ID)
	o.set("name", g.Name)
	o.set("password", g.Password)
	o.set("gateway", g.Gateway)
	o.set("prefix", g.Prefix)
	o.set("dhcpStart", g.DhcpStart)
	o.set("dhcpEnd", g.DhcpEnd)
	o.set("leaseHours", g.LeaseHours)
	o.set("internet", g.Internet)
	o.set("devicesSeeEachOther", g.DevicesSeeEachOther)
	o.set("dns1", g.DNS1)
	o.set("dns2", g.DNS2)
	o.set("tailscale", g.Tailscale)
	o.set("canReach", nonNil(g.CanReach))
	o.set("exitNodeIp", g.ExitNodeIP)
	o.set("exitNodeName", g.ExitNodeName)
	o.set("shareSubnet", g.ShareSubnet)
	o.set("enabled", g.Enabled)
	if g.Uplink != nil {
		o.set("uplink", *g.Uplink)
	} else {
		delete(o, "uplink")
	}
	if g.UplinkStrict != nil {
		o.set("uplinkStrict", *g.UplinkStrict)
	} else {
		delete(o, "uplinkStrict")
	}
	if g.UplinkLan != nil {
		o.set("uplinkLan", *g.UplinkLan)
	} else {
		delete(o, "uplinkLan")
	}
	return o
}

func (l *UsbLink) toObj() obj {
	o := l.raw.clone()
	if o == nil {
		o = obj{}
	}
	o.set("id", l.ID)
	o.set("name", l.Name)
	o.set("serial", l.Serial)
	o.set("mode", l.Mode)
	o.set("enabled", l.Enabled)
	o.set("gateway", l.Gateway)
	o.set("prefix", l.Prefix)
	o.set("peerIp", l.PeerIP)
	o.set("dns1", l.DNS1)
	o.set("dns2", l.DNS2)
	o.set("internet", l.Internet)
	o.set("tailscale", l.Tailscale)
	o.set("canReach", nonNil(l.CanReach))
	o.set("remoteSubnets", nonNil(l.RemoteSubnets))
	o.set("internetSource", l.InternetSource)
	o.set("otherAppsMayReach", l.OtherAppsMayReach)
	return o
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// SHA is the sha256 (hex) of the config as Marshal writes it.
func (c *Config) SHA() string { return SHABytes(c.Marshal()) }

// SHABytes is the sha256 (hex) of data.
func SHABytes(data []byte) string {
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:])
}

// Raw returns the value of a key segapd keeps but doesn't model (such as "location"), or nil.
func (c *Config) Raw(key string) json.RawMessage { return c.raw[key] }

// settingKeys are the hotspot settings a profile holds (phoneConfig.ts SETTING_KEYS), plus the router's radio
// fields so a profile carries the bands and 5 GHz width too.
var settingKeys = []string{
	"ssid", "channel", "hidden", "maxClients", "bssid", "iface", "wifiMode", "strictIsolation", "band5", "channel5",
	"txPower", "bandwidth40", "macMode", "engineMode", "bands", "width5", "keepWidth24",
}

// Normalize does what the app does on every save: a valid BSSID (the server's editor requires one), and the
// profile list made consistent (syncedProfiles: at least one profile, a valid profile in use, holding the
// current hotspot settings).
func (c *Config) Normalize() {
	if _, ok := NormalizeMAC(c.BSSID); !ok {
		c.BSSID = RandomLocalMAC()
	}
	if len(c.Profiles) == 0 {
		c.Profiles = []*Profile{c.asProfile("p1", "Default", nil)}
		c.ActiveProfile = "p1"
		return
	}
	active := c.Profiles[0]
	for _, p := range c.Profiles {
		if p.ID == c.ActiveProfile {
			active = p
			break
		}
	}
	for i, p := range c.Profiles {
		if p == active {
			c.Profiles[i] = c.asProfile(p.ID, p.Name, p.raw)
		}
	}
	c.ActiveProfile = active.ID
}

// asProfile is the current hotspot settings as profile id/name, keeping base's other keys.
func (c *Config) asProfile(id, name string, base obj) *Profile {
	var settings obj
	if err := json.Unmarshal(c.Marshal(), &settings); err != nil {
		panic(err)
	}
	o := base.clone()
	if o == nil {
		o = obj{}
	}
	for _, k := range settingKeys {
		if v, ok := settings[k]; ok {
			o[k] = v
		} else {
			delete(o, k)
		}
	}
	o.set("id", id)
	o.set("name", name)
	return &Profile{raw: o, ID: id, Name: name}
}

// ProfileSSID is a profile's Wi-Fi name ("" if missing).
func (p *Profile) SSID() string { return p.raw.str("ssid", "") }

// Default is a new router config: the app's two networks (Home, Guest), random passwords, SSID "SegAP", 2.4 GHz.
func Default() *Config {
	data := fmt.Sprintf(`{
  "ssid": "SegAP", "channel": 6, "hidden": false, "maxClients": 10, "bssid": %q, "iface": "swlan0",
  "wifiMode": "KEEP", "strictIsolation": true,
  "groups": [
    {"id": "g1", "name": "Home", "password": %q, "gateway": "192.168.10.1", "prefix": 24,
     "dhcpStart": "192.168.10.100", "dhcpEnd": "192.168.10.200", "leaseHours": 12, "internet": true,
     "devicesSeeEachOther": true, "dns1": "1.1.1.1", "dns2": "8.8.8.8", "tailscale": false, "canReach": [],
     "exitNodeIp": "", "exitNodeName": "", "shareSubnet": false, "enabled": true},
    {"id": "g2", "name": "Guest", "password": %q, "gateway": "192.168.20.1", "prefix": 24,
     "dhcpStart": "192.168.20.100", "dhcpEnd": "192.168.20.200", "leaseHours": 2, "internet": true,
     "devicesSeeEachOther": false, "dns1": "1.1.1.1", "dns2": "8.8.8.8", "tailscale": false, "canReach": [],
     "exitNodeIp": "", "exitNodeName": "", "shareSubnet": false, "enabled": true}
  ],
  "staticLeases": [], "blockedMacs": [], "band5": false, "channel5": 0, "txPower": 0, "bandwidth40": false,
  "macMode": "RANDOM", "profiles": [], "activeProfile": "", "usbLinks": []
}`, RandomLocalMAC(), GeneratePassword(12), GeneratePassword(12))
	c, err := Parse([]byte(data))
	if err != nil {
		panic(err)
	}
	c.Normalize()
	return c
}

func trimSpace(s string) string {
	i, j := 0, len(s)
	for i < j && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r') {
		i++
	}
	for j > i && (s[j-1] == ' ' || s[j-1] == '\t' || s[j-1] == '\n' || s[j-1] == '\r') {
		j--
	}
	return s[i:j]
}

// SelectProfile is the app's selectProfile (syncedProfiles().withSettingsOf(p)): the profile in use first takes the
// current settings, then profile id's settings become the current ones and it becomes the profile in use. Router
// fields (bands, width5, keepWidth24) a profile doesn't have are dropped, so the app's band5 decides.
func (c *Config) SelectProfile(id string) (*Config, error) {
	c.Normalize()
	var p *Profile
	for _, x := range c.Profiles {
		if x.ID == id {
			p = x
			break
		}
	}
	if p == nil {
		return nil, errors.New("That profile no longer exists")
	}
	var o obj
	if err := json.Unmarshal(c.Marshal(), &o); err != nil {
		return nil, err
	}
	for _, k := range settingKeys {
		if v, ok := p.raw[k]; ok && kind(v) != 'z' {
			o[k] = v
		} else if k == "bands" || k == "width5" || k == "keepWidth24" || k == "engineMode" {
			delete(o, k)
		}
	}
	o.set("activeProfile", id)
	return fromObj(o), nil
}

// SetGroupEnabled switches network id on or off (the app's setNetworkEnabled). changed is false when it already
// was.
func (c *Config) SetGroupEnabled(id string, on bool) (bool, error) {
	g := c.Group(id)
	if g == nil {
		return false, errors.New("That network no longer exists")
	}
	if g.Enabled == on {
		return false, nil
	}
	if !on {
		n := 0
		for _, x := range c.Groups {
			if x.Enabled {
				n++
			}
		}
		if n == 1 {
			return false, errors.New("At least one network has to stay on")
		}
	}
	g.Enabled = on
	return true, nil
}

// Location is the router field "location": the router's fixed position (ok false without a valid one).
func (c *Config) Location() (lat, lon float64, ok bool) {
	raw := c.raw["location"]
	if kind(raw) != 'o' {
		return 0, 0, false
	}
	var loc struct {
		Lat *float64 `json:"lat"`
		Lon *float64 `json:"lon"`
	}
	if json.Unmarshal(raw, &loc) != nil || loc.Lat == nil || loc.Lon == nil {
		return 0, 0, false
	}
	if *loc.Lat < -90 || *loc.Lat > 90 || *loc.Lon < -180 || *loc.Lon > 180 {
		return 0, 0, false
	}
	return *loc.Lat, *loc.Lon, true
}
