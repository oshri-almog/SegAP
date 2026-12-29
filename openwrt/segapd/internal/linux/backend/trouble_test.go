package backend

import (
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
)

// complete proves that the firewall and the ports' rules are those of the plan in effect.
func (p *pi) complete(what string) {
	p.t.Helper()
	pl := p.c.Engine.Applied()
	if pl == nil || pl.Os == nil {
		p.t.Errorf("%s: no plan is in effect", what)
		return
	}
	for _, g := range pl.Groups {
		if !strings.Contains(p.nft["inet sgfw"], "chain in_sg_"+g.ID+" ") || !strings.Contains(p.nft["inet segap"], g.Bridge) || p.devs[g.Bridge] == nil {
			p.t.Errorf("%s: the bridge or the firewall of network %s is missing", what, g.ID)
		}
	}
	for _, x := range pl.Ports {
		if x.Isolated != (p.chains[x.Name] != "") {
			p.t.Errorf("%s: %s: isolated %v, its rule: %q", what, x.Name, x.Isolated, p.chains[x.Name])
		}
	}
}

// A program SegAP can't run beside was started while SegAP runs, or NetworkManager hangs: a change is refused, and what ran
// goes on, also when a change that nobody confirmed is undone.
func TestARefusedChangeKeepsWhatRan(t *testing.T) {
	for name, trouble := range map[string]func(*pi){
		"a program": func(p *pi) { p.unit("firewalld.service").active = "active" },
		"a firewall": func(p *pi) {
			p.foreign = `,{"chain":{"family":"inet","table":"filter","name":"forward","type":"filter","hook":"forward","prio":0,"policy":"drop"}}`
		},
		"NetworkManager": func(p *pi) { p.deny = func(what string) bool { return strings.Contains(what, "nmcli") } },
	} {
		t.Run(name, func(t *testing.T) {
			p := fresh(t)
			p.keep(cfg(only5, g1), us)
			ap := p.up("5g")
			trouble(p)
			if _, err := p.apply(cfg(only5, g1, g2), ""); err == nil {
				t.Error("the change isn't refused")
			}
			if !p.c.Running() || p.up("5g", g1.pw) != ap {
				t.Error("what ran is gone")
			}
			p.run(70)
			if !p.c.Running() || p.up("5g") != ap {
				t.Error("what ran is gone later")
			}

			p = fresh(t)
			p.keep(cfg(only5, g1), us)
			p.mustApply(cfg(only5, g1, g2), "")
			trouble(p)
			p.run(65)
			if p.up("5g", g1.pw); !p.c.Running() || p.devs["br-sg-g2"] != nil {
				t.Error("the unconfirmed change isn't undone")
			}
			p.complete("undone")
		})
	}
}

// An access point that waits for its next try, up to half an hour, is started at once when somebody asks for it.
func TestAStartDoesNotWait(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(only5, g1), us)
	p.refuse = "Could not configure driver mode\n"
	p.die("segap-hostapd@5g.service")
	p.run(600)
	p.refuse = ""
	if err := p.c.Start(); err != nil {
		t.Fatal(err)
	}
	p.up("5g", g1.pw)
}

// Every network is suspended: nothing is repaired over and over, and routing between the other networks stays closed.
func TestNoNetworkIsLeft(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(`"staticLeases":[{"mac":"02:00:00:00:0A:01","groupId":"g1","ip":"192.168.10.20","label":""}],`+only5, g1), us)
	p.uplink("eth0", "192.168.10.7/24", "192.168.10.1", 100)
	p.run(10)
	p.down("5g")
	from := len(p.f.Calls)
	p.run(120)
	for _, c := range p.f.Calls[from:] {
		if !strings.HasPrefix(c, "rm -f ") {
			t.Errorf("a change while nothing happens: %s", c)
		}
	}
	if w := strings.Join(p.c.Status().Warnings, "\n"); strings.Contains(w, "can't be loaded") {
		t.Errorf("warnings: %q", w)
	}
	if !strings.Contains(p.nft["inet sgfw"], "jump others") {
		t.Error("routing isn't closed")
	}
	p.flush()
	p.run(2)
	if !strings.Contains(p.nft["inet sgfw"], "jump others") {
		t.Error("the table isn't loaded again")
	}
	p.uplink("eth0", "10.20.0.50/24", "10.20.0.1", 100)
	p.run(10)
	p.up("5g", g1.pw)
	p.complete("back")
}

// Somebody empties the ruleset in the middle of a change: afterwards it is the new plan's.
func TestTheTablesVanishInAChange(t *testing.T) {
	for n := 1; ; n++ {
		p := fresh(t)
		p.keep(cfg(only5, g1), us)
		p.arm(n, false)
		p.then = p.empty
		_, err := p.apply(cfg(only5, g1, g2, g3), "")
		what := fmt.Sprintf("call %d %s: %v", n, p.broke, err)
		p.then = nil
		if p.broke == "" {
			if n < 40 {
				t.Fatalf("only %d calls", n)
			}
			return
		}
		p.arm(0, false)
		p.run(3)
		p.up("5g")
		p.complete(what)
		if t.Failed() {
			t.Fatal("stopped at " + what)
		}
		p.l.APs.Close()
		p.quiet = true
	}
}

// segapd ends anywhere in an update that nobody asked for, or in a stop.
func TestSegapdEndsAnywhereElse(t *testing.T) {
	for _, stop := range []bool{false, true} {
		for i := 2; ; i++ {
			n, after := i/2, i%2 == 1
			p := fresh(t)
			before := p.state()
			p.keep(cfg(only5, g1, g2), us)
			if !stop {
				p.uplink("eth0", "192.168.20.7/24", "192.168.20.1", 100)
			}
			ended := p.ends(n, after, func() {
				if stop {
					_ = p.c.Stop(true)
				} else {
					p.run(6)
				}
			})
			what := fmt.Sprintf("stop %v, ended in call %d (its effect: %v) %s", stop, n, after, p.broke)
			p.daemon()
			p.c.Init()
			p.run(3)
			switch stopped := p.file("/etc/segap/stopped") != ""; {
			case stopped && !stop, !stopped && !p.c.Running():
				t.Errorf("%s: SegAP doesn't run", what)
			case stopped:
			case stop:
				p.up("5g", g1.pw, g2.pw)
				p.complete(what)
			default:
				p.up("5g", g1.pw)
				p.complete(what)
			}
			if !stop {
				p.uplink("eth0", "10.20.0.50/24", "10.20.0.1", 100)
			}
			p.stop(what, before)
			p.l.APs.Close()
			if t.Failed() {
				t.Fatal("stopped at " + what)
			}
			p.quiet = true
			if !ended {
				if n < 40 {
					t.Fatalf("only %d calls", n)
				}
				break
			}
		}
	}
}

// segapd ends in the middle of a change, and the next one while it cleans that up.
func TestSegapdEndsTwice(t *testing.T) {
	for n := 1; ; n++ {
		p := fresh(t)
		before := p.state()
		p.keep(cfg(only5, g1, g2), us)
		if !p.ends(100, true, func() { _, _ = p.apply(cfg(only24, g2, g3), "") }) {
			t.Fatal("the change has fewer calls")
		}
		p.daemon()
		ended := p.ends(n, true, func() { p.c.Init() })
		what := fmt.Sprintf("ended again in call %d %s", n, p.broke)
		if !ended {
			if n < 20 {
				t.Fatalf("only %d calls", n)
			}
			return
		}
		p.daemon()
		p.c.Init()
		p.run(3)
		if !p.c.Running() {
			t.Fatalf("%s: SegAP doesn't run: %s", what, p.c.Status().Error)
		}
		p.up("5g", g1.pw, g2.pw)
		p.down("2g")
		p.complete(what)
		p.stop(what, before)
		p.l.APs.Close()
		if t.Failed() {
			t.Fatal("stopped at " + what)
		}
		p.quiet = true
	}
}

// The same, and the second one ends right after it took the mark of the unfinished change away: what it wrote down before
// is what the third one goes by.
func TestSegapdEndsWhenTheMarkGoes(t *testing.T) {
	p := fresh(t)
	// endsAt runs f until segapd ends with a call that begins so.
	endsAt := func(call string, f func()) bool {
		p.deny = func(what string) bool {
			if strings.HasPrefix(what, call) {
				p.failAt, p.after = p.calls, true
			}
			return false
		}
		defer func() { p.deny = nil }()
		return p.ends(0, true, f)
	}
	before := p.state()
	p.keep(cfg(only5, g1, g2), us)
	p.uplink("eth0", "192.168.20.7/24", "192.168.20.1", 100) // g2 has to wait
	if !endsAt("exec ip link del br-sg-g2", func() { p.run(6) }) || p.file("/run/segap/dirty") == "" {
		t.Fatalf("not in the middle of the update: %q", p.broke)
	}
	p.daemon()
	if !endsAt("remove /run/segap/dirty", func() { p.c.Init(); p.run(1) }) {
		t.Fatal("the mark stayed")
	}
	p.uplink("eth0", "10.20.0.50/24", "10.20.0.1", 100) // and now it needn't
	p.daemon()
	p.c.Init()
	p.run(3)
	if !p.c.Running() || p.c.Status().Error != "" {
		t.Errorf("SegAP doesn't run: %s", p.c.Status().Error)
	}
	p.up("5g", g1.pw, g2.pw)
	p.complete("after the second end")
	p.stop("after the second end", before)
}

// Whatever file can't be read in a change: the new settings run, or the old ones.
func TestEveryFailedRead(t *testing.T) {
	for n := 1; ; n++ {
		p := fresh(t)
		before := p.state()
		p.keep(cfg(only5, g1, g2), us)
		p.reads, p.readBad, p.misread = 0, n, ""
		_, err := p.apply(cfg(only5, g2, g3), us)
		p.readBad = 0
		what := fmt.Sprintf("read %d %s: %v", n, p.misread, err)
		if p.misread == "" {
			if n < 100 {
				t.Fatalf("only %d reads", n)
			}
			t.Log(n, "reads")
			return
		}
		p.run(3)
		if err == nil {
			p.up("5g", g2.pw, g3.pw)
		} else if p.up("5g", g1.pw, g2.pw); !p.c.Running() {
			t.Errorf("%s: SegAP doesn't run", what)
		}
		p.complete(what)
		p.stop(what, before)
		p.l.APs.Close()
		if t.Failed() {
			t.Fatal("stopped at " + what)
		}
		p.quiet = true
	}
}

// A program that fails every time, not only once: SegAP says so, is never on the air without its firewall (pi.check), and
// runs when the program works again.
func TestAProgramThatAlwaysFails(t *testing.T) {
	for _, prog := range []string{"nft", "ip ", "iw ", "systemctl", "nmcli", "conntrack", "ss ", "journalctl", "write /run", "write /proc", "remove /run"} {
		t.Run(prog, func(t *testing.T) {
			p := fresh(t)
			before := p.state()
			p.keep(cfg(only5, g1, g2), us)
			p.deny = func(what string) bool {
				what = strings.TrimPrefix(strings.TrimPrefix(what, "exec "), "query ")
				return strings.HasPrefix(what, prog) || prog == "nmcli" && strings.Contains(what, prog)
			}
			_, _ = p.apply(cfg(only24, g2, g3), us)
			p.run(60)
			p.deny = nil
			p.run(700)
			if !p.c.Running() {
				t.Fatalf("SegAP doesn't run: %s", p.c.Status().Error)
			}
			p.up("5g", g1.pw, g2.pw) // nobody confirmed the change
			p.complete("later")
			p.stop("later", before)
		})
	}
}

// "segapd stop" ran without finding the segapd that runs, or somebody deleted the bridges.
func TestTheNetworksAreTakenAway(t *testing.T) {
	p := fresh(t)
	before := p.state()
	p.keep(cfg(only5, g1, g2), us)
	runs, l := p.c, p.l
	p.daemon()
	if err := p.c.Engine.Stop(); err != nil {
		t.Fatal(err)
	}
	p.same("stopped", before)
	p.c, p.l = runs, l
	p.run(10)
	p.up("5g", g1.pw, g2.pw)
	p.complete("made again")
	if !strings.Contains(p.file("/etc/NetworkManager/conf.d/90-segap-radio.conf"), macDual) || p.unit("segap-dnsmasq@dhcp.service").active != "active" {
		t.Error("the radio or DHCP")
	}
	p.stop("after it", before)
}

// The names of the adapters swap, at a boot and while SegAP runs.
func TestTheRadiosNamesSwap(t *testing.T) {
	p := fresh(t)
	p.keep(cfg(both, g1, g2), us)
	for i, names := range [][2]string{{"wlan2", "wlan1"}, {"wlan1", "wlan2"}} {
		if i == 0 {
			p.powerCut()
		}
		p.unplug(macDual)
		p.unplug(macTwo)
		p.plug(macDual, names[0])
		p.plug(macTwo, names[1])
		if i == 0 {
			p.c.Init()
		}
		p.run(60)
		p.up("5g", g1.pw, g2.pw)
		p.up("2g", g1.pw, g2.pw)
		if p.devs["segap-5g"].phy != "phy1" || p.devs["segap-2g"].phy != "phy2" {
			t.Errorf("%v: an access point is on the wrong radio", names)
		}
	}
}

// NetworkManager hangs, and the device has no uplink: that alone is no reason to give the radio back.
func TestAHangingNetworkManagerIsNoWayBack(t *testing.T) {
	p := newPi(t, dual()).daemon()
	p.c.Init()
	p.keep(cfg(only5, g1), us)
	p.deny = func(what string) bool { return strings.Contains(what, "nmcli -t -f UUID") }
	p.run(60)
	if !slices.ContainsFunc(p.l.run.o.Radios, func(r platform.Radio) bool { return strings.HasPrefix(r.InUse, "unknown:") }) {
		t.Fatalf("the test is about a radio of unknown use: %+v", p.l.run.o.Radios)
	}
	p.uplink("eth0", "", "", 0)
	p.run(100)
	if !p.c.Running() {
		t.Error(p.c.Status().Error)
	}
	p.up("5g", g1.pw)
}

func TestAnotherCountryBesideAnotherRouter(t *testing.T) {
	p := newPi(t, dual(), builtIn("home")).daemon()
	p.c.Init()
	p.regMix = "FR"
	p.keep(cfg(only24, g1), us)
	p.keep(cfg(only24, g1), `{"country":"DE"}`)
	if w := strings.Join(p.c.Status().Warnings, "\n"); !strings.Contains(w, "is set to DE") || strings.Contains(w, "is set to US") {
		t.Errorf("warnings: %q", w)
	}
}

// A network that may only use its own uplink never goes out by another one: its routing is there before the first access
// point, and comes back when the kernel has dropped it with the uplink's address.
func TestAPinnedNetwork(t *testing.T) {
	p := fresh(t)
	before := p.state()
	strict, pinned := g1, g2
	strict.more, pinned.more = `,"uplink":"eth9","uplinkStrict":true`, `,"uplink":"eth0"`
	p.keep(cfg(both, strict, pinned), us)
	at := func(prefix string) int {
		return slices.IndexFunc(p.f.Calls, func(c string) bool { return strings.HasPrefix(c, prefix) })
	}
	first := at("systemctl start --no-block segap-hostapd@")
	for _, r := range []string{"ip route replace unreachable default table 61101", "ip route replace default via 10.20.0.1 dev eth0 table 61102",
		"ip rule add pref 961 iif br-sg-g1 lookup 61101", "ip rule add pref 962 iif br-sg-g2 lookup 61102"} {
		if i := at(r); i < 0 || i > first {
			t.Errorf("%s: call %d, the first access point starts in call %d", r, i, first)
		}
	}
	tables := fmt.Sprint(p.tables)
	from := len(p.f.Calls)
	p.run(20)
	for _, c := range p.f.Calls[from:] {
		if !strings.HasPrefix(c, "rm -f ") {
			t.Errorf("a change while nothing happens: %s", c)
		}
	}
	p.mu.Lock()
	p.tables = map[string][]string{}
	p.mu.Unlock()
	p.run(10)
	if got := fmt.Sprint(p.tables); got != tables {
		t.Errorf("routes %s, want %s", got, tables)
	}
	p.stop("pinned", before)
}
