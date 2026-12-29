package facts

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/render"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/usb"
)

// Kind is what a network interface is, whatever its name: names swap between boots.
type Kind string

const (
	KindEthernet  Kind = "ethernet"  // a wired adapter, also on USB (Link.Board: a HaLow board)
	KindWifi      Kind = "wifi"      // a radio's own interface
	KindVPN       Kind = "vpn"       // WireGuard, tun, ppp
	KindBridge    Kind = "bridge"    // one the user made
	KindSegap     Kind = "segap"     // SegAP's bridges, access points and Tailscale links
	KindContainer Kind = "container" // Docker's and other containers', virtual machines'
	KindTailscale Kind = "tailscale" // the device's own Tailscale
	KindUsbPort   Kind = "usbport"   // the device's own USB port, on which it is a network card for a computer or a phone
	KindLoopback  Kind = "loopback"
	KindOther     Kind = "other"
)

// Link is a network interface as it is now.
type Link struct {
	Name     string
	Index    int
	Kind     Kind
	MAC      string // the permanent one where it has one
	Bus      string // usb | sdio | platform | pci...; "" for one without hardware
	UsbDev   string // its USB device in /sys/bus/usb/devices (1-1.4)
	UsbID    string // vendor:product
	Board    bool   // a HaLowRouter board's
	Master   string // the bridge it is a port of
	Up       bool   // it has a carrier, and an address or a default route
	Carrier  bool
	Addrs    []string // IPv4 with prefix, without those SegAP set on a board
	Networks []string // more networks right behind it: its routes without a gateway that no address stands for
	Default  bool     // a default route of the device goes out here
	Gateway  string
	Metric   int
	half     bool // the default route is a VPN's pair of halves, which goes before any other
	order    int  // its place among the routes: of two with the same metric the kernel takes the first
}

// ipLink is an entry of `ip -j -d addr show`.
type ipLink struct {
	Ifindex   int      `json:"ifindex"`
	Ifname    string   `json:"ifname"`
	Flags     []string `json:"flags"`
	Master    string   `json:"master"`
	LinkType  string   `json:"link_type"`
	Address   string   `json:"address"`
	PermAddr  string   `json:"permaddr"` // only when it isn't the address
	ParentBus string   `json:"parentbus"`
	ParentDev string   `json:"parentdev"`
	LinkInfo  struct {
		Kind string `json:"info_kind"`
	} `json:"linkinfo"`
	AddrInfo []struct {
		Family    string `json:"family"`
		Local     string `json:"local"`
		Address   string `json:"address"` // the other end of a point-to-point link
		PrefixLen int    `json:"prefixlen"`
	} `json:"addr_info"`
}

// ipRoute is an entry of `ip -j route show`.
type ipRoute struct {
	Type     string `json:"type"` // only when it isn't unicast
	Dst      string `json:"dst"`
	Gateway  string `json:"gateway"`
	Dev      string `json:"dev"`
	Protocol any    `json:"protocol"` // a name, or a number as text
	Scope    any    `json:"scope"`
	Metric   int    `json:"metric"`
	Nexthops []struct {
		Gateway string `json:"gateway"`
		Dev     string `json:"dev"`
	} `json:"nexthops"`
}

// parseLinks reads `ip -j -d addr show`. There always is at least the loopback interface.
func parseLinks(out string) ([]ipLink, error) {
	var all []ipLink
	if err := json.Unmarshal([]byte(out), &all); err != nil {
		return nil, fmt.Errorf("ip addr: %w", err)
	}
	links := make([]ipLink, 0, len(all))
	for _, l := range all { // some versions leave an empty {} for what they filtered out
		if l.Ifname != "" {
			links = append(links, l)
		}
	}
	if len(links) == 0 {
		return nil, errors.New("ip addr: no interfaces")
	}
	return links, nil
}

// parseRoutes reads `ip -j route show`; no output is no routes.
func parseRoutes(out string) ([]ipRoute, error) {
	if strings.TrimSpace(out) == "" {
		return nil, nil
	}
	var routes []ipRoute
	if err := json.Unmarshal([]byte(out), &routes); err != nil {
		return nil, fmt.Errorf("ip route: %w", err)
	}
	return routes, nil
}

func readTrim(s system.System, path string) string {
	data, err := s.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

// segapName: an interface SegAP made (the names of design 5.7: bridges, access points and their ports, the Tailscale
// nodes' links sg<N>).
func segapName(n string) bool {
	if strings.HasPrefix(n, "br-sg-") || strings.HasPrefix(n, "segap") {
		return true
	}
	num, ok := strings.CutPrefix(n, "sg")
	num = strings.TrimSuffix(num, "p")
	return ok && num != "" && strings.Trim(num, "0123456789") == ""
}

// usbPort begins the name of the USB port's interface (usbotg0).
const usbPort = "usbotg"

// containerRe are the bridges and ports of Docker, Podman, Kubernetes, LXC, LXD/Incus and libvirt.
var containerRe = regexp.MustCompile(`^(docker[0-9]+|docker_gwbridge|br-[0-9a-f]{12}|podman[0-9]+|cni[0-9]+|cni-.+|flannel.+|cali.+|` +
	`lxcbr[0-9]+|lxdbr[0-9]+|incusbr[0-9]+|virbr[0-9]+(-nic)?|vnet[0-9]+|veth.*)$`)

func (l *ipLink) kind(s system.System) Kind {
	info := l.LinkInfo.Kind
	switch {
	case l.LinkType == "loopback":
		return KindLoopback
	case segapName(l.Ifname) || strings.HasPrefix(l.Master, "br-sg-"):
		return KindSegap
	case containerRe.MatchString(l.Ifname) || containerRe.MatchString(l.Master):
		return KindContainer
	case info == "tun" && l.tailscale():
		return KindTailscale
	case info == "wireguard" || info == "tun" || l.LinkType == "ppp":
		return KindVPN
	case strings.HasPrefix(l.Ifname, usbPort):
		return KindUsbPort
	case info == "bridge":
		return KindBridge
	case l.LinkType != "ether":
		return KindOther
	case strings.Contains(readTrim(s, "/sys/class/net/"+l.Ifname+"/uevent"), "DEVTYPE=wlan"):
		return KindWifi
	case info == "veth", info == "vlan", info == "bond", info == "" && l.ParentBus != "": // veth: SegAP runs in a container itself
		return KindEthernet
	}
	return KindOther
}

// tailscale: its interface can have any name, but its IPv6 address always is in Tailscale's range.
func (l *ipLink) tailscale() bool {
	for _, a := range l.AddrInfo {
		if a.Family == "inet6" && strings.HasPrefix(strings.ToLower(a.Local), "fd7a:115c:a1e0:") {
			return true
		}
	}
	return strings.HasPrefix(l.Ifname, "tailscale")
}

func has(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// Links are all network interfaces with their addresses and default routes, in the kernel's order.
func Links(s system.System) ([]Link, error) {
	out, err := s.Query("ip", "-j", "-d", "addr", "show")
	if err != nil {
		return nil, err
	}
	raw, err := parseLinks(out)
	if err != nil {
		return nil, err
	}
	out, err = s.Query("ip", "-j", "-4", "route", "show", "table", "main")
	if err != nil {
		// The kernel makes the main table with its first route: none at boot before an address is there.
		if !strings.Contains(err.Error(), "FIB table does not exist") {
			return nil, err
		}
		out = ""
	}
	routes, err := parseRoutes(out)
	if err != nil {
		return nil, err
	}
	own := boardAddrs(s)
	links := make([]Link, 0, len(raw))
	for i := range raw {
		links = append(links, newLink(s, &raw[i], own))
	}
	addRoutes(links, routes)
	for i := range links {
		l := &links[i]
		l.Up = l.Carrier && (len(l.Addrs) > 0 || l.Default)
	}
	return links, nil
}

func newLink(s system.System, r *ipLink, own map[string]bool) Link {
	l := Link{Name: r.Ifname, Index: r.Ifindex, Kind: r.kind(s), Bus: r.ParentBus, Master: r.Master, Carrier: has(r.Flags, "LOWER_UP")}
	for _, m := range []string{r.PermAddr, r.Address} {
		if mac, ok := config.NormalizeMAC(m); ok && mac != "00:00:00:00:00:00" {
			l.MAC = mac
			break
		}
	}
	if r.ParentBus == "usb" {
		l.UsbDev, _, _ = strings.Cut(r.ParentDev, ":")
		if v := readTrim(s, usb.SysUSB+"/"+l.UsbDev+"/idVendor"); v != "" {
			l.UsbID = v + ":" + readTrim(s, usb.SysUSB+"/"+l.UsbDev+"/idProduct")
		}
		l.Board = l.Kind == KindEthernet && l.UsbID == usb.Vendor+":"+usb.ProductNet
	}
	for _, a := range r.AddrInfo {
		cidr := a.Local + "/" + strconv.Itoa(a.PrefixLen)
		if _, _, ok := config.ParseCIDR(cidr); a.Family == "inet" && ok && !own[l.Name+" "+cidr] {
			l.Addrs = append(l.Addrs, cidr)
		}
	}
	return l
}

// boardAddrs are the addresses the USB loop set on the boards ("eth1 192.168.78.1/24"): SegAP's, not the device's own.
func boardAddrs(s system.System) map[string]bool {
	out := map[string]bool{}
	data, err := s.ReadFile(platform.UsbState)
	if err != nil {
		return out
	}
	var st struct {
		Applied *render.UsbNet `json:"applied"`
	}
	if json.Unmarshal(data, &st) == nil && st.Applied != nil {
		for _, a := range st.Applied.Addrs {
			out[a.Dev+" "+a.Addr] = true
		}
	}
	return out
}

func addRoutes(links []Link, routes []ipRoute) {
	byName := map[string]*Link{}
	for i := range links {
		byName[links[i].Name] = &links[i]
	}
	for n, r := range routes {
		if (r.Type != "" && r.Type != "unicast") || fmt.Sprint(r.Protocol) == render.UsbRouteProto {
			continue // unreachable and the like; the USB loop's own
		}
		half := r.Dst == "0.0.0.0/1" // OpenVPN covers the default route with two halves
		if r.Dst == "default" || r.Dst == "0.0.0.0/0" || half {
			if l := byName[r.Dev]; l != nil && l.Kind == KindUsbPort && fmt.Sprint(r.Protocol) != "static" {
				continue // only SegAP makes it an uplink (role WAN); a DHCP client that took the port for a network cable doesn't
			}
			byName[r.Dev].addDefault(r.Gateway, r.Metric, half, n)
			for _, h := range r.Nexthops {
				byName[h.Dev].addDefault(h.Gateway, r.Metric, half, n)
			}
			continue
		}
		if l := byName[r.Dev]; l != nil && r.Gateway == "" && fmt.Sprint(r.Scope) == "link" {
			l.addNetwork(r.Dst)
		}
	}
}

func (l *Link) addDefault(gateway string, metric int, half bool, order int) {
	if l == nil || (l.Default && (l.half && !half || l.half == half && l.Metric <= metric)) {
		return // it has a better one
	}
	switch l.Kind {
	case KindSegap, KindContainer, KindTailscale, KindLoopback:
		return // never the device's own way to the internet
	}
	if _, ok := config.ParseIPv4(gateway); !ok {
		gateway = "" // a point-to-point link has none
	}
	l.Default, l.Gateway, l.Metric, l.half, l.order = true, gateway, metric, half, order
}

// addNetwork notes a network of a route without a gateway, unless an address stands for it.
func (l *Link) addNetwork(dst string) {
	if !strings.Contains(dst, "/") {
		dst += "/32"
	}
	ip, p, ok := config.ParseCIDR(dst)
	if !ok || p < 8 || ip>>28 == 14 { // multicast, and a VPN's halves, are no network
		return
	}
	for _, a := range l.Addrs {
		if aip, ap, ok := config.ParseCIDR(a); ok && ap <= p && config.InSubnet(ip, aip, ap) {
			return
		}
	}
	l.Networks = append(l.Networks, dst)
}

// Iface is the link as the renderer and the management server see an interface. Its networks without an address come
// after its addresses: the first address is the one shown.
func (l Link) Iface() render.Iface {
	i := render.Iface{Name: l.Name, Up: l.Up, Device: l.Name, Gateway: l.Gateway, Default: l.Default, Metric: l.Metric}
	i.Addrs = append(i.Addrs, l.Addrs...)
	if len(i.Addrs) > 0 {
		i.Addrs = append(i.Addrs, l.Networks...)
	}
	return i
}

// uplinks are the interfaces with a default route, the one in use first.
func uplinks(links []Link) []Link {
	var out []Link
	for _, l := range links {
		if l.Default {
			out = append(out, l)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		switch {
		case a.half != b.half:
			return a.half
		case a.Metric != b.Metric:
			return a.Metric < b.Metric
		case a.order != b.order: // netplan gives every network card the same metric
			return a.order < b.order
		}
		return a.Name < b.Name
	})
	return out
}

// interfaces are the uplinks, then everything else a network can overlap or be pinned to: what has an address, and
// adapters, bridges and VPNs without one (an uplink that is down).
func interfaces(links []Link) []render.Iface {
	out := []render.Iface{}
	for _, l := range uplinks(links) {
		out = append(out, l.Iface())
	}
	var rest []Link
	for _, l := range links {
		if l.Default || l.Kind == KindLoopback || l.Kind == KindSegap {
			continue
		}
		if len(l.Addrs) > 0 || l.Kind == KindEthernet || l.Kind == KindWifi || l.Kind == KindVPN || l.Kind == KindBridge {
			rest = append(rest, l)
		}
	}
	sort.SliceStable(rest, func(i, j int) bool { return rest[i].Name < rest[j].Name })
	for _, l := range rest {
		out = append(out, l.Iface())
	}
	return out
}

// Subnets are the networks the device itself is in (not SegAP's), each once, in order of address.
func Subnets(s system.System) ([]string, error) {
	links, err := Links(s)
	if err != nil {
		return nil, err
	}
	return subnets(links), nil
}

func subnets(links []Link) []string {
	type network struct {
		ip     uint32
		prefix int
	}
	seen := map[network]bool{}
	var list []network
	for _, l := range links {
		if l.Kind == KindLoopback || l.Kind == KindSegap {
			continue
		}
		for _, a := range append(append([]string{}, l.Addrs...), l.Networks...) {
			ip, p, ok := config.ParseCIDR(a)
			n := network{config.Network(ip, p), p}
			if ok && !seen[n] {
				seen[n] = true
				list = append(list, n)
			}
		}
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].ip != list[j].ip {
			return list[i].ip < list[j].ip
		}
		return list[i].prefix < list[j].prefix
	})
	out := []string{}
	for _, n := range list {
		out = append(out, config.FormatIPv4(n.ip)+"/"+strconv.Itoa(n.prefix))
	}
	return out
}

// Aliases are the entries for "wan" and "wwan", by which a config made for a router pins a network: the best wired and
// the best Wi-Fi uplink of ifs, unless an interface really has that name. They have no addresses, so that nothing
// overlaps twice. They are for the renderer's copy of the facts only: the server would see an uplink twice.
func Aliases(s system.System, ifs []render.Iface) []render.Iface {
	var out []render.Iface
	taken := map[string]bool{}
	for _, i := range ifs {
		taken[i.Name] = true
	}
	for _, i := range ifs {
		if !i.Default {
			continue
		}
		name := "wan"
		if strings.Contains(readTrim(s, "/sys/class/net/"+i.Device+"/uevent"), "DEVTYPE=wlan") {
			name = "wwan"
		}
		if !taken[name] {
			taken[name] = true
			i.Name, i.Addrs = name, nil
			out = append(out, i)
		}
	}
	return out
}
