package mgmt

import (
	"encoding/json"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/status"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/ts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// Telemetry (tel, tel.batch items, status.get): the phone's shape plus the router's optional parts, within the
// server schema's limits (protocol.ts: a missing required field or an over-long string drops the whole message).

// TelBody is a tel without t and seq (status.get's answer).
type TelBody struct {
	Time    int64       `json:"time"`
	Watch   bool        `json:"watch"`
	Phone   PhoneTel    `json:"phone"`
	Rc32    []Rc32Tel   `json:"rc32"`
	Router  *RouterTel  `json:"router"`
	Uplinks []UplinkTel `json:"uplinks"`
	Ts      []TsTel     `json:"ts"`
	// Acl is what the router applied of the access policy's share (left out without a share).
	Acl *AclTel `json:"acl,omitempty"`
	// Suspended are the networks that can't run at the moment (left out when there are none).
	Suspended []SuspendedTel `json:"suspended,omitempty"`
}

// SuspendedTel is a network that can't run at the moment, and why.
type SuspendedTel struct {
	Group  string `json:"group"`
	Reason string `json:"reason"`
}

// AclTel is the access policy's report (server/ACCESS-POLICY.md, "What devices report").
type AclTel struct {
	Rev     string   `json:"rev"`
	Rules   int      `json:"rules"`
	Applied bool     `json:"applied"`
	Skipped []string `json:"skipped"`
	Error   string   `json:"error"`
}

// PhoneTel is the phone part: SegAP's state, the Wi-Fi clients, no battery, the fixed location.
type PhoneTel struct {
	ConfigRev *string      `json:"configRev"`
	Engine    EngineTel    `json:"engine"`
	Clients   []ClientTel  `json:"clients"`
	Battery   *struct{}    `json:"battery"`
	Location  *LocationTel `json:"location"`
}

// EngineTel is SegAP's state.
type EngineTel struct {
	State        string  `json:"state"`
	Backend      string  `json:"backend"`
	ProfileID    *string `json:"profileId"`
	SSID         *string `json:"ssid"`
	Channel      *int    `json:"channel"`
	FrequencyMhz *int    `json:"frequencyMhz"`
	Iface        *string `json:"iface"`
	Upstream     *string `json:"upstream"`
	Reason       *string `json:"reason"`
}

// ClientTel is a Wi-Fi client (the hotspot clients' shape; groupId = its network).
type ClientTel struct {
	MAC            string  `json:"mac"`
	GroupID        *string `json:"groupId"`
	IP             *string `json:"ip"`
	Hostname       *string `json:"hostname"`
	RSSI           *int    `json:"rssi"`
	LinkDownKbps   *int64  `json:"linkDownKbps"`
	LinkUpKbps     *int64  `json:"linkUpKbps"`
	UploadBytes    *int64  `json:"uploadBytes"`
	DownloadBytes  *int64  `json:"downloadBytes"`
	UploadRate     *int64  `json:"uploadRate"`
	DownloadRate   *int64  `json:"downloadRate"`
	ConnectedSince *int64  `json:"connectedSince"`
}

// LocationTel is the config's fixed position.
type LocationTel struct {
	Lat    float64 `json:"lat"`
	Lon    float64 `json:"lon"`
	Source string  `json:"source"`
}

// Rc32Tel is a USB link and its board's raw answers, exactly as the phone sends them.
type Rc32Tel struct {
	LinkID    string          `json:"linkId"`
	Serial    *string         `json:"serial"`
	Name      *string         `json:"name"`
	Mode      *string         `json:"mode"`
	Enabled   bool            `json:"enabled"`
	Iface     *string         `json:"iface"`
	IP        *string         `json:"ip"`
	PhoneIP   *string         `json:"phoneIp"`
	Up        bool            `json:"up"`
	Error     *string         `json:"error"`
	StatusAt  *int64          `json:"statusAt"`
	Status    json.RawMessage `json:"status"`
	ClientsAt *int64          `json:"clientsAt"`
	Clients   json.RawMessage `json:"clients"`
}

// RouterTel is the router part.
type RouterTel struct {
	UptimeS     *int64      `json:"uptimeS"`
	MemAvailMB  *int64      `json:"memAvailMB"`
	SwapFreeMB  *int64      `json:"swapFreeMB,omitempty"` // with swap only (the server keeps it once its schema has it)
	FlashFreeKB *int64      `json:"flashFreeKB"`
	Storage     *StorageTel `json:"storage"`
	Radios      []RadioTel  `json:"radios"`
	// Warnings are the status page's (a network whose devices aren't kept apart, an access point that is down...).
	Warnings []string `json:"warnings"`
}

// StorageTel is SegAP's storage.
type StorageTel struct {
	Path   string `json:"path"`
	FreeMB *int64 `json:"freeMB"`
}

// RadioTel is a Wi-Fi radio.
type RadioTel struct {
	Name             string  `json:"name"`
	Band             *string `json:"band"`
	Channel          *int    `json:"channel"`
	SharedWithUplink *bool   `json:"sharedWithUplink"`
	Up               *bool   `json:"up"`
	// Segmented: the radio keeps several networks apart (only a plain Linux says it).
	Segmented *bool `json:"segmented,omitempty"`
}

// UplinkTel is one of the router's uplinks; Name is what a network's uplink field names.
type UplinkTel struct {
	Name     string  `json:"name"`
	Device   *string `json:"device"`
	Up       bool    `json:"up"`
	Gateway  *string `json:"gateway"`
	Metric   *int    `json:"metric"`
	Internet *bool   `json:"internet"`
	IP       *string `json:"ip"`
}

// TsTel is a network's own Tailscale node.
type TsTel struct {
	Group    string       `json:"group"`
	State    string       `json:"state"`
	Hostname *string      `json:"hostname"`
	IP       *string      `json:"ip"`
	AuthURL  *string      `json:"authUrl"`
	Exit     *TsExitTel   `json:"exit"`
	Subnet   *TsSubnetTel `json:"subnet"`
	Version  *string      `json:"version"`
	MemMB    *float64     `json:"memMB"`
	Error    *string      `json:"error"`
	// NodeID is the node's Tailscale stable node ID (to delete a signed-out node from the tailnet).
	NodeID *string `json:"nodeId"`
}

// TsExitTel is a node's exit node.
type TsExitTel struct {
	IP     *string `json:"ip"`
	Name   *string `json:"name"`
	Online bool    `json:"online"`
	Active bool    `json:"active"`
	// Blocked: while it isn't active the network has no internet (ts.ExitState). Left out otherwise.
	Blocked bool `json:"blocked,omitempty"`
}

// TsSubnetTel is a node's shared subnet.
type TsSubnetTel struct {
	CIDR     *string `json:"cidr"`
	Approved bool    `json:"approved"`
}

// Schema limits.
const (
	maxClients = 256
	maxRc32    = 8
	maxRadios  = 8
	maxUplinks = 16
	maxTs      = 16
	maxSkipped = 64
	// Of the status page's warnings, each of at most 600 characters.
	maxWarnings = 16
)

// str is a clipped string, nil when empty.
func str(s string, n int) *string {
	s = clip(s, n)
	if s == "" {
		return nil
	}
	return &s
}

func i64(v int64) *int64 { return &v }

// TelInputs are what a report is made of (gathered by the Host).
type TelInputs struct {
	NowMs     int64
	ConfigRev string
	Config    *config.Config // the running config, else the file's
	Status    status.Status
	Links     []usb.LinkTelemetry
	Nodes     map[string]*ts.NodeStatus
	// RouterNode is SegAP's router-level Tailscale node (P5b): ts[] with group "router".
	RouterNode *ts.RouterNodeStatus
	Radios     []render.Radio // the router's radios
	Ifaces     []render.Iface // netifd interfaces (uplinks), nil when unknown
	// IsUplink says which of them may carry the internet (nil: IsUplink, by netifd's names).
	IsUplink func(render.Iface) bool
	UptimeS  int64 // -1: unknown
	MemMB    int64 // -1: unknown
	SwapMB   int64 // free swap; 0: none
	FlashKB  int64 // -1: unknown
	Rates    *RateTracker
}

// BuildTel makes the report (without time and watch, which the caller sets).
func BuildTel(in TelInputs) TelBody {
	b := TelBody{Rc32: []Rc32Tel{}, Uplinks: []UplinkTel{}, Ts: []TsTel{}}
	b.Phone = phonePart(in)
	for _, l := range in.Links {
		if len(b.Rc32) >= maxRc32 {
			break
		}
		r := Rc32Tel{LinkID: l.ID, Serial: str(l.Serial, 64), Name: str(l.Name, 80), Mode: str(l.Mode, 32), Enabled: l.Enabled,
			Iface: str(l.Iface, 32), IP: str(l.Peer, 64), PhoneIP: str(l.OwnIP, 64), Up: l.Up, Error: str(l.Error, 400)}
		if isObject(l.Status) {
			r.Status, r.StatusAt = l.Status, i64(l.StatusAt)
		}
		if isObject(l.Clients) {
			r.Clients, r.ClientsAt = l.Clients, i64(l.ClientsAt)
		}
		b.Rc32 = append(b.Rc32, r)
	}
	b.Router = routerPart(in)
	b.Uplinks = uplinks(in.Ifaces, in.IsUplink)
	b.Ts = tsPart(in.Config, in.Nodes)
	b.Acl = aclPart(in.Status.Acl)
	for id, why := range in.Status.Suspended {
		b.Suspended = append(b.Suspended, SuspendedTel{Group: clip(id, 64), Reason: clip(why, 400)})
	}
	sort.Slice(b.Suspended, func(i, j int) bool { return b.Suspended[i].Group < b.Suspended[j].Group })
	if n := in.RouterNode; n != nil {
		// First, so the limit never drops it.
		t := TsTel{Group: ts.RouterID, State: clip(n.State, 40), Hostname: str(n.Hostname, 80), IP: str(n.IP, 64), Version: str(n.Version, 40),
			Error: str(n.Error, 400), NodeID: str(n.NodeID, 64)}
		if n.Own != "" {
			t.Error = str(n.Own, 400)
		}
		if len(n.AuthURL) <= 400 {
			t.AuthURL = str(n.AuthURL, 400)
		}
		if n.MemMB > 0 {
			m := n.MemMB
			t.MemMB = &m
		}
		b.Ts = append([]TsTel{t}, b.Ts...)
		if len(b.Ts) > maxTs {
			b.Ts = b.Ts[:maxTs]
		}
	}
	return b
}

func isObject(raw json.RawMessage) bool {
	t := strings.TrimSpace(string(raw))
	return strings.HasPrefix(t, "{") && json.Valid(raw)
}

func engineState(st status.Status) string {
	switch st.State {
	case "running":
		return "RUNNING"
	case "stopped":
		return "STOPPED"
	case "error":
		return "FAILED"
	}
	return "UNKNOWN"
}

func phonePart(in TelInputs) PhoneTel {
	p := PhoneTel{Clients: []ClientTel{}}
	if in.ConfigRev != "" {
		p.ConfigRev = &in.ConfigRev
	}
	e := EngineTel{State: engineState(in.Status), Backend: "segapd", Reason: str(in.Status.Error, 400)}
	if c := in.Config; c != nil {
		e.ProfileID, e.SSID = str(c.ActiveProfile, 64), str(c.SSID, 64)
		if lat, lon, ok := c.Location(); ok {
			p.Location = &LocationTel{Lat: lat, Lon: lon, Source: "fixed"}
		}
	}
	if len(in.Status.Radios) > 0 {
		r := in.Status.Radios[0]
		if r.Channel > 0 {
			ch := r.Channel
			e.Channel = &ch
		}
		e.Iface = str("segap-"+r.Band, 32)
	}
	p.Engine = e
	var rates map[string][2]int64
	if in.Rates != nil {
		rates = in.Rates.Apply(in.NowMs, in.Status.Clients)
	}
	for _, c := range in.Status.Clients {
		if len(p.Clients) >= maxClients {
			break
		}
		cl := ClientTel{MAC: strings.ToUpper(c.MAC), GroupID: str(c.Group, 64), IP: str(c.IP, 64), Hostname: str(c.Hostname, 128),
			RSSI: c.RSSI, LinkDownKbps: c.TxRate, LinkUpKbps: c.RxRate, UploadBytes: c.RxBytes, DownloadBytes: c.TxBytes}
		if r, ok := rates[c.MAC]; ok {
			cl.UploadRate, cl.DownloadRate = i64(r[0]), i64(r[1])
		}
		if c.ConnectedSec > 0 && in.NowMs > 0 {
			cl.ConnectedSince = i64(in.NowMs - c.ConnectedSec*1000)
		}
		p.Clients = append(p.Clients, cl)
	}
	return p
}

func routerPart(in TelInputs) *RouterTel {
	r := &RouterTel{Radios: []RadioTel{}, Warnings: []string{}}
	for _, w := range in.Status.Warnings {
		if len(r.Warnings) < maxWarnings {
			r.Warnings = append(r.Warnings, clip(w, 600))
		}
	}
	if in.UptimeS >= 0 {
		r.UptimeS = i64(in.UptimeS)
	}
	if in.MemMB >= 0 {
		r.MemAvailMB = i64(in.MemMB)
	}
	if in.FlashKB >= 0 {
		r.FlashFreeKB = i64(in.FlashKB)
	}
	if in.SwapMB > 0 {
		r.SwapFreeMB = i64(in.SwapMB)
	}
	if t := in.Status.Tailscale; t != nil && t.Storage != nil && t.Storage.Error == "" && t.Storage.Path != "" {
		s := &StorageTel{Path: clip(t.Storage.Path, 200)}
		if t.Storage.FreeMB >= 0 {
			s.FreeMB = i64(t.Storage.FreeMB)
		}
		r.Storage = s
	}
	seen := map[string]bool{}
	for _, x := range in.Status.Radios {
		if len(r.Radios) >= maxRadios || seen[x.Radio] || clip(x.Radio, 32) == "" {
			continue
		}
		seen[x.Radio] = true
		rt := RadioTel{Name: clip(x.Radio, 32), Band: str(x.Band, 8)}
		if x.Channel > 0 {
			ch := x.Channel
			rt.Channel = &ch
		}
		shared, up := x.SharedWithUplink, x.Up
		rt.SharedWithUplink, rt.Up, rt.Segmented = &shared, &up, x.Segmented
		r.Radios = append(r.Radios, rt)
	}
	for i := range in.Radios {
		x := &in.Radios[i]
		if len(r.Radios) >= maxRadios || seen[x.Name] || clip(x.Name, 32) == "" {
			continue
		}
		seen[x.Name] = true
		rt := RadioTel{Name: clip(x.Name, 32), Band: str(x.Band, 8)}
		if ch, err := strconv.Atoi(x.Channel); err == nil && ch > 0 {
			rt.Channel = &ch
		}
		shared, up := x.Sta() != nil, !x.Disabled
		rt.SharedWithUplink, rt.Up = &shared, &up
		r.Radios = append(r.Radios, rt)
	}
	return r
}

// IsUplink: a netifd interface that may carry the router's internet (what a network's uplink can name).
func IsUplink(i render.Iface) bool {
	n := i.Name
	switch {
	case n == "" || n == "lan" || n == "loopback" || strings.HasPrefix(n, "segap") || strings.HasPrefix(n, "tailscale") ||
		strings.HasPrefix(n, "guest"):
		return false
	case i.Default:
		return true
	}
	return n == "wan" || n == "wwan" || n == "tethering" || strings.HasPrefix(n, "modem") || strings.HasPrefix(n, "wan")
}

func uplinks(ifaces []render.Iface, isUplink func(render.Iface) bool) []UplinkTel {
	if isUplink == nil {
		isUplink = IsUplink
	}
	out := []UplinkTel{}
	for _, i := range ifaces {
		if len(out) >= maxUplinks {
			break
		}
		if !isUplink(i) || len(i.Name) > 32 {
			continue
		}
		u := UplinkTel{Name: i.Name, Device: str(i.Device, 32), Up: i.Up, Gateway: str(i.Gateway, 64)}
		if i.Metric > 0 || i.Default {
			m := i.Metric
			u.Metric = &m
		}
		for _, a := range i.Addrs {
			ip, _, _ := strings.Cut(a, "/")
			if ip != "" {
				u.IP = str(ip, 64)
				break
			}
		}
		out = append(out, u)
	}
	return out
}

func tsPart(cfg *config.Config, nodes map[string]*ts.NodeStatus) []TsTel {
	out := []TsTel{}
	var ids []string
	for id := range nodes {
		ids = append(ids, id)
	}
	// In the config's order (the networks' order), unknown ones last.
	pos := map[string]int{}
	if cfg != nil {
		for i, g := range cfg.Groups {
			pos[g.ID] = i
		}
	}
	sort.Slice(ids, func(i, j int) bool {
		pi, iok := pos[ids[i]]
		pj, jok := pos[ids[j]]
		if iok != jok {
			return iok
		}
		if pi != pj {
			return pi < pj
		}
		return ids[i] < ids[j]
	})
	for _, id := range ids {
		n := nodes[id]
		if n == nil || len(out) >= maxTs || len(id) > 64 {
			continue
		}
		t := TsTel{Group: id, State: clip(n.State, 40), Hostname: str(n.Hostname, 80), IP: str(n.IP, 64), Version: str(n.Version, 40),
			Error: str(n.Error, 400), NodeID: str(n.NodeID, 64)}
		if t.State == "" {
			t.State = "unknown"
		}
		if len(n.AuthURL) <= 400 {
			t.AuthURL = str(n.AuthURL, 400)
		}
		if n.MemMB > 0 {
			m := n.MemMB
			t.MemMB = &m
		}
		if n.Exit != nil {
			t.Exit = &TsExitTel{IP: str(n.Exit.IP, 64), Name: str(n.Exit.Name, 80), Online: n.Exit.Online, Active: n.Exit.Active, Blocked: n.Exit.Blocked}
		}
		if n.Subnet != nil {
			t.Subnet = &TsSubnetTel{CIDR: str(n.Subnet.CIDR, 64), Approved: n.Subnet.Approved}
		}
		out = append(out, t)
	}
	return out
}

// RateTracker turns the clients' byte counters into rates (bytes per second), as the app's RateTracker: a sample
// within 1.5 s of the previous one repeats the last rates; counters that went back (a reconnect) start over.
type RateTracker struct {
	mu      sync.Mutex
	samples map[string]rateSample
}

type rateSample struct {
	at       int64
	up, down int64
	rates    [2]int64
}

// Rate sample window: shorter repeats the last rates, longer gives no rate.
const (
	rateMinMs = 1500
	rateMaxMs = 15 * 60 * 1000
)

// Apply returns the clients' [upload, download] rates by MAC.
func (r *RateTracker) Apply(nowMs int64, clients []status.Client) map[string][2]int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.samples == nil {
		r.samples = map[string]rateSample{}
	}
	out := map[string][2]int64{}
	seen := map[string]bool{}
	for _, c := range clients {
		seen[c.MAC] = true
		if c.RxBytes == nil || c.TxBytes == nil {
			continue
		}
		up, down := *c.RxBytes, *c.TxBytes
		prev, had := r.samples[c.MAC]
		dt := nowMs - prev.at
		if had && dt >= 0 && dt < rateMinMs {
			out[c.MAC] = prev.rates
			continue
		}
		var rates [2]int64
		if had && dt >= rateMinMs && dt <= rateMaxMs && up >= prev.up && down >= prev.down {
			rates = [2]int64{(up - prev.up) * 1000 / dt, (down - prev.down) * 1000 / dt}
		}
		r.samples[c.MAC] = rateSample{at: nowMs, up: up, down: down, rates: rates}
		out[c.MAC] = rates
	}
	for mac := range r.samples {
		if !seen[mac] {
			delete(r.samples, mac)
		}
	}
	return out
}

// aclPart is the access policy's report within limits: the first 64 skipped rules (the last line says how many more).
func aclPart(a *status.Acl) *AclTel {
	if a == nil {
		return nil
	}
	t := &AclTel{Rev: clip(a.Rev, 64), Rules: a.Rules, Applied: a.Applied, Skipped: []string{}, Error: clip(a.Error, 400)}
	for i, s := range a.Skipped {
		if i == maxSkipped-1 && len(a.Skipped) > maxSkipped {
			t.Skipped = append(t.Skipped, strconv.Itoa(len(a.Skipped)-i)+" more")
			break
		}
		t.Skipped = append(t.Skipped, clip(s, 300))
	}
	return t
}
