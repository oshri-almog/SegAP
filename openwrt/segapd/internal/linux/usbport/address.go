package usbport

import (
	"encoding/json"
	"fmt"
	"net"
	"slices"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
)

// The role off has the same address on every board: it is known without looking it up.
const (
	offIP     = "10.55.0.1"
	offPrefix = 28
	lanPrefix = 24

	dhcpFirst = 100 // of the role lan
	dhcpLast  = 199
)

// lanThird is the N of a board's own LAN, 192.168.N.0/24, by the HaLowRouter's rule (its config.cpp,
// configUsbThirdForMac): 170 + (FNV-1a of the MAC) % 80, never 178 (the Fritz!Box).
func lanThird(mac net.HardwareAddr) int {
	h := uint32(2166136261)
	for _, b := range mac {
		h ^= uint32(b)
		h *= 16777619
	}
	if n := 170 + int(h%80); n != 178 {
		return n
	}
	return 179
}

// network is a subnet in use, and whose it is, for people.
type network struct {
	ip     uint32
	prefix int
	owner  string
}

func (n network) String() string {
	return fmt.Sprintf("%s/%d on %s", config.FormatIPv4(config.Network(n.ip, n.prefix)), n.prefix, n.owner)
}

// used are the subnets the port must keep away from: those on the board's other interfaces and behind them, and those
// of SegAP's networks and HaLow boards, also while they aren't running.
func (p *Port) used() ([]network, error) {
	out, err := p.Sys.Query("ip", "-j", "-4", "addr", "show")
	if err != nil {
		return nil, err
	}
	var links []struct {
		Ifname   string `json:"ifname"`
		AddrInfo []struct {
			Local     string `json:"local"`
			PrefixLen int    `json:"prefixlen"`
		} `json:"addr_info"`
	}
	if err := json.Unmarshal([]byte(orList(out)), &links); err != nil {
		return nil, fmt.Errorf("ip addr: %w", err)
	}
	var list []network
	for _, l := range links {
		if l.Ifname == Dev || l.Ifname == "lo" {
			continue
		}
		for _, a := range l.AddrInfo {
			if ip, ok := config.ParseIPv4(a.Local); ok {
				list = append(list, network{ip, a.PrefixLen, l.Ifname})
			}
		}
	}
	routes, err := p.routes()
	if err != nil {
		return nil, err
	}
	for _, r := range routes {
		dst := r.Dst
		if !strings.Contains(dst, "/") {
			dst += "/32"
		}
		// A VPN's halves of the internet, and anything that wide, are no network to keep away from.
		if ip, prefix, ok := config.ParseCIDR(dst); ok && prefix >= 8 && r.Dev != Dev && r.Dev != "" {
			list = append(list, network{ip, prefix, r.Dev})
		}
	}
	if c := p.segap(); c != nil {
		for _, g := range c.Groups {
			if ip, ok := config.ParseIPv4(g.Gateway); ok {
				list = append(list, network{ip, g.Prefix, "SegAP's network " + g.ID})
			}
		}
		for _, l := range c.UsbLinks {
			if ip, ok := config.ParseIPv4(l.Gateway); ok {
				list = append(list, network{ip, l.Prefix, "the HaLow board " + l.Label()})
			}
			for _, r := range l.RemoteSubnets {
				if ip, prefix, ok := config.ParseCIDR(r); ok {
					list = append(list, network{ip, prefix, "the HaLow board " + l.Label()})
				}
			}
		}
	}
	return list, nil
}

// readSegapd reads a file in a folder of segapduser's, which could put a link or a pipe there. This runs as root, and in
// segapd itself for what it shows.
func (p *Port) readSegapd(path string) ([]byte, error) {
	if platform.Live(p.Sys) {
		return platform.ReadPlain(path)
	}
	return p.Sys.ReadFile(path)
}

// segap are SegAP's own settings, nil without any.
func (p *Port) segap() *config.Config {
	if data, err := p.readSegapd(platform.EtcDir + "/config.json"); err == nil {
		if c, err := config.Parse(data); err == nil {
			return c
		}
	}
	return nil
}

// ways are the networks the device on the cable may reach while it gets no internet from the board: it needs a route to
// each, because it is offered no gateway. The home network is what the board has on its ways to the internet; its route is
// a setting of its own, because a computer can be in that network itself. It would then reach its own router and DNS server
// through the board, and the board can't see that.
func (p *Port) ways(c LanConfig, used []network) ([]string, error) {
	var out []string
	add := func(ip uint32, prefix int) {
		if s := fmt.Sprintf("%s/%d", config.FormatIPv4(config.Network(ip, prefix)), prefix); !has(out, s) {
			out = append(out, s)
		}
	}
	if !c.OfferGateway {
		return nil, nil // the host is to keep its ways as they are
	}
	if c.HomeNetwork && c.HomeRoute {
		routes, err := p.routes()
		if err != nil {
			return nil, err
		}
		for _, n := range used {
			if n.prefix <= 30 && slices.ContainsFunc(routes, func(r route) bool { return r.Dst == "default" && r.Dev == n.owner && r.Dev != Dev }) {
				add(n.ip, n.prefix)
			}
		}
	}
	if s := p.segap(); s != nil {
		for _, g := range s.Groups {
			if ip, ok := config.ParseIPv4(g.Gateway); ok && g.Enabled && has(c.CanReach, g.ID) {
				add(ip, g.Prefix)
			}
		}
	}
	slices.Sort(out)
	return out[:min(len(out), 16)], nil
}

type route struct {
	Type    string `json:"type"`
	Dst     string `json:"dst"`
	Gateway string `json:"gateway"`
	Dev     string `json:"dev"`
	Metric  int    `json:"metric"`
}

func (p *Port) routes() ([]route, error) {
	out, err := p.Sys.Query("ip", "-j", "-4", "route", "show", "table", "main")
	if err != nil {
		if strings.Contains(err.Error(), "FIB table does not exist") {
			return nil, nil // the kernel makes the table with its first route
		}
		return nil, err
	}
	var list []route
	if err := json.Unmarshal([]byte(orList(out)), &list); err != nil {
		return nil, fmt.Errorf("ip route: %w", err)
	}
	return list, nil
}

// orList: ip prints nothing for an empty list.
func orList(out string) string {
	if strings.TrimSpace(out) == "" {
		return "[]"
	}
	return out
}

// clash is the first network in use that overlaps ip/prefix.
func clash(ip string, prefix int, used []network) *network {
	a, ok := config.ParseIPv4(ip)
	if !ok {
		return nil
	}
	for i, n := range used {
		if config.Overlaps(a, prefix, n.ip, n.prefix) {
			return &used[i]
		}
	}
	return nil
}

// autoLan is the automatic address for the role lan: the one it has now, else the board's own, else the next free one.
func autoLan(mac net.HardwareAddr, now string, used []network) (string, error) {
	try := func(n int) string { return fmt.Sprintf("192.168.%d.1", n) }
	own := lanThird(mac)
	for n := 170; n < 250; n++ {
		if n != 178 && now == try(n) && clash(now, lanPrefix, used) == nil {
			return now, nil
		}
	}
	for i := 0; i < 80; i++ {
		n := 170 + (own-170+i)%80
		if n != 178 && clash(try(n), lanPrefix, used) == nil {
			return try(n), nil
		}
	}
	return "", fmt.Errorf("none of the networks 192.168.170.0/24 to 192.168.249.0/24 is free")
}
