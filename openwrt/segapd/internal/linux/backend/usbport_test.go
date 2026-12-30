package backend

import (
	"slices"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/usbport"
)

// port is what package usbport leaves on the device: its settings, and how the port works now.
func (p *pi) port(settings, state string) {
	p.put(usbport.File, settings)
	p.put(usbport.RunDir+"/state.json", state)
}

const (
	otgNet    = "192.168.198.0/24"
	otgLan    = `{"role":"lan","address":"192.168.198.1","prefix":24,"onward":true}`
	otgOff    = `{"role":"off","address":"10.55.0.1","prefix":28}`
	otgWan    = `{"role":"wan","address":"10.48.7.2","prefix":24,"gateway":"10.48.7.1","up":true}`
	otgClosed = "conntrack -D -s " + otgNet
)

func (p *pi) serves(when string, want bool) {
	p.t.Helper()
	if has := strings.Contains(p.nft["inet sgfw"], "chain "+usbport.OnwardChain+" "); has != want {
		p.t.Errorf("%s: the firewall lets the USB port through: %v", when, has)
	}
	if has := slices.Contains(judged(p.l.current()), usbport.Dev); has != want {
		p.t.Errorf("%s: other firewalls are told of the USB port: %v", when, has)
	}
}

// The port's role and settings change while networks run: the firewall follows, and nobody's Wi-Fi is touched.
func TestTheUsbPortChanges(t *testing.T) {
	p := fresh(t)
	p.port(`{"role":"off"}`, otgOff)
	p.keep(cfg(only5, g1), us)
	ap := p.up("5g")
	p.serves("off", false)

	p.port(`{"role":"lan"}`, otgLan)
	p.run(5)
	p.serves("LAN", true)
	if p.called(otgClosed) != 0 {
		t.Error("connections of a port that had none are ended")
	}
	loads := p.called("nft -f /run/segap/sgfw.nft")
	p.run(60)
	if n := p.called("nft -f /run/segap/sgfw.nft"); n != loads {
		t.Errorf("%d loads while nothing changes", n-loads)
	}

	p.port(`{"role":"lan","lan":{"internet":false}}`, otgLan)
	p.run(5)
	p.serves("LAN without internet", true)
	if p.called(otgClosed) != 1 {
		t.Error("open connections go on after the internet was closed")
	}

	p.port(`{"role":"wan"}`, otgWan)
	p.run(5)
	p.serves("WAN", false)
	if p.called(otgClosed) != 2 || p.up("5g", g1.pw) != ap || !p.c.Running() {
		t.Error("the change of role")
	}
}

// A device whose Wi-Fi nobody has set up serves its USB port alone.
func TestOnlyTheUsbPort(t *testing.T) {
	const forward = "/proc/sys/net/ipv4/ip_forward"
	p := newPi(t, dual())
	p.port(`{"role":"lan"}`, otgLan)
	p.daemon()
	p.c.Init()
	before := p.state()
	if err := p.c.Start(); err != nil {
		t.Fatal(err)
	}
	p.run(5)
	p.serves("started", true)
	p.down("5g")
	if w := p.c.Status().Warnings; p.called("iw reg set") != 0 || len(w) != 2 || !strings.HasSuffix(w[0], "is suspended: the Wi-Fi country isn't set") {
		t.Errorf("the networks wait for a country, and nothing else is wrong: %q", w)
	}
	if p.file(forward) != "1" { // that the firewall came first is seen to by check
		t.Error("routing is off")
	}
	p.put(forward, "0")
	p.run(10)
	if p.file(forward) != "1" {
		t.Error("routing was switched off and stays so")
	}

	// Another role, kept or not: SegAP goes on with nothing to serve, and LAN has internet again at once.
	for _, state := range []string{otgOff, otgWan} {
		p.port(`{"role":"lan"}`, state)
		p.run(5)
		p.serves("another role", false)
		p.run(200)
		if !p.c.Running() || p.c.Status().Error != "" {
			t.Fatalf("stopped: %s", p.c.Status().Error)
		}
		p.port(`{"role":"lan"}`, otgLan)
		p.run(5)
		p.serves("back", true)
	}

	// segapd ends and comes back: it takes over, and no new check of the connection begins.
	p.run(300)
	p.daemon()
	p.c.Init()
	if !p.c.Running() || p.l.Guard.Left() > 0 {
		t.Errorf("running %v, the guard watches for %s", p.c.Running(), p.l.Guard.Left())
	}
	p.serves("taken over", true)

	// A right was withdrawn while segapd was dead in the middle of an apply: open connections end all the same.
	ended := p.called(otgClosed)
	p.put(Paths().DirtyFile, "1\n")
	p.port(`{"role":"lan","lan":{"internet":false}}`, otgLan)
	p.daemon()
	p.c.Init()
	if p.called(otgClosed) != ended+1 {
		t.Error("connections go on after the internet was closed")
	}

	if err := p.c.Stop(true); err != nil {
		t.Fatal(err)
	}
	p.port(`{"role":"lan"}`, otgLan)
	p.same("after the stop", before)

	// Stopped by the user it doesn't idle: without LAN there is nothing to start.
	p.port(`{"role":"off"}`, otgOff)
	if err := p.c.Start(); err == nil || !strings.Contains(err.Error(), "Set the Wi-Fi country") {
		t.Errorf("a start with nothing to serve: %v", err)
	}
	p.port(`{"role":"lan"}`, otgLan)
	if err := p.c.Start(); err != nil {
		t.Fatal(err)
	}

	// Then the Wi-Fi is set up as well.
	p.keep(cfg(only5, g1), us)
	p.up("5g", g1.pw)
	p.serves("with a network", true)
	if p.reg != "US" {
		t.Error("the country isn't set")
	}
}

// The first setup of the Wi-Fi is undone on a device that ran for its USB port alone: all of it goes, also the country.
func TestAFirstSetupBesideTheUsbPortIsUndone(t *testing.T) {
	for what, state := range map[string]string{"LAN": otgLan, "off": otgOff} {
		for _, how := range []string{"nobody confirms", "the connection breaks", "it doesn't start"} {
			p := newPi(t, dual())
			p.port(`{"role":"lan"}`, otgLan)
			p.daemon()
			p.c.Init()
			if err := p.c.Start(); err != nil {
				t.Fatal(err)
			}
			p.run(5)
			p.port(`{"role":"lan"}`, state)
			p.run(200)
			switch how {
			case "nobody confirms":
				p.mustApply(cfg(only5, g1), us)
				p.up("5g", g1.pw)
				p.run(70)
			case "the connection breaks":
				p.mustApply(cfg(only5, g1), us)
				p.uplink("eth0", "", "", 0)
				p.run(10)
				p.uplink("eth0", "10.20.0.50/24", "10.20.0.1", 100)
				p.run(10)
			default:
				p.refuse = "Could not configure driver mode\n"
				if _, err := p.apply(cfg(only5, g1), us); err == nil {
					t.Error("it started")
				}
				p.refuse = ""
				p.run(10)
			}
			name := what + ", " + how
			p.down("5g")
			if !p.c.Running() || p.reg != "00" || p.devs["br-sg-g1"] != nil || p.file(countryFile) != "" {
				t.Errorf("%s: running %v (%s), country %s, bridge %v", name, p.c.Running(), p.c.Status().Error, p.reg, p.devs["br-sg-g1"])
			}
			p.serves(name, state == otgLan)
			if err := p.c.Stop(true); err != nil {
				t.Errorf("%s: %v", name, err)
			}
			if p.reg != "00" || len(p.nft) > 0 && p.nft["inet sgfw"] != "" {
				t.Errorf("%s: after the stop: country %s", name, p.reg)
			}
		}
	}
}

// A plan that is refused is asked for again with growing pauses, and what runs goes on.
func TestTheUsbPortChangesAndThePlanIsRefused(t *testing.T) {
	p := fresh(t)
	p.port(`{"role":"lan"}`, otgLan)
	p.keep(cfg(only5, g1), us)
	p.put(platform.File, `{"country":"USA"}`)
	p.port(`{"role":"lan","lan":{"internet":false}}`, otgLan)
	n, ended := len(p.logs), p.called(otgClosed)
	p.run(300)
	asked := 0
	for _, l := range p.logs[n:] {
		if strings.Contains(l, "the USB port changed") {
			asked++
		}
	}
	if asked == 0 || asked > 6 {
		t.Errorf("asked %d times in 5 minutes: %q", asked, p.logs[n:])
	}
	p.up("5g", g1.pw)
	p.put(platform.File, us)
	p.run(300)
	if p.called(otgClosed) != ended+1 {
		t.Error("the change isn't made when it can be")
	}
}
