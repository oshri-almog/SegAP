// Package status builds `segapd ctl status` from hostapd (ubus get_clients), iwinfo, the dnsmasq leases and the
// bridges' forwarding tables. The parsers are pure, so they are tested against captured router output.
package status

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// Status is the answer of `segapd ctl status` (P1-SPEC.md), plus state and error.
type Status struct {
	Running      bool     `json:"running"`
	State        string   `json:"state"` // stopped | running | error
	Error        string   `json:"error,omitempty"`
	Applied      string   `json:"applied"`
	PendingApply bool     `json:"pendingApply"`
	Groups       []Group  `json:"groups"`
	Clients      []Client `json:"clients"`
	Radios       []Radio  `json:"radios"`
	Warnings     []string `json:"warnings"`
	// Usb is the HaLow boards on USB and the USB links.
	Usb *usb.Status `json:"usb,omitempty"`
	// Tailscale is the Tailscale binary, SegAP storage, the router's own Tailscale and the memory (ts_info).
	Tailscale *ts.Info `json:"tailscale,omitempty"`
	// Acl is what the router applied of the access policy's share (only when the config has one).
	Acl *Acl `json:"acl,omitempty"`
	// Platform is the backend's name where it isn't OpenWrt ("linux").
	Platform string `json:"platform,omitempty"`
	// Pending is the change that can still be undone (not on a router: PendingApply says it).
	Pending *Pending `json:"pending,omitempty"`
	// Suspended are the networks that can't run at the moment, and why.
	Suspended map[string]string `json:"suspended,omitempty"`
}

// Pending is a change that can still be undone: by its deadline until it is confirmed, then by the connection check.
type Pending struct {
	ID          string `json:"id"`
	SecondsLeft int    `json:"secondsLeft"`
	Confirmed   bool   `json:"confirmed"`
}

// Acl is the access policy's report (server/ACCESS-POLICY.md, "What devices report"): the share's revision and
// device rules, whether they are in force, the rules (or parts) skipped and why, and an error when nothing could be
// applied.
type Acl struct {
	Rev     string   `json:"rev"`
	Rules   int      `json:"rules"`
	Applied bool     `json:"applied"`
	Skipped []string `json:"skipped"`
	Error   string   `json:"error"`
}

// Group is one running network.
type Group struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Bridge   string `json:"bridge"`
	Up       bool   `json:"up"`
	Clients  int    `json:"clients"`
	Subnet   string `json:"subnet"`
	Uplink   string `json:"uplink"`
	UplinkUp bool   `json:"uplinkUp"`
	// NotSeparated: its devices must not see each other, but the router can't keep them apart (a warning says why).
	NotSeparated bool `json:"notSeparated,omitempty"`
	// Tailnet: access to the tailnet through the router's own Tailscale.
	Tailnet bool `json:"tailnet,omitempty"`
	// Ts is the network's own Tailscale node (exit node, shared subnet).
	Ts *ts.NodeStatus `json:"ts,omitempty"`
}

// Client is a connected device. Rates are kbit/s; tx is router -> device.
type Client struct {
	MAC          string `json:"mac"`
	Group        string `json:"group"`
	IP           string `json:"ip"`
	Hostname     string `json:"hostname"`
	Band         string `json:"band"`
	RSSI         *int   `json:"rssi"`
	TxRate       *int64 `json:"txRate"`
	RxRate       *int64 `json:"rxRate"`
	TxBytes      *int64 `json:"txBytes"`
	RxBytes      *int64 `json:"rxBytes"`
	ConnectedSec int64  `json:"connectedSec"`
}

// Radio is a radio SegAP's SSID runs on.
type Radio struct {
	Radio            string `json:"radio"`
	Band             string `json:"band"`
	Channel          int    `json:"channel"`
	SharedWithUplink bool   `json:"sharedWithUplink"`
	Up               bool   `json:"up"`
	// How a plain Linux runs it (render.OsRadio).
	Mode        string `json:"mode,omitempty"`
	Segmented   *bool  `json:"segmented,omitempty"`
	ClientLimit int    `json:"clientLimit,omitempty"`
}

// NotRunning is the status when the daemon doesn't answer.
func NotRunning() Status {
	return Status{State: "stopped", Groups: []Group{}, Clients: []Client{}, Radios: []Radio{}, Warnings: []string{"segapd is not running"}}
}

// ---------------------------------------------------------------- parsers

// HostapdClient is one station from `ubus call hostapd.<ifname> get_clients`.
type HostapdClient struct {
	MAC          string
	VlanID       int
	Authorized   bool
	Signal       *int
	RxBytes      *int64
	TxBytes      *int64
	RxRate       *int64 // kbit/s
	TxRate       *int64
	ConnectedSec int64 // -1: not reported
}

// ParseGetClients reads hostapd's get_clients answer: {"freq":..,"clients":{"<mac>":{"authorized":true,
// "vlanid":1,"signal":-52,"bytes":{"rx":..,"tx":..},"rate":{"rx":..,"tx":..},...}}}. Rates are kbit/s.
func ParseGetClients(data []byte) ([]HostapdClient, error) {
	var d struct {
		Clients map[string]map[string]json.RawMessage `json:"clients"`
	}
	if err := json.Unmarshal(data, &d); err != nil {
		return nil, fmt.Errorf("get_clients: %w", err)
	}
	var out []HostapdClient
	for mac, f := range d.Clients {
		m, ok := config.NormalizeMAC(mac)
		if !ok {
			continue
		}
		c := HostapdClient{MAC: m, ConnectedSec: -1}
		var b bool
		if json.Unmarshal(f["authorized"], &b) == nil {
			c.Authorized = b
		} else {
			c.Authorized = true
		}
		if v, ok := num(f["vlanid"]); ok {
			c.VlanID = int(v)
		}
		if v, ok := num(f["signal"]); ok && v != 0 {
			s := int(int32(uint32(int64(v))))
			if s <= 0 && s >= -120 {
				c.Signal = &s
			}
		}
		if v, ok := num(f["connected_time"]); ok {
			c.ConnectedSec = int64(v)
		}
		c.RxBytes, c.TxBytes = pair(f["bytes"])
		c.RxRate, c.TxRate = pair(f["rate"])
		out = append(out, c)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].MAC < out[j].MAC })
	return out, nil
}

func num(raw json.RawMessage) (float64, bool) {
	if raw == nil {
		return 0, false
	}
	var f float64
	if json.Unmarshal(raw, &f) != nil || math.IsNaN(f) {
		return 0, false
	}
	return f, true
}

func pair(raw json.RawMessage) (*int64, *int64) {
	var p map[string]json.RawMessage
	if raw == nil || json.Unmarshal(raw, &p) != nil {
		return nil, nil
	}
	get := func(k string) *int64 {
		if v, ok := num(p[k]); ok {
			x := int64(v)
			return &x
		}
		return nil
	}
	return get("rx"), get("tx")
}

// Assoc is one station from `iwinfo <ifname> assoclist`.
type Assoc struct {
	MAC    string
	Signal *int
	RxRate *int64 // kbit/s
	TxRate *int64
}

var (
	assocHead = regexp.MustCompile(`^([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})\s+(-?\d+)\s*dBm`)
	assocRate = regexp.MustCompile(`^(RX|TX):\s*([0-9.]+)\s*MBit/s`)
	channelRe = regexp.MustCompile(`Channel:\s*(\d+)`)
)

// ParseAssoclist reads iwinfo's assoclist:
//
//	AA:BB:CC:DD:EE:01  -52 dBm / -95 dBm (SNR 43)  10 ms ago
//		RX: 72.2 MBit/s, MCS 7, 20MHz, short GI       1234 Pkts.
//		TX: 65.0 MBit/s, MCS 6, 20MHz                  567 Pkts.
func ParseAssoclist(text string) map[string]Assoc {
	out := map[string]Assoc{}
	var cur *Assoc
	flush := func() {
		if cur != nil {
			out[cur.MAC] = *cur
		}
	}
	for _, line := range strings.Split(text, "\n") {
		t := strings.TrimSpace(line)
		if m := assocHead.FindStringSubmatch(t); m != nil {
			flush()
			mac, _ := config.NormalizeMAC(m[1])
			cur = &Assoc{MAC: mac}
			if s, err := strconv.Atoi(m[2]); err == nil && s < 0 {
				cur.Signal = &s
			}
			continue
		}
		if cur == nil {
			continue
		}
		if m := assocRate.FindStringSubmatch(t); m != nil {
			f, err := strconv.ParseFloat(m[2], 64)
			if err != nil {
				continue
			}
			kbps := int64(math.Round(f * 1000))
			if m[1] == "RX" {
				cur.RxRate = &kbps
			} else {
				cur.TxRate = &kbps
			}
		}
	}
	flush()
	return out
}

// ParseIwinfoChannel reads the channel from `iwinfo <ifname> info` ("Channel: 44 (5.220 GHz)"); 0 if unknown.
func ParseIwinfoChannel(text string) int {
	if m := channelRe.FindStringSubmatch(text); m != nil {
		n, _ := strconv.Atoi(m[1])
		return n
	}
	return 0
}

// FdbEntry is one entry of a bridge's forwarding table (/sys/class/net/<br>/brforward).
type FdbEntry struct {
	MAC   string
	Port  int
	Local bool
}

// ParseBrforward reads the binary brforward file: 16-byte struct __fdb_entry records (mac[6], port_no, is_local,
// ageing_timer_value u32, port_hi, pad0, unused u16).
func ParseBrforward(data []byte) []FdbEntry {
	var out []FdbEntry
	for i := 0; i+16 <= len(data); i += 16 {
		r := data[i : i+16]
		out = append(out, FdbEntry{
			MAC:   fmt.Sprintf("%02x:%02x:%02x:%02x:%02x:%02x", r[0], r[1], r[2], r[3], r[4], r[5]),
			Port:  int(r[6]) | int(r[12])<<8,
			Local: r[7] != 0,
		})
	}
	return out
}

// ---------------------------------------------------------------- build

// Inputs is everything Build needs, gathered by the controller.
type Inputs struct {
	Running   bool
	State     string
	Error     string
	Applied   string
	Pending   bool
	Plan      *render.Plan
	SysInfo   *render.SysInfo
	APClients map[string][]HostapdClient // band -> stations of SegAP's AP
	Assoc     map[string]Assoc           // mac -> iwinfo data (fallback for signal and rates)
	Leases    []system.Lease
	FDB       map[string]string // mac -> bridge
	BridgeUp  map[string]bool
	APUp      map[string]bool // band -> SegAP's AP answers
	Told      map[string]bool // band -> Warnings says why it doesn't
	Channels  map[string]int  // band -> channel
	FirstSeen func(mac string) int64
	Warnings  []string
	Open      map[string]string // bridge -> why its devices reach each other although they must not
	Usb       *usb.Status
	Ts        map[string]*ts.NodeStatus // group id -> its node
	Tailscale *ts.Info
	Acl       *Acl

	Platform    string
	PendingInfo *Pending
	Suspended   map[string]string
}

// Build makes the status.
func Build(in Inputs) Status {
	st := Status{
		Running: in.Running, State: in.State, Error: in.Error, Applied: in.Applied, PendingApply: in.Pending,
		Groups: []Group{}, Clients: []Client{}, Radios: []Radio{}, Warnings: []string{}, Usb: in.Usb, Tailscale: in.Tailscale,
		Acl: in.Acl, Platform: in.Platform, Pending: in.PendingInfo, Suspended: in.Suspended,
	}
	p := in.Plan
	if p == nil {
		p = &render.Plan{}
	}
	byIndex := map[int]*render.GroupInfo{}
	byBridge := map[string]*render.GroupInfo{}
	for i := range p.Groups {
		g := &p.Groups[i]
		byIndex[g.Index] = g
		byBridge[g.Bridge] = g
	}
	groupOfIP := func(ip string) *render.GroupInfo {
		v, ok := config.ParseIPv4(ip)
		if !ok {
			return nil
		}
		for i := range p.Groups {
			n, pfx, ok := config.ParseCIDR(p.Groups[i].Subnet)
			if ok && config.InSubnet(v, n, pfx) {
				return &p.Groups[i]
			}
		}
		return nil
	}
	count := map[string]int{}
	for _, band := range p.Bands {
		for _, c := range in.APClients[band.Band] {
			if !c.Authorized {
				continue
			}
			g := byIndex[c.VlanID]
			if g == nil {
				g = byBridge[in.FDB[c.MAC]]
			}
			lease := bestLease(in.Leases, c.MAC, g)
			if g == nil && lease != nil {
				g = groupOfIP(lease.IP)
			}
			cl := Client{MAC: c.MAC, Band: band.Band, RSSI: c.Signal, TxRate: c.TxRate, RxRate: c.RxRate,
				TxBytes: c.TxBytes, RxBytes: c.RxBytes, ConnectedSec: c.ConnectedSec}
			if a, ok := in.Assoc[c.MAC]; ok {
				if cl.RSSI == nil {
					cl.RSSI = a.Signal
				}
				if cl.TxRate == nil {
					cl.TxRate = a.TxRate
				}
				if cl.RxRate == nil {
					cl.RxRate = a.RxRate
				}
			}
			if cl.ConnectedSec < 0 {
				cl.ConnectedSec = 0
				if in.FirstSeen != nil {
					cl.ConnectedSec = in.FirstSeen(c.MAC)
				}
			}
			if g != nil {
				cl.Group = g.ID
				count[g.ID]++
			}
			if lease != nil {
				cl.IP, cl.Hostname = lease.IP, lease.Hostname
			}
			st.Clients = append(st.Clients, cl)
		}
	}
	sort.Slice(st.Clients, func(i, j int) bool {
		if st.Clients[i].Group != st.Clients[j].Group {
			return st.Clients[i].Group < st.Clients[j].Group
		}
		return st.Clients[i].MAC < st.Clients[j].MAC
	})
	for _, g := range p.Groups {
		st.Groups = append(st.Groups, Group{
			ID: g.ID, Name: g.Name, Bridge: g.Bridge, Up: in.BridgeUp[g.Bridge], Clients: count[g.ID],
			Subnet: g.Subnet, Uplink: g.Uplink, UplinkUp: uplinkUp(in.SysInfo, g.Uplink),
			Tailnet: g.Tailnet, Ts: in.Ts[g.ID], NotSeparated: in.Open[g.Bridge] != "",
		})
		if why := in.Open[g.Bridge]; why != "" {
			st.Warnings = append(st.Warnings, fmt.Sprintf("%s: its devices are not kept apart: those on the same Wi-Fi band can reach "+
				"each other although \"Devices can see each other\" is off. Reason: %s", g.Name, why))
		}
	}
	for _, b := range p.Bands {
		r := Radio{Radio: b.Radio, Band: b.Band, Channel: in.Channels[b.Band], SharedWithUplink: b.Shared, Up: in.APUp[b.Band]}
		if p.Os != nil {
			for _, o := range p.Os.Radios {
				if o.Band == b.Band {
					seg := o.Segmented()
					r.Mode, r.Segmented, r.ClientLimit = o.Mode, &seg, o.ClientLimit
				}
			}
		}
		st.Radios = append(st.Radios, r)
		if in.Running && !in.APUp[b.Band] && !in.Told[b.Band] {
			st.Warnings = append(st.Warnings, fmt.Sprintf("SegAP's %s access point (%s on %s) is not up", b.Band, b.Ifname, b.Radio))
		}
	}
	for _, g := range st.Groups {
		if g.Ts == nil {
			continue
		}
		switch g.Ts.State {
		case "refused", "error", "notInstalled", "down":
			msg := g.Ts.Error
			if msg == "" {
				msg = "its node is " + g.Ts.State
			}
			st.Warnings = append(st.Warnings, fmt.Sprintf("%s: Tailscale: %s", g.Name, msg))
		}
		if g.Ts.OnSwap {
			st.Warnings = append(st.Warnings, fmt.Sprintf("%s: Tailscale: its node runs only because swap is counted as memory: swap on USB storage is slow", g.Name))
		}
	}
	st.Warnings = append(st.Warnings, p.Warnings...)
	st.Warnings = append(st.Warnings, in.Warnings...)
	return st
}

// bestLease is the device's lease, preferring one in its group's subnet, then the latest.
func bestLease(leases []system.Lease, mac string, g *render.GroupInfo) *system.Lease {
	var best *system.Lease
	inGroup := func(l *system.Lease) bool {
		if g == nil {
			return false
		}
		v, ok1 := config.ParseIPv4(l.IP)
		n, pfx, ok2 := config.ParseCIDR(g.Subnet)
		return ok1 && ok2 && config.InSubnet(v, n, pfx)
	}
	for i := range leases {
		l := &leases[i]
		if l.MAC != mac {
			continue
		}
		switch {
		case best == nil:
			best = l
		case inGroup(l) && !inGroup(best):
			best = l
		case inGroup(l) == inGroup(best) && l.Expiry > best.Expiry:
			best = l
		}
	}
	return best
}

func uplinkUp(si *render.SysInfo, uplink string) bool {
	if si == nil {
		return false
	}
	if uplink == "auto" || uplink == "" {
		for _, i := range si.Interfaces {
			if i.Up && i.Default {
				return true
			}
		}
		return false
	}
	for _, i := range si.Interfaces {
		if i.Name == uplink {
			return i.Up && i.Device != ""
		}
	}
	return false
}
