package backend

import (
	"fmt"
	"strings"
	"testing"
)

func TestHostapdDies(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(both, g1, g2), us)
	other := p.up("2g")
	p.die("segap-hostapd@5g.service")
	p.run(3)
	p.up("5g", g1.pw, g2.pw)
	if p.runs("segap-hostapd@5g.service") != 2 || p.up("2g") != other {
		t.Error("only the one that died is started again, at once")
	}
	// It doesn't start any more: the pauses grow, and the other one goes on.
	p.refuse, p.refused = "nl80211: Could not configure driver mode\n", "segap-5g"
	p.die("segap-hostapd@5g.service")
	p.run(600)
	if n := p.runs("segap-hostapd@5g.service"); n > 9 || p.up("2g") != other {
		t.Errorf("%d starts in 10 minutes", n)
	}
	if w := strings.Join(p.c.Status().Warnings, "\n"); !strings.Contains(w, "5 GHz access point is down") || !strings.Contains(w, "Could not configure driver mode") {
		t.Errorf("the status doesn't say why: %q", w)
	}
	// Once: the plain "is not up" would say the same without the reason.
	if w := strings.Join(p.c.Status().Warnings, "\n"); strings.Contains(w, "is not up") {
		t.Errorf("said twice: %q", w)
	}
}

func TestOneOfTwoRadiosFails(t *testing.T) {
	p := fresh(t)
	p.refuse, p.refused = "Could not configure driver mode\n", "segap-5g"
	res := p.mustApply(cfg(both, g1), us)
	p.up("2g", g1.pw)
	p.down("5g")
	if w := strings.Join(res.Warnings, "\n"); !strings.Contains(w, "5 GHz access point doesn't start") {
		t.Errorf("warnings: %q", w)
	}
	p.refuse = ""
	p.run(5)
	p.up("5g", g1.pw)
	p.up("2g", g1.pw)

	// The only one: then the change is refused.
	p = fresh(t)
	before := p.state()
	p.refuse = "Could not configure driver mode\n"
	if _, err := p.apply(cfg(only5, g1), us); err == nil || !strings.Contains(err.Error(), "Could not configure driver mode") {
		t.Errorf("no access point at all: %v", err)
	}
	p.same("after the refused change", before)
}

func TestDnsmasqDies(t *testing.T) {
	const dhcp, dns = "segap-dnsmasq@dhcp.service", "segap-dnsmasq@dns.service"
	p := fresh(t)
	p.keep(cfg(only5, g1), us)
	p.die(dhcp)
	p.run(6)
	if p.unit(dhcp).active != "active" || p.runs(dhcp) != 2 || p.runs(dns) != 1 {
		t.Errorf("%+v", p.unit(dhcp))
	}
	// Somebody starts a DHCP server of their own, and then SegAP's dies.
	p.port67 = "pihole-FTL"
	p.die(dhcp)
	p.run(300)
	if n := p.runs(dhcp); n > 7 {
		t.Errorf("%d starts in 5 minutes", n)
	}
	if w := strings.Join(p.c.Status().Warnings, "\n"); !strings.Contains(w, "pihole-FTL already hands out addresses") {
		t.Errorf("warnings: %q", w)
	}
	// It got ready without a try of SegAP's: the warning goes at once.
	p.port67 = ""
	if err := p.Exec("systemctl", "start", dhcp); err != nil {
		t.Fatal(err)
	}
	p.run(5)
	if w := strings.Join(p.c.Status().Warnings, "\n"); strings.Contains(w, "already hands out addresses") {
		t.Errorf("it runs, but: %q", w)
	}
	p.run(60) // the other firewalls and servers are looked at once a minute
	if w := p.c.Status().Warnings; len(w) > 0 {
		t.Errorf("a minute later: %q", w)
	}
	// And at an apply.
	p = fresh(t)
	before := p.state()
	p.port67 = "pihole-FTL"
	if _, err := p.apply(cfg(only5, g1), us); err == nil || !strings.Contains(err.Error(), "pihole-FTL already hands out addresses") {
		t.Errorf("a foreign DHCP server: %v", err)
	}
	p.same("after the refused change", before)
}

func TestTheTablesVanish(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1, g2), us)
	ap := p.up("5g")
	p.flush()
	p.run(1)
	if p.nft["inet sgfw"] == "" || p.nft["inet segap"] == "" || p.chains["segap-5g-v2"] == "" || p.up("5g") != ap {
		t.Fatal("not there again within a second")
	}
	// They can't be loaded: no access point without them.
	p.flush()
	p.badNft = "Error: Could not process rule: Operation not permitted"
	p.run(2)
	p.down("5g")
	for range 2 {
		if w := strings.Join(p.c.Status().Warnings, "\n"); strings.Count(w, "firewall can't be loaded") != 1 {
			t.Errorf("warnings: %q", w)
		}
	}
	if w := p.l.current().Warnings; len(w) > 0 {
		t.Errorf("in the plan: %q", w)
	}
	p.run(30)
	p.down("5g")
	p.badNft = ""
	p.run(12)
	p.up("5g", g1.pw, g2.pw)
	if w := p.c.Status().Warnings; len(w) > 0 {
		t.Errorf("warnings: %q", w)
	}

	// Without "nft monitor" it takes a little longer.
	p.mu.Lock()
	delete(p.f.Files, "/proc/"+fmt.Sprint(p.watched)+"/cmdline")
	p.watched = 0
	p.mu.Unlock()
	p.run(5)
	p.mu.Lock()
	delete(p.f.Files, "/proc/"+fmt.Sprint(p.watched)+"/cmdline")
	p.watched = 0
	p.mu.Unlock()
	p.run(6) // that one was started again and died too; the next comes in a minute
	p.flush()
	p.run(3)
	if p.nft["inet sgfw"] == "" || p.nft["inet segap"] == "" {
		t.Error("not there again without the monitor")
	}
}

// Without its firewall an access point is off the air before anything that can hang is asked: what stops hostapd is the root
// helper's and systemd's work.
func TestSilentBeforeTheStop(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1, g2), us)
	p.up("5g")
	silent, asked := false, 0
	p.deny = func(what string) bool {
		silent = silent || strings.Contains(what, "ip link set dev segap-5g down")
		if !strings.Contains(what, "systemctl stop") {
			return false
		}
		if asked++; !silent {
			t.Errorf("%q while it was still on the air", what)
		}
		return true // no helper
	}
	p.flush()
	p.badNft = "Error: Could not process rule: Operation not permitted"
	p.run(2)
	if p.deny = nil; asked == 0 || !silent {
		t.Errorf("asked %d times, silent %v", asked, silent)
	}
	p.mu.Lock()
	if p.devs["segap-5g"] != nil {
		t.Error("its interface is still there, although hostapd couldn't be stopped")
	}
	p.mu.Unlock()
	p.badNft = ""
	p.run(60)
	p.up("5g", g1.pw, g2.pw)
}

func TestTheGuard(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1), us)

	// The uplink goes within the window, after the confirm: the old settings come back.
	res := p.mustApply(cfg(only5, g1, g2), "")
	if err := p.c.Confirm(res.Token); err != nil {
		t.Fatal(err)
	}
	p.uplink("eth0", "", "", 0)
	p.run(8)
	if st := p.c.Status(); !strings.Contains(st.Error, "own connection over 10.20.0.1 (eth0) is gone") || st.State != "running" {
		t.Errorf("%s %q", st.State, st.Error)
	}
	p.up("5g", g1.pw)
	p.run(20)
	if !p.c.Running() {
		t.Fatal("the undone change isn't given time to heal")
	}
	p.uplink("eth0", "10.20.0.50/24", "10.20.0.1", 100)
	p.run(200)
	if !p.c.Running() || p.hapd("5g") == nil {
		t.Errorf("stopped although the connection came back: %s", p.c.Status().Error)
	}

	// It never comes back: SegAP stops.
	p.mustApply(cfg(only5, g1, g2), "")
	p.uplink("eth0", "", "", 0)
	p.run(100)
	if p.c.Running() || !strings.Contains(p.c.Status().Error, "is gone") {
		t.Errorf("it still runs: %s", p.c.Status().Error)
	}
	// And it is tried again after 10 minutes, when there is a connection.
	p.uplink("eth0", "10.20.0.50/24", "10.20.0.1", 100)
	p.run(620)
	p.up("5g", g1.pw)
}

// The gateway stops to answer: that takes 20 seconds to tell.
func TestTheGuardAndASilentGateway(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1), us)
	p.mustApply(cfg(only5, g1, g2), "")
	p.silent["10.20.0.1"] = true
	p.run(15)
	p.up("5g", g1.pw, g2.pw)
	p.run(20)
	p.up("5g", g1.pw)
	if !strings.Contains(p.c.Status().Error, "has not answered") {
		t.Error(p.c.Status().Error)
	}
}

// A start has nothing to go back to: SegAP stops, the country goes back, and it is tried again three times.
func TestTheGuardAfterAStart(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1), us)
	p.powerCut()
	p.c.Init()
	p.up("5g", g1.pw)
	starts := 0
	for range 60 * 60 {
		if p.c.Running() && len(p.routes) > 0 {
			starts++
			p.uplink("eth0", "", "", 0) // the start costs the connection every time
		}
		p.run(1)
		if !p.c.Running() && len(p.routes) == 0 {
			if p.reg != "00" {
				t.Fatalf("the country stays %s", p.reg)
			}
			p.uplink("eth0", "10.20.0.50/24", "10.20.0.1", 100)
		}
	}
	if starts != 4 || p.c.Running() {
		t.Errorf("%d starts", starts)
	}
}

func TestTheGuardAcrossARestartOfSegapd(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1), us)
	res := p.mustApply(cfg(only5, g1, g2), "")
	if err := p.c.Confirm(res.Token); err != nil {
		t.Fatal(err)
	}
	ap := p.up("5g")
	p.run(5)
	p.uplink("eth0", "", "", 0)
	p.daemon()
	p.c.Init()
	if p.up("5g") != ap {
		t.Error("the access point was started again")
	}
	p.run(12)
	p.up("5g", g1.pw)
	if !strings.Contains(p.c.Status().Error, "is gone") {
		t.Error(p.c.Status().Error)
	}
}

func TestSegapdIsStartedAgain(t *testing.T) {
	p := fresh(t)
	before := p.state()
	p.keep(cfg(both, g1, g2), us)
	ap5, ap2 := p.up("5g"), p.up("2g")
	from := len(p.f.Calls)
	p.daemon()
	p.c.Init()
	p.run(1)
	if p.up("5g") != ap5 || p.up("2g") != ap2 {
		t.Error("an access point was started again")
	}
	for _, c := range p.f.Calls[from:] {
		if strings.HasPrefix(c, "systemctl") || strings.HasPrefix(c, "nft") || strings.HasPrefix(c, "ip ") {
			t.Errorf("taking over: %s", c)
		}
	}
	p.run(130)
	if p.up("5g") != ap5 || p.called("sh -c") != 1 {
		t.Error("the monitor isn't taken over")
	}
	// Without an uplink at that moment, too.
	p.uplink("eth0", "", "", 0)
	p.daemon()
	p.c.Init()
	if !p.c.Running() || p.up("5g") != ap5 {
		t.Error("it waits for a connection while its access points run")
	}
	// hostapd died while nobody looked.
	p.die("segap-hostapd@5g.service")
	p.daemon()
	p.c.Init()
	p.run(5)
	if p.up("5g") == ap5 || p.up("2g") != ap2 {
		t.Error("the dead one")
	}
	// The tables were flushed meanwhile.
	p.flush()
	p.daemon()
	p.c.Init()
	if p.nft["inet sgfw"] == "" || p.nft["inet segap"] == "" {
		t.Error("the tables")
	}
	p.stop("after all of it", func() map[string]string {
		delete(before, "routes")
		delete(before, "device eth0")
		b := p.state()
		before["routes"], before["device eth0"] = b["routes"], b["device eth0"]
		return before
	}())
}

// Access points that a SegAP without the line deny_mac_file started, which had such files and another signature of them,
// start again once. (An upgrade ends with "stop" and "start" anyway: then there is nothing left to take over.)
func TestAnAccessPointOfAnOlderVersion(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1, g2), us)
	old := p.up("5g")
	conf, deny := "/run/segap/wifi/hostapd-5g.conf", "/run/segap/wifi/segap-5g.deny"
	p.mu.Lock()
	p.f.Files[conf] = []byte(strings.ReplaceAll(string(p.f.Files[conf]), "deny_mac_file="+deny+"\n", ""))
	delete(p.f.Files, deny)
	p.f.Files["/run/segap/started-segap-5g"] = []byte("another signature\n")
	p.mu.Unlock()
	p.daemon()
	p.c.Init()
	p.run(5)
	ap := p.up("5g")
	if ap == old || !strings.Contains(p.file(conf), "deny_mac_file="+deny+"\n") {
		t.Fatal("it wasn't started with the new files")
	}
	p.run(130)
	p.keep(cfg(`"blockedMacs":["02:00:00:00:0a:01"],`+only5, g1, g2), "")
	p.daemon()
	p.c.Init()
	p.run(5)
	if p.up("5g") != ap || strings.TrimSpace(ap.denied) != "02:00:00:00:0a:01" {
		t.Error("it was started more than once, or doesn't block")
	}
}

func TestPowerCutWithAPendingChange(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1), us)
	p.mustApply(cfg(only5, g1, g2), `{"country":"DE"}`)
	p.powerCut()
	p.c.Init()
	p.up("5g", g1.pw)
	if p.reg != "US" || p.file("/etc/segap/platform.json") != us {
		t.Error("the platform's settings of the unconfirmed change stay")
	}
	// A confirmed one stays.
	res := p.mustApply(cfg(only5, g1, g2), "")
	if err := p.c.Confirm(res.Token); err != nil {
		t.Fatal(err)
	}
	p.powerCut()
	p.c.Init()
	p.up("5g", g1.pw, g2.pw)
}

// At boot the connection comes late. The guard's window opens with it.
func TestAnUplinkThatComesLate(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1), us)
	p.powerCut()
	p.uplink("eth0", "", "", 0)
	p.c.Init()
	p.run(10)
	if p.c.Running() {
		t.Error("it doesn't wait for the connection")
	}
	p.run(25)
	p.up("5g", g1.pw)
	if p.l.Guard.Left() != 0 {
		t.Error("the guard watches, but there is nothing to watch")
	}
	p.uplink("eth0", "10.20.0.50/24", "10.20.0.1", 100)
	p.run(7)
	if p.l.Guard.Left() == 0 || !strings.Contains(p.nft["inet sgfw"], `elements = { "eth0" }`) {
		t.Error("the late connection isn't guarded, or no uplink")
	}
	ap := p.up("5g")
	p.run(100)
	// A second one, and it goes again: nothing is started again for it.
	p.uplink("eth1", "10.40.0.5/24", "10.40.0.1", 50)
	p.run(6)
	if !strings.Contains(p.nft["inet sgfw"], `elements = { "eth1", "eth0" }`) {
		t.Error("the second uplink")
	}
	p.uplink("eth1", "", "", 0)
	p.run(6)
	if !strings.Contains(p.nft["inet sgfw"], `elements = { "eth0" }`) || p.up("5g") != ap || p.runs("segap-dnsmasq@dhcp.service") != 1 {
		t.Error("the second uplink went")
	}
}

// NetworkManager leaves the routes there for some seconds when a cable goes out, so the kernel's tables are the same before,
// while and after it was out for a moment.
func TestACableThatIsOutForAMoment(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1), us)
	p.uplink("eth1", "10.40.0.5/24", "10.40.0.1", 200)
	p.run(70)
	has := func(what string) bool { return strings.Contains(p.nft["inet sgfw"], "elements = { "+what+" }") }
	carrier := func(in bool) {
		p.mu.Lock()
		defer p.mu.Unlock()
		p.devs["eth0"].carrier = in
		p.f.Files[netDir+"eth0/carrier"] = []byte(bit(in) + "\n")
	}
	if !has(`"eth0", "eth1"`) {
		t.Fatal(p.nft["inet sgfw"])
	}
	for i := range 10 { // at any time between two looks
		carrier(false)
		p.run(6)
		if !has(`"eth1"`) {
			t.Errorf("%d: the cable is out, and it is still an uplink", i)
		}
		carrier(true)
		p.run(6)
		if !has(`"eth0", "eth1"`) {
			t.Errorf("%d: the cable is in again, and the devices still have no internet over it", i)
		}
		p.run(21)
	}
}

func TestAnOverlapComesAndGoes(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1, g2), us)
	p.uplink("eth0", "192.168.20.7/24", "192.168.20.1", 100)
	p.run(7)
	p.up("5g", g1.pw)
	if p.devs["br-sg-g2"] != nil || !strings.Contains(p.c.Status().Suspended["g2"], "overlaps") {
		t.Errorf("not suspended: %v", p.c.Status().Suspended)
	}
	p.uplink("eth0", "10.20.0.50/24", "10.20.0.1", 100)
	p.run(7)
	p.up("5g", g1.pw, g2.pw)
	if p.devs["br-sg-g2"] == nil || len(p.c.Status().Suspended) != 0 {
		t.Error("still suspended")
	}
}

func TestAnAdapterIsUnpluggedAndComesBack(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(both, g1), us)
	other := p.up("2g")
	const radioFile = "/etc/NetworkManager/conf.d/90-segap-radio.conf"
	// For a moment (a bad contact): the access point comes back by itself, under whatever name.
	p.unplug(macDual)
	p.run(8)
	if len(p.c.Engine.Applied().Os.Radios) != 2 {
		t.Error("a bad contact takes the radio out of the plan")
	}
	p.plug(macDual, "wlan5")
	p.run(12)
	p.up("5g", g1.pw)
	if p.up("2g") != other || p.runs("segap-hostapd@5g.service") != 2 {
		t.Error("the short one")
	}
	// For long: it leaves the plan, but NetworkManager doesn't get it.
	p.unplug(macDual)
	p.run(100)
	if len(p.c.Engine.Applied().Os.Radios) != 1 || !strings.Contains(p.file(radioFile), macDual) {
		t.Error("the long one")
	}
	if w := strings.Join(p.c.Status().Warnings, "\n"); !strings.Contains(w, "5 GHz") {
		t.Errorf("warnings: %q", w)
	}
	p.plug(macDual, "wlan1")
	p.run(12)
	p.up("5g", g1.pw)
	if p.up("2g") != other {
		t.Error("the other one was started again")
	}
}

func TestARadioThatAppearsLater(t *testing.T) {
	p := newPi(t, dual())
	p.unplug(macDual)
	p.daemon().c.Init()
	res := p.keep(cfg(only5, g1), us)
	if w := strings.Join(res.Warnings, "\n"); !strings.Contains(w, "There is no Wi-Fi radio") {
		t.Errorf("warnings: %q", w)
	}
	p.plug(macDual, "wlan1")
	p.run(10)
	p.up("5g", g1.pw)
}

// The Pi's own Wi-Fi is given to SegAP while a cable is in. Then the cable goes.
func TestTheWayBack(t *testing.T) {
	p := newPi(t, builtIn("home")).daemon()
	p.c.Init()
	before := p.state()
	p.keep(cfg(only24, g1), `{"country":"US","radios":{"2g":"`+macBuiltIn+`"}}`)
	h := p.up("2g", g1.pw)
	if p.devs["segap-2g"].master != "br-sg-g1" || p.devs["wlan0"].ssid != "" || h.channel == "" {
		t.Error("single mode")
	}
	p.uplink("eth0", "", "", 0)
	p.run(50)
	if !p.c.Running() {
		t.Fatal("too early")
	}
	p.run(25)
	if p.c.Running() || p.devs["wlan0"].ssid != "home" || !strings.Contains(p.c.Status().Error, "no other connection than its own Wi-Fi (home)") {
		t.Errorf("the Pi has no connection: %s", p.c.Status().Error)
	}
	p.uplink("eth0", "10.20.0.50/24", "10.20.0.1", 100)
	now := p.state()
	for _, k := range []string{"device wlan0", "nft", "rules"} {
		if now[k] != before[k] {
			t.Errorf("%s: %q, was %q", k, now[k], before[k])
		}
	}
	p.run(620)
	p.up("2g", g1.pw)
}

func TestARouterThatAnnouncesAnotherCountry(t *testing.T) {
	p := newPi(t, dual(), builtIn("home")).daemon()
	p.c.Init()
	p.regMix = "FR"
	p.keep(cfg(only24, g1), us)
	p.up("2g", g1.pw)
	n := p.called("iw reg set")
	p.run(300)
	if p.called("iw reg set") != n {
		t.Error("the country is set again and again")
	}
	if w := strings.Join(p.c.Status().Warnings, "\n"); !strings.Contains(w, "announces the Wi-Fi country FR") || !strings.Contains(w, "is set to US") {
		t.Errorf("warnings: %q", w)
	}
}

// The limits of the home router's country end with that connection. More channels and wider ones are no reason to throw
// every device out.
func TestWiderChannelsLater(t *testing.T) {
	r := dual()
	r.Widths = map[string][]int{"2g": {20, 40}, "5g": {20, 40, 80}}
	p := newPi(t, r, builtIn("home")).daemon()
	p.c.Init()
	p.regMix = "FR"
	p.keep(cfg(only5, g1), us)
	ap := p.up("5g", g1.pw)
	p.regMix = ""
	p.run(100)
	if p.up("5g") != ap {
		t.Error("started again")
	}
	if len(p.l.run.o.Radios[1].Widths["5g"]) != 1 {
		t.Errorf("the test is about widths that grow: %+v", p.l.run.o.Radios)
	}
	// With the next start they are used.
	p.powerCut()
	p.c.Init()
	p.up("5g", g1.pw)
	if !strings.Contains(p.file("/run/segap/wifi/hostapd-5g.conf"), "vht_oper_chwidth=1") {
		t.Error("80 MHz aren't used")
	}
}

// The driver allows less than the country: a plan is made again with what it allows.
func TestADriverThatAllowsLess(t *testing.T) {
	r := dual()
	r.Bands["5g"] = []int{149, 153}
	p := newPi(t, r).daemon()
	p.c.Init()
	p.mustApply(cfg(only5, g1), us)
	if h := p.up("5g", g1.pw); h.channel != "149" {
		t.Errorf("channel %s", h.channel)
	}
}

// Rfkill: NetworkManager's airplane mode switches the radio off while the access point is down.
func TestARadioThatIsSwitchedOff(t *testing.T) {
	r := dual()
	p := newPi(t, r)
	p.radios[0].blocked = true
	p.put("/sys/class/rfkill/rfkill1/soft", "1\n")
	p.daemon().c.Init()
	before := p.state()
	p.keep(cfg(only5, g1), us)
	if p.file("/sys/class/rfkill/rfkill1/soft") != "0" {
		t.Error("the radio isn't switched on")
	}
	p.put("/sys/class/rfkill/rfkill1/soft", "1\n")
	p.refuse = "rfkill: WLAN soft blocked\n"
	p.die("segap-hostapd@5g.service")
	p.run(8)
	if p.file("/sys/class/rfkill/rfkill1/soft") != "0" {
		t.Fatal("not switched on again")
	}
	p.refuse = ""
	p.run(60)
	p.up("5g", g1.pw)
	p.stop("switched off before", before)
}

// Somebody else's program that can't run beside SegAP: nothing is changed.
func TestAConflict(t *testing.T) {
	p := fresh(t)
	before := p.state()
	p.unit("firewalld.service").active = "active"
	if _, err := p.apply(cfg(only5, g1), us); err == nil || !strings.Contains(err.Error(), "firewalld") {
		t.Errorf("%v", err)
	}
	p.unit("firewalld.service").active = "inactive"
	p.same("after the conflict", before)
}

// A HaLow board that was the device's own connection gets a link.
func TestALinkTakesABoard(t *testing.T) {
	link := `"usbLinks":[{"id":"u1","name":"Boat","serial":"` + boardSerial + `","mode":"RC32_ROUTER","enabled":true,"gateway":"192.168.50.1","prefix":24,` +
		`"peerIp":"192.168.50.2","dns1":"1.1.1.1","dns2":"8.8.8.8","internet":true}],`
	const rules = "/etc/udev/rules.d/90-segap-boards.rules"
	p := fresh(t)
	p.board()
	before := p.state()
	eth0 := p.routes[0]
	p.uplink("eth0", "", "", 0)
	if _, err := p.apply(cfg(link+only5, g1), us); err == nil || !strings.Contains(err.Error(), "Boat: this board is the Raspberry Pi's only way to the internet") {
		t.Errorf("its only connection: %v", err)
	}
	p.uplink("eth0", "10.20.0.50/24", eth0.via, eth0.metric)
	p.routes = []route{p.routes[1], p.routes[0]}
	res := p.mustApply(cfg(link+only5, g1), us)
	if w := strings.Join(res.Warnings, "\n"); !strings.Contains(w, "Boat: the Raspberry Pi no longer uses this board") {
		t.Errorf("warnings: %q", w)
	}
	if !strings.Contains(p.file(rules), boardSerial) || p.managed("eth2") {
		t.Error("the board isn't taken from NetworkManager")
	}
	if ok, why := p.l.Guard.Check(); !ok {
		t.Errorf("the guard counts a board that was given away: %s", why)
	}
	p.sleep(10e9)
	if ok, why := p.l.Guard.Check(); !ok {
		t.Errorf("the guard counts a board that was given away: %s", why)
	}
	if err := p.c.Stop(true); err != nil {
		t.Fatal(err)
	}
	if after := p.state(); after[rules] != before[rules] || !p.managed("eth2") {
		t.Error("the board isn't given back")
	}
}

// What it costs while nothing happens.
func TestTheCostOfDoingNothing(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(both, g1, g2), us)
	p.run(60)
	p.mu.Lock()
	p.queries = map[string]int{}
	changes := len(p.f.Calls)
	p.mu.Unlock()
	const minutes = 10
	p.run(60 * minutes)
	total := 0
	for q, n := range p.queries {
		total += n
		t.Logf("%5.1f a minute: %s", float64(n)/minutes, q)
	}
	t.Logf("%.2f programs a second", float64(total)/60/minutes)
	if total > 60*minutes*3/2 {
		t.Error("too many")
	}
	for _, c := range p.f.Calls[changes:] {
		if !strings.HasPrefix(c, "rm -f ") {
			t.Errorf("a change while nothing happens: %s", c)
		}
	}
}

// A segapd that takes over from a crashed one makes its first plan before its USB loop has looked. A board that no network
// uses stays cut off all the time, and is never part of the way out, although it has a default route.
func TestAnUnusedBoardStaysCutOffAfterACrash(t *testing.T) {
	p := newPi(t, dual(), only2g())
	p.noNM = true
	p.board()
	p.f.Files["/sys/bus/usb/devices/1-1.4/1-1.4:1.2/net/eth2/ifindex"] = []byte(fmt.Sprintln(p.devs["eth2"].index))
	p.netd.leases = map[string]route{"eth0": {"10.20.0.50/24", "10.20.0.1", 100}, "eth2": {"192.168.50.7/24", "192.168.50.1", 100}}
	p.netd.boot(p)
	p.daemon().c.Init()
	closed := func(when string) {
		t.Helper()
		for _, l := range []string{`iifname "eth2" counter drop`, `oifname "eth2" counter drop`} {
			if !strings.Contains(p.nft["inet segap"], l) {
				t.Errorf("%s: table segap has no %q", when, l)
			}
		}
		if strings.Contains(p.nft["inet sgfw"], `"eth2"`) {
			t.Errorf("%s: table sgfw counts the board as a way out", when)
		}
	}
	p.mustApply(cfg(only5, g1), us)
	closed("the first start")
	p.run(4)
	closed("later")
	loads := p.called("nft -f /run/segap/segap.nft")
	p.daemon().c.Init()
	closed("after a crash")
	p.run(4)
	closed("later")
	if n := p.called("nft -f /run/segap/segap.nft") - loads; n != 0 {
		t.Errorf("the table was loaded %d times although nothing changed", n)
	}
}
