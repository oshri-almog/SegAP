// Package render turns a config and a snapshot of the router (SysInfo) into a Plan: the segap_* UCI sections,
// the dnsmasq drop-in, the nft table, bridges, ports, ip rules and routes. It is pure: no I/O.
package render

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// SysInfo is what the renderer needs to know about the router. segapd collects it (system.CollectSysInfo); the
// render command and the golden tests read it from a file.
type SysInfo struct {
	Radios     []Radio `json:"radios"`
	Interfaces []Iface `json:"interfaces"`
	Zones      []Zone  `json:"zones"`
	Dnsmasq    Dnsmasq `json:"dnsmasq"`
	// LanDevice is the router's LAN bridge (network.lan.device), "br-lan" on GL.
	LanDevice string `json:"lanDevice"`
	// Usb is what the USB loop knows about the HaLow boards and links right now (nil: none).
	Usb *UsbInfo `json:"usb,omitempty"`
	// Ts is what the Tailscale part knows right now: the nodes' slots, which exit nodes are in use, the router's
	// own Tailscale (nil: nothing known).
	Ts *TsInfo `json:"ts,omitempty"`
	// Suspended are groups that can't run at the moment (id -> why): treated as switched off, keeping their number.
	Suspended map[string]string `json:"suspended,omitempty"`
	// Platform are the platform's own settings to plan with when they aren't the stored ones: a change that is only
	// checked, or not yet written (empty: the stored ones). For the backend; the renderer doesn't look at them.
	Platform json.RawMessage `json:"-"`
}

// Radio is a wifi-device. Channel, Htmode and Txpower are the router's own settings: when SegAP has changed them,
// the originals it saved.
type Radio struct {
	Name     string `json:"name"`
	Band     string `json:"band"` // 2g, 5g, 6g
	Phy      string `json:"phy,omitempty"`
	Disabled bool   `json:"disabled,omitempty"`
	Channel  string `json:"channel"`
	Htmode   string `json:"htmode"`
	Txpower  string `json:"txpower,omitempty"`
	// BeaconInt is the radio's beacon_int ("" = the default, 100).
	BeaconInt string `json:"beaconInt,omitempty"`
	// Ifaces are the router's own enabled wifi-ifaces on this radio (not SegAP's).
	Ifaces []WifiIface `json:"ifaces,omitempty"`
}

// WifiIface is one of the router's own wifi-ifaces.
type WifiIface struct {
	Section string `json:"section"`
	Mode    string `json:"mode"`
	Ifname  string `json:"ifname,omitempty"`
	Network string `json:"network,omitempty"`
}

// Sta returns the radio's station (Wi-Fi uplink) interface, or nil.
func (r *Radio) Sta() *WifiIface {
	for i := range r.Ifaces {
		if r.Ifaces[i].Mode == "sta" {
			return &r.Ifaces[i]
		}
	}
	return nil
}

// Iface is a netifd interface (ubus network.interface dump).
type Iface struct {
	Name    string   `json:"name"`
	Up      bool     `json:"up"`
	Device  string   `json:"device,omitempty"`  // l3_device
	Gateway string   `json:"gateway,omitempty"` // next hop of its default route
	Default bool     `json:"default,omitempty"` // it has a default route
	Addrs   []string `json:"addrs,omitempty"`   // "a.b.c.d/p"
	Metric  int      `json:"metric,omitempty"`  // its default route's metric
}

// Zone is a firewall zone.
type Zone struct {
	Name     string   `json:"name"`
	Networks []string `json:"networks,omitempty"`
	Devices  []string `json:"devices,omitempty"`
	Masq     bool     `json:"masq,omitempty"`
}

// Dnsmasq is what the router's dnsmasq runs with.
type Dnsmasq struct {
	ConfDir   string `json:"confDir"`
	LeaseFile string `json:"leaseFile"`
	// Interfaces are its interface= lines; when it has any, it listens only there and SegAP adds its bridges.
	Interfaces []string `json:"interfaces,omitempty"`
}

// LoadSysInfo reads a SysInfo JSON file.
func LoadSysInfo(path string) (*SysInfo, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var si SysInfo
	if err := json.Unmarshal(data, &si); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return &si, nil
}

// Plan is everything segapd sets up for a config.
type Plan struct {
	ConfigSHA string     `json:"configSha"`
	Bands     []BandAP   `json:"bands"`
	Wireless  []Section  `json:"wireless"`
	RadioOpts []RadioOpt `json:"radioOpts,omitempty"`
	// WifiFiles are the password and VLAN lists hostapd reads (WifiDir).
	WifiFiles []WifiFile `json:"wifiFiles,omitempty"`
	// RadioOrig are the router's own settings of the radios SegAP manages (restored on stop).
	RadioOrig   map[string]RadioSettings `json:"radioOrig,omitempty"`
	Firewall    []Section                `json:"firewall"`
	DnsmasqPath string                   `json:"dnsmasqPath"`
	Dnsmasq     string                   `json:"dnsmasq"`
	Nft         string                   `json:"nft"`
	Sets        []Set                    `json:"sets"`
	Bridges     []Bridge                 `json:"bridges"`
	Ports       []Port                   `json:"ports"`
	Rules       []Rule                   `json:"rules,omitempty"`
	Tables      []int                    `json:"tables,omitempty"`
	Routes      []Route                  `json:"routes,omitempty"`
	Groups      []GroupInfo              `json:"groups"`
	Warnings    []string                 `json:"warnings,omitempty"`
	Problems    []config.Problem         `json:"problems,omitempty"`
	// Acl is the access policy's share as rendered (nil: the config has none).
	Acl *AclPlan `json:"acl,omitempty"`
	// Os is what a plain Linux runs in place of the UCI sections (internal/linux/compile; nil on a router).
	Os *OsPlan `json:"os,omitempty"`
	// Suspended are the facts' suspended groups.
	Suspended map[string]string `json:"suspended,omitempty"`
}

// Forwards: the device passes traffic on for this plan, from its networks or from its USB port in the role LAN.
func (p *Plan) Forwards() bool {
	return len(p.Bridges) > 0 || p.Os != nil && p.Os.UsbLan != ""
}

// OsPlan are the access points, files and firewall of a plain Linux.
type OsPlan struct {
	Radios []OsRadio `json:"radios"`
	Files  []OsFile  `json:"files"` // hostapd and dnsmasq files; written 0600
	Fw     string    `json:"fw"`    // nft text: table inet sgfw (and bridge sgbr in flat mode)
	// UsbLan is the device's own USB port in the role LAN as Fw was made for it ("": it isn't in that role). Routing is
	// on for it also without any network.
	UsbLan string `json:"usbLan,omitempty"`
}

// OsRadio is one access point of SegAP's.
type OsRadio struct {
	Band    string `json:"band"`
	Netdev  string `json:"netdev"` // wlan1: the radio's own interface
	Ifname  string `json:"ifname"` // segap-5g: SegAP's access point
	Mode    string `json:"mode"`   // "vlan" | "single" | "flat" (later)
	Channel int    `json:"channel"`
	// MAC is the radio's permanent one ("": not known): wlan1 can be another radio by the time the access point starts.
	MAC string `json:"mac,omitempty"`
	// TxPower is the limit of its transmit power in dBm (0: the driver's own). hostapd has no setting for it.
	TxPower int `json:"txPower,omitempty"`
	// ClientLimit is how many devices the radio takes (0: not known), for the status.
	ClientLimit int `json:"clientLimit,omitempty"`
}

// Segmented: the radio keeps several networks apart.
func (r OsRadio) Segmented() bool { return r.Mode != "single" }

// OsFile is a file a program reads.
type OsFile struct {
	Path string `json:"path"`
	Text string `json:"text"`
	Unit string `json:"unit"` // the systemd unit that reads it
}

// WifiDir holds each access point's password list (<ifname>.psk) and VLAN list (<ifname>.vlan). SegAP writes them
// itself: netifd makes its own from the wifi-station and wifi-vlan sections, but loses those when another interface
// of the radio disappears (GL's repeater deletes the uplink's section while it reconnects), and the network then
// refuses every device. The sections stay: a password that changes there makes `wifi reload` restart the radio.
const WifiDir = "/etc/segap-wifi"

// WifiFile is one of them.
type WifiFile struct {
	Path  string `json:"path"`
	Radio string `json:"radio"`
	Text  string `json:"text"`
}

// BandAP is SegAP's access point on one band.
type BandAP struct {
	Band   string `json:"band"`
	Radio  string `json:"radio"`
	Ifname string `json:"ifname"`
	// Shared: the radio also carries the router's Wi-Fi uplink (a sta interface).
	Shared bool `json:"shared,omitempty"`
}

// GroupInfo is what status needs about each running group.
type GroupInfo struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Index  int    `json:"index"` // 1-based position = VLAN id
	Bridge string `json:"bridge"`
	Subnet string `json:"subnet"`
	Uplink string `json:"uplink"`
	// Tailnet: access to the tailnet through the router's own Tailscale.
	Tailnet bool `json:"tailnet,omitempty"`
}

// Section is one UCI section SegAP owns.
type Section struct {
	Config string `json:"config"`
	Name   string `json:"name"`
	Type   string `json:"type"`
	Radio  string `json:"radio,omitempty"` // wireless: the radio it belongs to
	Opts   []Opt  `json:"opts"`
}

// Opt is a UCI option or list.
type Opt struct {
	Name   string   `json:"name"`
	Values []string `json:"values"`
	List   bool     `json:"list,omitempty"`
}

// RadioOpt is a wifi-device option SegAP sets; Value "" deletes it.
type RadioOpt struct {
	Radio  string `json:"radio"`
	Option string `json:"option"`
	Value  string `json:"value"`
}

// RadioSettings are the options of a radio SegAP manages.
type RadioSettings struct {
	Channel string `json:"channel"`
	Htmode  string `json:"htmode"`
	Txpower string `json:"txpower"`
}

// Get is the value of option name.
func (r RadioSettings) Get(name string) string {
	switch name {
	case "channel":
		return r.Channel
	case "htmode":
		return r.Htmode
	case "txpower":
		return r.Txpower
	}
	return ""
}

// RadioOptionNames are the wifi-device options SegAP manages, in order.
var RadioOptionNames = []string{"channel", "htmode", "txpower"}

// Set is a group's anti-spoof set of (MAC . IP) pairs.
type Set struct {
	Name   string `json:"name"`
	Group  string `json:"group"`
	Bridge string `json:"bridge"`
	Subnet string `json:"subnet"`
	Fixed  []Elem `json:"fixed,omitempty"`
}

// Elem is one (MAC . IP) pair.
type Elem struct {
	MAC string `json:"mac"`
	IP  string `json:"ip"`
}

// Bridge is a group's bridge with its gateway address.
type Bridge struct {
	Name  string `json:"name"`
	Group string `json:"group"`
	Addr  string `json:"addr"` // gateway/prefix
	// MAC is fixed: a Linux bridge otherwise takes its lowest port's MAC, so the gateway's MAC would change when a
	// device joins on the other band and the devices already there would keep a stale ARP entry.
	MAC string `json:"mac"`
	// ProxyArp (proxy_arp_pvlan): segapd's device answers ARP between the network's devices and routes between them, as
	// their ports are isolated.
	ProxyArp bool `json:"proxyArp,omitempty"`
}

// Port is a VLAN interface hostapd creates (when it starts) and segapd attaches to its group's bridge.
type Port struct {
	Name     string `json:"name"`
	Bridge   string `json:"bridge"`
	Hairpin  bool   `json:"hairpin"`
	Isolated bool   `json:"isolated"`
	// DropLocal: the port gets the filter that stops mac80211 from forwarding between its devices by itself.
	DropLocal bool `json:"dropLocal"`
}

// Rule is an ip rule SegAP owns.
type Rule struct {
	Pref     int    `json:"pref"`
	To       string `json:"to,omitempty"`  // a destination prefix ("" = all)
	Iif      string `json:"iif,omitempty"` // "" = any (only the local rules, below)
	Table    string `json:"table"`
	Suppress bool   `json:"suppress,omitempty"` // suppress_prefixlength 0
}

// Args are the ip rule arguments after "add" / "del".
func (r Rule) Args() []string {
	a := []string{"pref", fmt.Sprint(r.Pref)}
	if r.To != "" {
		a = append(a, "to", r.To)
	}
	if r.Iif != "" {
		a = append(a, "iif", r.Iif)
	}
	a = append(a, "lookup", r.Table)
	if r.Suppress {
		a = append(a, "suppress_prefixlength", "0")
	}
	return a
}

// Route is the default route of a pinned group's table.
type Route struct {
	Table int    `json:"table"`
	Type  string `json:"type"` // unicast | unreachable
	Via   string `json:"via,omitempty"`
	Dev   string `json:"dev,omitempty"`
}

// Args are the ip route arguments after "replace".
func (r Route) Args() []string {
	if r.Type == "unreachable" {
		return []string{"unreachable", "default", "table", fmt.Sprint(r.Table)}
	}
	a := []string{"default"}
	if r.Via != "" {
		a = append(a, "via", r.Via)
	}
	return append(a, "dev", r.Dev, "table", fmt.Sprint(r.Table))
}

// ---------------------------------------------------------------- UCI text

// Quote is a value in uci batch syntax: single quotes, and a quote inside becomes quote, backslash-quote, quote.
func Quote(v string) string { return "'" + strings.ReplaceAll(v, "'", `'\''`) + "'" }

// Lines are the uci batch lines that create the section.
func (s Section) Lines() []string {
	base := s.Config + "." + s.Name
	out := []string{"set " + base + "=" + s.Type}
	for _, o := range s.Opts {
		if o.List {
			for _, v := range o.Values {
				out = append(out, "add_list "+base+"."+o.Name+"="+Quote(v))
			}
			continue
		}
		out = append(out, "set "+base+"."+o.Name+"="+Quote(strings.Join(o.Values, " ")))
	}
	return out
}

// Canon is an order-insensitive form of the section, for comparisons with what UCI holds.
func (s Section) Canon() string {
	opts := make([]string, 0, len(s.Opts))
	for _, o := range s.Opts {
		opts = append(opts, o.Name+"="+strings.Join(o.Values, "\x1f"))
	}
	sort.Strings(opts)
	return s.Config + "." + s.Name + "=" + s.Type + "|" + strings.Join(opts, "|")
}

// Line is the uci batch line of the radio option.
func (o RadioOpt) Line() string {
	if o.Value == "" {
		return "delete wireless." + o.Radio + "." + o.Option
	}
	return "set wireless." + o.Radio + "." + o.Option + "=" + Quote(o.Value)
}

// UCIBatch is every segap_* section and radio option as uci batch lines, with the commits.
func (p *Plan) UCIBatch() string {
	var b strings.Builder
	for _, s := range p.Wireless {
		for _, l := range s.Lines() {
			b.WriteString(l + "\n")
		}
	}
	for _, o := range p.RadioOpts {
		// On a router where SegAP isn't set up, an option to delete exists only if the router had it.
		if o.Value == "" && p.RadioOrig[o.Radio].Get(o.Option) == "" {
			continue
		}
		b.WriteString(o.Line() + "\n")
	}
	b.WriteString("commit wireless\n")
	for _, s := range p.Firewall {
		for _, l := range s.Lines() {
			b.WriteString(l + "\n")
		}
	}
	b.WriteString("commit firewall\n")
	return b.String()
}

// RadioCanon is the order-insensitive form of everything SegAP sets for one radio (its sections and options):
// when it changes, that radio is reloaded.
func (p *Plan) RadioCanon(radio string) string {
	var parts []string
	for _, s := range p.Wireless {
		if s.Radio == radio {
			parts = append(parts, s.Canon())
		}
	}
	sort.Strings(parts)
	for _, name := range RadioOptionNames {
		for _, o := range p.RadioOpts {
			if o.Radio == radio && o.Option == name {
				parts = append(parts, "radio."+name+"="+o.Value)
			}
		}
	}
	return strings.Join(parts, "\n")
}

// Radios are the radios the plan touches (sections or options), sorted.
func (p *Plan) Radios() []string {
	seen := map[string]bool{}
	for _, s := range p.Wireless {
		if s.Radio != "" {
			seen[s.Radio] = true
		}
	}
	for _, o := range p.RadioOpts {
		seen[o.Radio] = true
	}
	var out []string
	for r := range seen {
		out = append(out, r)
	}
	sort.Strings(out)
	return out
}

// FirewallCanon is the order-insensitive form of the firewall sections.
func (p *Plan) FirewallCanon() string {
	parts := make([]string, 0, len(p.Firewall))
	for _, s := range p.Firewall {
		parts = append(parts, s.Canon())
	}
	sort.Strings(parts)
	return strings.Join(parts, "\n")
}

// ---------------------------------------------------------------- names

// BridgeName is the bridge of group id: br-sg-<id>, or br-sgh<hash> for ids longer than 9 characters (Linux
// interface names have at most 15).
func BridgeName(id string) string {
	if len(id) <= 9 {
		return "br-sg-" + id
	}
	return "br-sgh" + hashID(id)[:9]
}

// ZoneName is the firewall zone of group id: sg_<id>, or sgh<hash> for ids longer than 8 characters (zone names
// stay within 11 characters).
func ZoneName(id string) string {
	if len(id) <= 8 {
		return "sg_" + id
	}
	return "sgh" + hashID(id)[:8]
}

// APIfname is SegAP's access point interface on band ("segap-2g").
func APIfname(band string) string { return "segap-" + band }

// PortName is the VLAN interface hostapd creates for group n on band ("segap-2g-v1").
func PortName(band string, n int) string { return fmt.Sprintf("%s-v%d", APIfname(band), n) }

// Table is the routing table of the group at index n (1-based) when it is pinned to an uplink.
func Table(n int) int { return 61100 + n }

// RulePref is the pref of the rule sending a pinned group to its table.
func RulePref(n int) int { return 960 + n }

// MainRulePref is the pref of the rule that keeps a pinned group's non-default routes (other groups, the
// uplinks' own subnets) in the main table, before its table's default route.
func MainRulePref(n int) int { return 940 + n }

// LocalRulePref is the pref of the rule that sends traffic to group n's subnet (replies to its clients, from the
// router and from the internet) to the main table, where its bridge is: before any policy table that could catch
// it first, such as the router's own Tailscale accepting a tailnet route that covers the subnet (table 52, rule
// 5270 upstream, 1370 on GL). GL keeps its own LANs local the same way (pref 0 "to 192.168.8.0/24 lookup main").
func LocalRulePref(n int) int { return 890 + n }

// On a plain Linux every network goes to the main table before the device's own policy rules (its Tailscale's exit
// node at 5270, a VPN), and so does a node's link: compile adds
//
//	980+n  iif br-sg-<id> lookup main
//	990+n  iif sg<N> lookup main
const (
	NetMainPrefFirst, NetMainPrefLast   = 981, 988
	NodeMainPrefFirst, NodeMainPrefLast = 991, 998
)

// NetMainRulePref and NodeMainRulePref are those prefs of the group at index n (1-based).
func NetMainRulePref(n int) int { return NetMainPrefFirst - 1 + n }

// NodeMainRulePref: see NetMainRulePref.
func NodeMainRulePref(n int) int { return NodeMainPrefFirst - 1 + n }

// OwnMainRule reports whether a rule at pref with iif is one of these.
func OwnMainRule(pref int, iif string) bool {
	return pref >= NetMainPrefFirst && pref <= NetMainPrefLast && strings.HasPrefix(iif, "br-sg") ||
		pref >= NodeMainPrefFirst && pref <= NodeMainPrefLast && isVeth(iif)
}

// Owned rule prefs and tables (for cleanup of leftovers).
const (
	LocalPrefFirst, LocalPrefLast = 891, 898
	MainPrefFirst, MainPrefLast   = 941, 948
	PrefFirst, PrefLast           = 961, 968
	TableFirst, TableLast         = 61101, 61108
)

// BridgeMAC is the fixed, locally administered MAC of group id's bridge.
func BridgeMAC(id string) string {
	h := sha256.Sum256([]byte("segap-bridge:" + id))
	return fmt.Sprintf("02:5e:%02x:%02x:%02x:%02x", h[0], h[1], h[2], h[3])
}

func hashID(id string) string {
	h := sha256.Sum256([]byte(id))
	return hex.EncodeToString(h[:])
}
