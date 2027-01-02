package backend

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/apply"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/config"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

func TestMain(m *testing.M) {
	config.DeviceWord, config.DeviceUI = platform.DefaultWord, "SegAP's web page"
	os.Exit(m.Run())
}

// pi is a pretended Raspberry Pi: system.Fake for the files, and behind it as much of the kernel, systemd, NetworkManager,
// nft and hostapd (on a real unix socket) as the backend and the packages it joins ask for. The real apply.Controller runs
// on it. It can fail its n-th call, before or after the call had its effect, or end segapd there.
type pi struct {
	t   *testing.T
	mu  sync.Mutex
	f   *system.Fake
	dir string // hostapd's sockets
	c   *apply.Controller
	l   *Linux

	base   time.Time
	offset time.Duration
	booted time.Duration // the offset of the last boot
	boots  int
	logs   []string
	quiet  bool // the test is done with it: its log doesn't matter
	gui    int  // the web page's port

	devs   map[string]*netdev
	index  int
	routes []route // the main table
	tables map[string][]string
	rules  []string
	neigh  map[string]string // "br ip" -> mac
	radios []*radio
	reg    string
	lax    bool   // every channel of the radios may be used
	regMix string // the country the home router announces: then the kernel says 98

	nft     map[string]string // table -> what was loaded
	sets    map[string]string // client sets -> addresses
	chains  map[string]string // of table netdev sgap
	badNft  string            // every load fails so
	foreign string            // rules of others in `nft -j -t list ruleset`
	outside bool              // the ruleset was flushed by somebody else
	apart   bool              // ... and the rules that keep devices apart aren't all back yet

	units   map[string]*unit
	pids    int
	port67  string // a DHCP server of somebody else
	refuse  string // hostapd ends at once with this in its journal
	refused string // ... only on this access point
	stuck   bool   // no unit stops, no access point can be removed
	silent  map[string]bool
	told    map[string]bool // nmcli device set: managed
	noNM    bool
	netd    netd // systemd-networkd (networkd_test.go)
	watched int  // the monitor's pid

	calls   int
	queries map[string]int
	failAt  int
	after   bool // the failing call has its effect
	crash   bool // it is segapd's end instead
	hit     bool // this call is the one
	broke   string
	then    func()                 // happens at that call instead of a failure (p.mu held)
	deny    func(what string) bool // these calls fail, all of them
	reads   int                    // the same for looking at files
	readBad int
	misread string
}

type netdev struct {
	power                       string // the limit of its transmit power, as iw got it
	index                       int
	kind, mac, phy, bus, master string
	addrs                       []string
	up, carrier                 bool
	ssid                        string // of a client
	channel                     int
}

type route struct {
	dev, via string
	metric   int
}

type radio struct {
	platform.Radio
	plugged bool
	blocked bool // rfkill
}

type unit struct {
	active, invocation, words string
	pid                       int
	runs                      int
	hapd                      *hostapd
}

func newPi(t *testing.T, radios ...platform.Radio) *pi {
	t.Helper()
	dir, err := os.MkdirTemp("", "b")
	if err != nil {
		t.Fatal(err)
	}
	p := &pi{t: t, f: system.NewFake(), dir: dir, base: time.Date(2027, 1, 2, 3, 0, 0, 0, time.UTC), offset: 1000 * time.Second,
		devs: map[string]*netdev{}, tables: map[string][]string{}, neigh: map[string]string{}, reg: "00",
		units: map[string]*unit{}, silent: map[string]bool{}, told: map[string]bool{}, queries: map[string]int{}, pids: 5000}
	p.boot()
	for path, v := range map[string]string{
		"/proc/sys/net/ipv4/ip_forward": "0", "/proc/sys/net/ipv4/conf/all/accept_redirects": "1", "/proc/sys/net/ipv4/conf/all/rp_filter": "0",
		"/proc/sys/net/ipv4/conf/default/forwarding": "0", "/proc/sys/net/ipv4/conf/default/rp_filter": "0",
		"/etc/ssh/sshd_config":        "Port 22\n#Port 2222\n",
		"/lib/firmware/regulatory.db": string(regdb()),
	} {
		p.f.Files[path] = []byte(v)
	}
	p.addDev("lo", &netdev{kind: "loopback", mac: "00:00:00:00:00:00", carrier: true, up: true})
	p.addDev("eth0", &netdev{kind: "eth", mac: "02:00:00:00:00:e0", bus: "platform", up: true, carrier: true, addrs: []string{"10.20.0.50/24"}})
	p.routes = []route{{"eth0", "10.20.0.1", 100}}
	for _, r := range radios {
		p.radios = append(p.radios, &radio{Radio: r})
		p.plug(r.PermMAC, r.Netdev)
	}
	t.Cleanup(func() {
		if p.l != nil {
			p.l.APs.Close()
		}
		for _, u := range p.units {
			if u.hapd != nil {
				u.hapd.kill()
			}
		}
		_ = os.RemoveAll(dir)
		if t.Failed() && !p.quiet {
			t.Log("log:\n" + strings.Join(p.logs, "\n"))
		}
		if s := strings.Join(p.logs, "\n"); strings.Contains(s, "password-") {
			t.Error("a password is in the log")
		}
	})
	return p
}

const (
	macDual    = "02:00:00:00:00:11"
	macTwo     = "02:00:00:00:00:12"
	macBuiltIn = "02:00:00:00:00:01"
)

func dual() platform.Radio {
	return platform.Radio{Netdev: "wlan1", Phy: "phy1", Driver: "rtw88_8822cu", PermMAC: macDual, Bus: "usb", ApVlan: true,
		Bands: map[string][]int{"2g": {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11}, "5g": {36, 40, 44, 48, 149, 153, 157, 161}}}
}

func only2g() platform.Radio {
	return platform.Radio{Netdev: "wlan2", Phy: "phy2", Driver: "rt2800usb", PermMAC: macTwo, Bus: "usb", ApVlan: true,
		Bands: map[string][]int{"2g": {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11}}}
}

func builtIn(ssid string) platform.Radio {
	return platform.Radio{Netdev: "wlan0", Phy: "phy0", Driver: "brcmfmac", PermMAC: macBuiltIn, Bus: "sdio", InUse: ssid,
		Bands: map[string][]int{"2g": {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11}}}
}

// regdb is a small list of the countries' channels (format 20): US has 5.8 GHz, DE doesn't.
func regdb() []byte {
	be := binary.BigEndian
	d := append([]byte("RGDB"), 0, 0, 0, 20)
	list := []struct {
		cc    string
		rules [][4]uint32 // from, to, width, flags
	}{
		{"DE", [][4]uint32{{2400, 2483, 40, 0}, {5150, 5250, 80, 16}}},
		{"US", [][4]uint32{{2400, 2472, 40, 0}, {5150, 5250, 80, 16}, {5730, 5850, 80, 0}}},
	}
	d = append(d, make([]byte, 4*(len(list)+1))...)
	for i, c := range list {
		var ptrs []byte
		for _, r := range c.rules {
			ptrs = be.AppendUint16(ptrs, uint16(len(d)/4))
			d = append(d, 16, byte(r[3]), 0x0b, 0xb8)
			for _, v := range r[:3] {
				d = be.AppendUint32(d, v*1000)
			}
		}
		copy(d[8+4*i:], c.cc)
		be.PutUint16(d[8+4*i+2:], uint16(len(d)/4))
		d = append(d, 3, byte(len(c.rules)), 1, 0)
		d = append(d, ptrs...)
		for len(d)%4 != 0 {
			d = append(d, 0)
		}
	}
	return d
}

func (p *pi) regText() string {
	cc := p.reg
	if p.regMix != "" {
		cc = "98"
	}
	out := "global\ncountry " + cc + ": DFS-UNSET\n"
	if p.lax {
		return out + "\t(2400 - 2484 @ 40), (N/A, 30), (N/A)\n\t(5150 - 5250 @ 80), (N/A, 30), (N/A), AUTO-BW\n\t(5730 - 5850 @ 80), (N/A, 30), (N/A)\n"
	}
	out += "\t(2400 - 2472 @ 40), (N/A, 30), (N/A)\n"
	switch cc {
	case "00":
		out += "\t(5170 - 5250 @ 80), (6, 20), (N/A), AUTO-BW, PASSIVE-SCAN\n"
	case "98":
		out += "\t(5150 - 5250 @ 20), (N/A, 23), (N/A)\n"
	case "US":
		out += "\t(5150 - 5250 @ 80), (N/A, 30), (N/A), AUTO-BW\n\t(5730 - 5850 @ 80), (N/A, 30), (N/A)\n"
	default:
		out += "\t(5150 - 5250 @ 80), (N/A, 30), (N/A), AUTO-BW\n"
	}
	return out + "\n"
}

// may: an access point may start on the channel now.
func (p *pi) may(ch int) bool {
	switch {
	case ch <= 14 || p.lax:
		return true
	case p.reg == "00" && p.regMix == "":
		return false
	case ch > 48:
		return p.reg == "US" && p.regMix == ""
	}
	return true
}

// ---------------------------------------------------------------- time and segapd

func (p *pi) now() time.Time {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.base.Add(p.offset)
}

func (p *pi) sleep(d time.Duration) {
	p.mu.Lock()
	p.offset += d
	p.mu.Unlock()
	time.Sleep(200 * time.Microsecond)
}

func (p *pi) boot() {
	p.boots++
	p.booted = p.offset - 100*time.Second
	p.f.Files["/proc/sys/kernel/random/boot_id"] = []byte(fmt.Sprintf("boot-%d\n", p.boots))
}

// daemon is a new segapd.
func (p *pi) daemon() *pi {
	if p.l != nil {
		p.l.APs.Close()
	}
	logf := func(f string, a ...any) {
		p.mu.Lock()
		defer p.mu.Unlock()
		p.logs = append(p.logs, fmt.Sprintf(f, a...))
	}
	o := Options(p, p.gui, logf)
	p.l = o.Backend.(*Linux)
	p.l.Now, p.l.Sleep = p.now, p.sleep
	p.l.APs.Now, p.l.APs.Sleep, p.l.APs.CtrlDir, p.l.APs.RunDir = p.now, p.sleep, p.dir, p.dir
	p.c = apply.NewControllerWith(p, Paths(), o, logf)
	return p
}

// run lets seconds pass, with a tick in each.
func (p *pi) run(seconds int) {
	for range seconds {
		p.sleep(time.Second)
		p.c.Tick()
	}
}

// powerCut: the kernel's state and /run are gone.
func (p *pi) powerCut() {
	p.mu.Lock()
	for _, u := range p.units {
		if u.hapd != nil {
			u.hapd.kill()
		}
	}
	p.units, p.nft, p.sets, p.chains, p.neigh, p.rules, p.watched = map[string]*unit{}, nil, nil, nil, map[string]string{}, nil, 0
	p.tables, p.reg = map[string][]string{}, "00"
	for f := range p.f.Files {
		if strings.HasPrefix(f, "/run/") || strings.HasPrefix(f, p.dir) {
			delete(p.f.Files, f)
		}
	}
	for n := range p.devs {
		if ownDev(n) {
			p.delDev(n)
		}
	}
	if p.netd.running {
		p.netd.boot(p)
	}
	p.setForward("0")
	p.offset += time.Minute
	p.boot()
	p.mu.Unlock()
	p.daemon()
}

// ---------------------------------------------------------------- devices (p.mu held, but in newPi)

const netDir, conf4, conf6 = "/sys/class/net/", "/proc/sys/net/ipv4/conf/", "/proc/sys/net/ipv6/conf/"

func (p *pi) addDev(n string, d *netdev) {
	p.index++
	d.index = p.index
	p.devs[n] = d
	set := func(path, v string) { p.f.Files[path] = []byte(v) }
	set(netDir+n+"/ifindex", fmt.Sprintln(d.index))
	set(netDir+n+"/address", d.mac+"\n")
	set(netDir+n+"/type", "1\n")
	set(netDir+n+"/carrier", bit(d.carrier)+"\n")
	set(conf4+n+"/forwarding", string(p.f.Files[conf4+"default/forwarding"]))
	set(conf4+n+"/rp_filter", "0")
	set(conf4+n+"/arp_ignore", "0")
	set(conf4+n+"/send_redirects", "1")
	set(conf4+n+"/proxy_arp_pvlan", "0")
	set(conf6+n+"/disable_ipv6", "0")
	switch d.kind {
	case "eth":
		set(netDir+n+"/device/uevent", "")
	case "bridge":
		set(netDir+n+"/bridge/stp_state", "0")
	case "managed", "AP", "AP/VLAN":
		set(netDir+n+"/uevent", "DEVTYPE=wlan\nINTERFACE="+n+"\n")
		set(netDir+n+"/phy80211/name", d.phy+"\n")
		set(netDir+n+"/statistics/rx_packets", "0\n")
		state := "down\n"
		if d.ssid != "" {
			state = "up\n"
		}
		set(netDir+n+"/operstate", state)
		for _, r := range p.radios {
			if r.Phy == d.phy {
				set(netDir+n+"/phy80211/macaddress", r.PermMAC+"\n")
			}
		}
	}
}

func bit(v bool) string {
	if v {
		return "1"
	}
	return "0"
}

func (p *pi) delDev(n string) {
	delete(p.devs, n)
	for f := range p.f.Files {
		for _, d := range []string{netDir, conf4, conf6} {
			if strings.HasPrefix(f, d+n+"/") {
				delete(p.f.Files, f)
			}
		}
	}
	delete(p.f.Links, netDir+n+"/master")
	for _, d := range p.devs {
		if d.master == n {
			d.master = ""
		}
	}
	p.members()
	for k := range p.neigh {
		if strings.HasPrefix(k, n+" ") {
			delete(p.neigh, k)
		}
	}
	p.routes = slices.DeleteFunc(p.routes, func(r route) bool { return r.dev == n })
	for t, list := range p.tables {
		p.tables[t] = slices.DeleteFunc(list, func(r string) bool { return strings.HasSuffix(r, "dev "+n) })
	}
}

// members keeps /sys in step with the bridges' ports.
func (p *pi) members() {
	for n, d := range p.devs {
		if d.kind == "bridge" {
			delete(p.f.Dirs, netDir+n+"/brif")
		}
		delete(p.f.Links, netDir+n+"/master")
	}
	for _, n := range slices.Sorted(maps.Keys(p.devs)) {
		m := p.devs[n].master
		if m == "" {
			for _, f := range []string{"hairpin_mode", "isolated"} {
				delete(p.f.Files, netDir+n+"/brport/"+f)
			}
			continue
		}
		p.f.Links[netDir+n+"/master"] = "../" + m
		p.f.Dirs[netDir+m+"/brif"] = append(p.f.Dirs[netDir+m+"/brif"], n)
		for _, f := range []string{"hairpin_mode", "isolated"} {
			if p.f.Files[netDir+n+"/brport/"+f] == nil {
				p.f.Files[netDir+n+"/brport/"+f] = []byte("0")
			}
		}
	}
}

// plug plugs the adapter with mac in, or loads the built-in chip's driver.
func (p *pi) plug(mac, name string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, r := range p.radios {
		if r.PermMAC != mac {
			continue
		}
		r.plugged, r.Netdev = true, name
		dir := "/sys/class/ieee80211/" + r.Phy
		p.f.Files[dir+"/macaddress"] = []byte(mac + "\n")
		p.f.Links[dir] = "../../devices/platform/soc/3f980000.usb/usb1/1-1/1-1:1.0/ieee80211/" + r.Phy
		if r.Bus != "usb" {
			p.f.Links[dir] = "../../devices/platform/soc/3f300000.mmcnr/mmc_host/mmc1/ieee80211/" + r.Phy
		}
		p.f.Links[dir+"/device/subsystem"] = "../../bus/" + r.Bus
		p.f.Links[dir+"/device/driver"] = "../../bus/" + r.Bus + "/drivers/" + r.Driver
		sw := "/sys/class/rfkill/rfkill" + r.Phy[3:]
		p.f.Files[sw+"/type"], p.f.Files[sw+"/name"], p.f.Files[sw+"/soft"] = []byte("wlan\n"), []byte(r.Phy+"\n"), []byte(bit(r.blocked)+"\n")
		d := &netdev{kind: "managed", mac: mac, phy: r.Phy, bus: r.Bus, up: true}
		if r.InUse != "" {
			d.ssid, d.channel, d.carrier, d.addrs = r.InUse, 6, true, []string{"192.168.1.50/24"}
			p.routes = append(p.routes, route{name, "192.168.1.1", 600})
		}
		p.addDev(name, d)
	}
}

func (p *pi) unplug(mac string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, r := range p.radios {
		if r.PermMAC != mac {
			continue
		}
		r.plugged = false
		for _, prefix := range []string{"/sys/class/ieee80211/" + r.Phy + "/", "/sys/class/rfkill/rfkill" + r.Phy[3:] + "/"} {
			for f := range p.f.Files {
				if strings.HasPrefix(f, prefix) {
					delete(p.f.Files, f)
				}
			}
		}
		for n, d := range p.devs {
			if d.phy == r.Phy {
				p.delDev(n)
			}
		}
	}
}

// uplink gives an interface an address and a default route, or takes them ("").
func (p *pi) uplink(dev, addr, via string, metric int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.routes = slices.DeleteFunc(p.routes, func(r route) bool { return r.dev == dev })
	if p.devs[dev] == nil {
		p.addDev(dev, &netdev{kind: "eth", mac: "02:00:00:00:00:e1", bus: "usb", up: true, carrier: true})
	}
	p.devs[dev].addrs = nil
	if addr != "" {
		p.devs[dev].addrs = []string{addr}
		p.routes = append(p.routes, route{dev, via, metric})
	}
}

const boardSerial = "0200000000AA"

// board plugs a HaLow board in, which is an uplink of the device's own.
func (p *pi) board() {
	p.uplink("eth2", "192.168.50.7/24", "192.168.50.1", 90)
	p.mu.Lock()
	defer p.mu.Unlock()
	for f, v := range map[string]string{"idVendor": "303a", "idProduct": "4071", "serial": boardSerial, "1-1.4:1.2/net/eth2/ifindex": "9", "1-1.4:1.2/net/eth2/address": "02:00:00:00:00:e1"} {
		p.f.Files["/sys/bus/usb/devices/1-1.4/"+f] = []byte(v + "\n")
	}
}

func (p *pi) setForward(v string) {
	if string(p.f.Files["/proc/sys/net/ipv4/ip_forward"]) == v {
		return
	}
	p.f.Files["/proc/sys/net/ipv4/ip_forward"] = []byte(v)
	p.f.Files[conf4+"all/accept_redirects"] = []byte(map[string]string{"0": "1", "1": "0"}[v])
	for f := range p.f.Files {
		if strings.HasPrefix(f, conf4) && strings.HasSuffix(f, "/forwarding") {
			p.f.Files[f] = []byte(v)
		}
	}
}

// ---------------------------------------------------------------- failing

var (
	errInjected = errors.New("injected failure: exit status 99")
	errCrash    = errors.New("segapd ends here")
)

func (p *pi) arm(n int, after bool) {
	p.calls, p.failAt, p.after, p.broke, p.crash = 0, n, after, "", false
}

// step counts a call that changes something or asks a program. It returns with p.mu held.
func (p *pi) step(what string) (skip bool, err error) {
	p.mu.Lock()
	p.calls++
	if p.deny != nil && p.deny(what) {
		return true, errInjected
	}
	if p.failAt == 0 || p.calls != p.failAt {
		return false, nil
	}
	if p.then != nil {
		p.broke = what
		p.then()
		return false, nil
	}
	p.broke, p.hit = what, true
	return !p.after, errInjected
}

// done is the end of a call: p.mu is given back.
func (p *pi) done(err error) error {
	p.check()
	crash := p.hit && p.crash
	p.hit = false
	p.mu.Unlock()
	if crash {
		panic(errCrash)
	}
	return err
}

// check is what must hold after every single call: no access point without the firewall, and none whose devices should
// be kept apart without the rules for it. Nor does the device route between its other networks.
func (p *pi) check() {
	p.netd.check(p)
	if p.outside {
		return
	}
	var open []string
	for n, u := range p.units {
		if u.hapd == nil || p.devs[u.hapd.ifname] == nil {
			continue
		}
		if p.nft["inet sgfw"] == "" {
			p.t.Errorf("%s runs without the firewall (after %q)", n, p.broke)
		}
		for dev := range p.devs {
			if strings.HasPrefix(dev, u.hapd.ifname+"-v") && string(p.f.Files[netDir+dev+"/brport/isolated"]) == "1" && p.chains[dev] == "" && p.wantsApart(dev) {
				open = append(open, dev)
			}
		}
	}
	if p.apart = p.apart && len(open) > 0; len(open) > 0 && !p.apart {
		p.t.Errorf("%v don't keep their devices apart (after %q)", open, p.broke)
	}
	if p.f.Files["/etc/sysctl.d/99-routing.conf"] == nil && string(p.f.Files["/proc/sys/net/ipv4/ip_forward"]) == "1" && p.nft["inet sgfw"] == "" {
		p.t.Errorf("the device routes between its own networks (after %q)", p.broke)
	}
}

func (p *pi) wantsApart(port string) bool {
	var list []struct {
		Name      string
		DropLocal bool
	}
	_ = json.Unmarshal(p.f.Files["/run/segap/ports.json"], &list)
	for _, x := range list {
		if x.Name == port {
			return x.DropLocal
		}
	}
	return false
}

// ---------------------------------------------------------------- system.System

func (p *pi) ReadFile(path string) ([]byte, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.badRead(path) {
		return nil, errInjected
	}
	switch path {
	case "/proc/uptime":
		return []byte(fmt.Sprintf("%.2f 1.00\n", (p.offset - p.booted).Seconds())), nil
	case "/proc/net/route":
		out := "Iface\tDestination\tGateway\n"
		for _, r := range p.routes {
			out += fmt.Sprintf("%s\t00000000\t%s\t0003\t0\t0\t%d\t00000000\n", r.dev, r.via, r.metric)
		}
		return []byte(out), nil
	case "/proc/net/fib_trie":
		out := ""
		for _, n := range slices.Sorted(maps.Keys(p.devs)) {
			out += strings.Join(p.devs[n].addrs, " ") + "\n"
		}
		return []byte(out), nil
	}
	return p.f.ReadFile(path)
}

// badRead counts the looks at files, and fails one.
func (p *pi) badRead(path string) bool {
	if path == "/proc/uptime" || strings.HasSuffix(path, "/boot_id") {
		return false // these don't fail
	}
	p.reads++
	if p.readBad == 0 || p.reads != p.readBad {
		return false
	}
	p.misread = path
	return true
}

func (p *pi) ListDir(path string) ([]string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.badRead(path) {
		return nil, errInjected
	}
	return p.f.ListDir(path)
}

func (p *pi) Readlink(path string) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.f.Readlink(path)
}

// The engine's way for a router: package wifi's chains are enough here.
func (p *pi) TcDrop(dev string) (bool, error) {
	p.t.Errorf("the engine looks for a filter of its own on %s", dev)
	return false, nil
}

func (p *pi) SetTcDrop(dev string, _ bool) error {
	p.t.Errorf("a second filter on %s", dev)
	return nil
}

func (p *pi) MkdirAll(string) error { return nil }

func (p *pi) WriteFile(path string, data []byte) error {
	skip, err := p.step("write " + path)
	if skip {
		return p.done(err)
	}
	if strings.HasPrefix(path, "/proc/") || strings.HasPrefix(path, "/sys/") {
		if _, e := p.f.ReadFile(path); e != nil {
			return p.done(e)
		}
	}
	if path == "/proc/sys/net/ipv4/ip_forward" {
		p.f.Calls = append(p.f.Calls, "echo "+string(data)+" > "+path)
		p.setForward(strings.TrimSpace(string(data)))
		return p.done(err)
	}
	if e := p.f.WriteFile(path, data); e != nil {
		return p.done(e)
	}
	return p.done(err)
}

func (p *pi) Remove(path string) error {
	skip, err := p.step("remove " + path)
	if !skip {
		_ = p.f.Remove(path)
	}
	return p.done(err)
}

func (p *pi) Spawn(argv ...string) (int, error) {
	skip, err := p.step("spawn " + strings.Join(argv, " "))
	if skip {
		return 0, p.done(err)
	}
	p.f.Calls = append(p.f.Calls, system.ShellLine(argv)+" &")
	if argv[0] != "sh" || argv[2] != nftScript {
		p.t.Errorf("unknown program: %v", argv)
	}
	p.pids++
	p.watched = p.pids
	p.f.Files["/proc/"+strconv.Itoa(p.pids)+"/cmdline"] = []byte("sh\x00-c\x00" + nftScript)
	p.f.Files[nftPidFile] = []byte(fmt.Sprintln(p.pids))
	return p.pids, p.done(err)
}

func (p *pi) SpawnLow(argv ...string) (int, error) { return p.Spawn(argv...) }

func (p *pi) Exec(argv ...string) error { return p.command("", argv) }

func (p *pi) ExecInput(in string, argv ...string) error { return p.command(in, argv) }

func (p *pi) command(in string, argv []string) error {
	line := strings.Join(argv, " ")
	skip, err := p.step("exec " + line)
	call := system.ShellLine(argv)
	if in != "" {
		call += " <<'EOF'\n" + in + "EOF"
	}
	p.f.Calls = append(p.f.Calls, call)
	if skip {
		return p.done(err)
	}
	if e := p.effect(in, argv, line); e != nil {
		return p.done(fmt.Errorf("%s: exit status 1: %w", line, e))
	}
	return p.done(err)
}

func (p *pi) effect(in string, argv []string, line string) error {
	switch argv[0] {
	case "ip":
		return p.ip(in, argv, line)
	case "nft":
		if line == "nft delete table inet segap" {
			if p.nft["inet segap"] == "" {
				return errors.New("Error: No such file or directory")
			}
			delete(p.nft, "inet segap")
			p.event()
			return nil
		}
		if argv[2] != "-" {
			in = string(p.f.Files[argv[2]])
		}
		return p.load(in)
	case "iw":
		return p.iw(argv, line)
	case "systemctl":
		return p.systemctl(argv, line)
	case "nmcli":
		switch {
		case p.noNM:
			return errors.New("exit status 8: Error: NetworkManager is not running.")
		case line == "nmcli general reload conf":
			p.letGo()
		case strings.HasPrefix(line, "nmcli device set "):
			p.told[argv[3]] = argv[5] == "yes"
			p.letGo()
		default:
			p.t.Errorf("unknown command: %s", line)
		}
	case "conntrack":
		return errors.New("conntrack v1.4.8 (conntrack-tools): 0 flow entries have been deleted.")
	case "networkctl", "chmod":
		return p.netd.command(p, line)
	case "udevadm":
		if d := p.devs["eth2"]; d != nil && !p.managed("eth2") && !p.netd.running { // the board
			d.addrs = nil
			p.routes = slices.DeleteFunc(p.routes, func(r route) bool { return r.dev == "eth2" })
		}
	case "rm", "mkdir":
	case "kill":
		if argv[3] != "-"+strconv.Itoa(p.watched) {
			p.t.Errorf("%s: that is not segapd's", line)
		}
		delete(p.f.Files, "/proc/"+strconv.Itoa(p.watched)+"/cmdline")
		p.watched = 0
	default:
		p.t.Errorf("unknown command: %s", line)
	}
	return nil
}

func (p *pi) ip(in string, argv []string, line string) error {
	noDev := errors.New("Cannot find device")
	switch {
	case line == "ip -4 -batch -":
		for _, l := range strings.Split(strings.TrimSpace(in), "\n") {
			f := strings.Fields(l)
			if p.devs[f[len(f)-1]] == nil {
				return noDev
			}
			key := f[len(f)-1] + " " + f[2]
			if f[1] == "del" {
				if p.neigh[key] == "" {
					return errors.New("No such file or directory")
				}
				delete(p.neigh, key)
			} else {
				p.neigh[key] = f[4]
			}
		}
	case strings.HasPrefix(line, "ip link add name "):
		if p.devs[argv[4]] != nil {
			return errors.New("File exists")
		}
		p.addDev(argv[4], &netdev{kind: argv[len(argv)-1], mac: argv[6]})
	case strings.HasPrefix(line, "ip link del "):
		if p.devs[argv[3]] == nil {
			return noDev
		}
		p.delDev(argv[3])
	case strings.HasPrefix(line, "ip link set dev "):
		d := p.devs[argv[4]]
		if d == nil {
			return noDev
		}
		switch argv[5] {
		case "up":
			d.up = true
		case "down":
			d.up = false
		case "address":
			d.mac = argv[6]
			p.f.Files[netDir+argv[4]+"/address"] = []byte(d.mac)
		case "master":
			if p.devs[argv[6]] == nil {
				return errors.New("Device does not exist")
			}
			d.master = argv[6]
			p.members()
		case "nomaster":
			d.master = ""
			p.members()
		default:
			p.t.Errorf("unknown command: %s", line)
		}
	case strings.HasPrefix(line, "ip addr ") || strings.HasPrefix(line, "ip -4 addr flush dev "):
		d := p.devs[argv[len(argv)-1]]
		if d == nil {
			return noDev
		}
		switch {
		case argv[1] == "-4":
			d.addrs = nil
		case argv[2] == "replace":
			if !slices.Contains(d.addrs, argv[3]) {
				d.addrs = append(d.addrs, argv[3])
			}
		case argv[2] == "del":
			if !slices.Contains(d.addrs, argv[3]) {
				return errors.New("Cannot assign requested address")
			}
			d.addrs = slices.DeleteFunc(d.addrs, func(a string) bool { return a == argv[3] })
		}
	case strings.HasPrefix(line, "ip rule "):
		r := strings.Join(argv[3:], " ")
		i := slices.Index(p.rules, r)
		if argv[2] == "add" {
			if i >= 0 {
				return errors.New("File exists")
			}
			p.rules = append(p.rules, r)
			return nil
		}
		if i < 0 {
			return errors.New("No such file or directory")
		}
		p.rules = slices.Delete(p.rules, i, i+1)
	case strings.HasPrefix(line, "ip route replace "):
		t := argv[len(argv)-1]
		p.tables[t] = []string{strings.Join(argv[3:len(argv)-2], " ")}
	case strings.HasPrefix(line, "ip route flush table "):
		delete(p.tables, argv[4])
	default:
		p.t.Errorf("unknown command: %s", line)
	}
	return nil
}

// event: the ruleset changed.
func (p *pi) event() {
	if p.watched != 0 {
		p.f.Files[nftChanged] = []byte("\n")
	}
}

// load is one nft transaction.
func (p *pi) load(text string) error {
	if p.badNft != "" {
		return errors.New(p.badNft)
	}
	missing := errors.New("Error: Could not process rule: No such file or directory")
	next, sets, chains := maps.Clone(p.nft), maps.Clone(p.sets), maps.Clone(p.chains)
	if next == nil {
		next, sets = map[string]string{}, map[string]string{}
	}
	in, body := "", ""
	for _, l := range strings.Split(text, "\n") {
		f := strings.Fields(l)
		switch {
		case in != "":
			if body += l + "\n"; l == "}" {
				next[in], in = body, ""
			}
		case len(f) == 0 || strings.HasPrefix(l, "#"):
		case f[0] == "table" && f[len(f)-1] == "{":
			if in, body = f[1]+" "+f[2], ""; next[in] == "loaded" {
				continue
			} else if next[in] != "" {
				p.t.Errorf("%s is loaded on top of itself", in)
			}
		case f[0] == "table" || strings.HasPrefix(l, "add table "):
			n := f[len(f)-2] + " " + f[len(f)-1]
			if next[n] == "" {
				next[n] = "loaded"
			}
			if n == "netdev sgap" && chains == nil {
				chains = map[string]string{}
			}
		case strings.HasPrefix(l, "delete table "):
			if next[f[2]+" "+f[3]] == "" {
				return missing
			}
			delete(next, f[2]+" "+f[3])
			if f[3] == "sgfw" {
				sets = map[string]string{}
			}
			if f[3] == "sgap" {
				chains = nil
			}
		case strings.HasPrefix(l, "destroy chain netdev sgap "):
			delete(chains, f[4])
		case strings.HasPrefix(l, "add chain netdev sgap "):
			chains[f[4]] = "empty"
		case strings.HasPrefix(l, "add rule netdev sgap "):
			chains[f[4]] = strings.Join(f[5:], " ")
		case strings.HasPrefix(l, "flush set "), strings.HasPrefix(l, "add element "):
			t := next[f[2]+" "+f[3]]
			if !strings.Contains(t, "set "+f[4]+" {") {
				return missing
			}
			if f[0] == "flush" {
				delete(sets, f[4])
				continue
			}
			_, v, _ := strings.Cut(l, "{ ")
			sets[f[4]] = strings.TrimSpace(strings.TrimSuffix(sets[f[4]]+" "+v, " }"))
		default:
			p.t.Errorf("nft: %q", l)
		}
	}
	if in != "" {
		p.t.Errorf("table %s doesn't end", in)
	}
	p.nft, p.sets, p.chains = next, sets, chains
	p.outside = p.outside && next["inet sgfw"] == ""
	p.event()
	return nil
}

// flush is `nft flush ruleset` by somebody else.
func (p *pi) flush() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.empty()
}

// empty is flush with p.mu held.
func (p *pi) empty() {
	p.nft, p.sets, p.chains, p.outside, p.apart = nil, nil, nil, true, true
	p.event()
}

func (p *pi) iw(argv []string, line string) error {
	switch {
	case strings.HasPrefix(line, "iw reg set "):
		p.reg = argv[3]
	case strings.HasPrefix(line, "iw phy "):
		if !slices.ContainsFunc(p.radios, func(r *radio) bool { return r.Phy == argv[2] && r.plugged }) {
			return errors.New("command failed: No such device (-19)")
		}
		if argv[3] == "set" { // the power of the whole radio
			for _, d := range p.devs {
				if d.phy == argv[2] {
					d.power = argv[len(argv)-1]
				}
			}
			return nil
		}
		if p.devs[argv[5]] != nil {
			return errors.New("command failed: Too many open files in system (-23)")
		}
		p.addDev(argv[5], &netdev{kind: "AP", mac: argv[9], phy: argv[2]})
	case strings.HasPrefix(line, "iw dev ") && argv[3] == "del" && p.stuck:
		return errors.New("command failed: Device or resource busy (-16)")
	case strings.HasPrefix(line, "iw dev ") && argv[3] == "del":
		if p.devs[argv[2]] == nil {
			return errors.New("command failed: No such device (-19)")
		}
		p.delDev(argv[2])
	case strings.HasPrefix(line, "iw dev ") && strings.Contains(line, " set txpower "):
		if d := p.devs[argv[2]]; d != nil {
			d.power = argv[len(argv)-1] // mBm, or auto
		}
	case strings.HasPrefix(line, "iw dev ") && argv[3] == "set":
	default:
		p.t.Errorf("unknown command: %s", line)
	}
	return nil
}

// letGo: NetworkManager ends the connection of a radio it no longer has.
func (p *pi) letGo() {
	for _, r := range p.radios {
		d := p.devs[r.Netdev]
		if d == nil || !r.plugged {
			continue
		}
		if p.managed(r.Netdev) {
			if r.InUse != "" && d.ssid == "" { // and makes it again
				d.ssid, d.channel, d.addrs, d.carrier = r.InUse, 6, []string{"192.168.1.50/24"}, true
				p.routes = append(p.routes, route{r.Netdev, "192.168.1.1", 600})
				p.f.Files[netDir+r.Netdev+"/operstate"] = []byte("up\n")
			}
			continue
		}
		d.ssid, d.channel, d.addrs, d.carrier = "", 0, nil, false
		p.routes = slices.DeleteFunc(p.routes, func(x route) bool { return x.dev == r.Netdev })
		p.f.Files[netDir+r.Netdev+"/operstate"] = []byte("down\n")
	}
}

func (p *pi) managed(dev string) bool {
	if p.noNM {
		return false
	}
	if v, ok := p.told[dev]; ok {
		return v
	}
	if ownDev(dev) {
		return false
	}
	if dev == "eth2" && strings.Contains(string(p.f.Files["/etc/udev/rules.d/90-segap-boards.rules"]), boardSerial) {
		return false
	}
	mac := strings.TrimSpace(string(p.f.Files[netDir+dev+"/phy80211/macaddress"]))
	return mac == "" || !strings.Contains(string(p.f.Files["/etc/NetworkManager/conf.d/90-segap-radio.conf"]), "mac:"+mac)
}

// ---------------------------------------------------------------- systemd

func (p *pi) unit(n string) *unit {
	if p.units[n] == nil {
		p.units[n] = &unit{active: "inactive"}
	}
	return p.units[n]
}

func (p *pi) end(u *unit, state string) {
	if u.hapd != nil {
		u.hapd.kill()
		u.hapd = nil
	}
	if u.pid != 0 {
		delete(p.f.Files, fmt.Sprintf("/proc/%d/comm", u.pid))
	}
	u.active, u.pid = state, 0
}

func (p *pi) systemctl(argv []string, line string) error {
	n := argv[len(argv)-1]
	if n == "systemd-networkd.service" {
		return p.netd.command(p, line)
	}
	u := p.unit(n)
	switch argv[1] {
	case "reset-failed":
	case "stop", "kill":
		if !p.stuck {
			p.end(u, "inactive")
		}
	case "start", "restart":
		p.end(u, "inactive")
		u.runs++
		p.pids++
		u.pid, u.active, u.words, u.invocation = p.pids, "active", "", fmt.Sprintf("run%d", p.pids)
		p.f.Files[fmt.Sprintf("/proc/%d/comm", u.pid)] = []byte("hostapd\n")
		switch {
		case strings.HasPrefix(n, "segap-dnsmasq@"):
			p.f.Files[fmt.Sprintf("/proc/%d/comm", u.pid)] = []byte("dnsmasq\n")
			which := n[len("segap-dnsmasq@"):strings.Index(n, ".")]
			if which == "dhcp" && p.port67 != "" {
				p.end(u, "failed")
				u.words = "dnsmasq: failed to bind DHCP server socket: Address already in use\n"
				return nil
			}
			text := string(p.f.Files["/run/segap/dnsmasq-"+which+".conf"])
			_, pid, _ := strings.Cut(text, "pid-file=")
			pid, _, _ = strings.Cut(pid, "\n")
			p.f.Files[pid] = []byte(fmt.Sprintln(u.pid))
		case strings.HasPrefix(n, "segap-hostapd@"):
			band := n[len("segap-hostapd@"):strings.Index(n, ".")]
			switch {
			case p.nft["inet sgfw"] == "" || p.nft["inet segap"] == "":
				p.end(u, "failed")
				u.words = "refused: SegAP's firewall (nft table inet sgfw) isn't loaded, so its networks would not be separated\n"
			case p.refuse != "" && (p.refused == "" || p.refused == "segap-"+band):
				p.end(u, "failed")
				u.words = p.refuse
			default:
				u.hapd = p.startHostapd(string(p.f.Files["/run/segap/wifi/hostapd-"+band+".conf"]))
				if u.hapd == nil {
					p.end(u, "failed")
					u.words = "Could not select hw_mode and channel. (-3)\n"
				}
			}
		default:
			p.t.Errorf("unknown command: %s", line)
		}
	default:
		p.t.Errorf("unknown command: %s", line)
	}
	return nil
}

// ---------------------------------------------------------------- questions

func (p *pi) Query(argv ...string) (string, error) {
	line := strings.Join(argv, " ")
	skip, err := p.step("query " + line)
	p.queries[argv[0]+" "+strings.Join(argv[1:min(len(argv), 4)], " ")]++
	if skip {
		return "", p.done(err)
	}
	out, e := p.ask(argv, line)
	if e != nil {
		return out, p.done(fmt.Errorf("%s: %w", line, e))
	}
	return out, p.done(err)
}

func (p *pi) ask(argv []string, line string) (string, error) {
	js := func(v any) (string, error) {
		data, err := json.Marshal(v)
		return string(data), err
	}
	type m = map[string]any
	if out, ok := p.netd.ask(p, argv, line); ok {
		return out, nil
	}
	switch {
	case p.noNM && strings.Contains(line, " nmcli "):
		return "", errors.New("exit status 8: Error: NetworkManager is not running.")
	case line == "ip netns list":
		return "", nil
	case strings.HasPrefix(line, "ethtool -P "):
		return "", errors.New("exit status 127: not found")
	case argv[0] == "uci", argv[0] == "df":
		return "", errors.New("exit status 127: not found")
	case line == "ip -4 rule show":
		out := "0:\tfrom all lookup local\n"
		for _, r := range p.rules {
			f := strings.Fields(r)
			out += f[1] + ":\tfrom all " + strings.Join(f[2:], " ") + "\n"
		}
		return out + "32766:\tfrom all lookup main\n32767:\tfrom all lookup default\n", nil
	case line == "ip -4 route show table all":
		out := ""
		for _, t := range slices.Sorted(maps.Keys(p.tables)) {
			for _, r := range p.tables[t] {
				out += r + " table " + t + "\n"
			}
		}
		return out, nil
	case line == "ip -j -d addr show", line == "ip -j addr show":
		var list []m
		for _, n := range slices.SortedFunc(maps.Keys(p.devs), func(a, b string) int { return p.devs[a].index - p.devs[b].index }) {
			d := p.devs[n]
			x := m{"ifindex": d.index, "ifname": n, "address": d.mac, "link_type": "ether", "flags": []string{"UP"}}
			if d.kind == "loopback" {
				x["link_type"] = "loopback"
			}
			if d.carrier {
				x["flags"] = []string{"UP", "LOWER_UP"}
			}
			if d.master != "" {
				x["master"] = d.master
			}
			if d.bus != "" {
				x["parentbus"], x["parentdev"] = d.bus, "x"
			}
			if d.kind == "bridge" {
				x["linkinfo"] = m{"info_kind": "bridge"}
			}
			var addrs []m
			for _, a := range d.addrs {
				ip, pfx, _ := strings.Cut(a, "/")
				bits, _ := strconv.Atoi(pfx)
				addrs = append(addrs, m{"family": "inet", "local": ip, "prefixlen": bits, "valid_life_time": 4294967295})
			}
			x["addr_info"] = addrs
			list = append(list, x)
		}
		return js(list)
	case line == "ip -j -4 route show table main", line == "ip -j -4 route show table main default":
		list := []m{}
		for _, r := range p.routes {
			list = append(list, m{"dst": "default", "gateway": r.via, "dev": r.dev, "protocol": "dhcp", "metric": r.metric, "flags": []string{}})
		}
		return js(list)
	case line == "ip -j -6 route show table main default":
		return "[]", nil
	case strings.HasPrefix(line, "ip -j -4 route get "):
		for _, r := range p.routes {
			if r.via == argv[5] {
				return js([]m{{"dst": argv[5], "dev": r.dev}})
			}
		}
		return "", errors.New("exit status 2: RTNETLINK answers: Network is unreachable")
	case line == "ip -j -4 neigh show nud permanent":
		list := []m{}
		for k, mac := range p.neigh {
			dev, ip, _ := strings.Cut(k, " ")
			list = append(list, m{"dst": ip, "dev": dev, "lladdr": mac, "state": []string{"PERMANENT"}})
		}
		return js(list)
	case strings.HasPrefix(line, "ip -j -s -4 neigh show to "):
		return `[{"state":["FAILED"]}]`, nil
	case argv[0] == "ping":
		if gw := argv[len(argv)-1]; !p.silent[gw] && slices.ContainsFunc(p.routes, func(r route) bool { return r.via == gw }) {
			return "1 received", nil
		}
		return "", errors.New("exit status 1: ")
	case strings.HasPrefix(line, "ss -H -ulnp sport = :"):
		if p.port67 != "" && strings.HasSuffix(line, ":67") {
			return `UNCONN 0 0 0.0.0.0:67 0.0.0.0:* users:(("` + p.port67 + `",pid=77,fd=5))` + "\n", nil
		}
		return "", nil
	case line == "ss -H -tanp":
		return "", nil
	case line == "iw reg get":
		return p.regText(), nil
	case line == "iw phy":
		return p.iwPhy(), nil
	case line == "iw dev":
		return p.iwDev(), nil
	case argv[0] == "iw" && argv[1] == "dev":
		switch {
		case argv[3] == "get":
			return "", errors.New("exit status 161: command failed: Operation not supported (-95)")
		case argv[3] == "info":
			power := 2000
			if d := p.devs[argv[2]]; d != nil {
				if n, err := strconv.Atoi(d.power); err == nil {
					power = n
				}
			}
			return fmt.Sprintf("Interface %s\n\ttxpower %d.00 dBm\n", argv[2], power/100), nil
		case argv[3] == "scan" && p.regMix != "":
			return "BSS 02:00:00:00:00:77(on wlan0)\n\tCountry: XX\tEnvironment: Indoor/Outdoor\nBSS 02:00:00:00:00:78(on wlan0) -- associated\n\tCountry: " + p.regMix +
				"\tEnvironment: Indoor/Outdoor\n", nil
		}
	case argv[0] == "iw" && argv[1] == "phy":
		return "\t\t\t* 5180 MHz [36] (disabled)\n", nil
	case line == "nft list tables":
		if p.badNft != "" {
			return "", errors.New(p.badNft)
		}
		out := ""
		for _, t := range slices.Sorted(maps.Keys(p.nft)) {
			out += "table " + t + "\n"
		}
		return out, nil
	case line == "nft -j -t list ruleset":
		if p.badNft != "" {
			return "", errors.New(p.badNft)
		}
		return `{"nftables": [{"metainfo": {"version": "1.1.3"}}` + p.foreign + `]}`, nil
	case line == "nft -j list table netdev sgap":
		if p.badNft != "" {
			return "", errors.New(p.badNft)
		}
		if p.chains == nil {
			return "", errors.New("exit status 1: Error: No such file or directory")
		}
		out := `{"nftables": [{"table": {"family": "netdev", "name": "sgap"}}`
		for n, r := range p.chains {
			out += `, {"chain": {"family": "netdev", "table": "sgap", "name": "` + n + `", "dev": "` + n + `", "type": "filter", "hook": "egress", "prio": 0, "policy": "accept"}}`
			if r == "meta protocol 0x0001 drop" {
				out += `, {"rule": {"chain": "` + n + `", "expr": [{"match": {"op": "==", "left": {"meta": {"key": "protocol"}}, "right": 1}}, {"drop": null}]}}`
			}
		}
		return out + "]}", nil
	case argv[0] == "systemctl" && argv[1] == "show":
		u := p.unit(argv[len(argv)-1])
		return fmt.Sprintf("ActiveState=%s\nInvocationID=%s\nMainPID=%d\n", u.active, u.invocation, u.pid), nil
	case argv[0] == "systemctl" && argv[1] == "is-active":
		out := ""
		for _, n := range argv[2:] {
			switch {
			case strings.Contains(n, "*"): // nothing fits it
			case n == "NetworkManager.service" && !p.noNM, n == "systemd-networkd.service" && p.netd.running:
				out += "active\n"
			default:
				out += p.unit(n).active + "\n"
			}
		}
		return out, errors.New("exit status 3: ")
	case line == "systemctl is-system-running":
		return "running\n", nil
	case argv[0] == "journalctl":
		for _, u := range p.units {
			if argv[len(argv)-1] == "_SYSTEMD_INVOCATION_ID="+u.invocation {
				return u.words, nil
			}
		}
		return "", nil
	case strings.HasPrefix(line, "nmcli -g GENERAL.STATE device show "):
		if p.noNM {
			return "", errors.New("exit status 8: Error: NetworkManager is not running.")
		}
		if p.managed(argv[5]) {
			return "100 (connected)\n", nil
		}
		return "10 (unmanaged)\n", nil
	case strings.HasPrefix(line, "timeout 10 nmcli -t -f DEVICE,STATE device"):
		if p.noNM {
			return "", errors.New("exit status 8: Error: NetworkManager is not running.")
		}
		out := ""
		for n := range p.devs {
			out += n + ":" + map[bool]string{true: "connected", false: "unmanaged"}[p.managed(n)] + "\n"
		}
		return out, nil
	case strings.HasPrefix(line, "timeout 10 env LC_ALL=C.UTF-8 nmcli -t -f DEVICE,STATE,CON-UUID device status"):
		if p.noNM {
			return "", errors.New("exit status 8: Error: NetworkManager is not running.")
		}
		out := ""
		for n, d := range p.devs {
			if d.kind == "eth" && p.managed(n) { // the wired profile, which is bound to no adapter
				out += n + ":connected:u-eth\n"
			} else {
				out += n + ":unmanaged:\n"
			}
		}
		return out, nil
	case strings.HasPrefix(line, "timeout 10 env LC_ALL=C.UTF-8 nmcli -t -f UUID,TYPE connection show"):
		if p.noNM {
			return "", errors.New("exit status 8: Error: NetworkManager is not running.")
		}
		out := "u-eth:802-3-ethernet\n"
		for _, r := range p.radios {
			if r.InUse != "" {
				out += "u-" + r.InUse + ":802-11-wireless\n"
			}
		}
		return out, nil
	case strings.HasPrefix(line, "timeout 10 env LC_ALL=C.UTF-8 nmcli -t -f connection.uuid,"):
		var out []string
		for _, id := range argv[slices.Index(argv, "show")+1:] {
			out = append(out, "connection.uuid:"+id+"\nconnection.id:"+id[2:]+"\nconnection.type:802-11-wireless\nconnection.autoconnect:yes\n"+
				"connection.interface-name:\n802-11-wireless.ssid:"+id[2:]+"\n802-11-wireless.mac-address:\n")
		}
		return strings.Join(out, "\n"), nil
	}
	p.t.Errorf("unknown question: %s", line)
	return "", errors.New("unknown")
}

func (p *pi) iwPhy() string {
	out := ""
	for _, r := range p.radios {
		if !r.plugged {
			continue
		}
		out += "Wiphy " + r.Phy + "\n\twiphy index: " + r.Phy[3:] + "\n\tSupported interface modes:\n\t\t * managed\n\t\t * AP\n"
		if r.ApVlan {
			out += "\t\t * AP/VLAN\n"
		}
		for i, b := range []string{"2g", "5g"} {
			if len(r.Bands[b]) == 0 {
				continue
			}
			out += fmt.Sprintf("\tBand %d:\n\t\tCapabilities: 0x19ef\n", i+1)
			if slices.Contains(r.Widths[b], 40) {
				out += "\t\t\tHT20/HT40\n"
			}
			if slices.Contains(r.Widths[b], 80) {
				out += "\t\tVHT Capabilities (0x03):\n"
			}
			out += "\t\tFrequencies:\n"
			for _, ch := range r.Bands[b] {
				mhz, flags := 2407+5*ch, "(20.0 dBm)"
				if b == "5g" {
					mhz = 5000 + 5*ch
				}
				if !p.may(ch) {
					flags = "(disabled)"
				}
				out += fmt.Sprintf("\t\t\t* %d.0 MHz [%d] %s\n", mhz, ch, flags)
			}
		}
	}
	return out
}

func (p *pi) iwDev() string {
	out := ""
	for _, r := range p.radios {
		if !r.plugged {
			continue
		}
		out += "phy#" + r.Phy[3:] + "\n"
		for _, n := range slices.Sorted(maps.Keys(p.devs)) {
			d := p.devs[n]
			if d.phy != r.Phy {
				continue
			}
			out += fmt.Sprintf("\tInterface %s\n\t\tifindex %d\n\t\taddr %s\n\t\ttype %s\n", n, d.index, d.mac, d.kind)
			if d.ssid != "" {
				out += fmt.Sprintf("\t\tssid %s\n\t\tchannel %d (%d MHz), width: 20 MHz, center1: %d MHz\n", d.ssid, d.channel, 2407+5*d.channel, 2407+5*d.channel)
			}
		}
	}
	return out
}

// ---------------------------------------------------------------- hostapd

type hostapd struct {
	p        *pi
	conn     *net.UnixConn
	mu       sync.Mutex
	ifname   string
	channel  string
	ssid     string
	pskFile  string
	psk      string
	enabled  time.Time
	stas     []*sta
	reloads  int
	deny     string // its file
	denied   string // the devices it has from there
	stubborn bool   // it doesn't take another list
	dead     bool
}

type sta struct {
	mac  string
	vlan int
	auth bool
}

// startHostapd runs with p.mu held (nil: it ends at once).
func (p *pi) startHostapd(text string) *hostapd {
	conf := map[string]string{}
	for _, l := range strings.Split(text, "\n") {
		if k, v, ok := strings.Cut(l, "="); ok {
			conf[k] = v
		}
	}
	h := &hostapd{p: p, ifname: conf["interface"], channel: conf["channel"], ssid: conf["ssid2"], pskFile: conf["wpa_psk_file"], deny: conf["deny_mac_file"],
		enabled: p.base.Add(p.offset + 300*time.Millisecond)}
	ch, _ := strconv.Atoi(h.channel)
	if d := p.devs[h.ifname]; d == nil {
		p.t.Errorf("hostapd is started without its interface %s", h.ifname)
		return nil
	} else if d.ssid = "SegAP"; !p.may(ch) {
		return nil
	}
	if conf["country_code"] != p.reg {
		p.t.Errorf("hostapd is started with country %s, but %s is in force", conf["country_code"], p.reg)
	}
	p.devs[h.ifname].channel, p.devs[h.ifname].carrier = ch, true
	h.psk = string(p.f.Files[h.pskFile])
	if h.psk == "" {
		p.t.Errorf("hostapd is started without passwords")
	}
	if denied, ok := p.f.Files[h.deny]; ok {
		h.denied = string(denied)
	} else if h.deny != "" {
		p.t.Errorf("hostapd ends: MAC list file %q not found", h.deny)
		return nil
	}
	file := filepath.Join(p.dir, h.ifname)
	_ = os.Remove(file)
	conn, err := net.ListenUnixgram("unixgram", &net.UnixAddr{Name: file, Net: "unixgram"})
	if err != nil {
		p.t.Error(err)
		return nil
	}
	h.conn = conn
	if conf["vlan_file"] != "" {
		for _, l := range strings.Split(strings.TrimSpace(string(p.f.Files[conf["vlan_file"]])), "\n") {
			f := strings.Fields(l)
			if p.devs[f[2]] == nil {
				p.t.Errorf("the bridge %s of %s isn't there when hostapd starts", f[2], f[1])
			}
			p.addDev(f[1], &netdev{kind: "AP/VLAN", mac: "06:00:00:00:00:99", phy: p.devs[h.ifname].phy, master: f[2], carrier: true, up: true})
		}
	} else if br := conf["bridge"]; br != "" {
		p.devs[h.ifname].master = br
	}
	p.members()
	go h.serve()
	return h
}

func (h *hostapd) kill() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.dead {
		h.dead = true
		_ = h.conn.Close()
	}
}

func (h *hostapd) serve() {
	buf := make([]byte, 4096)
	for {
		n, from, err := h.conn.ReadFromUnix(buf)
		if err != nil {
			return
		}
		_, _ = h.conn.WriteToUnix([]byte(h.answer(string(buf[:n]))), from)
	}
}

func (h *hostapd) answer(cmd string) string {
	now := h.p.now()
	psk, deny := h.p.file(h.pskFile), h.p.file(h.deny)
	h.mu.Lock()
	defer h.mu.Unlock()
	word, arg, _ := strings.Cut(cmd, " ")
	show := func(i int) string {
		if i >= len(h.stas) {
			return ""
		}
		s, flags := h.stas[i], "[AUTH][ASSOC][AUTHORIZED]"
		if !s.auth {
			flags = "[AUTH]"
		}
		return fmt.Sprintf("%s\nflags=%s\naid=1\nrx_bytes=1000\ntx_bytes=2000\ninactive_msec=10\nsignal=-52\nconnected_time=100\nvlan_id=%d\n", s.mac, flags, s.vlan)
	}
	at := slices.IndexFunc(h.stas, func(s *sta) bool { return s.mac == arg })
	switch word {
	case "SET":
		if arg == "deny_mac_file "+h.deny {
			h.denied += deny
		}
	case "DENY_ACL":
		if h.stubborn {
			return "FAIL\n"
		}
		h.denied = ""
	case "ATTACH", "DETACH", "POLL_STA":
	case "STATUS":
		state := "ENABLED"
		if now.Before(h.enabled) {
			state = "HT_SCAN"
		}
		return "state=" + state + "\nchannel=" + h.channel + "\n"
	case "TRACK_STA_LIST":
		return ""
	case "STA-FIRST":
		return show(0)
	case "STA", "STA-NEXT":
		if at < 0 {
			return "FAIL\n"
		}
		if word == "STA" {
			return show(at)
		}
		return show(at + 1)
	case "RELOAD_WPA_PSK":
		h.reloads++
		h.psk = psk
	case "DEAUTHENTICATE":
		if at >= 0 {
			h.stas[at].auth = false
		}
	default:
		return "UNKNOWN COMMAND\n"
	}
	return "OK\n"
}

func (p *pi) hapd(band string) *hostapd {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.unit("segap-hostapd@" + band + ".service").hapd
}

// die: kill -9 of a unit's process.
func (p *pi) die(name string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.end(p.unit(name), "failed")
}

func (p *pi) runs(name string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.unit(name).runs
}

// ---------------------------------------------------------------- looking at it

func (p *pi) file(path string) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return string(p.f.Files[path])
}

func (p *pi) put(path, text string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.f.Files[path] = []byte(text)
}

func (p *pi) called(prefix string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	n := 0
	for _, c := range p.f.Calls {
		if strings.HasPrefix(c, prefix) {
			n++
		}
	}
	return n
}

var ownProc = regexp.MustCompile(`^/proc/[0-9]+/`)

// state is everything a stop has to put back.
func (p *pi) state() map[string]string {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := map[string]string{"rules": strings.Join(p.rules, "\n"), "tables": fmt.Sprint(p.tables), "neighbours": fmt.Sprint(p.neigh),
		"routes": fmt.Sprint(p.routes), "nft": fmt.Sprint(slices.Sorted(maps.Keys(p.nft))), "monitor": fmt.Sprint(p.watched != 0)}
	for f, d := range p.f.Files {
		if strings.HasPrefix(f, "/run/segap/") || strings.HasPrefix(f, "/run/segap-root/") || strings.HasPrefix(f, "/etc/segap/") || strings.HasPrefix(f, p.dir) || ownProc.MatchString(f) || strings.HasSuffix(f, "/boot_id") {
			continue
		}
		out[f] = strings.TrimSpace(string(d))
	}
	for n, d := range p.devs {
		out["device "+n] = fmt.Sprint(d.mac, d.addrs, d.master, d.ssid, p.managed(n))
	}
	for n, u := range p.units {
		if u.active == "active" {
			out["unit "+n] = "runs"
		}
	}
	p.netd.state(p, out)
	return out
}

func (p *pi) same(what string, want map[string]string) {
	p.t.Helper()
	got := p.state()
	for k, v := range want {
		if got[k] != v {
			p.t.Errorf("%s: %s = %q, was %q", what, k, got[k], v)
		}
	}
	for k, v := range got {
		if _, ok := want[k]; !ok {
			p.t.Errorf("%s: %s = %q is new", what, k, v)
		}
	}
}
