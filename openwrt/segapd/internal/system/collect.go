package system

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
)

// ifStatus is a netifd interface as ubus reports it (network.interface.<name> status, or one entry of dump).
type ifStatus struct {
	Interface string `json:"interface"`
	Up        bool   `json:"up"`
	L3Device  string `json:"l3_device"`
	Device    string `json:"device"`
	IPv4      []struct {
		Address string `json:"address"`
		Mask    int    `json:"mask"`
	} `json:"ipv4-address"`
	Route []struct {
		Target  string `json:"target"`
		Mask    int    `json:"mask"`
		Nexthop string `json:"nexthop"`
		Metric  int    `json:"metric"`
	} `json:"route"`
}

func (s ifStatus) iface(name string) render.Iface {
	out := render.Iface{Name: name, Up: s.Up, Device: s.L3Device}
	if out.Device == "" && s.Up {
		out.Device = s.Device
	}
	for _, a := range s.IPv4 {
		out.Addrs = append(out.Addrs, fmt.Sprintf("%s/%d", a.Address, a.Mask))
	}
	for _, r := range s.Route {
		if r.Target == "0.0.0.0" && r.Mask == 0 {
			out.Default, out.Metric = true, r.Metric
			if r.Nexthop != "0.0.0.0" {
				out.Gateway = r.Nexthop
			}
			break
		}
	}
	return out
}

// ParseInterfaceStatus reads `ubus call network.interface.<name> status`.
func ParseInterfaceStatus(name string, data []byte) (render.Iface, error) {
	var s ifStatus
	if err := json.Unmarshal(data, &s); err != nil {
		return render.Iface{}, fmt.Errorf("network.interface.%s status: %w", name, err)
	}
	return s.iface(name), nil
}

// ParseInterfaceDump reads `ubus call network.interface dump`.
func ParseInterfaceDump(data []byte) ([]render.Iface, error) {
	var d struct {
		Interface []ifStatus `json:"interface"`
	}
	if err := json.Unmarshal(data, &d); err != nil {
		return nil, fmt.Errorf("network.interface dump: %w", err)
	}
	var out []render.Iface
	for _, s := range d.Interface {
		if s.Interface == "" || s.Interface == "loopback" {
			continue
		}
		out = append(out, s.iface(s.Interface))
	}
	return out, nil
}

var ruleRe = regexp.MustCompile(`^(\d+):\s+(.*)$`)

// IPRule is one line of `ip rule show`.
type IPRule struct {
	Pref     int
	To       string // "" = all
	Iif      string
	Table    string
	Suppress bool
	Text     string
}

// ParseIPRules reads `ip -4 rule show`.
func ParseIPRules(text string) []IPRule {
	var out []IPRule
	for _, line := range strings.Split(text, "\n") {
		m := ruleRe.FindStringSubmatch(strings.TrimSpace(line))
		if m == nil {
			continue
		}
		pref, _ := strconv.Atoi(m[1])
		r := IPRule{Pref: pref, Text: m[2]}
		f := strings.Fields(m[2])
		for i := 0; i < len(f); i++ {
			switch f[i] {
			case "iif":
				if i+1 < len(f) {
					r.Iif = f[i+1]
				}
			case "to":
				if i+1 < len(f) && f[i+1] != "all" {
					r.To = f[i+1]
				}
			case "lookup", "table":
				if i+1 < len(f) {
					r.Table = f[i+1]
				}
			case "suppress_prefixlength":
				r.Suppress = true
			}
		}
		out = append(out, r)
	}
	return out
}

// DnsmasqInfo reads the router's generated dnsmasq config (/var/etc/dnsmasq.conf.*): conf-dir, lease file and
// interface= lines.
func DnsmasqInfo(s System) render.Dnsmasq {
	out := render.Dnsmasq{ConfDir: "/tmp/dnsmasq.d", LeaseFile: "/tmp/dhcp.leases"}
	names, _ := s.ListDir("/var/etc")
	for _, n := range names {
		if !strings.HasPrefix(n, "dnsmasq.conf.") {
			continue
		}
		data, err := s.ReadFile("/var/etc/" + n)
		if err != nil {
			continue
		}
		return ParseDnsmasqConf(string(data))
	}
	return out
}

// ParseDnsmasqConf reads conf-dir, dhcp-leasefile and interface lines of a dnsmasq config.
func ParseDnsmasqConf(text string) render.Dnsmasq {
	out := render.Dnsmasq{ConfDir: "/tmp/dnsmasq.d", LeaseFile: "/tmp/dhcp.leases"}
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		switch k {
		case "conf-dir":
			out.ConfDir = strings.Split(v, ",")[0]
		case "dhcp-leasefile":
			out.LeaseFile = v
		case "interface":
			for _, i := range strings.Split(v, ",") {
				if i = strings.TrimSpace(i); i != "" && i != "lo" {
					out.Interfaces = append(out.Interfaces, i)
				}
			}
		}
	}
	return out
}

// RadiosFromUCI reads the wifi-devices and the router's own (non-SegAP, enabled) wifi-ifaces.
func RadiosFromUCI(sections []*UCISection) []render.Radio {
	var radios []render.Radio
	for _, s := range sections {
		if s.Type != "wifi-device" {
			continue
		}
		band := s.Get("band")
		if band == "" {
			band = "2g"
			if strings.Contains(s.Get("hwmode"), "a") {
				band = "5g"
			}
		}
		radios = append(radios, render.Radio{
			Name: s.Name, Band: band, Disabled: s.Get("disabled") == "1",
			Channel: s.Get("channel"), Htmode: s.Get("htmode"), Txpower: s.Get("txpower"), BeaconInt: s.Get("beacon_int"),
		})
	}
	for _, s := range sections {
		if s.Type != "wifi-iface" || strings.HasPrefix(s.Name, "segap_") || s.Get("disabled") == "1" {
			continue
		}
		mode := s.Get("mode")
		if mode == "" {
			mode = "ap"
		}
		for i := range radios {
			if radios[i].Name == s.Get("device") {
				radios[i].Ifaces = append(radios[i].Ifaces, render.WifiIface{
					Section: s.Name, Mode: mode, Ifname: s.Get("ifname"), Network: s.Get("network"),
				})
			}
		}
	}
	return radios
}

// ZonesFromUCI reads the firewall zones.
func ZonesFromUCI(sections []*UCISection) []render.Zone {
	var zones []render.Zone
	for _, s := range sections {
		if s.Type != "zone" || strings.HasPrefix(s.Name, "segap_") {
			continue
		}
		zones = append(zones, render.Zone{
			Name: s.Get("name"), Networks: s.Fields("network"), Devices: s.Fields("device"), Masq: s.Get("masq") == "1",
		})
	}
	return zones
}

// LanDeviceFromUCI is network.lan's device ("br-lan" when it is a bridge without a device name).
func LanDeviceFromUCI(sections []*UCISection) string {
	for _, s := range sections {
		if s.Type == "interface" && s.Name == "lan" {
			if d := s.Get("device"); d != "" {
				return d
			}
			if d := s.Get("ifname"); d != "" && s.Get("type") != "bridge" {
				return d
			}
			return "br-lan"
		}
	}
	return "br-lan"
}

// CollectSysInfo reads the router. orig holds the radio settings SegAP saved before changing them: the renderer
// works from the router's own values.
func CollectSysInfo(s System, orig map[string]render.RadioSettings) (*render.SysInfo, error) {
	si := &render.SysInfo{}
	// No wireless config (`uci show` fails): no radios; render then warns that the bands have none.
	if w, err := s.Query("uci", "-q", "show", "wireless"); err == nil {
		si.Radios = RadiosFromUCI(ParseUCIShow(w))
	}
	for i := range si.Radios {
		if o, ok := orig[si.Radios[i].Name]; ok {
			si.Radios[i].Channel, si.Radios[i].Htmode, si.Radios[i].Txpower = o.Channel, o.Htmode, o.Txpower
		}
	}
	f, err := s.Query("uci", "-q", "show", "firewall")
	if err != nil {
		return nil, err
	}
	si.Zones = ZonesFromUCI(ParseUCIShow(f))
	if n, err := s.Query("uci", "-q", "show", "network"); err == nil {
		si.LanDevice = LanDeviceFromUCI(ParseUCIShow(n))
	} else {
		si.LanDevice = "br-lan"
	}
	d, err := s.Query("ubus", "call", "network.interface", "dump")
	if err != nil {
		return nil, err
	}
	if si.Interfaces, err = ParseInterfaceDump([]byte(d)); err != nil {
		return nil, err
	}
	si.Dnsmasq = DnsmasqInfo(s)
	return si, nil
}

// RefreshRadios re-reads which radios are switched off in the router's settings into si and says whether that changed.
func RefreshRadios(s System, si *render.SysInfo) bool {
	w, err := s.Query("uci", "-q", "show", "wireless")
	if err != nil {
		return false
	}
	changed := false
	for _, now := range RadiosFromUCI(ParseUCIShow(w)) {
		for i := range si.Radios {
			if r := &si.Radios[i]; r.Name == now.Name && r.Disabled != now.Disabled {
				r.Disabled, changed = now.Disabled, true
			}
		}
	}
	return changed
}

// RefreshUplinks re-reads the status of the named interfaces (`ubus call network.interface.<name> status`) into si.
// It returns whether anything changed.
func RefreshUplinks(s System, si *render.SysInfo, names []string) bool {
	changed := false
	sort.Strings(names)
	for _, name := range names {
		out, err := s.Query("ubus", "call", "network.interface."+name, "status")
		var ifc render.Iface
		if err != nil {
			ifc = render.Iface{Name: name} // gone: down
		} else if ifc, err = ParseInterfaceStatus(name, []byte(out)); err != nil {
			continue
		}
		found := false
		for i := range si.Interfaces {
			if si.Interfaces[i].Name == name {
				found = true
				if !sameIface(si.Interfaces[i], ifc) {
					si.Interfaces[i] = ifc
					changed = true
				}
			}
		}
		if !found && err == nil {
			si.Interfaces = append(si.Interfaces, ifc)
			changed = true
		}
	}
	return changed
}

func sameIface(a, b render.Iface) bool {
	return a.Up == b.Up && a.Device == b.Device && a.Gateway == b.Gateway && a.Default == b.Default &&
		strings.Join(a.Addrs, ",") == strings.Join(b.Addrs, ",")
}
