package backend

import (
	"errors"
	"fmt"
	"maps"
	"path"
	"slices"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/facts"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/host"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/system"
)

// netd is systemd-networkd on a pretended board: it runs the interfaces that a file fits, with what it has read of the
// files, and deletes SegAP's ip rules if it doesn't have SegAP's settings. (Package host tests the files themselves.)
type netd struct {
	running bool
	starts  int
	reloads int
	read    map[string][]byte // the .network files as of its last reload or start
	conf    bool              // it started with SegAP's settings
	leases  map[string]route  // what DHCP has for a card: its address in dev, the gateway in via
	foreign map[string]string // another program's address on an interface without hardware (JSON)
	units   string            // systemctl list-units
	unset   bool              // somebody else started it without the settings, which SegAP can't help
}

const (
	netplanFile = "/run/systemd/network/10-netplan-all-eth-interfaces.network"
	catchAll    = "/etc/systemd/network/50-all.network"
	networkdRun = "systemctl restart systemd-networkd.service"
)

func builtInVlan() platform.Radio {
	return platform.Radio{Netdev: "wlan0", Phy: "phy0", Driver: "rtw88_8723ds", PermMAC: macBuiltIn, Bus: "sdio", ApVlan: true,
		Bands: map[string][]int{"2g": {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11}}}
}

const usBuiltIn = `{"country":"US","radios":{"2g":"` + macBuiltIn + `","5g":"` + macDual + `"}}`

// mango is a board as the MangoPi MQ-Quad: systemd-networkd with netplan's files, no NetworkManager, a cable.
func mango(t *testing.T, radios ...platform.Radio) *pi {
	p := newPi(t, radios...)
	p.noNM = true
	p.f.Files["/etc/systemd/networkd.conf"] = []byte("[Network]\n#ManageForeignRoutes=yes\n")
	p.netd = netd{leases: map[string]route{"eth0": {"10.20.0.50/24", "10.20.0.1", 100}}, foreign: map[string]string{}}
	p.netd.boot(p)
	p.daemon().c.Init()
	return p
}

// boot is a start of the board: netplan writes its files anew.
func (d *netd) boot(p *pi) {
	p.f.Files[netplanFile] = []byte("[Match]\nName=e*\n\n[Network]\nDHCP=yes\n\n[DHCP]\nRouteMetric=100\n")
	p.f.Files["/run/systemd/netif/links/2"] = []byte("# This is private data. Do not parse.\n")
	d.start(p)
}

func (d *netd) start(p *pi) {
	d.running = true
	d.starts++
	d.conf = p.f.Files[host.NetworkdConf] != nil
	d.load(p)
	for n := range d.foreign {
		if d.file(p, n) != "" {
			delete(d.foreign, n)
		}
	}
}

// load is a reload: it reads the .network files, and sets up what got another one.
func (d *netd) load(p *pi) {
	d.read = map[string][]byte{}
	for f, text := range p.f.Files {
		if strings.Contains(f, "/systemd/network/") {
			d.read[f] = text
		}
	}
	d.look(p)
}

// look: every card that networkd runs has its lease, and no other rule than its own outlives that without the settings.
func (d *netd) look(p *pi) {
	if !d.conf {
		p.rules = nil
	}
	for _, n := range slices.Sorted(maps.Keys(d.leases)) {
		l, dev := d.leases[n], p.devs[n]
		if dev == nil {
			continue
		}
		dev.addrs = nil
		p.routes = slices.DeleteFunc(p.routes, func(r route) bool { return r.dev == n })
		file := d.file(p, n)
		if file == "" || !dev.carrier {
			continue
		}
		metric := l.metric
		if file == facts.BoardsLastFile {
			metric = 3000
		}
		dev.addrs = []string{l.dev}
		p.routes = append(p.routes, route{n, l.via, metric})
	}
}

// file is the one networkd runs an interface with; "": none, or one that says it is unmanaged.
func (d *netd) file(p *pi, name string) string {
	f := system.NewFake()
	f.Files = d.read
	files, err := facts.NetFiles(f)
	if err != nil {
		p.t.Fatal(err)
	}
	dev := p.devs[name]
	x := facts.NetDev{Names: []string{name}, MAC: dev.mac, Type: "ether", Props: d.props(name)}
	if dev.phy != "" {
		x.Type = "wlan"
	}
	for _, n := range files {
		if n.Fits(x) {
			if n.Unmanaged {
				return ""
			}
			return n.Path
		}
	}
	return ""
}

func (d *netd) props(name string) map[string]string {
	if name == "eth2" { // the HaLow board
		return map[string]string{"ID_VENDOR_ID": "303a", "ID_MODEL_ID": "4071", "ID_SERIAL_SHORT": boardSerial}
	}
	return map[string]string{}
}

// check is what must hold after every single call.
func (d *netd) check(p *pi) {
	if !d.running || d.unset {
		return
	}
	for n := range p.devs {
		if !ownDev(n) {
			continue
		}
		if !d.conf {
			p.t.Errorf("%s is there while systemd-networkd would delete SegAP's rules (after %q)", n, p.broke)
		}
		if f := d.file(p, n); f != "" {
			p.t.Errorf("systemd-networkd runs %s with %s (after %q)", n, f, p.broke)
		}
	}
}

func (d *netd) command(p *pi, line string) error {
	switch {
	case strings.HasPrefix(line, "chmod a+rx /etc/systemd/"):
		return nil
	case !d.running && line == "networkctl reload":
		return errors.New("systemd-networkd is not running, not reloading")
	case line == "networkctl reload":
		d.reloads++
		d.load(p)
		return nil
	case line == networkdRun && d.running:
		d.start(p)
		return nil
	}
	p.t.Errorf("unknown command: %s", line)
	return nil
}

func (d *netd) ask(p *pi, argv []string, line string) (string, bool) {
	state := func(n string) (string, string) {
		if f := d.file(p, n); f != "" {
			return "configured", f
		}
		return "unmanaged", ""
	}
	names := slices.Sorted(maps.Keys(p.devs))
	switch {
	case line == "systemctl show --property=InvocationID --value systemd-networkd.service":
		return fmt.Sprintf("start%d\n", d.starts), true
	case strings.HasPrefix(line, "systemctl list-units "):
		return d.units, true
	case strings.HasPrefix(line, "stat -c %a "):
		return "755\n", true
	case strings.HasPrefix(line, "udevadm info -q property -p "):
		out := ""
		for k, v := range d.props(path.Base(argv[5])) {
			out += k + "=" + v + "\n"
		}
		return out, true
	case !d.running:
		return "", false
	case line == "networkctl --no-pager --json=short list":
		var list []string
		for _, n := range names {
			s, f := state(n)
			addr := ""
			if a := d.foreign[n]; a != "" {
				addr = `{"Address":[` + a + `],"ConfigSource":"foreign","Scope":0}`
			}
			list = append(list, fmt.Sprintf(`{"Name":%q,"AdministrativeState":%q,"NetworkFile":%q,"Addresses":[%s]}`, n, s, f, addr))
		}
		return `{"Interfaces":[` + strings.Join(list, ",") + "]}", true
	case line == "networkctl --no-pager --no-legend --full list":
		out := ""
		for i, n := range names {
			s, _ := state(n)
			out += fmt.Sprintf("%3d %s ether routable %s\n", i, n, s)
		}
		return out, true
	case strings.HasPrefix(line, "timeout 10 networkctl --no-pager --json=short status "):
		_, f := state(argv[len(argv)-1])
		return fmt.Sprintf(`{"NetworkFile":%q}`, f), true
	}
	return "", false
}

func (d *netd) state(p *pi, out map[string]string) {
	if d.running {
		for n := range p.devs {
			out["networkd "+n] = d.file(p, n)
		}
	}
}

// cable puts the cable of eth0 in or out, as networkd sees it.
func (p *pi) cable(in bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.devs["eth0"].carrier = in
	p.f.Files[netDir+"eth0/carrier"] = []byte(bit(in) + "\n")
	p.netd.look(p)
}

// at is the place of the first call that begins so.
func (p *pi) at(prefix string) int {
	p.t.Helper()
	i := slices.IndexFunc(p.f.Calls, func(c string) bool { return strings.HasPrefix(c, prefix) })
	if i < 0 {
		p.t.Fatalf("no %q", prefix)
	}
	return i
}

// systemdFiles are SegAP's among systemd's.
func (p *pi) systemdFiles() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []string
	for f := range p.f.Files {
		if strings.HasPrefix(f, "/etc/systemd/") && strings.Contains(f, "segap") {
			out = append(out, path.Base(f))
		}
	}
	slices.Sort(out)
	return out
}

func TestAStartAndStopWithNetworkd(t *testing.T) {
	p := mango(t, builtInVlan(), dual())
	before := p.state()
	res := p.keep(cfg(both, g1, g2), usBuiltIn)
	if len(res.Warnings) > 0 {
		t.Errorf("warnings: %q", res.Warnings)
	}
	p.up("2g", g1.pw, g2.pw)
	p.up("5g", g1.pw, g2.pw)
	p.complete("started")
	if p.netd.starts != 2 {
		t.Errorf("systemd-networkd was started %d times", p.netd.starts-1)
	}
	// The settings are in force before anything of SegAP's is there.
	if on := p.at(networkdRun); on > p.at("ip link add name br-sg") || on > p.at("ip rule add") || on > p.at("iw phy") || on < p.at("cat > "+host.NetworkFile) {
		t.Errorf("too late:\n%s", strings.Join(p.f.Calls, "\n"))
	}
	if f := strings.Join(p.systemdFiles(), " "); f != "03-segap-radio.network 03-segap.link 03-segap.network 05-segap-halow.network 90-segap.conf" {
		t.Error(f)
	}
	if text := p.file("/etc/systemd/network/03-segap-radio.network"); !strings.Contains(text, macBuiltIn) || !strings.Contains(text, macDual) {
		t.Error(text)
	}
	// Another card is plugged in: networkd sets it up, and SegAP's rules stay.
	p.mu.Lock()
	rules := len(p.rules)
	p.addDev("eth1", &netdev{kind: "eth", mac: "02:00:00:00:00:e1", bus: "usb", up: true, carrier: true})
	p.netd.leases["eth1"] = route{"10.40.0.5/24", "10.40.0.1", 100}
	p.netd.look(p)
	p.mu.Unlock()
	p.run(130)
	if len(p.rules) != rules || rules == 0 || !strings.Contains(p.nft["inet sgfw"], `"eth1"`) {
		t.Errorf("%d rules, %d before", len(p.rules), rules)
	}
	if st := p.c.Status(); st.Error != "" || len(st.Warnings) > 0 {
		t.Errorf("%q %q", st.Error, st.Warnings)
	}
	p.mu.Lock()
	delete(p.netd.leases, "eth1")
	p.delDev("eth1")
	p.mu.Unlock()
	p.run(6)

	p.stop("the first time", before)
	if p.netd.starts != 2 || len(p.systemdFiles()) > 0 {
		t.Errorf("%d starts, %q", p.netd.starts, p.systemdFiles())
	}
	// It still has the settings, so it isn't started again.
	if err := p.c.Start(); err != nil {
		t.Fatal(err)
	}
	p.up("5g", g1.pw, g2.pw)
	if p.netd.starts != 2 {
		t.Error("systemd-networkd was started again for nothing")
	}
	p.stop("the second time", before)
}

// With NetworkManager, or without either, networkd isn't touched.
func TestAStartAndStopWithoutNetworkd(t *testing.T) {
	for name, files := range map[string]string{"NetworkManager": "03-segap.link", "neither": "03-segap-radio.network 03-segap.link 03-segap.network 05-segap-halow.network 90-segap.conf"} {
		p := newPi(t, dual())
		p.noNM = name == "neither" // networkd may be about to start
		p.daemon().c.Init()
		before := p.state()
		p.keep(cfg(only5, g1), us)
		if f := strings.Join(p.systemdFiles(), " "); f != files {
			t.Errorf("%s: %s", name, f)
		}
		if n := p.called(networkdRun); n != 0 {
			t.Errorf("%s: %s", name, networkdRun)
		}
		if name == "NetworkManager" && p.called("networkctl") != 0 {
			t.Error("networkctl")
		}
		p.stop(name, before)
	}
}

// A HaLow board that nobody uses comes last, and is asked for names only while it is the only way out.
func TestTheUplinksChangeWithNetworkd(t *testing.T) {
	p := newPi(t, dual())
	p.noNM = true
	p.board()
	p.f.Files["/sys/bus/usb/devices/1-1.4/1-1.4:1.2/net/eth2/ifindex"] = []byte(fmt.Sprintln(p.devs["eth2"].index)) // else a stop takes it for another one
	p.netd.leases = map[string]route{"eth0": {"10.20.0.50/24", "10.20.0.1", 100}, "eth2": {"192.168.50.7/24", "192.168.50.1", 100}}
	p.netd.boot(p)
	p.daemon().c.Init()
	before := p.state()
	p.keep(cfg(only5, g1), us)
	ap := p.up("5g")
	last := func(when string) {
		t.Helper()
		if i := slices.IndexFunc(p.routes, func(r route) bool { return r.dev == "eth2" }); i < 0 || p.routes[i].metric != 3000 {
			t.Errorf("%s: %v", when, p.routes)
		}
	}
	is := func(when, dns string) {
		t.Helper()
		last(when)
		if s := p.file(facts.BoardsLastFile); !strings.Contains(s, "UseDNS="+dns+"\n") {
			t.Errorf("%s: %s", when, s)
		}
	}
	is("both", "no")
	p.cable(false)
	p.run(7)
	is("the cable is out", "yes")
	p.cable(true)
	p.run(7)
	is("the cable is in", "no")
	reloads := p.netd.reloads
	p.run(70)
	if p.netd.reloads != reloads || p.netd.starts != 2 || p.up("5g") != ap || !p.c.Running() {
		t.Errorf("%d reloads, %d starts", p.netd.reloads-reloads, p.netd.starts)
	}
	if err := p.c.Stop(true); err != nil {
		t.Fatal(err)
	}
	last("stopped") // networkd isn't told yet
	p.mu.Lock()
	p.netd.load(p) // its next reload
	p.mu.Unlock()
	p.same("stopped", before)
}

// To start networkd again would take Tailscale's address: SegAP doesn't start, nothing is changed, and the message says why.
func TestNetworkdCanNotBeStartedAgain(t *testing.T) {
	p := mango(t, dual())
	tunnel := func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		p.f.Files[catchAll] = []byte("[Match]\nName=*\n[Network]\nDHCP=yes\n")
		p.addDev("tailscale0", &netdev{kind: "tun", up: true, carrier: true, addrs: []string{"100.64.0.5/32"}})
		p.netd.foreign["tailscale0"] = "100,64,0,5"
		p.netd.load(p)
	}
	const why = "would then take the address of tailscale0 (100.64.0.5) away: the file " + catchAll + " fits"
	tunnel()
	before := p.state()
	if _, err := p.apply(cfg(only5, g1), us); err == nil || !strings.Contains(err.Error(), why) {
		t.Errorf("%v", err)
	}
	p.same("refused", before)
	if p.netd.starts != 1 || p.netd.foreign["tailscale0"] == "" {
		t.Error("it was started again")
	}
	// The user does as told.
	p.mu.Lock()
	p.f.Files[catchAll] = []byte("[Match]\nName=en*\n[Network]\nDHCP=yes\n")
	p.netd.load(p)
	p.mu.Unlock()
	p.keep(cfg(only5, g1), us)
	ap := p.up("5g")

	// While SegAP runs somebody deletes its settings and starts networkd, with such a file: a change is refused, what runs
	// goes on, also under a new segapd, and the status says why.
	p.mu.Lock()
	p.netd.unset = true
	for f := range p.f.Files {
		if strings.HasPrefix(f, "/etc/systemd/") && strings.Contains(f, "segap") {
			delete(p.f.Files, f)
		}
	}
	p.netd.start(p)
	p.mu.Unlock()
	tunnel()
	starts := p.netd.starts
	status := func(when string) {
		t.Helper()
		if w := strings.Join(p.c.Status().Warnings, "\n"); strings.Count(w, why) != 1 {
			t.Errorf("%s: %q", when, w)
		}
		if !p.c.Running() || p.up("5g", g1.pw) != ap || p.netd.starts != starts || p.netd.foreign["tailscale0"] == "" {
			t.Errorf("%s: what ran is gone, or networkd was started", when)
		}
	}
	if _, err := p.apply(cfg(only5, g1, g2), ""); err == nil || !strings.Contains(err.Error(), why) {
		t.Errorf("%v", err)
	}
	status("the change is refused")
	p.daemon()
	p.c.Init()
	p.run(5)
	status("a new segapd")
	// Repaired: the next change starts it, and the warning goes.
	p.mu.Lock()
	delete(p.f.Files, catchAll)
	p.netd.load(p)
	p.mu.Unlock()
	p.mustApply(cfg(only5, g1, g2), "")
	if w := p.c.Status().Warnings; len(w) > 0 || p.netd.starts != starts+1 || !p.netd.conf {
		t.Errorf("%q, %d starts", w, p.netd.starts-starts)
	}
}

// The device's own Wi-Fi connection is on the radio, by a supplicant that would go on beside the access point.
func TestARadioThatASupplicantUses(t *testing.T) {
	p := mango(t, builtInVlan())
	before := p.state()
	p.netd.units = "wpa_supplicant@wlan0.service loaded active running WPA supplicant\n"
	c := `{"country":"US","radios":{"2g":"` + macBuiltIn + `"}}`
	if _, err := p.apply(cfg(only24, g1), c); err == nil || !strings.Contains(err.Error(), "sudo systemctl disable --now wpa_supplicant@wlan0.service") {
		t.Errorf("%v", err)
	}
	p.same("refused", before)
	p.netd.units = ""
	p.sleep(5e9) // the radios are read again
	p.mustApply(cfg(only24, g1), c)
	p.up("2g", g1.pw)
	p.stop("the radio is free", before)
}

// The files stay over a power cut: networkd starts with them, and needn't be started again.
func TestAPowerCutWithNetworkd(t *testing.T) {
	p := mango(t, dual())
	before := p.state()
	p.keep(cfg(only5, g1, g2), us)
	p.powerCut()
	starts := p.netd.starts
	p.c.Init()
	p.up("5g", g1.pw, g2.pw)
	p.complete("after the power cut")
	if p.netd.starts != starts {
		t.Error("systemd-networkd was started again for nothing")
	}
	// Another segapd takes over: nothing is changed.
	from := len(p.f.Calls)
	p.daemon()
	p.c.Init()
	p.run(2)
	for _, c := range p.f.Calls[from:] {
		if strings.HasPrefix(c, "systemctl") || strings.HasPrefix(c, "networkctl") || strings.Contains(c, "/etc/") {
			t.Errorf("taking over: %s", c)
		}
	}
	// "segapd stop" by a process that didn't find this one takes everything away: it is made again, networkd's files too.
	if err := host.SystemdOff(p); err != nil {
		t.Fatal(err)
	}
	p.netd.unset = true
	p.mu.Lock()
	p.delDev("br-sg-g2")
	p.mu.Unlock()
	p.run(6)
	p.netd.unset = false
	if len(p.systemdFiles()) != 5 || p.devs["br-sg-g2"] == nil {
		t.Errorf("%q", p.systemdFiles())
	}
	p.stop("after all of it", before)
}

// Whatever fails: either SegAP runs, or the device is as before.
func TestEveryFailureWithNetworkd(t *testing.T) {
	var before map[string]string
	c := cfg(only5, g1, g2)
	make := func(t *testing.T) *pi {
		p := mango(t, dual(), only2g())
		before = p.state()
		return p
	}
	everyCall(t, make, func(p *pi) error {
		_, err := p.apply(c, us)
		return err
	}, func(p *pi, what string, err error) {
		if err != nil {
			p.same(what, before)
			p.mustApply(c, us)
		}
		p.up("5g", g1.pw, g2.pw)
		if p.netd.starts > 3 || len(p.systemdFiles()) != 5 {
			t.Errorf("%s: %d starts, %q", what, p.netd.starts, p.systemdFiles())
		}
		p.stop(what, before)
	})
	everyCall(t, func(t *testing.T) *pi {
		p := make(t)
		p.mustApply(c, us)
		return p
	}, func(p *pi) error { return p.c.Stop(true) }, func(p *pi, what string, err error) {
		if err == nil {
			p.same(what, before)
		}
		p.stop(what, before)
	})
}
