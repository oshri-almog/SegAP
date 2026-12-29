package usbport

import (
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// The helpers' systemd units. None is ordered after the port's own unit, which starts and stops them.
const (
	unitUp      = "segap-usbport.service"
	unitWatch   = "segap-usbport-watch.service"
	unitDHCP    = "segap-usbport-dhcp.service"
	unitClient  = "segap-usbport-client.service"
	unitConsole = "segap-usbport-console.service"
	unitLogin   = "segap-usbport-login.service"
)

// ---------------------------------------------------------------- the server (off, lan)

var dnsmasqPaths = []string{"/usr/sbin/dnsmasq", "/sbin/dnsmasq"}

const (
	// leaseMinutes is the lease in lan while the board passes traffic on. A connected device asks again after half of it,
	// and only then learns that there is no gateway and no DNS server any more.
	leaseMinutes = 5
	// windowsMetric is what Windows adds to the gateway's metric. It gives this port the same metric as a gigabit cable, and
	// then divides its connections between the two. It also keeps a gateway that isn't offered any more until the next
	// re-plug: behind its own one that does no harm.
	windowsMetric = 5000
)

// dnsmasqText is the port's own dnsmasq. In lan it gives the gateway and answers DNS only while the board really passes
// the traffic on: a computer that took a dead gateway could lose the internet it has. Until then the lease is even
// shorter, so that the connected device learns of the way soon. With "Internet" switched off it gets routes to networks it
// may reach instead, and keeps its own gateway and DNS.
func dnsmasqText(st *State) string {
	var b strings.Builder
	line := func(format string, a ...any) { fmt.Fprintf(&b, format+"\n", a...) }
	line("# The USB port's DHCP and DNS: written by segapd, do not edit.")
	first, last, mask, lease := "10.55.0.2", "10.55.0.9", config.FormatIPv4(config.Mask(st.Prefix)), "10m"
	if st.Role == Lan {
		net := st.Address[:strings.LastIndexByte(st.Address, '.')+1]
		first, last, lease = net+strconv.Itoa(dhcpFirst), net+strconv.Itoa(dhcpLast), "2m"
	}
	if st.Onward {
		lease = strconv.Itoa(leaseMinutes) + "m"
		line("port=%d", dnsPort)
		line("resolv-file=/etc/resolv.conf")
		line("no-hosts")
		line("domain-needed")
		line("cache-size=1000")
		if !st.Config.Lan.HomeNetwork {
			line("bogus-priv\nstop-dns-rebind") // names that point into a network it can't reach
		}
	} else {
		line("port=0")
	}
	line("interface=%s", Dev)
	line("except-interface=lo")
	line("bind-dynamic") // other programs keep their own port 67
	line("pid-file=%s/dnsmasq.pid", RunDir)
	line("dhcp-authoritative")
	line("dhcp-leasefile=%s", leaseFile)
	line("dhcp-range=%s,%s,%s,%s", first, last, mask, lease)
	if st.Onward && st.Config.Lan.gateway() {
		line("dhcp-option=3,%s", st.Address)
		line("dhcp-option=vendor:MSFT,3,%di", windowsMetric)
	} else {
		line("dhcp-option=3") // none: the host keeps its own way to the internet
	}
	if st.Onward && st.Config.Lan.Internet {
		line("dhcp-option=6,%s", st.Address)
	} else {
		line("dhcp-option=6")
	}
	if st.Onward && len(st.Ways) > 0 {
		s := "dhcp-option=121"
		for _, net := range st.Ways {
			s += "," + net + "," + st.Address
		}
		line("%s", s)
	}
	return b.String()
}

func (p *Port) startServer(st *State) error {
	if p.which(dnsmasqPaths) == "" {
		return errors.New("the program dnsmasq is missing (apt install dnsmasq-base)")
	}
	if err := p.Sys.WriteFile(dnsmasqConf, []byte(dnsmasqText(st))); err != nil {
		return err
	}
	return p.Sys.Exec("systemctl", "restart", unitDHCP)
}

func (p *Port) which(paths []string) string {
	for _, f := range paths {
		if system.Exists(p.Sys, f) {
			return f
		}
	}
	return ""
}

// client is the device on the cable in off and lan: the newest lease.
type client struct{ name, addr, mac string }

func (p *Port) client() client {
	var c client
	var best int64 = -1
	data, _ := p.Sys.ReadFile(leaseFile)
	for _, l := range strings.Split(string(data), "\n") {
		// "<until> <mac> <address> <name or *> <client id or *>"
		f := strings.Fields(l)
		if len(f) < 4 || !config.ValidIPv4(f[2]) {
			continue
		}
		if until, err := strconv.ParseInt(f[0], 10, 64); err == nil && until >= best {
			best = until
			c = client{addr: f[2], mac: f[1], name: plainName(f[3])}
		}
	}
	return c
}

// plainName keeps what may stand in a host's name: it comes from the other side.
func plainName(s string) string {
	if s == "*" {
		return ""
	}
	s = strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.' {
			return r
		}
		return -1
	}, s)
	return s[:min(len(s), 63)]
}

// ---------------------------------------------------------------- the client (wan)

// The board asks for its address with udhcpc, which SegAP's package brings along for HaLow boards. It touches one
// interface and nothing else, so it works the same whether NetworkManager or systemd-networkd runs the board's other
// connections. A profile for one of them would be two ways to build and to test, and systemd-networkd only takes a new
// one with a reload, which asks for new addresses on the other cards as well.
var udhcpcPaths = []string{"/usr/sbin/udhcpc", "/sbin/udhcpc"}

const (
	busybox    = "/usr/bin/busybox"
	dhcpScript = "/usr/lib/segap/usbport-dhcp.sh"
)

// clientArgv is the DHCP client's command line, nil when there is no program for it.
func (p *Port) clientArgv() []string {
	args := []string{"-f", "-i", Dev, "-s", dhcpScript, "-t", "4", "-T", "3", "-A", "10"}
	if name := plainName(p.hostname()); name != "" {
		args = append(args, "-x", "hostname:"+name)
	}
	if f := p.which(udhcpcPaths); f != "" {
		return append([]string{f}, args...)
	}
	if system.Exists(p.Sys, busybox) {
		if out, err := p.Sys.Query(busybox, "--list"); err == nil && has(strings.Fields(out), "udhcpc") {
			return append([]string{busybox, "udhcpc"}, args...)
		}
	}
	return nil
}

func has(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// wan is the address the board has in the role wan: a lease, or the fixed one.
type wan struct {
	IP      string   `json:"ip"`
	Prefix  int      `json:"prefix"`
	Gateway string   `json:"gateway"`
	DNS     []string `json:"dns"`
	Server  string   `json:"server"`
}

// leaseOf reads udhcpc's environment.
func leaseOf(env func(string) string) (wan, error) {
	w := wan{IP: env("ip"), Prefix: 24, Server: first(env("serverid"))}
	ip, ok := config.ParseIPv4(w.IP)
	if m := env("mask"); m != "" {
		if n, err := strconv.Atoi(m); err == nil {
			w.Prefix = n
		} else {
			w.Prefix = prefixOf(m)
		}
	} else if m := env("subnet"); m != "" {
		w.Prefix = prefixOf(m)
	}
	if !ok {
		return wan{}, errors.New("it isn't one")
	}
	if err := checkWan(ip, w.Prefix); err != nil {
		return wan{}, fmt.Errorf("%s/%d: %w", w.IP, w.Prefix, err)
	}
	if gw := first(env("router")); config.ValidIPv4(gw) && gw != w.IP {
		w.Gateway = gw
	}
	for _, d := range strings.Fields(env("dns")) {
		if config.ValidIPv4(d) && len(w.DNS) < 3 {
			w.DNS = append(w.DNS, d)
		}
	}
	return w, nil
}

func first(list string) string {
	if f := strings.Fields(list); len(f) > 0 {
		return f[0]
	}
	return ""
}

// prefixOf is a netmask's size, 0 when it is none.
func prefixOf(mask string) int {
	m, ok := config.ParseIPv4(mask)
	if ok {
		for n := 1; n <= 32; n++ {
			if config.Mask(n) == m {
				return n
			}
		}
	}
	return 0
}

// DHCPEvent is what udhcpc's script passes on.
func (p *Port) DHCPEvent(event string, env func(string) string) error {
	unlock, err := p.lock()
	if err != nil {
		return err
	}
	defer unlock()
	st := p.state()
	if st == nil || st.Role != Wan || !st.Config.Wan.DHCP {
		return nil // a last word of a client that is already stopped
	}
	switch event {
	case "bound", "renew":
		w, err := leaseOf(env)
		if err != nil {
			return p.dropWan(st, "The board doesn't take the address it got over USB: "+sentence(err), nil)
		}
		return p.setWan(st, &w)
	case "deconfig":
		return p.dropWan(st, "", nil)
	}
	return nil
}

// overlap is what to say of a network on USB that the board also has elsewhere.
func overlap(n *network) string {
	if n == nil {
		return ""
	}
	return fmt.Sprintf("WAN is not connected, because the network on USB is in use already: %s.", n)
}

func servers(c WanConfig) []string {
	var out []string
	for _, d := range []string{c.DNS1, c.DNS2} {
		if d != "" {
			out = append(out, d)
		}
	}
	return out
}

const (
	metricLast  = 2000 // after NetworkManager's 100 and 600 and networkd's 1024
	metricFirst = 50
)

func (c Config) metric() int {
	if c.Wan.Prefer == "first" {
		return metricFirst
	}
	return metricLast
}

// dropWan takes the board's address in the role wan away, with the reason to show ("": none). blocked is an address that
// the watcher sets as soon as its network is free.
func (p *Port) dropWan(st *State, why string, blocked *wan) error {
	if system.Exists(p.Sys, wanFile) || st.Address != "" {
		if err := p.Sys.Exec("ip", "-4", "addr", "flush", "dev", Dev); err != nil {
			return err
		}
		p.dropDNS()
	}
	_ = p.Sys.Remove(wanFile)
	st.Address, st.Prefix, st.Gateway, st.Up, st.Trouble, st.Blocked = "", 0, "", false, why, blocked
	return errors.Join(p.loadGuard(st), p.saveState(st))
}

// setWan gives the board its address in the role wan. Not one in a network that the board has elsewhere: the smaller of
// the two would win, whatever the metric, and the home router's address could be on the cable then.
func (p *Port) setWan(st *State, w *wan) error {
	used, err := p.used()
	if err != nil {
		return err
	}
	if n := clash(w.IP, w.Prefix, used); n != nil {
		return p.dropWan(st, overlap(n), w)
	}
	old := wan{}
	had := readJSON(p.Sys, wanFile, &old)
	if had && (old.IP != w.IP || old.Prefix != w.Prefix) {
		if err := p.Sys.Exec("ip", "-4", "addr", "flush", "dev", Dev); err != nil {
			return err
		}
	}
	st.Address, st.Prefix, st.Gateway, st.Trouble, st.Blocked = w.IP, w.Prefix, w.Gateway, "", nil
	// The gateway is in the firewall's table before anything can come from it.
	if err := errors.Join(writeJSON(p.Sys, wanFile, w), p.loadGuard(st), p.address(w.IP, w.Prefix)); err != nil {
		return err
	}
	// A lease shows that the gateway is there. A fixed address shows nothing: the watcher asks.
	st.Up = old.Gateway != "" && w.Gateway == ""
	if err := p.setDefault(st, w.Gateway != "" && st.Config.Wan.DHCP); err != nil {
		return err
	}
	if len(w.DNS) == 0 && len(old.DNS) > 0 {
		p.dropDNS() // the renewed lease names none any more
	}
	p.setDNS(st, w.DNS)
	return p.saveState(st)
}

// setDefault puts the board's way to the internet over the cable in or takes it out. The board can't see that the cable
// is out, so the watcher asks the gateway and calls this.
func (p *Port) setDefault(st *State, on bool) error {
	if on == st.Up {
		return nil
	}
	st.Up = on
	if !on {
		return p.Sys.Exec("ip", "-4", "route", "flush", "default", "dev", Dev)
	}
	return p.Sys.Exec("ip", "-4", "route", "replace", "default", "via", st.Gateway, "dev", Dev, "proto", "static",
		"metric", strconv.Itoa(st.Config.metric()), "onlink")
}

// address puts ip on the port. The network's own route has a high metric: should another interface get the same network
// later, that one goes on working until the port has moved.
func (p *Port) address(ip string, prefix int) error {
	a, _ := config.ParseIPv4(ip)
	cidr := ip + "/" + strconv.Itoa(prefix)
	if err := p.Sys.Exec("ip", "-4", "addr", "replace", cidr, "dev", Dev, "noprefixroute"); err != nil {
		return err
	}
	return p.Sys.Exec("ip", "-4", "route", "replace", config.FormatIPv4(config.Network(a, prefix))+"/"+strconv.Itoa(prefix), "dev", Dev,
		"proto", "static", "scope", "link", "src", ip, "metric", strconv.Itoa(metricLast))
}

// ---------------------------------------------------------------- the board's own DNS in wan

const (
	resolvConf = "/etc/resolv.conf"
	resolvMark = "# SegAP: the USB port's DNS"
)

func (p *Port) resolved() bool {
	out, _ := p.Sys.Query("systemctl", "is-active", "systemd-resolved.service")
	return strings.TrimSpace(out) == "active"
}

// setDNS tells the board of the name servers behind the cable. systemd-resolved keeps them per interface. Without it
// they go into resolv.conf only while that names no server at all, which is how NetworkManager leaves the file when
// none of its connections is up; it writes the file anew when one comes. A renewed lease can name others than before.
func (p *Port) setDNS(st *State, dns []string) {
	if len(dns) == 0 {
		return
	}
	if p.resolved() {
		alone := st.Config.Wan.Prefer == "first" || !p.otherUplink()
		p.warn(p.Sys.Exec(append([]string{"resolvectl", "dns", Dev}, dns...)...))
		p.warn(p.Sys.Exec("resolvectl", "default-route", Dev, map[bool]string{true: "yes", false: "no"}[alone]))
		return
	}
	file := p.resolvFile()
	data, _ := p.Sys.ReadFile(file)
	text := withoutOurs(string(data))
	if !namesServer(text) {
		for _, d := range dns {
			text += "nameserver " + d + " " + resolvMark + "\n"
		}
	}
	if text != string(data) {
		p.warn(p.Sys.WriteFile(file, []byte(text)))
	}
}

// dropDNS forgets them. (systemd-resolved does so itself when the interface goes.)
func (p *Port) dropDNS() {
	if p.resolved() {
		if system.Exists(p.Sys, sysNet+"/"+Dev) {
			p.warn(p.Sys.Exec("resolvectl", "revert", Dev))
		}
		return
	}
	file := p.resolvFile()
	data, _ := p.Sys.ReadFile(file)
	if text := withoutOurs(string(data)); text != string(data) {
		p.warn(p.Sys.WriteFile(file, []byte(text)))
	}
}

// withoutOurs is resolv.conf's text without the lines of setDNS.
func withoutOurs(text string) string {
	var keep strings.Builder
	for _, l := range strings.SplitAfter(text, "\n") {
		if !strings.Contains(l, resolvMark) {
			keep.WriteString(l)
		}
	}
	return keep.String()
}

// resolvFile is the file itself: a link to it stays one.
func (p *Port) resolvFile() string {
	to, err := p.Sys.Readlink(resolvConf)
	switch {
	case err != nil:
		return resolvConf
	case strings.HasPrefix(to, "/"):
		return to
	case !strings.HasPrefix(to, "../"):
		return "/etc/" + to
	}
	for strings.HasPrefix(to, "../") {
		to = to[3:]
	}
	return "/" + to
}

func namesServer(text string) bool {
	for _, l := range strings.Split(text, "\n") {
		if f := strings.Fields(l); len(f) > 1 && f[0] == "nameserver" {
			return true
		}
	}
	return false
}

// otherUplink: the board has a way to the internet besides the cable.
func (p *Port) otherUplink() bool {
	routes, _ := p.routes()
	for _, r := range routes {
		if r.Dst == "default" && r.Dev != Dev {
			return true
		}
	}
	return false
}
