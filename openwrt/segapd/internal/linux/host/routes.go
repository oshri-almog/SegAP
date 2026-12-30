package host

import (
	"encoding/json"
	"fmt"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// RoutesFile keeps the routes from before a change (and the guard's window) while the change can still turn out bad.
const RoutesFile = platform.RunDir + "/routes.json"

// routesMaxAge: older routes are from a change nobody finished; the device has its reasons for what it has now.
const routesMaxAge = 10 * time.Minute

// Routes are the device's own ways out and the connections people use it over, as they are at one moment.
type Routes struct {
	Defaults []Default `json:"defaults,omitempty"`
	Locals   []Local   `json:"locals,omitempty"`
	// Country is the Wi-Fi country, for RestoreCountry.
	Country string `json:"country,omitempty"`
}

// Link is a network interface, so that it is found again after its name went to another one.
type Link struct {
	Dev   string `json:"dev"`
	Index int    `json:"index"`
	MAC   string `json:"mac,omitempty"`
	// Kind: "wifi"; "cable" (also a bridge over one); "tunnel" (Tailscale, WireGuard, a phone line).
	Kind string `json:"kind"`
}

// Default is a default route of the main table.
type Default struct {
	Link
	V6      bool   `json:"v6,omitempty"`
	Gateway string `json:"gateway,omitempty"`
	// Works: its cable was in and its gateway, if it has one, answered. Only these are guarded.
	Works bool `json:"works"`
	// Pings: it answered a ping. Then a ping without an answer means something.
	Pings bool `json:"pings,omitempty"`
}

// Local is the device's end of established SSH or GUI connections.
type Local struct {
	Link
	Addr string `json:"addr"`
	What string `json:"what"` // "SSH" | "the web page"
}

// Empty: there is nothing to guard (at boot, before the first connection).
func (r Routes) Empty() bool {
	for _, d := range r.Defaults {
		if d.Works {
			return false
		}
	}
	return len(r.Locals) == 0
}

// Without is r without the interfaces devs: a radio or board the user gives to SegAP loses its connection on purpose.
func (r Routes) Without(devs ...string) Routes {
	out := Routes{Country: r.Country}
	for _, d := range r.Defaults {
		if !contains(devs, d.Dev) {
			out.Defaults = append(out.Defaults, d)
		}
	}
	for _, l := range r.Locals {
		if !contains(devs, l.Dev) {
			out.Locals = append(out.Locals, l)
		}
	}
	return out
}

// ReadRoutes reads them now: before a change. It asks each gateway for an answer, which takes up to 8 seconds with one
// that ignores pings.
func ReadRoutes(s system.System) (Routes, error) {
	w, err := readWorld(s)
	if err != nil {
		return Routes{}, err
	}
	var r Routes
	for _, d := range w.defaults {
		if !unplugged(s, d.Link) {
			d.Works = d.Gateway == ""
			if !d.Works {
				d.Works, d.Pings = waitGateway(s, d)
			}
		}
		r.Defaults = append(r.Defaults, d)
	}
	out, err := s.Query("ss", "-H", "-tanp")
	if err != nil {
		return Routes{}, err
	}
	for _, k := range w.connections(parseSS(out)) {
		if !containsLocal(r.Locals, k) {
			r.Locals = append(r.Locals, k)
		}
	}
	// Without a Wi-Fi radio there may be no country; then there is none to put back.
	r.Country, _ = Country(s)
	return r, nil
}

func containsLocal(list []Local, l Local) bool {
	for _, x := range list {
		if x == l {
			return true
		}
	}
	return false
}

// ---------------------------------------------------------------- kept across a restart of segapd

type keptRoutes struct {
	Uptime float64 `json:"uptime"` // when it was written
	Until  float64 `json:"until"`  // the guard's window, in uptime; 0: not open yet
	Routes Routes  `json:"routes"`
}

func uptime(s system.System) (float64, error) {
	v, err := readTrim(s, "/proc/uptime")
	if err != nil {
		return 0, err
	}
	f, _, _ := strings.Cut(v, " ")
	return strconv.ParseFloat(f, 64)
}

func saveKept(s system.System, k keptRoutes) error {
	data, err := json.Marshal(k)
	if err != nil {
		return err
	}
	return setFile(s, RoutesFile, string(data))
}

func loadKept(s system.System) (*keptRoutes, error) {
	data, err := s.ReadFile(RoutesFile)
	if system.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var k keptRoutes
	if json.Unmarshal(data, &k) != nil {
		return nil, nil // it only guards; reading them again is the better half
	}
	now, err := uptime(s)
	if err != nil {
		return nil, err
	}
	if now < k.Uptime || now-k.Uptime > routesMaxAge.Seconds() {
		return nil, nil
	}
	return &k, nil
}

// SaveRoutes keeps r for LoadRoutes, also across a restart of segapd (not of the device).
func SaveRoutes(s system.System, r Routes) error {
	now, err := uptime(s)
	if err != nil {
		return err
	}
	return saveKept(s, keptRoutes{Uptime: now, Routes: r})
}

// LoadRoutes returns the kept routes; ok is false when there are none, or only old ones.
func LoadRoutes(s system.System) (r Routes, ok bool, err error) {
	k, err := loadKept(s)
	if k == nil || err != nil {
		return Routes{}, false, err
	}
	return k.Routes, true, nil
}

// ForgetRoutes ends it: the change is good, or SegAP has stopped. (A guard's window does it by itself when it closes.)
func ForgetRoutes(s system.System) error { return s.Remove(RoutesFile) }

// RoutesBefore are the routes from before the change at hand: the kept ones while an earlier step, or segapd before a
// restart, has not finished (reading them now could take the damage for the normal state); else read now, and kept.
func RoutesBefore(s system.System) (Routes, error) {
	// Kept ones without anything in them are from before the device had a connection: they would guard nothing.
	if r, ok, err := LoadRoutes(s); (ok && !r.Empty()) || err != nil {
		return r, err
	}
	r, err := ReadRoutes(s)
	if err != nil {
		return Routes{}, err
	}
	return r, SaveRoutes(s, r)
}

// ---------------------------------------------------------------- the device now

type address struct {
	Local string `json:"local"`
	Valid uint32 `json:"valid_life_time"` // seconds; the highest number: forever
}

// world is what the guard compares: the interfaces with their addresses, and the default routes.
type world struct {
	links    []Link
	addrs    map[string][]address // by interface
	defaults []Default
}

func readWorld(s system.System) (*world, error) {
	w := &world{addrs: map[string][]address{}}
	var ifs []struct {
		Ifindex int
		Ifname  string
		Address string
		Addrs   []address `json:"addr_info"`
	}
	if err := queryJSON(s, &ifs, "ip", "-j", "addr", "show"); err != nil {
		return nil, err
	}
	for _, i := range ifs {
		if i.Ifname == "" || i.Ifname == "lo" || ownDev(i.Ifname) {
			continue
		}
		names, err := s.ListDir(sysNet + "/" + i.Ifname)
		if err != nil {
			return nil, err
		}
		l := Link{Dev: i.Ifname, Index: i.Ifindex, Kind: kind(s, i.Ifname, names)}
		if l.Kind != "tunnel" {
			l.MAC = strings.ToLower(i.Address)
		}
		w.links = append(w.links, l)
		w.addrs[l.Dev] = i.Addrs
	}
	for _, fam := range []string{"-4", "-6"} {
		type hop struct {
			Dev, Gateway string
			Via          struct{ Host string } // an IPv4 route by an IPv6 gateway
		}
		var routes []struct {
			hop
			Nexthops []hop
		}
		if err := queryJSON(s, &routes, "ip", "-j", fam, "route", "show", "table", "main", "default"); err != nil {
			return nil, err
		}
		for _, r := range routes {
			hops := r.Nexthops
			if len(hops) == 0 {
				hops = []hop{r.hop}
			}
			for _, h := range hops {
				d := Default{V6: fam == "-6", Gateway: h.Gateway}
				if d.Gateway == "" {
					d.Gateway = h.Via.Host
				}
				for _, l := range w.links {
					if l.Dev == h.Dev {
						d.Link = l
					}
				}
				// The same way with another metric is the same way.
				if d.Dev != "" && !w.hasDefault(d) {
					w.defaults = append(w.defaults, d)
				}
			}
		}
	}
	return w, nil
}

func (w *world) hasDefault(d Default) bool {
	for _, x := range w.defaults {
		if x.Index == d.Index && x.V6 == d.V6 && x.Gateway == d.Gateway {
			return true
		}
	}
	return false
}

// kind tells by what sysfs has for dev (names).
func kind(s system.System, dev string, names []string) string {
	switch {
	case contains(names, "phy80211") || contains(names, "wireless"):
		return "wifi"
	case contains(names, "device") || contains(names, "bridge") || contains(names, "bonding"):
		return "cable"
	}
	// A VLAN on a cable has none of these, but a MAC as its Ethernet type (1) says.
	if v, _ := readTrim(s, sysNet+"/"+dev+"/type"); v == "1" && !contains(names, "tun_flags") {
		return "cable"
	}
	return "tunnel"
}

// find is l now: by its index; plugged in again, by its MAC; a tunnel that was made again, by its name.
func (w *world) find(l Link) (Link, bool) {
	for _, x := range w.links {
		if x.Index == l.Index {
			return x, true
		}
	}
	for _, x := range w.links {
		if x.Kind == l.Kind && ((l.MAC != "" && x.MAC == l.MAC) || (l.MAC == "" && x.Dev == l.Dev)) {
			return x, true
		}
	}
	return Link{}, false
}

// unplugged: the cable is out. (An interface that was switched off has no answer to that question: it is not.)
func unplugged(s system.System, l Link) bool {
	if l.Kind != "cable" {
		return false
	}
	v, err := readTrim(s, sysNet+"/"+l.Dev+"/carrier")
	return err == nil && v == "0"
}

// waitGateway asks d's gateway until it answers or is known to be silent. One that can't be asked (no ping program)
// counts as working: then at least its route is guarded. pings: it answered a ping.
func waitGateway(s system.System, d Default) (works, pings bool) {
	answer := ""
	for i := 0; i < 8; i++ {
		switch answer, pings = askGateway(s, d); answer {
		case "yes":
			return true, pings
		case "no":
			if i >= 2 {
				return false, false
			}
		}
		sleep(200 * time.Millisecond)
	}
	return answer == "", false
}

// taken: the device's packets to the gateway d now go to one of SegAP's own networks (or to the device itself), because
// that network has the addresses of the device's own. The ping of askGateway wouldn't notice: it names the interface.
func taken(s system.System, d Default) bool {
	if a, err := netip.ParseAddr(d.Gateway); err != nil || !a.Is4() {
		return false // SegAP's networks have no IPv6
	}
	var routes []struct{ Dev string }
	if err := queryJSON(s, &routes, "ip", "-j", "-4", "route", "get", d.Gateway); err != nil {
		return false
	}
	return len(routes) > 0 && (ownDev(routes[0].Dev) || routes[0].Dev == "lo")
}

// lately: the kernel's word that a gateway answers is news for so many seconds.
const lately = 5

// askGateway sends one ping and nothing else. A gateway may ignore pings; the kernel had to ask for its MAC then, and
// knows whether that was answered. "yes", "no", "maybe" (the kernel is still asking) or "" (it can't be asked).
//
// The kernel says REACHABLE for up to 45 seconds after the last sign of life, and asks for the MAC only then. So of a
// gateway that has answered pings before (d.Pings), only a fresh sign counts, as from a connection over it. Without one the
// kernel is told to ask now, and the next look has the answer. A lost ping alone says little: on a device that has a cable
// and Wi-Fi to the same router, the answers for one of them may come in by the other. The question also corrects that.
//
// pings: this one was answered.
func askGateway(s system.System, d Default) (answer string, pings bool) {
	fam := "-4"
	if a, err := netip.ParseAddr(d.Gateway); err == nil && a.Is6() {
		fam = "-6" // also of an IPv4 route
	}
	_, err := s.Query("ping", fam, "-n", "-q", "-c", "1", "-W", "1", "-I", d.Dev, d.Gateway)
	if err == nil {
		return "yes", true
	}
	if !strings.Contains(err.Error(), "exit status") {
		return "", false
	}
	var neigh []struct {
		State     []string
		Confirmed int // seconds ago
	}
	if err := queryJSON(s, &neigh, "ip", "-j", "-s", fam, "neigh", "show", "to", d.Gateway, "dev", d.Dev); err != nil {
		return "", false
	}
	for _, n := range neigh {
		for _, st := range n.State {
			switch st {
			case "REACHABLE":
				if d.Pings && n.Confirmed > lately {
					// If that fails, the kernel asks in its own time.
					_ = s.Exec("ip", fam, "neigh", "change", d.Gateway, "dev", d.Dev, "nud", "probe")
					return "maybe", false
				}
				return "yes", false
			case "STALE", "DELAY", "PROBE", "INCOMPLETE":
				return "maybe", false
			}
		}
	}
	return "no", false
}

// ---------------------------------------------------------------- ss

type socket struct {
	state, host, zone string
	port              int
	program, pid      string
}

// parseSS reads the lines of `ss -H` with its process column. Addresses look like 192.0.2.1:22, 0.0.0.0%eth0:67,
// [2001:db8::1]:22, [fe80::1]%eth0:22, *:22.
func parseSS(out string) []socket {
	var list []socket
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) < 5 {
			continue
		}
		var k socket
		k.state = f[0]
		i := strings.LastIndex(f[3], ":")
		if i < 0 {
			continue
		}
		k.port, _ = strconv.Atoi(f[3][i+1:])
		k.host, k.zone, _ = strings.Cut(strings.NewReplacer("[", "", "]", "").Replace(f[3][:i]), "%")
		if a, err := netip.ParseAddr(k.host); err == nil {
			k.host = a.Unmap().String()
		}
		if _, users, ok := strings.Cut(line, `users:(("`); ok {
			k.program, users, _ = strings.Cut(users, `"`)
			_, pid, _ := strings.Cut(users, "pid=")
			k.pid, _, _ = strings.Cut(pid, ",")
		}
		list = append(list, k)
	}
	return list
}

// connections are the device's ends of what people control it over: SSH, whatever port it listens on, and SegAP's page.
func (w *world) connections(sockets []socket) []Local {
	gui := map[int]bool{platform.GuiPort: true}
	for _, k := range sockets {
		if k.state == "LISTEN" && k.program == "segapd" {
			gui[k.port] = true
		}
	}
	var out []Local
	for _, k := range sockets {
		if k.state != "ESTAB" {
			continue
		}
		what := ""
		switch {
		case strings.HasPrefix(k.program, "sshd") || k.program == "dropbear" || (k.program == "" && k.port == 22):
			what = "SSH"
		case k.program == "segapd" && gui[k.port]:
			what = "the web page"
		default:
			continue
		}
		for _, l := range w.links {
			if k.zone != "" && k.zone != l.Dev {
				continue
			}
			for _, a := range w.addrs[l.Dev] {
				// An address about to run out (IPv6 privacy) may go without anybody's fault.
				if a.Local == k.host && a.Valid >= 300 {
					out = append(out, Local{Link: l, Addr: k.host, What: what})
				}
			}
		}
	}
	return out
}

func (d Default) String() string {
	if d.Gateway == "" {
		return d.Dev
	}
	return fmt.Sprintf("%s (%s)", d.Gateway, d.Dev)
}
