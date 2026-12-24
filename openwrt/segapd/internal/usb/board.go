package usb

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
)

// What SegAP reads from a board's /api/status (or its console's "status") and /api/clients (Rc32Status.kt).
// Every key is optional: firmware versions differ, and a missing key must never make an answer unreadable. The
// UIs get the board's JSON as it came too.

// BoardStatus is the part of a status answer SegAP acts on.
type BoardStatus struct {
	Fw          string
	Hostname    string
	Board       string
	UptimeS     *int64
	MAC         string
	DefaultPass *bool
	UsbModes    []string // nil: not reported (firmware without the USB uplink mode)
	HalowModes  []string
	Regions     []string // nil: any
	Usb         struct {
		Mode, IP, Mask, Gw, HostMAC, Paused, Error, LanDefault string
		Link                                                   bool
		WanAdmin                                               *bool
	}
	Halow struct {
		Mode, SSID, Region string
		Connected          bool
		Channel, RSSI      *int
	}
	Wifi struct{ Mode, APSSID string }
	Lans []BoardLan
}

// BoardLan is one network the board serves itself (lans[]).
type BoardLan struct {
	Iface string `json:"iface"`
	Up    bool   `json:"up"`
	IP    string `json:"ip"`
	Mask  string `json:"mask"`
}

// CIDR is "192.168.150.0/24", or "" if the address or netmask isn't valid.
func (l BoardLan) CIDR() string {
	ip, ok := config.ParseIPv4(l.IP)
	if !ok {
		return ""
	}
	p, ok := maskPrefix(l.Mask)
	if !ok {
		return ""
	}
	return fmt.Sprintf("%s/%d", config.FormatIPv4(config.Network(ip, p)), p)
}

func maskPrefix(mask string) (int, bool) {
	m, ok := config.ParseIPv4(mask)
	if !ok {
		return 0, false
	}
	p := 0
	for b := uint32(1) << 31; b != 0 && m&b != 0; b >>= 1 {
		p++
	}
	return p, config.Mask(p) == m
}

// SupportsUplinkMode: the firmware has the USB uplink mode ("wan"): the router can be its router.
func (s *BoardStatus) SupportsUplinkMode() bool { return contains(s.UsbModes, "wan") }

// Paused: USB networking is paused (a flashing or safe-mode boot).
func (s *BoardStatus) Paused() bool { return s.Usb.Paused != "" }

// LanSubnets are the subnets of the networks the board serves that are up ("fill from the board"), never its USB
// LAN: in lan mode that is the link itself.
func (s *BoardStatus) LanSubnets() []string {
	out := []string{}
	for _, l := range s.Lans {
		if l.Iface == "usb" || !l.Up {
			continue
		}
		if c := l.CIDR(); c != "" && !contains(out, c) {
			out = append(out, c)
		}
	}
	return out
}

// ParseBoardStatus reads a status answer; nil unless it is HaLowRouter's (sys.fw and a usb object): a console
// probe of an unknown ESP32 board, or an answer cut short.
func ParseBoardStatus(raw []byte) *BoardStatus {
	var o struct {
		Sys *struct {
			Fw          string `json:"fw"`
			Hostname    string `json:"hostname"`
			Board       string `json:"board"`
			Uptime      *int64 `json:"uptime"`
			MAC         string `json:"mac"`
			DefaultPass *bool  `json:"default_pass"`
			Caps        *struct {
				UsbModes   []string `json:"usb_modes"`
				HalowModes []string `json:"halow_modes"`
				Regions    []string `json:"regions"`
			} `json:"caps"`
		} `json:"sys"`
		Usb *struct {
			Mode       string `json:"mode"`
			Link       bool   `json:"link"`
			IP         string `json:"ip"`
			Mask       string `json:"mask"`
			Gw         string `json:"gw"`
			HostMAC    string `json:"host_mac"`
			Paused     string `json:"paused"`
			Error      string `json:"error"`
			WanAdmin   *bool  `json:"wan_admin"`
			LanDefault string `json:"lan_default"`
		} `json:"usb"`
		Halow struct {
			Mode      string `json:"mode"`
			Connected bool   `json:"connected"`
			SSID      string `json:"ssid"`
			Region    string `json:"region"`
			Channel   *int   `json:"channel"`
			RSSI      *int   `json:"rssi"`
		} `json:"halow"`
		Wifi struct {
			Mode   string `json:"mode"`
			APSSID string `json:"ap_ssid"`
		} `json:"wifi"`
		Lans []BoardLan `json:"lans"`
	}
	if err := looseUnmarshal(raw, &o); err != nil || o.Sys == nil || strings.TrimSpace(o.Sys.Fw) == "" || o.Usb == nil {
		return nil
	}
	s := &BoardStatus{Fw: o.Sys.Fw, Hostname: o.Sys.Hostname, Board: o.Sys.Board, UptimeS: o.Sys.Uptime, MAC: o.Sys.MAC,
		DefaultPass: o.Sys.DefaultPass, Lans: o.Lans}
	if c := o.Sys.Caps; c != nil {
		s.UsbModes, s.HalowModes, s.Regions = c.UsbModes, c.HalowModes, c.Regions
	}
	if s.Usb.Mode = o.Usb.Mode; s.Usb.Mode == "" {
		s.Usb.Mode = "off"
	}
	s.Usb.Link, s.Usb.IP, s.Usb.Mask, s.Usb.Gw = o.Usb.Link, o.Usb.IP, o.Usb.Mask, o.Usb.Gw
	s.Usb.HostMAC, s.Usb.Paused, s.Usb.Error = o.Usb.HostMAC, o.Usb.Paused, o.Usb.Error
	s.Usb.WanAdmin, s.Usb.LanDefault = o.Usb.WanAdmin, o.Usb.LanDefault
	s.Halow.Mode, s.Halow.Connected, s.Halow.SSID = o.Halow.Mode, o.Halow.Connected, o.Halow.SSID
	s.Halow.Region, s.Halow.Channel, s.Halow.RSSI = o.Halow.Region, o.Halow.Channel, o.Halow.RSSI
	s.Wifi.Mode, s.Wifi.APSSID = o.Wifi.Mode, o.Wifi.APSSID
	return s
}

// looseUnmarshal decodes what it can: a field of an unexpected type reads as its zero value rather than failing
// the whole answer (json.Unmarshal goes on after a type error and returns it at the end).
func looseUnmarshal(raw []byte, v any) error {
	err := json.Unmarshal(raw, v)
	if _, ok := err.(*json.UnmarshalTypeError); ok {
		return nil
	}
	return err
}

// Summary is a board's status as the UIs show it in lists.
type Summary struct {
	Hostname       string   `json:"hostname,omitempty"`
	Fw             string   `json:"fw,omitempty"`
	Board          string   `json:"board,omitempty"`
	UsbMode        string   `json:"usbMode,omitempty"`
	UplinkMode     bool     `json:"uplinkMode"` // the firmware has the USB uplink mode
	Paused         bool     `json:"paused,omitempty"`
	DefaultPass    *bool    `json:"defaultPass,omitempty"`
	HalowMode      string   `json:"halowMode,omitempty"`
	HalowSSID      string   `json:"halowSsid,omitempty"`
	HalowConnected bool     `json:"halowConnected"`
	HalowRSSI      *int     `json:"halowRssi,omitempty"`
	LanSubnets     []string `json:"lanSubnets"`
	HalowModes     []string `json:"halowModes,omitempty"`
	Regions        []string `json:"regions,omitempty"`
	UptimeS        *int64   `json:"uptimeS,omitempty"`
}

// Summarize makes the list view of a status.
func (s *BoardStatus) Summarize() *Summary {
	if s == nil {
		return nil
	}
	return &Summary{Hostname: s.Hostname, Fw: s.Fw, Board: s.Board, UsbMode: s.Usb.Mode, UplinkMode: s.SupportsUplinkMode(),
		Paused: s.Paused(), DefaultPass: s.DefaultPass, HalowMode: s.Halow.Mode, HalowSSID: s.Halow.SSID,
		HalowConnected: s.Halow.Connected, HalowRSSI: s.Halow.RSSI, LanSubnets: s.LanSubnets(), HalowModes: s.HalowModes,
		Regions: s.Regions, UptimeS: s.UptimeS}
}

// ---------------------------------------------------------------- /api/clients

// Unit is a HaLowRouter unit in the HaLow network (units[]); with 1.8.1+ also its interfaces, battery, GPS and
// uptime.
type Unit struct {
	Name    string   `json:"name"`
	IP      string   `json:"ip,omitempty"`
	MAC     string   `json:"mac,omitempty"`
	Parent  string   `json:"parent,omitempty"`
	Fw      string   `json:"fw,omitempty"`
	Self    bool     `json:"self"`
	AgeS    *int64   `json:"ageS,omitempty"`
	UpRSSI  *int     `json:"upRssi,omitempty"`
	UpRttMs *int     `json:"upRttMs,omitempty"`
	UpLoss  *int     `json:"upLoss,omitempty"`
	Battery *int     `json:"battery,omitempty"`
	GPS     *UnitGPS `json:"gps,omitempty"`
	UptimeS *int64   `json:"uptimeS,omitempty"`
	Ifs     []UnitIf `json:"ifs,omitempty"`
	HasIfs  bool     `json:"hasIfs"` // 1.8.1+: the entry carries the unit's details
}

// UnitGPS is a unit's GPS state ("no receiver", "no fix", "fix").
type UnitGPS struct {
	State string `json:"state"`
	Sats  *int   `json:"sats,omitempty"`
}

// UnitIf is one of a unit's interfaces that is switched on: halow | wifi | eth | usb, its role (ap, sta, apsta,
// gate, mesh, lan, wan) and whether it works now.
type UnitIf struct {
	Iface string `json:"iface"`
	Role  string `json:"role"`
	Up    bool   `json:"up"`
}

// Device is a device somewhere in the HaLow network as one board sees it (devices[]).
type Device struct {
	MAC       string `json:"mac"`
	IP        string `json:"ip,omitempty"`
	Host      string `json:"host,omitempty"`
	Iface     string `json:"iface,omitempty"` // eth | wifi | halow | usb: how it is attached to Unit
	Unit      string `json:"unit,omitempty"`
	RSSI      *int   `json:"rssi,omitempty"`
	Router    bool   `json:"router"` // another HaLowRouter unit's uplink, not an end device
	Active    bool   `json:"active"`
	LastSeenS *int64 `json:"lastSeenS,omitempty"`
	Local     bool   `json:"local"`
	RttMs     *int   `json:"rttMs,omitempty"`
	Loss      *int   `json:"loss,omitempty"`
}

// Clients is /api/clients: the HaLow network from one board's point of view.
type Clients struct {
	Self    string   `json:"self,omitempty"`
	Units   []Unit   `json:"units"`
	Devices []Device `json:"devices"`
}

func num[T int | int64](v any) *T {
	f, ok := v.(float64)
	if !ok {
		return nil
	}
	x := T(f)
	return &x
}

func str(v any) string {
	s, _ := v.(string)
	return s
}

// ParseClients reads /api/clients (nil if it isn't an object).
func ParseClients(raw []byte) *Clients {
	var o map[string]any
	if json.Unmarshal(raw, &o) != nil || o == nil {
		return nil
	}
	c := &Clients{Self: str(o["self"]), Units: []Unit{}, Devices: []Device{}}
	units, _ := o["units"].([]any)
	for _, x := range units {
		u, ok := x.(map[string]any)
		if !ok || str(u["name"]) == "" {
			continue
		}
		un := Unit{Name: str(u["name"]), IP: str(u["ip"]), MAC: str(u["mac"]), Parent: str(u["parent"]), Fw: str(u["fw"]),
			AgeS: num[int64](u["age_s"]), UpRSSI: num[int](u["up_rssi"]), UpRttMs: num[int](u["up_rtt_ms"]),
			UpLoss: num[int](u["up_loss"]), Battery: num[int](u["battery"]), UptimeS: num[int64](u["uptime_s"])}
		un.Self, _ = u["self"].(bool)
		if g, ok := u["gps"].(map[string]any); ok && str(g["state"]) != "" {
			un.GPS = &UnitGPS{State: str(g["state"]), Sats: num[int](g["sats"])}
		}
		if ifs, ok := u["ifs"].([]any); ok {
			un.HasIfs = true
			for _, e := range ifs {
				a, ok := e.([]any)
				if !ok || len(a) == 0 || str(a[0]) == "" {
					continue
				}
				f := UnitIf{Iface: str(a[0])}
				if len(a) > 1 {
					f.Role = str(a[1])
				}
				if len(a) > 2 {
					f.Up, _ = a[2].(bool)
				}
				un.Ifs = append(un.Ifs, f)
			}
		}
		c.Units = append(c.Units, un)
	}
	devs, _ := o["devices"].([]any)
	for _, x := range devs {
		d, ok := x.(map[string]any)
		if !ok || str(d["mac"]) == "" {
			continue
		}
		dv := Device{MAC: str(d["mac"]), IP: str(d["ip"]), Host: str(d["host"]), Iface: str(d["iface"]), Unit: str(d["unit"]),
			RSSI: num[int](d["rssi"]), LastSeenS: num[int64](d["last_seen_s"]), RttMs: num[int](d["rtt_ms"]), Loss: num[int](d["loss"]),
			Active: true}
		if dv.Host == "" {
			dv.Host = str(d["name"])
		}
		if a, ok := d["active"].(bool); ok {
			dv.Active = a
		}
		dv.Local, _ = d["local"].(bool)
		r, _ := d["router"].(bool)
		dv.Router = r || str(d["kind"]) == "router"
		c.Devices = append(c.Devices, dv)
	}
	return c
}

// RemoteDevice is a device in the HaLow network behind the router's boards, merged over every link.
type RemoteDevice struct {
	LinkID string `json:"linkId"`
	Device
}

// betterThan: of two entries for one device, an active one over one that isn't (a device that moved to another
// unit is listed by its old unit for up to 2 h, inactive), then the entry of the unit it is attached to, then
// the freshest.
func betterThan(a, b Device) bool {
	if a.Active != b.Active {
		return a.Active
	}
	if a.Unit == b.Unit && a.Local != b.Local {
		return a.Local
	}
	age := func(d Device) int64 {
		if d.LastSeenS == nil {
			return 1 << 62
		}
		return *d.LastSeenS
	}
	return age(a) < age(b)
}

// MergeDevices is one list from every link's view (in link order): each MAC once, without the router's own end
// of every USB link (hostMACs, any case), which a board lists as one of its clients.
func MergeDevices(perLink []struct {
	ID      string
	Clients *Clients
}, hostMACs []string) []RemoteDevice {
	own := map[string]bool{}
	for _, m := range hostMACs {
		own[strings.ToLower(m)] = true
	}
	index := map[string]int{}
	var out []RemoteDevice
	for _, pl := range perLink {
		if pl.Clients == nil {
			continue
		}
		for _, d := range pl.Clients.Devices {
			key := strings.ToLower(d.MAC)
			if own[key] {
				continue
			}
			if i, ok := index[key]; ok {
				if betterThan(d, out[i].Device) {
					out[i] = RemoteDevice{LinkID: pl.ID, Device: d}
				}
				continue
			}
			index[key] = len(out)
			out = append(out, RemoteDevice{LinkID: pl.ID, Device: d})
		}
	}
	if out == nil {
		out = []RemoteDevice{}
	}
	return out
}
